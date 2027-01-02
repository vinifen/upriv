//! `.upriv-folder.toml`, the file Upriv keeps in each folder it makes: a data
//! folder's `.upriv`, an `upriv-backups`, and an `upriv-unlocked`. It has the
//! same name in the three, and holds the folder's ID and name.
//!
//! The **ID** is a random number that tells the folder from any other. It
//! finds a folder again when its drive has another letter or mount point
//! ([`super::moved`]), and says that a plain-text record's folder is the same
//! folder on the same drive. It never refuses a folder: one is used with any
//! ID or none.
//!
//! The **name** is the label of the folder in every list that leads to it.
//! The folder decides it, and each list keeps a copy to show while the drive
//! is away. It never tells one folder from another.

use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};

use super::model::{row_name, Row};
use super::path_rules::ListKind;
use crate::error::{Result, UprivError};
use crate::folder_probe::{within_limit, CheckKind, FOLDER_STATUS_CHECK_LIMIT};
use crate::host_fs::HostFsQuery;
use crate::paths::{is_temp_file_name, open_nofollow, write_if_unchanged, NofollowMode};
use crate::settings::tolerant::{proof_table, FileKind, FORMAT_VERSION_KEY};

pub const FOLDER_FILE_NAME: &str = ".upriv-folder.toml";
const FORMAT_VERSION: u32 = 1;
/// Longest file read: an ID and a name take a few hundred bytes.
const FOLDER_FILE_MAX_BYTES: u64 = 4096;
/// Hex characters of a folder ID: 16 random bytes.
const FOLDER_ID_LEN: usize = 32;

/// What the file of a folder says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FolderFile {
    pub id: String,
    /// As [`row_name`] leaves it; empty for a folder with no name.
    pub name: String,
}

impl FolderFile {
    fn text(&self, kind: ListKind) -> String {
        let folder = match kind {
            ListKind::DataFolder => "data folder",
            ListKind::UnlockedFolder => "unlocked folder",
            ListKind::BackupFolder => "backups folder",
        };
        let [id, name] = [&self.id, &self.name].map(|text| toml::Value::String(text.clone()));
        format!(
            "# Written by Upriv. The ID and name of this {folder}.\n\
             {FORMAT_VERSION_KEY} = {FORMAT_VERSION}\nid = {id}\nname = {name}\n"
        )
    }
}

/// What a row keeps of its folder. A row with no ID has not used it yet.
#[derive(Debug, Clone, Copy, Default)]
pub struct Kept<'a> {
    pub id: Option<&'a str>,
    pub name: &'a str,
}

impl<'a> Kept<'a> {
    pub fn of(row: &'a Row) -> Self {
        Self {
            id: row.id.as_deref(),
            name: &row.name,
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

/// The bytes of the file of `folder`: `Ok(None)` when the folder answers and
/// has none. A link, a special file, or one longer than Upriv writes is an
/// error, and stays as it is.
fn read_bytes(folder: &Path) -> Result<Option<Vec<u8>>> {
    let opened = match open_nofollow(&folder.join(FOLDER_FILE_NAME), NofollowMode::Read) {
        Ok(opened) => opened,
        Err(error) if error.kind() == ErrorKind::NotFound && folder.host_is_dir() => {
            return Ok(None)
        }
        Err(error) => return Err(error.into()),
    };
    let mut bytes = Vec::new();
    opened
        .take(FOLDER_FILE_MAX_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > FOLDER_FILE_MAX_BYTES {
        return Err(std::io::Error::new(ErrorKind::InvalidData, "not Upriv's folder file").into());
    }
    Ok(Some(bytes))
}

/// `None` when `bytes` hold no ID Upriv writes: they say nothing.
fn parse(bytes: &[u8]) -> Result<Option<FolderFile>> {
    let Some(table) = proof_table(bytes, FileKind::UprivFolder, FORMAT_VERSION)? else {
        return Ok(None);
    };
    let text = |key: &str| table.get(key).and_then(toml::Value::as_str);
    Ok(text("id")
        .filter(|id| is_folder_id(id))
        .map(|id| FolderFile {
            id: id.to_string(),
            name: row_name(text("name").unwrap_or_default()),
        }))
}

/// What the file of `folder` says: `Ok(None)` when the folder answers and has
/// no file, or one that holds no ID. One a newer Upriv wrote is
/// [`UprivError::FileTooNew`].
pub fn read(folder: &Path) -> Result<Option<FolderFile>> {
    read_bytes(folder)?.map_or(Ok(None), |bytes| parse(&bytes))
}

/// The ID of `folder`, as [`read`] finds it.
pub fn folder_id(folder: &Path) -> Result<Option<String>> {
    Ok(read(folder)?.map(|file| file.id))
}

/// The file of `folder`, one of `kind`, for a row that kept `kept`.
///
/// What the file says stands, an erased name too. Only a folder with no name
/// that the row uses for the first time takes the row's. A folder with no
/// file, or one that holds no ID, gets it from what the row kept. An
/// `upriv-unlocked` takes a new ID then: a kept one, written into a folder
/// made on another drive, would say there that a plain-text folder is gone.
pub fn ensure(folder: &Path, kind: ListKind, kept: Kept<'_>) -> Result<FolderFile> {
    let bytes = read_bytes(folder)?;
    let said = bytes.as_deref().map_or(Ok(None), parse)?;
    let file = match said {
        Some(said) if !said.name.is_empty() || kept.id.is_some() || kept.name.is_empty() => {
            return Ok(said);
        }
        Some(said) => FolderFile {
            name: row_name(kept.name),
            ..said
        },
        None => FolderFile {
            id: kept
                .id
                .filter(|_| kind != ListKind::UnlockedFolder)
                .map_or_else(new_id, str::to_string),
            name: row_name(kept.name),
        },
    };
    match write(folder, kind, bytes.as_deref(), &file) {
        Ok(()) => Ok(file),
        // Another writer came first, or the name did not go in: the ID there
        // stands.
        Err(error) => read(folder).ok().flatten().ok_or(error),
    }
}

/// Write `file` in the place of `original`, the bytes read there, or as a new
/// file when there were none.
fn write(folder: &Path, kind: ListKind, original: Option<&[u8]>, file: &FolderFile) -> Result<()> {
    write_if_unchanged(&folder.join(FOLDER_FILE_NAME), original, &file.text(kind))
}

/// Write what `edit` changes in the file of `folder`. `Ok(None)` when the
/// folder has no file with an ID to change.
fn change(
    folder: &Path,
    kind: ListKind,
    edit: impl FnOnce(&mut FolderFile),
) -> Result<Option<FolderFile>> {
    let Some(bytes) = read_bytes(folder)? else {
        return Ok(None);
    };
    let Some(said) = parse(&bytes)? else {
        return Ok(None);
    };
    let mut file = said.clone();
    edit(&mut file);
    if file != said {
        write(folder, kind, Some(&bytes), &file)?;
    }
    Ok(Some(file))
}

/// Name `folder`, whose ID stays. One with no file yet takes the name from
/// the row, at its first use.
pub(crate) fn set_name(folder: &Path, kind: ListKind, name: &str) -> Result<()> {
    change(folder, kind, |file| file.name = row_name(name)).map(drop)
}

/// Another choice's folder, with the ID it is known to have.
pub(crate) type OtherFolder = (PathBuf, Option<String>);

/// [`ensure`] for a folder about to be used. `others` are the folders of the
/// list's other choices. When one of them still answers with this folder's
/// ID, and this row kept another or none, this folder is a copy of it and
/// takes an ID of its own.
///
/// `None` when the file could not be read or written: it only helps to find
/// and name the folder later, so nothing waits for it.
pub(crate) fn claim(
    folder: &Path,
    kind: ListKind,
    kept: Kept<'_>,
    others: &[OtherFolder],
) -> Option<FolderFile> {
    let file = ensure(folder, kind, kept).ok()?;
    let copied = kept.id != Some(file.id.as_str())
        && others
            .iter()
            .filter(|(_, known)| known.as_ref().is_none_or(|known| *known == file.id))
            .any(|(other, _)| holds_same_id(other, folder, &file.id));
    if copied {
        return change(folder, kind, |file| file.id = new_id())
            .ok()
            .flatten();
    }
    Some(file)
}

/// Whether `other` answers, is not `folder` itself, and has the ID `id`.
fn holds_same_id(other: &Path, folder: &Path, id: &str) -> bool {
    let (at, folder, id) = (other.to_path_buf(), folder.to_path_buf(), id.to_string());
    let kind = CheckKind::of("folder_copy", format!("{folder:?} {id}"));
    within_limit(other, kind, FOLDER_STATUS_CHECK_LIMIT, move || {
        folder_id(&at).ok().flatten() == Some(id)
            && crate::host_fs::folder_identity(&at).ok()
                != crate::host_fs::folder_identity(&folder).ok()
    })
    .unwrap_or(false)
}

/// The names in `folder` when it reads and holds nothing but its file, if
/// that, and what a write of it left half done.
fn only_own_files(folder: &Path) -> Option<Vec<String>> {
    let mut own = Vec::new();
    for entry in crate::host_fs::read_dir(folder).ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name().into_string().ok()?;
        let left = name.starts_with(FOLDER_FILE_NAME) && is_temp_file_name(&name);
        if !(left || name == FOLDER_FILE_NAME) || !entry.file_type().ok()?.host_is_file() {
            return None;
        }
        own.push(name);
    }
    Some(own)
}

pub(crate) fn holds_only_file(folder: &Path) -> bool {
    only_own_files(folder).is_some()
}

/// What [`remove_if_only_file`] does with a file a newer Upriv wrote.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NewerFile {
    Keep,
    /// The person asked to delete the data folder that holds it.
    Remove,
}

/// Remove `folder` when it holds nothing but its file. True when it is gone
/// afterwards. When something came in meanwhile and the folder stays, its
/// file goes back, so what names it still finds it.
pub fn remove_if_only_file(folder: &Path, newer: NewerFile) -> bool {
    let Some(own) = only_own_files(folder) else {
        return !folder.host_exists();
    };
    let Ok(bytes) = read_bytes(folder) else {
        return false;
    };
    let too_new = || {
        let read = bytes.as_deref().map(parse);
        matches!(read, Some(Err(UprivError::FileTooNew { .. })))
    };
    if newer == NewerFile::Keep && too_new() {
        return false;
    }
    for name in own {
        let _ = crate::host_fs::remove_file(folder.join(name));
    }
    if crate::host_fs::remove_dir(folder).is_ok() {
        return true;
    }
    if let Some(bytes) = bytes {
        let text = String::from_utf8_lossy(&bytes);
        let _ = write_if_unchanged(&folder.join(FOLDER_FILE_NAME), None, &text);
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    const KIND: ListKind = ListKind::BackupFolder;

    fn kept<'a>(id: Option<&'a str>, name: &'a str) -> Kept<'a> {
        Kept { id, name }
    }

    fn put(folder: &Path, text: impl AsRef<[u8]>) {
        std::fs::write(folder.join(FOLDER_FILE_NAME), text).unwrap();
    }

    fn text_in(folder: &Path) -> String {
        std::fs::read_to_string(folder.join(FOLDER_FILE_NAME)).unwrap()
    }

    #[test]
    fn each_kind_of_folder_gets_the_same_file_with_its_own_comment() {
        for (kind, folder) in [
            (ListKind::DataFolder, "data folder"),
            (ListKind::UnlockedFolder, "unlocked folder"),
            (ListKind::BackupFolder, "backups folder"),
        ] {
            let tmp = tempfile::tempdir().unwrap();
            assert_eq!(read(tmp.path()).unwrap(), None);
            let file = ensure(tmp.path(), kind, kept(None, " HD \"preto\" ")).unwrap();
            assert!(is_folder_id(&file.id));
            assert_eq!(file.name, "HD \"preto\"");
            let text = text_in(tmp.path());
            let title = format!("# Written by Upriv. The ID and name of this {folder}.\n");
            assert!(text.starts_with(&title), "{text}");
            assert!(text.contains("\nformat_version = 1\nid = \""), "{text}");
            assert_eq!(read(tmp.path()).unwrap(), Some(file.clone()));
            // Used again, whatever the row kept: the folder decides.
            for row in [kept(None, "Other"), kept(Some(&file.id), "Old")] {
                assert_eq!(ensure(tmp.path(), kind, row).unwrap(), file);
            }
            assert_eq!(text_in(tmp.path()), text);
        }
    }

    #[test]
    fn a_name_is_a_label_and_never_costs_the_id() {
        let tmp = tempfile::tempdir().unwrap();
        let id = "0".repeat(32);
        let long = "n".repeat(100);
        for (written, read_as) in [
            (format!("name = \"  {long}\""), long[..80].to_string()),
            ("name = \"a\\u0007b\"".into(), "ab".into()),
            ("name = 7".into(), String::new()),
            ("name = \"open".into(), String::new()),
            (String::new(), String::new()),
        ] {
            put(tmp.path(), format!("id = \"{id}\"\n{written}\n"));
            let file = read(tmp.path()).unwrap().expect(&written);
            assert_eq!((file.id, file.name), (id.clone(), read_as), "{written}");
        }
    }

    #[test]
    fn a_file_with_no_id_says_nothing_and_is_written_again_from_the_row() {
        let tmp = tempfile::tempdir().unwrap();
        let id = "0123456789abcdef0123456789abcdef";
        let broken = [
            String::new(),
            "not a file of Upriv's".into(),
            "id = \"0123456789ABCDEF0123456789ABCDEF\"\nname = \"HD\"\n".into(),
            "id = 7\nname = \"HD\"\n".into(),
            format!("format_version = 0\nid = \"{}\"\n", "0".repeat(32)),
            format!("format_version = \"1\"\nid = \"{}\"\n", "0".repeat(32)),
        ];
        for text in broken {
            put(tmp.path(), &text);
            assert_eq!(read(tmp.path()).unwrap(), None, "{text}");
            set_name(tmp.path(), KIND, "New").unwrap();
            assert_eq!(text_in(tmp.path()), text);
            let file = ensure(tmp.path(), KIND, kept(Some(id), "Kept")).unwrap();
            assert_eq!((file.id.as_str(), file.name.as_str()), (id, "Kept"));
            assert_eq!(read(tmp.path()).unwrap(), Some(file));
        }
        std::fs::remove_file(tmp.path().join(FOLDER_FILE_NAME)).unwrap();
        let file = ensure(tmp.path(), KIND, kept(Some(id), "Kept")).unwrap();
        assert_eq!((file.id.as_str(), file.name.as_str()), (id, "Kept"));

        let gone = tmp.path().join("gone");
        assert!(read(&gone).is_err());
        assert!(ensure(&gone, KIND, Kept::default()).is_err());
    }

    #[test]
    fn an_unlocked_folder_never_gets_a_kept_id_back() {
        let tmp = tempfile::tempdir().unwrap();
        let id = "0".repeat(32);
        let row = kept(Some(&id), "HD");
        let file = ensure(tmp.path(), ListKind::UnlockedFolder, row).unwrap();
        assert_ne!(file.id, id);
        assert_eq!(file.name, "HD");
    }

    #[test]
    fn a_folder_with_no_name_takes_the_one_of_the_row_that_uses_it_first() {
        let tmp = tempfile::tempdir().unwrap();
        let unnamed = ensure(tmp.path(), KIND, Kept::default()).unwrap();
        assert_eq!(unnamed.name, "");
        let named = ensure(tmp.path(), KIND, kept(None, "HD")).unwrap();
        assert_eq!((&named.id, named.name.as_str()), (&unnamed.id, "HD"));

        // Erased on one device: the copy another list kept never comes back.
        set_name(tmp.path(), KIND, "").unwrap();
        let used = ensure(tmp.path(), KIND, kept(Some(&named.id), "HD")).unwrap();
        assert_eq!(used.name, "");
        assert_eq!(read(tmp.path()).unwrap(), Some(used));
    }

    #[test]
    fn a_new_name_keeps_the_id_and_waits_for_a_file() {
        let tmp = tempfile::tempdir().unwrap();
        set_name(tmp.path(), KIND, "HD").unwrap();
        assert_eq!(read(tmp.path()).unwrap(), None);
        let file = ensure(tmp.path(), KIND, Kept::default()).unwrap();
        set_name(tmp.path(), KIND, "  Black drive ").unwrap();
        let renamed = read(tmp.path()).unwrap().unwrap();
        assert_eq!(
            (renamed.id, renamed.name.as_str()),
            (file.id, "Black drive")
        );
        assert!(set_name(&tmp.path().join("gone"), KIND, "HD").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_phones_picked_folder_holds_the_file_too() {
        let tree = crate::host_fs::test_bridge::TreeMounted::new(
            "content://com.android.externalstorage.documents/tree/primary%3AFolderFile",
        );
        let folder = tree.root.join("upriv-backups");
        crate::host_fs::create_dir(&folder).unwrap();
        let file = claim(&folder, KIND, kept(None, "SD card"), &[]).unwrap();
        assert_eq!(file.name, "SD card");
        set_name(&folder, KIND, "Card").unwrap();
        let there = tree.dir.path().join("upriv-backups");
        let expected = FolderFile {
            name: "Card".into(),
            ..file
        };
        assert_eq!(read(&there).unwrap(), Some(expected));
        assert_eq!(std::fs::read_dir(&there).unwrap().count(), 1);
    }

    #[test]
    fn a_file_a_newer_upriv_wrote_stays_byte_for_byte() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("folder");
        std::fs::create_dir(&folder).unwrap();
        let text = format!("format_version = 2\nid = \"{}\"\n", "0".repeat(32));
        put(&folder, &text);
        assert!(matches!(
            read(&folder),
            Err(UprivError::FileTooNew {
                file: FileKind::UprivFolder,
                format_version: 2,
            })
        ));
        assert!(ensure(&folder, KIND, kept(None, "HD")).is_err());
        assert!(set_name(&folder, KIND, "HD").is_err());
        assert_eq!(claim(&folder, KIND, kept(None, "HD"), &[]), None);
        assert!(!remove_if_only_file(&folder, NewerFile::Keep));
        assert_eq!(text_in(&folder), text);
        assert!(remove_if_only_file(&folder, NewerFile::Remove));
        assert!(!folder.exists());
    }

    #[test]
    fn a_file_upriv_did_not_write_is_neither_read_nor_replaced() {
        let tmp = tempfile::tempdir().unwrap();
        let large = format!("id = \"{}\"\n{}", "0".repeat(32), "#".repeat(5000));
        put(tmp.path(), &large);
        assert!(read(tmp.path()).is_err());
        assert!(ensure(tmp.path(), KIND, Kept::default()).is_err());
        assert_eq!(text_in(tmp.path()), large);
        assert!(!remove_if_only_file(tmp.path(), NewerFile::Remove));

        #[cfg(unix)]
        {
            let folder = tmp.path().join("linked");
            std::fs::create_dir(&folder).unwrap();
            let target = tmp.path().join("target");
            std::fs::write(&target, format!("id = \"{}\"\n", "0".repeat(32))).unwrap();
            std::os::unix::fs::symlink(&target, folder.join(FOLDER_FILE_NAME)).unwrap();
            assert!(read(&folder).is_err());
            assert!(ensure(&folder, KIND, Kept::default()).is_err());
            assert!(set_name(&folder, KIND, "HD").is_err());
            assert!(!remove_if_only_file(&folder, NewerFile::Remove));
            assert!(folder.join(FOLDER_FILE_NAME).is_symlink());
        }
    }

    #[test]
    fn a_copy_of_another_choices_folder_gets_an_id_of_its_own_and_keeps_the_name() {
        let tmp = tempfile::tempdir().unwrap();
        let (one, two) = (tmp.path().join("one"), tmp.path().join("two"));
        for folder in [&one, &two] {
            std::fs::create_dir(folder).unwrap();
        }
        let file = claim(&one, KIND, kept(None, "HD"), &[]).unwrap();
        std::fs::copy(one.join(FOLDER_FILE_NAME), two.join(FOLDER_FILE_NAME)).unwrap();
        let id = Some(file.id.clone());
        for known in [id.clone(), None] {
            let others = [(one.clone(), known)];
            // The folder itself, in another list, is no copy.
            assert_eq!(
                claim(&one, KIND, kept(None, ""), &others),
                Some(file.clone())
            );
            // A row that kept this ID is where the folder was: the copy is
            // the other one.
            let mine = kept(id.as_deref(), "HD");
            assert_eq!(claim(&two, KIND, mine, &others), Some(file.clone()));
        }
        let others = [(one.clone(), id.clone())];
        let renewed = claim(&two, KIND, kept(None, ""), &others).unwrap();
        assert_ne!(renewed.id, file.id);
        assert_eq!(renewed.name, "HD");
        assert_eq!(read(&one).unwrap(), Some(file));
        assert_eq!(read(&two).unwrap(), Some(renewed));
    }

    #[test]
    fn a_folder_goes_only_when_it_holds_nothing_but_its_file() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("folder");
        std::fs::create_dir(&folder).unwrap();
        let file = ensure(&folder, KIND, Kept::default()).unwrap();
        std::fs::create_dir(folder.join("Notes")).unwrap();
        assert!(!holds_only_file(&folder));
        assert!(!remove_if_only_file(&folder, NewerFile::Keep));
        assert_eq!(read(&folder).unwrap(), Some(file));
        std::fs::remove_dir(folder.join("Notes")).unwrap();
        // A write of the file that a crash cut short.
        let left = format!("{FOLDER_FILE_NAME}.tmp.1.2");
        std::fs::write(folder.join(left), b"").unwrap();
        assert!(holds_only_file(&folder));
        assert!(remove_if_only_file(&folder, NewerFile::Keep));
        assert!(!folder.exists());
        assert!(
            remove_if_only_file(&folder, NewerFile::Keep),
            "already gone"
        );
        assert!(tmp.path().exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_cannot_go_keeps_its_file() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("row");
        let folder = base.join("folder");
        std::fs::create_dir_all(&folder).unwrap();
        let file = ensure(&folder, KIND, kept(None, "HD")).unwrap();
        // The row folder takes no change: the folder's own entry stays.
        std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o555)).unwrap();
        let removed = remove_if_only_file(&folder, NewerFile::Keep);
        std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o755)).unwrap();
        if removed {
            // Permissions do not bind this user (root): nothing to show here.
            return;
        }
        assert_eq!(read(&folder).unwrap(), Some(file));
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_takes_no_write_keeps_its_name() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let unnamed = ensure(tmp.path(), KIND, Kept::default()).unwrap();
        std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o555)).unwrap();
        let refused = set_name(tmp.path(), KIND, "HD");
        let used = ensure(tmp.path(), KIND, kept(None, "HD"));
        std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
        if refused.is_ok() {
            // Permissions do not bind this user (root): nothing to show here.
            return;
        }
        assert_eq!(used.unwrap(), unnamed);
    }
}
