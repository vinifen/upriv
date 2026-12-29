//! Renames that a power cut does not undo.
//!
//! A rename changes two folders, and the file system writes them when it
//! likes. Until then the drive holds the old name, both names, or neither. On
//! FAT it can even hold the new name with no content: the Linux drivers write
//! the size and the first cluster of a renamed file, and of a renamed folder,
//! into its new entry only when that file or folder itself is written back,
//! about 30 seconds later, and a flush of the folder around it does not bring
//! that forward.
//!
//! So a rename whose file is the only copy, or that something else is deleted
//! for, flushes what it moved by its new name and then the folders
//! ([`Renames`], [`rename_durable`]). Nothing is deleted, rotated, or let go
//! of until that flush says yes. The plain renames of [`crate::host_fs`]
//! (`rename_unflushed`, `replace_unflushed`) are for a name that a later
//! flush covers or that may be lost, and each caller says which.

use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::error::{Result, UprivError};
use crate::host_fs::{self, EntryKind, File};
use crate::paths::{open_nofollow, NofollowMode};
use crate::vault::new_files::{flush_files, flush_folders, ClosedTogether};
use crate::vault::wipe::BATCH_FILES;

/// How long the renames of one group wait, all together, for the programs
/// that hold their files.
const PATIENCE: Duration = Duration::from_secs(2);
const TRY_AGAIN_AFTER: Duration = Duration::from_millis(50);

/// How far a rename got when it failed.
#[derive(Debug)]
pub(crate) enum RenameError {
    /// Nothing moved.
    NotMoved(io::Error),
    /// The file or folder has its new name, which a power cut may still take
    /// back.
    Unflushed(UprivError),
}

impl RenameError {
    /// Something had the new name already, and nothing moved.
    pub(crate) fn is_name_taken(&self) -> bool {
        matches!(self, Self::NotMoved(error) if error.kind() == io::ErrorKind::AlreadyExists)
    }
}

impl From<RenameError> for UprivError {
    fn from(error: RenameError) -> Self {
        match error {
            RenameError::NotMoved(error) => refused(error),
            RenameError::Unflushed(error) => error,
        }
    }
}

/// The error of a rename that did not happen: another program holds the file
/// ([`UprivError::FileInUse`]), or what the system said.
pub(crate) fn refused(error: io::Error) -> UprivError {
    if is_in_use(&error) {
        UprivError::FileInUse
    } else {
        error.into()
    }
}

/// Windows refuses to rename a file, or a folder with one in it, while another
/// program holds it, also with `ERROR_ACCESS_DENIED`. No other system does.
fn is_in_use(error: &io::Error) -> bool {
    host_fs::is_held(error) || cfg!(windows) && error.raw_os_error() == Some(5)
}

/// Tries a rename again while another program holds its file. An antivirus or
/// a backup lets go of a new file within moments. The wait is [`PATIENCE`] in
/// all, however many renames ask for it: after it each one gets a single try.
#[derive(Default)]
pub(crate) struct Patience {
    until: Option<Instant>,
}

impl Patience {
    pub(crate) fn wait<T>(&mut self, mut step: impl FnMut() -> io::Result<T>) -> io::Result<T> {
        loop {
            match step() {
                Err(error) if is_in_use(&error) => {
                    let until = *self.until.get_or_insert_with(|| Instant::now() + PATIENCE);
                    if Instant::now() >= until {
                        return Err(error);
                    }
                    std::thread::sleep(TRY_AGAIN_AFTER);
                }
                done => return done,
            }
        }
    }
}

/// Renames made one after another, put on the drive together by
/// [`Renames::flush`]: each file and folder by its new name, then each folder
/// that names them once.
#[derive(Default)]
pub(crate) struct Renames {
    moved: HashSet<PathBuf>,
    folders: HashSet<PathBuf>,
    patience: Patience,
}

impl Renames {
    /// Rename `from` to `to`, never over what has that name: `AlreadyExists`
    /// then. An error moved nothing.
    pub(crate) fn rename(&mut self, from: &Path, to: &Path) -> io::Result<()> {
        self.patience.wait(|| host_fs::rename_through(from, to))?;
        self.note(from, to);
        Ok(())
    }

    /// Rename `from` to `to`, in place of the file there.
    pub(crate) fn replace(&mut self, from: &Path, to: &Path) -> io::Result<()> {
        self.patience.wait(|| host_fs::replace_through(from, to))?;
        self.note(from, to);
        Ok(())
    }

    /// `from` was renamed to `to` by the caller.
    pub(crate) fn note(&mut self, from: &Path, to: &Path) {
        self.moved.remove(from);
        self.moved.insert(to.to_path_buf());
        self.name_changed(from);
        self.name_changed(to);
    }

    /// `path` was made or removed: the folder that names it goes to the drive
    /// with the renames.
    pub(crate) fn name_changed(&mut self, path: &Path) {
        if let Some(folder) = path.parent().filter(|at| !self.folders.contains(*at)) {
            self.folders.insert(folder.to_path_buf());
        }
    }

    /// Any folder that leads from `base` to `path` may be new too.
    pub(crate) fn names_changed_below(&mut self, base: &Path, path: &Path) {
        for named in path.ancestors().take_while(|named| *named != base) {
            self.name_changed(named);
        }
    }

    /// Put every rename since the last flush on the drive. After an error any
    /// of them may not be there, and asking again would tell nothing: after a
    /// failed flush a second one can answer yes for what never got there.
    pub(crate) fn flush(&mut self) -> Result<()> {
        let moved: Vec<PathBuf> = self.moved.drain().collect();
        let folders = std::mem::take(&mut self.folders);
        for group in moved.chunks(BATCH_FILES) {
            let mut files = ClosedTogether(Vec::with_capacity(group.len()));
            for path in group {
                files
                    .0
                    .extend(open_moved(path, &mut self.patience).map_err(refused)?);
            }
            let files: Vec<&File> = files.0.iter().collect();
            if !files.is_empty() {
                flush_files(&files, &|| Ok(()))?;
            }
        }
        flush_folders(folders)
    }
}

/// Rename `from` to `to`, never over what has that name, and put it on the
/// drive.
pub(crate) fn rename_durable(from: &Path, to: &Path) -> std::result::Result<(), RenameError> {
    let mut one = Renames::default();
    one.rename(from, to).map_err(RenameError::NotMoved)?;
    one.flush().map_err(RenameError::Unflushed)
}

/// Put the file just renamed to `path` on the drive by its new name, where a
/// flush of its folder does not do that.
pub(crate) fn flush_moved_file(path: &Path, patience: &mut Patience) -> Result<()> {
    match open_moved(path, patience).map_err(refused)? {
        Some(file) => flush_files(&[&file], &|| Ok(())),
        None => Ok(()),
    }
}

/// What was just renamed to `path`, open for the flush it still needs: a file
/// on Windows and in a storage-access folder, and a file or folder on FAT or
/// exFAT. `None` where the flush of the folder that names it is enough, and
/// for a folder of Windows and a file marked read-only there, which opens for
/// no flush: their rename waits for the drive itself.
fn open_moved(path: &Path, patience: &mut Patience) -> io::Result<Option<File>> {
    let kind = host_fs::entry_kind(path)?;
    if cfg!(windows) || host_fs::is_bridge_path(path) {
        // Neither flushes a file open for reading only.
        return match kind {
            EntryKind::File if is_marked_read_only(path) => Ok(None),
            EntryKind::File => patience
                .wait(|| open_nofollow(path, NofollowMode::ReadWrite))
                .map(Some),
            _ => Ok(None),
        };
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Open for reading only: many desktops mount FAT so that closing a
        // file open for writing waits a tenth of a second.
        let file = match kind {
            EntryKind::File => open_nofollow(path, NofollowMode::Read)?,
            // A special file reads as a folder here, and a pipe would keep a
            // blocking open waiting for its other end.
            EntryKind::Dir => host_fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NONBLOCK)
                .open(path)?,
            _ => return Ok(None),
        };
        Ok(file
            .as_local()
            .is_some_and(crate::folder_probe::is_on_fat)
            .then_some(file))
    }
    #[cfg(not(target_os = "linux"))]
    Ok(None)
}

/// The mark a person gives a backup so nothing changes it.
fn is_marked_read_only(path: &Path) -> bool {
    cfg!(windows)
        && std::fs::symlink_metadata(host_fs::exact_path(path))
            .is_ok_and(|meta| meta.permissions().readonly())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use crate::host_fs::HostFsQuery;

    #[cfg(unix)]
    #[test]
    fn a_rename_flushes_the_folder_it_left_and_the_one_it_went_to() {
        let tmp = tempfile::tempdir().unwrap();
        let (left, went) = (tmp.path().join("a"), tmp.path().join("b"));
        for folder in [&left, &went] {
            host_fs::create_dir(folder).unwrap();
            host_fs::write(folder.join("file"), b"x").unwrap();
        }
        crate::paths::take_name_flushes();
        rename_durable(&left.join("file"), &went.join("moved")).unwrap();
        let mut flushed = crate::paths::take_name_flushes();
        flushed.sort();
        assert_eq!(flushed, [left.clone(), went.clone()]);

        // Many renames flush each folder once.
        let mut renames = Renames::default();
        for (from, to) in [("file", "first"), ("moved", "second")] {
            renames.rename(&went.join(from), &left.join(to)).unwrap();
        }
        renames.flush().unwrap();
        assert_eq!(crate::paths::take_name_flushes().len(), 2);

        crate::paths::fail_next_name_flush_of(&went);
        let moved = rename_durable(&left.join("first"), &went.join("third"));
        assert!(matches!(moved, Err(RenameError::Unflushed(_))));
        assert!(went.join("third").host_is_file());
    }

    /// The folder entry of a renamed file, and of a renamed folder, is whole
    /// there only once the file or folder itself is flushed.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_rename_on_fat_flushes_what_moved_by_its_new_name() {
        let tmp = tempfile::tempdir().unwrap();
        let at = |name: &str| tmp.path().join(name);
        host_fs::write(at("file"), b"x").unwrap();
        host_fs::create_dir(at("folder")).unwrap();
        for name in ["file", "folder"] {
            let (there, back) = (at(&format!("{name}-2")), at(&format!("{name}-3")));
            crate::paths::fail_file_flushes(1);
            rename_durable(&at(name), &there).unwrap();
            assert!(
                crate::paths::take_failed_file_flush(),
                "no other drive needs that flush"
            );
            crate::paths::fail_file_flushes(1);
            let moved = crate::folder_probe::as_on_fat(|| rename_durable(&there, &back));
            assert!(matches!(moved, Err(RenameError::Unflushed(_))), "{name}");
            crate::folder_probe::as_on_fat(|| rename_durable(&back, &there)).unwrap();
        }
    }

    #[test]
    fn a_taken_name_moves_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let (from, to) = (tmp.path().join("from"), tmp.path().join("to"));
        host_fs::write(&from, b"new").unwrap();
        host_fs::write(&to, b"there").unwrap();
        assert!(rename_durable(&from, &to).unwrap_err().is_name_taken());
        assert_eq!(host_fs::read(&from).unwrap(), b"new");
        assert_eq!(host_fs::read(&to).unwrap(), b"there");
        assert!(rename_durable(&tmp.path().join("gone"), &from).is_err());
    }

    /// Some network and phone folders offer neither an exclusive rename nor a
    /// hard link.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_folder_with_plain_renames_only_moves_files_and_folders_and_replaces_none() {
        let tmp = tempfile::tempdir().unwrap();
        let at = |name: &str| tmp.path().join(name);
        host_fs::write(at("file"), b"x").unwrap();
        host_fs::write(at("taken"), b"there").unwrap();
        host_fs::create_dir(at("folder")).unwrap();
        host_fs::with_plain_renames_only(|| {
            rename_durable(&at("file"), &at("file-2")).unwrap();
            rename_durable(&at("folder"), &at("folder-2")).unwrap();
            let taken = rename_durable(&at("file-2"), &at("taken")).unwrap_err();
            assert!(taken.is_name_taken());
        });
        assert_eq!(host_fs::read(at("file-2")).unwrap(), b"x");
        assert_eq!(host_fs::read(at("taken")).unwrap(), b"there");
        assert!(at("folder-2").host_is_dir());
        assert!(!at("file").host_exists() && !at("folder").host_exists());
    }

    /// A file open with no sharing, as an antivirus holds one it reads.
    #[cfg(windows)]
    fn hold(path: &Path) -> std::fs::File {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(path)
            .unwrap()
    }

    #[cfg(windows)]
    #[test]
    fn a_rename_waits_for_a_program_that_lets_the_file_go() {
        let tmp = tempfile::tempdir().unwrap();
        let (from, to) = (tmp.path().join("from"), tmp.path().join("to"));
        host_fs::write(&from, b"new").unwrap();
        host_fs::write(&to, b"old").unwrap();
        for held in [from.clone(), to.clone()] {
            host_fs::write(&from, b"new").unwrap();
            let held = hold(&held);
            let letting_go = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(300));
                drop(held);
            });
            let mut renames = Renames::default();
            renames.replace(&from, &to).unwrap();
            renames.flush().unwrap();
            letting_go.join().unwrap();
            assert_eq!(host_fs::read(&to).unwrap(), b"new");
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_file_held_for_longer_says_so_and_the_group_waits_once() {
        let tmp = tempfile::tempdir().unwrap();
        let at = |name: &str| tmp.path().join(name);
        let names = ["a", "b", "c"];
        let held: Vec<_> = names
            .iter()
            .map(|name| {
                host_fs::write(at(name), b"x").unwrap();
                hold(&at(name))
            })
            .collect();
        let began = Instant::now();
        let mut renames = Renames::default();
        for name in names {
            let error = renames.rename(&at(name), &at("free")).unwrap_err();
            assert!(matches!(refused(error), UprivError::FileInUse));
        }
        assert!(began.elapsed() < PATIENCE * 2);
        drop(held);
        rename_durable(&at("a"), &at("free")).unwrap();

        // A file marked read-only is renamed, and refuses to be replaced for
        // good, whoever holds it.
        let mut read_only = std::fs::metadata(at("free")).unwrap().permissions();
        read_only.set_readonly(true);
        std::fs::set_permissions(at("free"), read_only.clone()).unwrap();
        rename_durable(&at("free"), &at("kept")).unwrap();
        let error = Renames::default().replace(&at("b"), &at("kept"));
        assert!(!matches!(
            refused(error.unwrap_err()),
            UprivError::FileInUse
        ));
        #[allow(clippy::permissions_set_readonly_false)]
        read_only.set_readonly(false);
        std::fs::set_permissions(at("kept"), read_only).unwrap();
    }
}
