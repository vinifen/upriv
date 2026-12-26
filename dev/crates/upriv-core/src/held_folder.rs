//! A folder held open, so that work that finds its files by path can tell
//! whether the path still leads to it.
//!
//! A drive that loses contact and comes back is mounted again: the path is the
//! same, and what was written before and never flushed is gone. Another drive
//! can take the same path too. The handle keeps the folder's numbers (device
//! and file number, or volume serial and file index) from being given to
//! another folder, and on Linux keeps the old mount apart from the new one.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use crate::error::{Result, UprivError};

/// What the path of a [`HeldFolder`] leads to.
#[derive(Debug)]
pub(crate) enum Standing {
    /// The folder held open.
    Same,
    /// A folder with the same numbers, while the one held open does not
    /// answer, or did not for a while: its drive went away and came back.
    Back,
    /// Another folder: another drive, a copy, or the same drive mounted again.
    Other,
    /// Nothing.
    Gone,
    /// The system could not say.
    Unknown(io::Error),
}

/// A folder held open. A storage-access folder has no handle to hold: its
/// address says only where it is, so it counts as the same one until its
/// drive is seen away ([`Self::note_error`]).
#[derive(Debug)]
pub(crate) struct HeldFolder {
    path: PathBuf,
    /// `None` for a storage-access folder.
    folder: Option<std::fs::File>,
    identity: Vec<u8>,
    away: AtomicBool,
}

impl HeldFolder {
    pub(crate) fn open(path: &Path) -> io::Result<Self> {
        let folder = if crate::host_fs::is_bridge_path(path) {
            None
        } else {
            Some(open_folder(path)?)
        };
        let identity = match &folder {
            Some(folder) => crate::host_fs::opened_identity(folder)?,
            None => crate::host_fs::directory_identity(path)?,
        };
        Ok(Self {
            path: path.to_path_buf(),
            folder,
            identity,
            away: AtomicBool::new(false),
        })
    }

    /// The path has numbers that tell this folder from any other.
    pub(crate) fn has_handle(&self) -> bool {
        self.folder.is_some()
    }

    /// Work in the folder failed with `error`. One that says the drive did not
    /// answer is kept in mind, since a storage-access folder shows nothing
    /// else once the drive is back: it reads as [`Standing::Back`] then.
    pub(crate) fn note_error(&self, error: &io::Error) {
        if crate::host_fs::is_unreachable(error) {
            self.note_away();
        }
    }

    fn note_away(&self) {
        self.away.store(true, Ordering::Relaxed);
    }

    pub(crate) fn standing(&self) -> Standing {
        let away = self.away.load(Ordering::Relaxed);
        if self.folder.is_none() && !away {
            return Standing::Same;
        }
        let at_path = match crate::host_fs::directory_identity(&self.path) {
            Ok(identity) => identity,
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
            {
                return Standing::Gone
            }
            Err(error) => return Standing::Unknown(error),
        };
        if at_path != self.identity {
            return Standing::Other;
        }
        let answers = self
            .folder
            .as_ref()
            .is_none_or(|folder| crate::host_fs::opened_identity(folder).is_ok());
        if away || !answers {
            Standing::Back
        } else {
            Standing::Same
        }
    }

    /// The path still leads to the folder, and its drive never went away:
    /// what is written there lands in it. Fails with
    /// [`UprivError::VaultDriveLost`] when it does not, and with the system's
    /// error when nothing can tell.
    pub(crate) fn ensure_same(&self) -> Result<()> {
        match self.standing() {
            Standing::Same => Ok(()),
            Standing::Unknown(error) => Err(error.into()),
            Standing::Back | Standing::Other | Standing::Gone => Err(UprivError::VaultDriveLost),
        }
    }

    /// Remove the folder with everything in it. False when it stays: its path
    /// leads to another folder or to none, its drive was away meanwhile, or
    /// the removal failed.
    pub(crate) fn remove(self) -> bool {
        if self.ensure_same().is_err() {
            return false;
        }
        let Self { path, folder, .. } = self;
        // Windows keeps the name of a folder on some drives while it is open.
        drop(folder);
        crate::host_fs::remove_dir_all(path).is_ok()
    }
}

#[cfg(unix)]
fn open_folder(path: &Path) -> io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY)
        .open(path)
}

#[cfg(windows)]
fn open_folder(path: &Path) -> io::Result<std::fs::File> {
    crate::host_fs::windows_open_attributes(&std::fs::canonicalize(path)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_that_still_leads_to_the_folder_reads_as_the_same() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("store");
        std::fs::create_dir(&folder).unwrap();
        let held = HeldFolder::open(&folder).unwrap();
        std::fs::write(folder.join("new"), b"a file changes nothing").unwrap();
        assert!(held.has_handle());
        assert!(matches!(held.standing(), Standing::Same));
    }

    #[test]
    #[cfg(unix)]
    fn another_folder_at_the_path_reads_as_another_and_none_as_gone() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("store");
        std::fs::create_dir(&folder).unwrap();
        let held = HeldFolder::open(&folder).unwrap();

        std::fs::rename(&folder, tmp.path().join("aside")).unwrap();
        assert!(matches!(held.standing(), Standing::Gone));
        std::fs::write(&folder, b"a file is no folder").unwrap();
        assert!(matches!(held.standing(), Standing::Gone | Standing::Other));
        std::fs::remove_file(&folder).unwrap();
        std::fs::create_dir(&folder).unwrap();
        assert!(matches!(held.standing(), Standing::Other));

        std::fs::remove_dir(&folder).unwrap();
        std::fs::rename(tmp.path().join("aside"), &folder).unwrap();
        assert!(matches!(held.standing(), Standing::Same));
    }

    #[test]
    fn a_folder_is_removed_only_while_its_path_leads_to_it() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("new");
        let make = || {
            std::fs::create_dir(&folder).unwrap();
            std::fs::write(folder.join("file"), b"inside").unwrap();
        };
        make();
        assert!(HeldFolder::open(&folder).unwrap().remove());
        assert!(!folder.exists());

        make();
        let away = HeldFolder::open(&folder).unwrap();
        away.note_away();
        assert!(!away.remove(), "its drive went away and came back");
        assert!(folder.join("file").exists());
    }

    #[test]
    #[cfg(unix)]
    fn a_folder_that_took_the_place_of_the_held_one_is_never_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("new");
        std::fs::create_dir(&folder).unwrap();
        let held = HeldFolder::open(&folder).unwrap();
        std::fs::rename(&folder, tmp.path().join("aside")).unwrap();
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("theirs"), b"another vault").unwrap();
        assert!(matches!(
            held.ensure_same(),
            Err(UprivError::VaultDriveLost)
        ));
        assert!(!held.remove());
        assert_eq!(
            std::fs::read(folder.join("theirs")).unwrap(),
            b"another vault"
        );
    }

    #[test]
    fn a_folder_whose_drive_was_seen_away_reads_as_back_once_it_answers() {
        let tmp = tempfile::tempdir().unwrap();
        let held = HeldFolder::open(tmp.path()).unwrap();
        held.note_away();
        assert!(matches!(held.standing(), Standing::Back));
    }
}
