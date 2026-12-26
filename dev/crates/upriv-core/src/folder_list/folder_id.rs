//! The ID file of a folder Upriv makes in a row: a random number, with no
//! name in it, that tells the folder from any other. It says that a
//! plain-text record's folder is the same folder on the same drive, and it
//! finds a folder again when its drive has another letter or mount point
//! ([`super::moved`]). A folder is used with any ID or none: the ID only
//! helps.

use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};

use crate::error::{Result, UprivError};
use crate::folder_probe::{within_limit, CheckKind, FOLDER_STATUS_CHECK_LIMIT};
use crate::host_fs::HostFsQuery;

/// Hex characters of a folder ID: 16 random bytes.
const FOLDER_ID_LEN: usize = 32;

/// The ID file of one kind of folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum IdFile {
    /// In each `upriv-unlocked`.
    Unlocked,
    /// In the folder a row's backups go to: `upriv-backups`, or a vault's own
    /// `upriv-<folder id>-backups`.
    Backups,
    /// In the `.upriv` of a data folder a row opened.
    DataFolder,
}

impl IdFile {
    pub const fn name(self) -> &'static str {
        match self {
            Self::Unlocked => ".upriv-unlocked-id",
            Self::Backups => ".upriv-backups-id",
            Self::DataFolder => ".upriv-data-folder-id",
        }
    }
}

pub fn is_folder_id(id: &str) -> bool {
    id.len() == FOLDER_ID_LEN
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn new_id() -> String {
    format!("{:032x}", rand::random::<u128>())
}

/// The ID in `folder`: `Ok(None)` when the folder answers and holds none. An
/// ID file Upriv did not write is an error, so it never proves anything.
pub fn folder_id(folder: &Path, file: IdFile) -> Result<Option<String>> {
    let mut opened = match crate::host_fs::File::open(folder.join(file.name())) {
        Ok(opened) => opened,
        Err(error) if error.kind() == ErrorKind::NotFound && folder.host_is_dir() => {
            return Ok(None)
        }
        Err(error) => return Err(error.into()),
    };
    let mut text = String::new();
    Read::by_ref(&mut opened)
        .take(FOLDER_ID_LEN as u64 + 2)
        .read_to_string(&mut text)?;
    let id = text.trim();
    if !is_folder_id(id) {
        return Err(
            std::io::Error::new(ErrorKind::InvalidData, "folder ID file is not Upriv's").into(),
        );
    }
    Ok(Some(id.to_string()))
}

/// The ID of `folder`, made when it has none. An ID already there is never
/// rewritten. A file that holds no ID (a crash between its creation and its
/// write, an edit) is replaced: no record can name it, so a new ID breaks no
/// proof.
pub fn ensure_folder_id(folder: &Path, file: IdFile) -> Result<String> {
    id_or(folder, file, new_id)
}

/// The ID of `folder`, or the one `make` gives, written there.
fn id_or(folder: &Path, file: IdFile, make: impl FnOnce() -> String) -> Result<String> {
    match folder_id(folder, file) {
        Ok(Some(id)) => return Ok(id),
        Ok(None) => {}
        Err(UprivError::Io(error)) if error.kind() == ErrorKind::InvalidData => {
            crate::host_fs::remove_file(folder.join(file.name()))?;
        }
        Err(error) => return Err(error),
    }
    let id = make();
    match write_new(&folder.join(file.name()), id.as_bytes()) {
        Ok(()) => Ok(id),
        // Another writer made it first: that ID stands.
        Err(error) if error.kind() == ErrorKind::AlreadyExists => folder_id(folder, file)?
            .ok_or_else(|| std::io::Error::from(ErrorKind::InvalidData).into()),
        Err(error) => Err(error.into()),
    }
}

/// A new ID for `folder`, a copy that still carries the ID of the folder it
/// was copied from.
fn renew_folder_id(folder: &Path, file: IdFile) -> Result<String> {
    match crate::host_fs::remove_file(folder.join(file.name())) {
        Err(error) if error.kind() != ErrorKind::NotFound => return Err(error.into()),
        _ => {}
    }
    ensure_folder_id(folder, file)
}

/// The ID of `folder`, whose row kept `kept`: the one it has, or, when its
/// file is gone or holds none, `kept` written again, or one made now.
/// `others` are the folders of the list's other rows, each with the ID its
/// row kept. When one of them still answers with this folder's ID, one of the
/// two is a copy of the other, and this one takes an ID of its own.
///
/// `None` when the ID could not be read or written: it only helps to find the
/// folder later, so nothing waits for it.
pub(crate) fn claim_folder_id(
    folder: &Path,
    file: IdFile,
    kept: Option<&str>,
    others: &[(PathBuf, String)],
) -> Option<String> {
    let id = id_or(folder, file, || kept.map_or_else(new_id, str::to_string)).ok()?;
    let copied = kept != Some(id.as_str())
        && others
            .iter()
            .filter(|(_, other)| *other == id)
            .any(|(other, _)| holds_same_id(other, folder, file, &id));
    if copied {
        return renew_folder_id(folder, file).ok();
    }
    Some(id)
}

/// Whether `other` answers, is not `folder` itself, and has the ID `id`.
fn holds_same_id(other: &Path, folder: &Path, file: IdFile, id: &str) -> bool {
    let (at, folder, id) = (other.to_path_buf(), folder.to_path_buf(), id.to_string());
    let kind = CheckKind::of("folder_copy", format!("{folder:?} {id}"));
    within_limit(other, kind, FOLDER_STATUS_CHECK_LIMIT, move || {
        folder_id(&at, file).ok().flatten() == Some(id)
            && crate::host_fs::folder_identity(&at).ok()
                != crate::host_fs::folder_identity(&folder).ok()
    })
    .unwrap_or(false)
}

/// Whether `folder` reads and holds nothing but its ID file, if that.
pub(crate) fn holds_only_id(folder: &Path, file: IdFile) -> bool {
    crate::host_fs::read_dir(folder).is_ok_and(|mut entries| {
        entries.all(|entry| entry.is_ok_and(|entry| entry.file_name() == file.name()))
    })
}

/// Remove `folder` when it holds nothing but its ID file. True when it is
/// gone afterwards. When something came in meanwhile and the folder stays,
/// its ID goes back, so what names it still finds it.
pub fn remove_if_only_id(folder: &Path, file: IdFile) -> bool {
    if !holds_only_id(folder, file) {
        return !folder.host_exists();
    }
    let id = folder_id(folder, file).ok().flatten();
    let _ = crate::host_fs::remove_file(folder.join(file.name()));
    if crate::host_fs::remove_dir(folder).is_ok() {
        return true;
    }
    if let Some(id) = id {
        let _ = write_new(&folder.join(file.name()), id.as_bytes());
    }
    false
}

fn write_new(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = crate::host_fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    file.write_all(bytes)?;
    match file.sync_all() {
        Err(error) if !crate::folder_probe::flush_is_unsupported(&error) => Err(error),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FILE: IdFile = IdFile::Unlocked;

    #[test]
    fn a_folder_gets_one_id_that_is_never_rewritten() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(folder_id(tmp.path(), FILE).unwrap(), None);
        let id = ensure_folder_id(tmp.path(), FILE).unwrap();
        assert!(is_folder_id(&id));
        assert_eq!(ensure_folder_id(tmp.path(), FILE).unwrap(), id);
        assert_eq!(folder_id(tmp.path(), FILE).unwrap(), Some(id.clone()));
        assert_eq!(folder_id(tmp.path(), IdFile::Backups).unwrap(), None);

        let renewed = renew_folder_id(tmp.path(), FILE).unwrap();
        assert_ne!(renewed, id);
        assert_eq!(folder_id(tmp.path(), FILE).unwrap(), Some(renewed));
    }

    #[test]
    fn a_file_that_holds_no_id_proves_nothing_and_is_replaced() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join(FILE.name());
        for broken in [&b""[..], b"not an id", b"0123456789ABCDEF0123456789ABCDEF"] {
            std::fs::write(&path, broken).unwrap();
            assert!(folder_id(tmp.path(), FILE).is_err());
            let id = ensure_folder_id(tmp.path(), FILE).unwrap();
            assert_eq!(folder_id(tmp.path(), FILE).unwrap(), Some(id));
        }
        assert!(folder_id(&tmp.path().join("gone"), FILE).is_err());
        assert!(ensure_folder_id(&tmp.path().join("gone"), FILE).is_err());
    }

    #[test]
    fn a_folder_whose_id_file_is_lost_gets_back_the_id_its_row_kept() {
        let tmp = tempfile::tempdir().unwrap();
        let claim = |kept: Option<&str>| claim_folder_id(tmp.path(), FILE, kept, &[]).unwrap();
        let id = claim(None);
        let path = tmp.path().join(FILE.name());
        std::fs::remove_file(&path).unwrap();
        assert_eq!(claim(Some(&id)), id);
        std::fs::write(&path, b"broken").unwrap();
        assert_eq!(claim(Some(&id)), id);
        // An ID that is there stands: this is another folder.
        let other = "0".repeat(32);
        std::fs::write(&path, &other).unwrap();
        assert_eq!(claim(Some(&id)), other);
    }

    #[test]
    fn a_copy_of_another_rows_folder_gets_an_id_of_its_own() {
        let tmp = tempfile::tempdir().unwrap();
        let (one, two) = (tmp.path().join("one"), tmp.path().join("two"));
        for folder in [&one, &two] {
            std::fs::create_dir(folder).unwrap();
        }
        let id = claim_folder_id(&one, FILE, None, &[]).unwrap();
        std::fs::copy(one.join(FILE.name()), two.join(FILE.name())).unwrap();
        let others = [(one.clone(), id.clone())];
        // A row that kept this ID is where the folder was: the copy is the
        // other one.
        assert_eq!(
            claim_folder_id(&two, FILE, Some(&id), &others),
            Some(id.clone())
        );
        let renewed = claim_folder_id(&two, FILE, None, &others).unwrap();
        assert_ne!(renewed, id);
        assert_eq!(folder_id(&one, FILE).unwrap(), Some(id));
        assert_eq!(folder_id(&two, FILE).unwrap(), Some(renewed));
    }

    #[test]
    fn a_folder_goes_only_when_it_holds_nothing_but_its_id() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("folder");
        std::fs::create_dir(&folder).unwrap();
        ensure_folder_id(&folder, FILE).unwrap();
        std::fs::create_dir(folder.join("Notes")).unwrap();
        assert!(!remove_if_only_id(&folder, FILE));
        assert!(folder.join(FILE.name()).exists());
        std::fs::remove_dir(folder.join("Notes")).unwrap();
        assert!(remove_if_only_id(&folder, FILE));
        assert!(!folder.exists());
        assert!(remove_if_only_id(&folder, FILE), "already gone");
        assert!(tmp.path().exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_cannot_go_keeps_its_id() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("row");
        let folder = base.join("folder");
        std::fs::create_dir_all(&folder).unwrap();
        let id = ensure_folder_id(&folder, FILE).unwrap();
        // The row folder takes no change: the folder's own entry stays.
        std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o555)).unwrap();
        let removed = remove_if_only_id(&folder, FILE);
        std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o755)).unwrap();
        if removed {
            // Permissions do not bind this user (root): nothing to show here.
            return;
        }
        assert_eq!(folder_id(&folder, FILE).unwrap(), Some(id));
    }
}
