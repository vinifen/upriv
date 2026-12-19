//! Track unfinished exports and backups through cleanup. Ciphertext removals
//! share a bounded worker pool. Plaintext wipes run independently. Normal quit
//! waits for both, and fast quit leaves records for recovery.

use std::collections::HashSet;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, LazyLock, Mutex};

use crate::error::UprivError;
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::runtime_state::UnfinishedFileRecord;
use crate::session::lock_table;

use super::unfinished::forget_file;
use crate::failure::classify_write_failure;

/// Paths reserved by queued or active cleanup.
static LEAVING: LazyLock<(Mutex<HashSet<PathBuf>>, Condvar)> =
    LazyLock::new(|| (Mutex::new(HashSet::new()), Condvar::new()));

static REMOVALS: LazyLock<Option<rayon::ThreadPool>> = LazyLock::new(|| {
    rayon::ThreadPoolBuilder::new()
        .num_threads(2)
        .thread_name(|i| format!("upriv-remove-{i}"))
        .build()
        .ok()
});

/// Remove the unfinished ciphertext file at `path` on the removal workers, so
/// the stop or the failure that left it answers at once. On the worker,
/// `owns` checks that the file is still the one this work wrote, and `after`
/// runs once it is gone (it forgets the file's record). The path is reserved
/// before this returns, so a phone keeps its storage-access folder mounted,
/// a data folder switch waits, and a normal quit waits ([`wait_for_partials`])
/// until the worker is done; the next export of that name takes the next
/// number meanwhile. True when the removal is queued or already on its way;
/// false when no worker can start, and the caller removes the file itself.
pub(super) fn remove_partial_behind(
    path: &Path,
    work: PartialWork,
    owns: impl FnOnce(&Path) -> bool + Send + 'static,
    after: impl FnOnce() + Send + 'static,
) -> bool {
    let Some(pool) = REMOVALS.as_ref() else {
        return false;
    };
    let Some(mark) = LeavingMark::enter(path) else {
        return true;
    };
    pool.spawn(move || {
        #[cfg(test)]
        held::wait_while_held(&mark.0);
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if owns(&mark.0) && discard_partial(&mark.0, work) {
                after();
            }
        }));
        drop(mark);
    });
    true
}

/// Get rid of the unfinished file of an export that stopped or failed, at
/// `path`, and forget its `record` in `state.json` once it is gone: on the
/// removal workers ([`remove_partial_behind`]), or here when none can start.
/// True only when the file is gone now and the caller forgets the record;
/// false while it is still there or on its way out, when the worker or the
/// next launch forgets it.
pub(super) fn clear_export(
    root: &DataFolder,
    path: &Path,
    work: PartialWork,
    record: &UnfinishedFileRecord,
) -> bool {
    {
        let root = root.clone();
        let owned = record.clone();
        let saved = record.clone();
        if remove_partial_behind(
            path,
            work,
            move |p| owned.owns(p),
            move || forget_file(&root, &saved),
        ) {
            return false;
        }
    }
    record.owns(path) && discard_partial(path, work)
}

/// Overwrite and remove the unfinished plaintext file at `path`, then forget
/// its record in `state.json`, on a thread of its own: the stop or the sweep
/// that found it answers at once. The record stays until the file is gone, so
/// a crash or Close now before then leaves it to the next launch; a normal
/// quit waits ([`wait_for_partials`]).
pub(super) fn wipe_partial_behind(
    root: &DataFolder,
    path: &Path,
    work: PartialWork,
    record: &UnfinishedFileRecord,
) {
    let Some(mark) = LeavingMark::enter(path) else {
        // Already on its way out.
        return;
    };
    let behind = {
        let root = root.clone();
        let record = record.clone();
        let path = path.to_path_buf();
        move || {
            wipe_and_forget(&root, &path, work, &record);
            drop(mark);
        }
    };
    if std::thread::Builder::new()
        .name("upriv-wipe".into())
        .spawn(behind)
        .is_err()
    {
        // No thread to spare: the wipe runs here.
        if let Some(_mark) = LeavingMark::enter(path) {
            wipe_and_forget(root, path, work, record);
        }
    }
}

fn wipe_and_forget(
    root: &DataFolder,
    path: &Path,
    work: PartialWork,
    record: &UnfinishedFileRecord,
) {
    let result = (|| -> std::io::Result<()> {
        let mut file = crate::paths::open_nofollow(path, crate::paths::NofollowMode::ReadWrite)?;
        if !record.matches_file(path, &file) {
            return Err(ErrorKind::InvalidData.into());
        }
        let len = file.metadata()?.len();
        super::wipe::overwrite_contents(&mut file, len, &AtomicBool::new(false))?;
        if !record.owns(path) {
            return Err(ErrorKind::InvalidData.into());
        }
        crate::host_fs::remove_file(path)
    })();
    match result {
        Ok(()) => {
            log_event(LogLevel::Info, "partial_wiped", &[("work", work.as_str())]);
            forget_file(root, record)
        }
        Err(error) => log_partial_failure("partial_wipe_failed", work, error),
    }
}

/// True while queued or running cleanup needs this SAF tree. A root switch
/// must also wait for record updates from exports into other trees.
pub fn saf_cleanup_pending(tree: Option<&str>) -> bool {
    let pending = lock_table(&LEAVING.0);
    match tree {
        None => pending.iter().any(|path| {
            path.starts_with(crate::host_fs::SAF_DATA_FOLDER)
                || path.starts_with(crate::host_fs::SAF_TREE_PREFIX)
        }),
        Some(uri) => {
            let root = crate::host_fs::tree_root(uri);
            pending.iter().any(|path| path.starts_with(&root))
        }
    }
}

/// Reserve through removal and record updates, including unwinding.
struct LeavingMark(PathBuf);

impl LeavingMark {
    /// `None` while that path is already reserved.
    fn enter(path: &Path) -> Option<Self> {
        lock_table(&LEAVING.0)
            .insert(path.to_path_buf())
            .then(|| Self(path.to_path_buf()))
    }
}

impl Drop for LeavingMark {
    fn drop(&mut self) {
        let (paths, done) = &*LEAVING;
        lock_table(paths).remove(&self.0);
        done.notify_all();
    }
}

/// True while cleanup reserves `path`.
pub(super) fn is_leaving(path: &Path) -> bool {
    lock_table(&LEAVING.0).contains(path)
}

/// Wait until all removals and wipes have finished, or until
/// [`hurry_partials`]. A normal quit (`app_shutdown`) and the desktop
/// core's exit call this, so a normal quit leaves no readable bytes behind
/// that a wipe had begun. Close now does not wait for it: what the wipe has
/// not reached keeps its record for the next launch.
pub fn wait_for_partials() {
    wait_for_partials_unless(&PARTIALS_HURRIED);
}

fn wait_for_partials_unless(hurried: &AtomicBool) {
    let (paths, done) = &*LEAVING;
    let mut pending = lock_table(paths);
    while !pending.is_empty() && !hurried.load(Ordering::Relaxed) {
        pending = done
            .wait(pending)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
    }
}

/// Set once Quit now asks to stop waiting for cleanup; it never clears,
/// because the process is about to exit.
static PARTIALS_HURRIED: AtomicBool = AtomicBool::new(false);

/// Quit now ends every [`wait_for_partials`], now and later. The workers
/// go on until the process exits, and their records stay for the next launch.
pub fn hurry_partials() {
    hurry_partials_with(&PARTIALS_HURRIED);
}

fn hurry_partials_with(hurried: &AtomicBool) {
    hurried.store(true, Ordering::Relaxed);
    let (paths, done) = &*LEAVING;
    // Under the lock, so a waiter between its check and its wait still wakes.
    let _held = lock_table(paths);
    done.notify_all();
}

/// What was writing the unfinished file, as the log names it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PartialWork {
    /// A vault `.zip`, `.7z`, or plain-text `.zip` export.
    VaultExport,
    /// Back up now.
    BackupWrite,
    /// The backup a close or a password / Unlock effort change writes.
    Backup,
    /// A copy of backup zips into a chosen folder.
    BackupExport,
    /// The zip of the whole data folder.
    DataFolderExport,
}

impl PartialWork {
    pub fn as_str(self) -> &'static str {
        match self {
            PartialWork::VaultExport => "vault_export",
            PartialWork::BackupWrite => "backup_write",
            PartialWork::Backup => "backup",
            PartialWork::BackupExport => "backup_export",
            PartialWork::DataFolderExport => "data_folder_export",
        }
    }
}

/// Remove the unfinished file at `path` and log the outcome. A file that is
/// already gone needs nothing and logs nothing. Returns false while the file is
/// still there.
pub fn discard_partial(path: &Path, work: PartialWork) -> bool {
    match crate::host_fs::remove_file(path) {
        Ok(()) => {
            log_event(
                LogLevel::Info,
                "partial_removed",
                &[("work", work.as_str())],
            );
            true
        }
        Err(error) if error.kind() == ErrorKind::NotFound => true,
        Err(error) => {
            log_partial_failure("partial_remove_failed", work, error);
            false
        }
    }
}

fn log_partial_failure(event: &str, work: PartialWork, error: std::io::Error) {
    let class = classify_write_failure(&UprivError::Io(error));
    let os = class.os.map(|code| code.to_string());
    let mut fields = vec![
        ("work", work.as_str()),
        ("reason", class.reason),
        ("kind", class.kind),
    ];
    if let Some(code) = os.as_deref() {
        fields.push(("os", code));
    }
    log_event(LogLevel::Warn, event, &fields);
}

/// A slow drive, for tests: removals queued under a held folder wait on
/// their worker until the hold drops.
#[cfg(test)]
pub(crate) mod held {
    use std::path::{Path, PathBuf};
    use std::sync::{Condvar, LazyLock, Mutex};

    use crate::session::lock_table;

    static HELD: LazyLock<(Mutex<Vec<PathBuf>>, Condvar)> =
        LazyLock::new(|| (Mutex::new(Vec::new()), Condvar::new()));

    /// Holds every removal queued under its folder until it drops.
    pub(crate) struct HeldRemovals(PathBuf);

    /// Hold the removals queued under `dir`, as a drive that takes long to
    /// free a file would.
    pub(crate) fn hold_removals_under(dir: &Path) -> HeldRemovals {
        lock_table(&HELD.0).push(dir.to_path_buf());
        HeldRemovals(dir.to_path_buf())
    }

    impl Drop for HeldRemovals {
        fn drop(&mut self) {
            let (folders, released) = &*HELD;
            let mut folders = lock_table(folders);
            if let Some(at) = folders.iter().position(|dir| *dir == self.0) {
                folders.swap_remove(at);
            }
            released.notify_all();
        }
    }

    pub(super) fn wait_while_held(path: &Path) {
        let (folders, released) = &*HELD;
        let mut folders = lock_table(folders);
        while folders.iter().any(|dir| path.starts_with(dir)) {
            folders = released
                .wait(folders)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;

    #[test]
    fn cleanup_keeps_only_its_tree_and_the_data_folder_bound() {
        let uri = "content://provider/tree/primary%3AExports";
        let root = crate::host_fs::tree_root(uri);
        let first = LeavingMark::enter(&root.join("a.upriv-part")).unwrap();
        let second = LeavingMark::enter(&root.join("b.upriv-part")).unwrap();
        assert!(saf_cleanup_pending(None));
        assert!(!saf_cleanup_pending(Some(
            "content://provider/tree/primary%3AOther"
        )));
        drop(first);
        assert!(saf_cleanup_pending(Some(uri)));
        drop(second);
        assert!(!saf_cleanup_pending(Some(uri)));
    }

    #[test]
    fn queued_removal_reserves_the_path_until_cleanup_finishes() {
        use std::sync::mpsc::channel;
        use std::time::Duration;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Notes.zip.upriv-part");
        crate::host_fs::write(&path, b"half").unwrap();
        let (release, wait) = channel();
        let (done, removed) = channel();
        let timeout = Duration::from_secs(10);
        assert!(remove_partial_behind(
            &path,
            PartialWork::VaultExport,
            move |_| wait.recv_timeout(timeout).is_ok(),
            move || done.send(()).unwrap()
        ));
        assert!(is_leaving(&path));
        assert!(path.host_exists());
        release.send(()).unwrap();
        removed.recv_timeout(timeout).unwrap();
        assert!(!path.host_exists());
    }

    #[test]
    fn removes_the_file_and_leaves_a_missing_one_alone() {
        let dir = tempfile::tempdir().unwrap();
        let partial = dir.path().join("Notes.zip.upriv-part");
        crate::host_fs::write(&partial, b"half").unwrap();
        discard_partial(&partial, PartialWork::VaultExport);
        assert!(!partial.host_exists());
        discard_partial(&partial, PartialWork::VaultExport);
        assert!(!partial.host_exists());
    }

    #[test]
    fn a_wipe_that_panicked_is_no_longer_waited_for() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Notes-plain-text.zip.upriv-part");
        let marked = path.clone();
        let panicked = std::thread::spawn(move || {
            let _mark = LeavingMark::enter(&marked).unwrap();
            assert!(LeavingMark::enter(&marked).is_none());
            panic!("the wipe went wrong");
        })
        .join();
        assert!(panicked.is_err());
        assert!(!is_leaving(&path));
        wait_for_partials();
    }

    #[test]
    fn close_now_ends_the_wait_for_a_wipe_still_running() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Notes-plain-text.zip.upriv-part");
        let mark = LeavingMark::enter(&path).unwrap();
        let hurried = std::sync::Arc::new(AtomicBool::new(false));
        let waiter = {
            let hurried = std::sync::Arc::clone(&hurried);
            std::thread::spawn(move || wait_for_partials_unless(&hurried))
        };
        hurry_partials_with(&hurried);
        waiter.join().unwrap();
        assert!(is_leaving(&path));
        drop(mark);
    }

    #[cfg(unix)]
    #[test]
    fn a_file_that_cannot_be_removed_stays() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let partial = dir.path().join("Notes.zip.upriv-part");
        crate::host_fs::write(&partial, b"half").unwrap();
        let locked = std::fs::Permissions::from_mode(0o500);
        std::fs::set_permissions(dir.path(), locked).unwrap();
        discard_partial(&partial, PartialWork::VaultExport);
        let still_there = partial.host_exists();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        // Root removes it anyway; anyone else keeps the file and gets a warning line.
        if !crate::test_support::running_as_root() {
            assert!(still_there);
        }
    }
}
