//! The files whose last read found a `format_version` above this Upriv's:
//! the data folder list, a data folder's `app_settings.toml`, `state.json`, and
//! `vault_groups.toml`, and a vault's `vault_settings.toml`, `persistence.json`, and
//! header files.
//!
//! Each read of one of them through its reader notes what it found here: a
//! number above this Upriv's adds the file, any other outcome drops it. The
//! list and the resolve answer the files of the data folder in use
//! ([`too_new_files`]), so the screen says what needs a newer Upriv. Each
//! file is logged once per run per number (`file_too_new`, WARN).

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;

use super::tolerant::FileKind;
use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};

/// A file a newer Upriv wrote, as the list and the resolve answer it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TooNewFile {
    pub file: FileKind,
    /// The vault a vault's file belongs to: its folder's name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vault_id: Option<String>,
    /// The number the file holds.
    pub format_version: u64,
    /// The highest number this Upriv reads of that file.
    pub reads_up_to: u32,
}

/// The files noted, by path.
static FILES: Mutex<BTreeMap<PathBuf, TooNewFile>> = Mutex::new(BTreeMap::new());

/// The files and numbers already logged this run.
static LOGGED: Mutex<BTreeSet<(PathBuf, u64)>> = Mutex::new(BTreeSet::new());

/// True for the kinds the set holds: the data folder's and the vaults' own
/// files. A newer backup, blob, or carried file shows where it is met.
fn kept(file: FileKind) -> bool {
    matches!(
        file,
        FileKind::DataFolderList
            | FileKind::AppSettings
            | FileKind::State
            | FileKind::Groups
            | FileKind::VaultSettings
            | FileKind::Persistence
            | FileKind::Header
    )
}

/// The vault a vault's file at `path` belongs to: `vaults/<id>/vault_settings.toml`,
/// `vaults/<id>/persistence.json`, `vaults/<id>/store/header/<file>`.
fn vault_of(file: FileKind, path: &Path) -> Option<String> {
    let vault_dir = match file {
        FileKind::VaultSettings | FileKind::Persistence => path.parent()?,
        FileKind::Header => path.parent()?.parent()?.parent()?,
        _ => return None,
    };
    vault_dir.file_name()?.to_str().map(str::to_string)
}

/// Note what a read of the file `file` at `path` found: `Some(n)` a number
/// above `reads_up_to`, `None` any other outcome (it reads, it is gone, it
/// does not parse).
///
/// The `file_too_new` line is written with no lock of this module held:
/// writing a line reads `app_settings.toml`, and that read notes here too.
pub(crate) fn note_found(file: FileKind, path: &Path, reads_up_to: u32, found: Option<u64>) {
    if !kept(file) {
        return;
    }
    let Some(format_version) = found else {
        crate::session::lock_table(&FILES).remove(path);
        return;
    };
    let vault_id = vault_of(file, path);
    crate::session::lock_table(&FILES).insert(
        path.to_path_buf(),
        TooNewFile {
            file,
            vault_id: vault_id.clone(),
            format_version,
            reads_up_to,
        },
    );
    if first_meeting(path, format_version) {
        let number = format_version.to_string();
        let mut fields = vec![("file", file.as_str()), ("format_version", number.as_str())];
        if let Some(id) = vault_id.as_deref() {
            fields.push(("id", id));
        }
        log_event(LogLevel::Warn, "file_too_new", &fields);
    }
}

/// True the first time this launch meets the file at `path` at
/// `format_version`, so its `file_too_new` line is written once.
fn first_meeting(path: &Path, format_version: u64) -> bool {
    crate::session::lock_table(&LOGGED).insert((path.to_path_buf(), format_version))
}

/// Log a marker once per path and version, and a carried file at its probe.
pub(crate) fn log_met(file: FileKind, path: Option<&Path>, format_version: u64) {
    if path.is_some_and(|path| !first_meeting(path, format_version)) {
        return;
    }
    log_event(
        LogLevel::Warn,
        "file_too_new",
        &[
            ("file", file.as_str()),
            ("format_version", &format_version.to_string()),
        ],
    );
}

/// Note what a read of the file at `path` answered (see [`note_found`]),
/// and hand the answer on. An error other than
/// [`UprivError::FileTooNew`] (an I/O error) leaves the note as it was.
pub(crate) fn note<T>(path: &Path, file: FileKind, reads_up_to: u32, read: Result<T>) -> Result<T> {
    match &read {
        Ok(_) => note_found(file, path, reads_up_to, None),
        Err(UprivError::FileTooNew { format_version, .. }) => {
            note_found(file, path, reads_up_to, Some(*format_version));
        }
        Err(_) => {}
    }
    read
}

/// The noted files of the data folder at `root` that are still there, and
/// the data folder list at `list` when it is noted: what the list and the
/// resolve answer. With no data folder in use (`root` `None`), only the list.
pub fn too_new_files(root: Option<&Path>, list: Option<&Path>) -> Vec<TooNewFile> {
    let upriv = root.map(|root| crate::paths::DataFolder::new(root).upriv_dir());
    crate::session::lock_table(&FILES)
        .iter()
        .filter(|(path, _)| {
            upriv.as_ref().is_some_and(|upriv| path.starts_with(upriv))
                || Some(path.as_path()) == list
        })
        .filter(|(path, _)| crate::host_fs::symlink_metadata(path).is_ok())
        .map(|(_, file)| file.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_is_kept_until_a_read_finds_it_readable() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let vault = root.join(".upriv").join("vaults").join("notes");
        std::fs::create_dir_all(vault.join("store").join("header")).unwrap();
        let settings = vault.join("vault_settings.toml");
        let header = vault.join("store").join("header").join("vault.header");
        let carried = vault.join("carried.toml");
        for path in [&settings, &header, &carried] {
            std::fs::write(path, "").unwrap();
        }
        note_found(FileKind::VaultSettings, &settings, 1, Some(2));
        note_found(FileKind::Header, &header, 1, Some(3));
        note_found(FileKind::CarriedSettings, &carried, 1, Some(2));

        let files = too_new_files(Some(root), None);
        assert_eq!(files.len(), 2);
        assert!(files.contains(&TooNewFile {
            file: FileKind::VaultSettings,
            vault_id: Some("notes".into()),
            format_version: 2,
            reads_up_to: 1,
        }));
        assert!(files.contains(&TooNewFile {
            file: FileKind::Header,
            vault_id: Some("notes".into()),
            format_version: 3,
            reads_up_to: 1,
        }));

        assert!(note::<()>(&settings, FileKind::VaultSettings, 1, Ok(())).is_ok());
        let io: Result<()> = Err(std::io::Error::other("io").into());
        assert!(note(&header, FileKind::Header, 1, io).is_err());
        assert_eq!(too_new_files(Some(root), None).len(), 1);

        std::fs::remove_file(&header).unwrap();
        assert!(too_new_files(Some(root), None).is_empty());
        assert!(too_new_files(Some(&root.join("other")), None).is_empty());
    }

    #[test]
    fn a_marker_is_logged_once_per_path_and_version() {
        let path = Path::new("test-marker/.upriv-plain");
        log_met(FileKind::Marker, Some(path), 2);
        assert!(!first_meeting(path, 2));
        assert!(first_meeting(path, 3));
    }

    #[test]
    fn a_file_is_logged_once_per_launch_at_each_number() {
        let tmp = tempfile::tempdir().unwrap();
        let settings = tmp.path().join("vault_settings.toml");
        assert!(first_meeting(&settings, 2));
        assert!(!first_meeting(&settings, 2));
        assert!(first_meeting(&settings, 3));
    }

    #[test]
    fn the_list_file_is_answered_with_or_without_a_data_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let list = tmp.path().join("list.toml");
        std::fs::write(&list, "").unwrap();
        note_found(FileKind::DataFolderList, &list, 1, Some(2));
        let expected = vec![TooNewFile {
            file: FileKind::DataFolderList,
            vault_id: None,
            format_version: 2,
            reads_up_to: 1,
        }];
        assert_eq!(too_new_files(None, Some(&list)), expected);
        assert_eq!(
            too_new_files(Some(&tmp.path().join("root")), Some(&list)),
            expected
        );
        assert!(too_new_files(None, None).is_empty());
        assert_eq!(
            serde_json::to_value(&expected[0]).unwrap(),
            serde_json::json!({
                "file": "data_folder_list",
                "formatVersion": 2,
                "readsUpTo": 1,
            })
        );
    }
}
