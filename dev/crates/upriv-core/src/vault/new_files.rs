//! Files just written and the folders that name them, put on the disk: the
//! parts of a copied vault, and the blobs an import makes.
//!
//! Each one is flushed on its own, which is what tells that it is on the disk
//! and what fails when it is not. Many are flushed at the same time: a drive
//! answers the flushes that wait together with one flush of its cache, so a
//! group takes little longer than one file. One after another, a hard disk
//! takes tens of milliseconds for each.

use std::path::PathBuf;
use std::sync::Mutex;

use crate::error::{Result, UprivError};
use crate::host_fs::File;
use crate::session::{lock_table, Job};

#[cfg(not(target_vendor = "apple"))]
use super::import_slots::import_slots;
use super::wipe::{BATCH_BYTES, BATCH_FILES};

/// How many files or folders are flushed at once. A flush waits for the
/// drive, not for the processor, so this does not follow the number of cores.
/// On a network folder Windows refuses flushes past about fifty that wait
/// together ("Insufficient system resources", error 1450).
const FLUSHES_AT_ONCE: usize = if cfg!(windows) { 16 } else { 128 };

/// Whether the work a flush serves goes on: the error to end with once it was
/// stopped.
pub(crate) type GoOn<'a> = dyn Fn() -> Result<()> + Sync + 'a;

/// Files just written, which may not be on the disk before
/// [`NewFiles::flush`] says so.
#[derive(Default)]
pub(super) struct NewFiles {
    files: Vec<File>,
    bytes: u64,
}

impl NewFiles {
    /// `file`, of `bytes`, waits with the others. [`BATCH_FILES`] of them, or
    /// [`BATCH_BYTES`], are flushed here.
    pub(super) fn add(&mut self, file: File, bytes: u64, job: &Job) -> Result<()> {
        start_writing(&file, bytes)?;
        self.files.push(file);
        self.bytes = self.bytes.saturating_add(bytes);
        if self.files.len() >= BATCH_FILES || self.bytes >= BATCH_BYTES {
            self.flush(job)?;
        }
        Ok(())
    }

    /// Put every file that waits on the disk ([`flush_files`]), and close it.
    pub(super) fn flush(&mut self, job: &Job) -> Result<()> {
        let group = self.take();
        let files: Vec<&File> = group.0.iter().collect();
        flush_files(&files, &|| job.ensure_running())
    }

    fn take(&mut self) -> ClosedTogether<File> {
        self.bytes = 0;
        ClosedTogether(std::mem::take(&mut self.files))
    }
}

impl Drop for NewFiles {
    /// What a stop or a failure left waiting is closed, not flushed.
    fn drop(&mut self) {
        drop(self.take());
    }
}

/// Items that each hold a file just written, closed many at once when they
/// go: on a pen drive with FAT, as Linux desktops mount it, each close of such
/// a file takes a tenth of a second.
pub(crate) struct ClosedTogether<T: Send>(pub(crate) Vec<T>);

impl<T: Send> Drop for ClosedTogether<T> {
    fn drop(&mut self) {
        let items = std::mem::take(&mut self.0);
        let _ = side_by_side(items.into_iter(), FLUSHES_AT_ONCE, |item| {
            drop(item);
            Ok(())
        });
    }
}

/// Put `files`, just written, on the disk, many at once. One that cannot be
/// flushed ends this, and so does `go_on`: any of them may not be there then.
#[cfg(not(target_vendor = "apple"))]
pub(crate) fn flush_files(files: &[&File], go_on: &GoOn<'_>) -> Result<()> {
    #[cfg(test)]
    check_file_flushes(files.len())?;
    #[cfg(target_os = "linux")]
    if files.len() > 1 {
        write_fat_at_once(files, go_on)?;
    }
    // A phone's storage-access folder takes as many as an import writes there
    // at once.
    let at_once = if files.iter().all(|file| file.as_local().is_some()) {
        FLUSHES_AT_ONCE
    } else {
        import_slots()
    };
    side_by_side(files.iter(), at_once, |file| {
        go_on()?;
        Ok(file.sync_all()?)
    })
}

/// Put `files`, just written, on the disk: here a full flush of one serves
/// them all. One that cannot be flushed ends this, and so does `go_on`: any
/// of them may not be there then.
#[cfg(target_vendor = "apple")]
pub(crate) fn flush_files(files: &[&File], go_on: &GoOn<'_>) -> Result<()> {
    use super::wipe::{flush_remote, make_durable};
    #[cfg(test)]
    check_file_flushes(files.len())?;
    go_on()?;
    Ok(make_durable(&flush_remote(files.iter().copied())?)?)
}

/// Fail when one of the `count` file flushes about to run is one a test made
/// fail. They run on other threads, so this one asks for them all.
#[cfg(test)]
fn check_file_flushes(count: usize) -> Result<()> {
    if (0..count).any(|_| crate::paths::take_failed_file_flush()) {
        return Err(std::io::Error::other("test: file flush failed").into());
    }
    Ok(())
}

/// Put `folders`, which name the new or renamed files, on the disk, many at
/// once.
pub(crate) fn flush_folders(folders: impl IntoIterator<Item = PathBuf>) -> Result<()> {
    let folders: Vec<PathBuf> = folders.into_iter().collect();
    #[cfg(all(test, unix))]
    folders
        .iter()
        .map(|folder| crate::paths::check_name_flush(folder))
        .fold(Ok(()), Result::and)?;
    flush_each(folders.into_iter(), |folder| {
        crate::paths::sync_dir(&folder)
    })
}

/// Run `flush` on each of `items`, many at once, until one fails: the ones
/// that still wait are not flushed then.
pub(crate) fn flush_each<T: Send>(
    items: impl ExactSizeIterator<Item = T> + Send,
    flush: impl Fn(T) -> Result<()> + Sync,
) -> Result<()> {
    side_by_side(items, FLUSHES_AT_ONCE, flush)
}

/// Run `work` on each of `items`, `at_once` at a time, until one fails: the
/// ones that still wait are only dropped then. This thread is always one of
/// those that do, and the others start while something waits.
fn side_by_side<T: Send>(
    items: impl ExactSizeIterator<Item = T> + Send,
    at_once: usize,
    work: impl Fn(T) -> Result<()> + Sync,
) -> Result<()> {
    let threads = at_once.min(items.len());
    let queue = Mutex::new(items);
    let next = || lock_table(&queue).next();
    let ended = Mutex::new(None);
    let run = || {
        while let Some(item) = next() {
            if lock_table(&ended).is_some() {
                continue;
            }
            if let Err(error) = work(item) {
                let mut ended = lock_table(&ended);
                // The stop never answers for a failure that came with it.
                if matches!(*ended, None | Some(UprivError::JobStopped)) {
                    *ended = Some(error);
                }
            }
        }
    };
    std::thread::scope(|scope| {
        for _ in 1..threads {
            if lock_table(&queue).len() == 0 {
                break;
            }
            let started = std::thread::Builder::new()
                .name("upriv-flush".into())
                .spawn_scoped(scope, run);
            // The items of a thread that cannot start go to the others.
            if started.is_err() {
                break;
            }
        }
        run();
    });
    let ended = lock_table(&ended).take();
    ended.map_or(Ok(()), Err)
}

/// Start the `bytes` of `file` for the drive, without a wait, so files go in
/// the order they were written. Left to flushes that run at the same time,
/// they go in any order, and a hard disk takes up to a third longer. A failure
/// is the file's: a flush after it may not tell of it again. Only Linux can.
pub(super) fn start_writing(file: &File, bytes: u64) -> Result<()> {
    #[cfg(target_os = "linux")]
    match super::zip_io::send_range(file, 0, bytes) {
        Err(error) if !super::zip_io::range_unsupported(&error) => return Err(error.into()),
        _ => {}
    }
    #[cfg(not(target_os = "linux"))]
    let _ = (file, bytes);
    Ok(())
}

/// On FAT and exFAT, everything the file system holds unwritten goes to the
/// drive in one call first. A flush there writes the entry of its own file
/// alone, one file after another however many wait, and finds nothing left to
/// write after this. The call takes along what other programs left unwritten
/// there, so the file systems that write the entries of waiting flushes
/// together go without it. Its failure is the files': a flush after it may
/// not tell of it again.
#[cfg(target_os = "linux")]
fn write_fat_at_once(files: &[&File], go_on: &GoOn<'_>) -> Result<()> {
    use std::os::fd::AsRawFd;
    let Some(file) = files.first().and_then(|file| file.as_local()) else {
        return Ok(());
    };
    if !crate::folder_probe::is_on_fat(file) {
        return Ok(());
    }
    let file = file.try_clone()?;
    // SAFETY: the descriptor is open for the life of `file`, and the call
    // reads no memory of this process.
    let write = move || super::wipe::check(unsafe { libc::syncfs(file.as_raw_fd()) });
    unless_stopped(go_on, write)
}

/// What `call` answers. Nothing cuts it short once it began, so it runs on a
/// thread of its own: `go_on` ends the wait here, and the call ends later by
/// itself.
#[cfg(target_os = "linux")]
fn unless_stopped(
    go_on: &GoOn<'_>,
    call: impl FnOnce() -> std::io::Result<()> + Send + 'static,
) -> Result<()> {
    use std::sync::mpsc::{channel, RecvTimeoutError};
    let (sender, receiver) = channel();
    std::thread::Builder::new()
        .name("upriv-flush".into())
        .spawn(move || {
            let _ = sender.send(call());
        })?;
    loop {
        go_on()?;
        match receiver.recv_timeout(crate::session::STOP_POLL) {
            Ok(answer) => return Ok(answer?),
            Err(RecvTimeoutError::Timeout) => {}
            Err(ended) => return Err(std::io::Error::other(ended).into()),
        }
    }
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "linux")]
    use std::sync::atomic::AtomicUsize;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Condvar};
    use std::time::Duration;

    use super::*;

    /// Longer than any wait of these tests takes.
    const LONG: Duration = Duration::from_secs(20);

    fn new_file(dir: &tempfile::TempDir, name: usize) -> File {
        File::create(dir.path().join(name.to_string())).unwrap()
    }

    /// A file whose flush fails.
    #[cfg(target_os = "linux")]
    fn unflushable() -> File {
        let mut options = crate::host_fs::OpenOptions::new();
        options.write(true).open("/dev/null").unwrap()
    }

    #[test]
    fn each_item_is_worked_on_once() {
        for count in [0, 1, 7, 300] {
            let done = Mutex::new(Vec::new());
            let work = |item| {
                lock_table(&done).push(item);
                Ok(())
            };
            side_by_side(0..count, 8, work).unwrap();
            let mut done = done.into_inner().unwrap();
            done.sort_unstable();
            assert!(done.into_iter().eq(0..count));
        }
    }

    /// Work that ends well once eight of its items are being worked on.
    fn eight_at_once() -> impl Fn() + Sync {
        let (inside, all_in) = (Mutex::new(0), Condvar::new());
        move || {
            let mut inside = inside.lock().unwrap();
            *inside += 1;
            all_in.notify_all();
            let (inside, _) = all_in
                .wait_timeout_while(inside, LONG, |inside| *inside < 8)
                .unwrap();
            assert!(*inside >= 8, "one waited for another to end");
        }
    }

    #[test]
    fn as_many_items_as_asked_for_are_worked_on_at_once() {
        let together = eight_at_once();
        let work = |_| {
            together();
            Ok(())
        };
        side_by_side(0..8, 8, work).unwrap();
    }

    #[test]
    fn files_that_go_together_are_closed_at_once() {
        struct Closes<'a>(&'a (dyn Fn() + Sync));
        impl Drop for Closes<'_> {
            fn drop(&mut self) {
                (self.0)();
            }
        }
        let together = eight_at_once();
        drop(ClosedTogether(
            (0..8).map(|_| Closes(&together)).collect::<Vec<_>>(),
        ));
    }

    #[test]
    fn nothing_is_worked_on_after_a_failure() {
        let done = Mutex::new(Vec::new());
        let work = |item| {
            lock_table(&done).push(item);
            match item {
                2 => Err(UprivError::VaultBusy),
                _ => Ok(()),
            }
        };
        let failed = side_by_side(0..5, 1, work);
        assert!(matches!(failed, Err(UprivError::VaultBusy)), "{failed:?}");
        assert_eq!(done.into_inner().unwrap(), [0, 1, 2]);
    }

    #[test]
    fn a_failure_that_comes_with_a_stop_is_the_answer() {
        let together = eight_at_once();
        let work = |item| {
            together();
            match item {
                5 => Err(UprivError::VaultBusy),
                _ => Err(UprivError::JobStopped),
            }
        };
        let failed = side_by_side(0..8, 8, work);
        assert!(matches!(failed, Err(UprivError::VaultBusy)), "{failed:?}");
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_cannot_be_flushed_is_told() {
        let tmp = tempfile::tempdir().unwrap();
        let there = tmp.path().to_path_buf();
        flush_folders([there.clone()]).unwrap();
        let failed = flush_folders([there, tmp.path().join("gone")]);
        assert!(matches!(failed, Err(UprivError::Io(_))), "{failed:?}");
    }

    /// Files wait until there are [`BATCH_FILES`] of them, or [`BATCH_BYTES`].
    /// One that cannot be flushed fails them all.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_full_group_is_flushed_and_fails_with_one_of_its_files() {
        let tmp = tempfile::tempdir().unwrap();
        let job = Job::untracked();
        let mut group = NewFiles::default();
        group.add(unflushable(), 1, &job).unwrap();
        for name in 2..BATCH_FILES {
            group.add(new_file(&tmp, name), 1, &job).unwrap();
        }
        assert_eq!(group.files.len(), BATCH_FILES - 1);
        let failed = group.add(new_file(&tmp, BATCH_FILES), 1, &job);
        assert!(matches!(failed, Err(UprivError::Io(_))), "{failed:?}");
        assert!(group.files.is_empty());

        group.add(unflushable(), BATCH_BYTES - 1, &job).unwrap();
        let failed = group.add(new_file(&tmp, 0), 1, &job);
        assert!(matches!(failed, Err(UprivError::Io(_))), "{failed:?}");

        group.add(new_file(&tmp, 1), 1, &job).unwrap();
        group.flush(&job).unwrap();
        assert!(group.files.is_empty());
    }

    #[test]
    fn a_stop_ends_a_flush() {
        let tmp = tempfile::tempdir().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let job = Job::stopped_by(Arc::clone(&stop));
        let mut group = NewFiles::default();
        group.add(new_file(&tmp, 0), 1, &job).unwrap();
        stop.store(true, Ordering::Relaxed);
        let stopped = group.flush(&job);
        assert!(
            matches!(stopped, Err(UprivError::JobStopped)),
            "{stopped:?}"
        );
    }

    /// Each file asks before its own flush, so a stop ends a group part way.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_stop_ends_a_group_between_two_of_its_files() {
        let tmp = tempfile::tempdir().unwrap();
        let files: Vec<File> = (0..40).map(|name| new_file(&tmp, name)).collect();
        let files: Vec<&File> = files.iter().collect();
        let asked = AtomicUsize::new(0);
        let stopped = flush_files(&files, &|| match asked.fetch_add(1, Ordering::Relaxed) {
            0..=2 => Ok(()),
            _ => Err(UprivError::JobStopped),
        });
        assert!(
            matches!(stopped, Err(UprivError::JobStopped)),
            "{stopped:?}"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_stop_does_not_wait_for_a_call_nothing_cuts_short() {
        let stop = Arc::new(AtomicBool::new(false));
        let job = Job::stopped_by(Arc::clone(&stop));
        let go_on = || job.ensure_running();
        unless_stopped(&go_on, || Ok(())).unwrap();
        let failed = unless_stopped(&go_on, || Err(std::io::Error::other("the drive is gone")));
        assert!(matches!(failed, Err(UprivError::Io(_))), "{failed:?}");

        let (release, held) = std::sync::mpsc::channel::<()>();
        let stopped = unless_stopped(&go_on, move || {
            stop.store(true, Ordering::Relaxed);
            let _ = held.recv_timeout(LONG);
            Ok(())
        });
        assert!(
            matches!(stopped, Err(UprivError::JobStopped)),
            "{stopped:?}"
        );
        drop(release);
    }
}
