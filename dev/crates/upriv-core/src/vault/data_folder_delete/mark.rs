//! `.upriv/deleting.json` — marks a data folder whose delete has started.
//!
//! Written first, removed last, and never quarantined. The filename alone
//! marks the folder as deleting so every other read or open refuses it without
//! parsing the file; the delete job and its probe read the body to learn the
//! recorded overwrite mode, outside-backups choice, and each vault's content
//! identity for Continue.

use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::Result;
use crate::vault::erase::DeleteMode;

/// Filename inside `.upriv` that marks an in-progress or interrupted delete.
pub(crate) const DELETING_MARK_FILE: &str = "deleting.json";

/// Layout version of `deleting.json` this Upriv writes and reads.
const MARK_FORMAT_VERSION: u32 = 1;

/// Recorded choices of a data folder delete, kept in `.upriv/deleting.json`
/// until the folder is gone.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DataFolderDeleteMark {
    pub overwrite: DeleteMode,
    pub outside_backups: bool,
    /// Each vault's content identity when the delete began, by the name of
    /// its folder in `vaults/`: only zips that hold it are its backups in
    /// `upriv-backups/<id>/`, also once its store is gone. A vault with none
    /// is read again.
    pub identities: BTreeMap<String, uuid::Uuid>,
}

#[derive(Serialize)]
struct StoredMark<'a> {
    format_version: u32,
    overwrite: DeleteMode,
    outside_backups: bool,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    identities: &'a BTreeMap<String, uuid::Uuid>,
}

/// Path to `.upriv/deleting.json` inside `upriv_dir`.
pub(crate) fn mark_path(upriv_dir: &Path) -> PathBuf {
    upriv_dir.join(DELETING_MARK_FILE)
}

/// Atomically write `.upriv/deleting.json`, owner-only, and flush `.upriv`.
/// Failure aborts the delete before any file is erased.
pub(crate) fn write_mark(upriv_dir: &Path, mark: &DataFolderDeleteMark) -> Result<()> {
    let body = serde_json::to_vec(&StoredMark {
        format_version: MARK_FORMAT_VERSION,
        overwrite: mark.overwrite,
        outside_backups: mark.outside_backups,
        identities: &mark.identities,
    })
    .map_err(|error| std::io::Error::new(ErrorKind::InvalidData, error))?;
    crate::paths::write_bytes_atomic_existing_parent(&mark_path(upriv_dir), &body)
}

/// Read `.upriv/deleting.json` when present.
///
/// The filename itself is the mark: an unreadable body, a `format_version`
/// above [`MARK_FORMAT_VERSION`], or an absent/unknown field falls back to
/// `overwrite: keys`, `outside_backups: false`, and no identity; an identity
/// that does not read is absent. Never quarantines the file.
pub(crate) fn read_mark(upriv_dir: &Path) -> Result<Option<DataFolderDeleteMark>> {
    let path = mark_path(upriv_dir);
    let bytes = match crate::settings::tolerant::read_bytes(&path) {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return Ok(None),
        Err(error) => {
            // Confirm the entry is still present: an unreadable mark file is
            // still a mark (defaults to `keys` / `false`).
            return match crate::host_fs::symlink_metadata(&path) {
                Ok(_) => Ok(Some(DataFolderDeleteMark::default())),
                Err(meta_err) if meta_err.kind() == ErrorKind::NotFound => Ok(None),
                Err(_) => Err(error),
            };
        }
    };
    Ok(Some(parse_mark(&bytes)))
}

fn parse_mark(bytes: &[u8]) -> DataFolderDeleteMark {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(bytes) else {
        return DataFolderDeleteMark::default();
    };
    let Some(object) = value.as_object() else {
        return DataFolderDeleteMark::default();
    };
    if let Some(version) = object.get("format_version").and_then(|v| v.as_u64()) {
        if version > u64::from(MARK_FORMAT_VERSION) {
            return DataFolderDeleteMark::default();
        }
    }
    let overwrite = match object.get("overwrite").and_then(|v| v.as_str()) {
        Some("none") => DeleteMode::None,
        Some("all") => DeleteMode::All,
        _ => DeleteMode::Keys,
    };
    let outside_backups = object
        .get("outside_backups")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let identities = object
        .get("identities")
        .and_then(|v| v.as_object())
        .into_iter()
        .flatten()
        .filter_map(|(folder, identity)| {
            let identity = uuid::Uuid::parse_str(identity.as_str()?).ok()?;
            Some((folder.clone(), identity))
        })
        .collect();
    DataFolderDeleteMark {
        overwrite,
        outside_backups,
        identities,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_and_read_round_trips_each_mode_and_outside_flag() {
        let tmp = tempfile::tempdir().unwrap();
        let upriv = tmp.path().join(".upriv");
        crate::host_fs::create_dir_all(&upriv).unwrap();
        assert_eq!(read_mark(&upriv).unwrap(), None);

        for mode in [DeleteMode::None, DeleteMode::Keys, DeleteMode::All] {
            for outside in [false, true] {
                let mark = DataFolderDeleteMark {
                    overwrite: mode,
                    outside_backups: outside,
                    identities: BTreeMap::from([("notes".into(), uuid::Uuid::new_v4())]),
                };
                write_mark(&upriv, &mark).unwrap();
                assert_eq!(read_mark(&upriv).unwrap(), Some(mark));
            }
        }
    }

    #[test]
    fn an_identity_that_does_not_read_is_absent_and_the_rest_stays() {
        let tmp = tempfile::tempdir().unwrap();
        let identity = uuid::Uuid::new_v4();
        let body = format!(
            r#"{{"format_version":1,"overwrite":"all","identities":{{"notes":"{identity}","work":"not-a-uuid","old":7}}}}"#
        );
        crate::host_fs::write(mark_path(tmp.path()), body).unwrap();
        let mark = read_mark(tmp.path()).unwrap().unwrap();
        assert_eq!(mark.overwrite, DeleteMode::All);
        assert_eq!(
            mark.identities,
            BTreeMap::from([("notes".to_string(), identity)])
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_link_marks_the_folder_without_importing_outside_delete_choices() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("outside");
        std::fs::write(&outside, br#"{"overwrite":"none","outside_backups":true}"#).unwrap();
        std::os::unix::fs::symlink(outside, mark_path(tmp.path())).unwrap();
        assert_eq!(
            read_mark(tmp.path()).unwrap(),
            Some(DataFolderDeleteMark::default())
        );
    }

    #[test]
    fn corrupt_unknown_and_newer_marks_fall_back_to_keys_without_quarantine() {
        let tmp = tempfile::tempdir().unwrap();
        let upriv = tmp.path().join(".upriv");
        crate::host_fs::create_dir_all(&upriv).unwrap();
        let path = mark_path(&upriv);

        for body in [
            b"not json".as_slice(),
            b"[]".as_slice(),
            br#"{"format_version":1,"overwrite":"shred"}"#.as_slice(),
            br#"{"format_version":9,"overwrite":"none","outside_backups":true}"#.as_slice(),
        ] {
            crate::host_fs::write(&path, body).unwrap();
            assert_eq!(
                read_mark(&upriv).unwrap(),
                Some(DataFolderDeleteMark::default())
            );
            assert!(path.exists(), "mark must never be quarantined");
        }
    }
}
