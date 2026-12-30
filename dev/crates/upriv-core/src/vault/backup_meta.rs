//! `.upriv-meta/upriv-backup.json`: when a backup was written. It sits
//! beside the vault folder of a backup's package, never inside it, so `<id>/`
//! holds what the vault's folder holds on the disk (`super::package`). Upriv
//! writes it once, with the zip, and never again: naming a backup renames
//! only its file.
//!
//! The file is `{"format_version":1,"written_at":"YYYY-MM-DDTHH:MM:SS.000Z"}`,
//! in UTC: the instant the `Created` line of the zip's `README.md` gives, and
//! the stamp of its file name. A field this app does not know is ignored. A
//! `written_at` that is missing or names no instant makes the file
//! unreadable, and so does a `format_version` no Upriv writes; a zip whose
//! `upriv-backup.json` does not read is no backup. One whose
//! `format_version` is above [`BACKUP_META_FORMAT_VERSION`] is a backup a
//! newer Upriv wrote, which this one does not read
//! ([`crate::error::UprivError::FileTooNew`]).
//!
//! It sits outside the ciphertext, as a file name does: anyone who can write
//! the folder can change it. It orders and dates the rows of a listing, and
//! dates the window of the lost-data check (`super::lost_data`), nothing more.

use std::io::{Read, Seek};

use serde::Deserialize;
use zip::ZipArchive;

use super::package::Package;
use super::zip_io::{try_read_small_zip_entry, BackupRead};
use crate::error::UprivError;
use crate::settings::tolerant::{FileKind, Version};
use crate::store::META_DIR;

/// Its name in `.upriv-meta/`.
pub(super) const BACKUP_META_FILE: &str = "upriv-backup.json";

/// The `format_version` of `upriv-backup.json`.
pub(super) const BACKUP_META_FORMAT_VERSION: u32 = 1;

/// The most of a zip's `upriv-backup.json` Upriv reads.
const BACKUP_META_MAX_BYTES: u64 = 4 * 1024;

#[derive(Deserialize)]
struct BackupMeta {
    written_at: String,
}

/// Its path from the package folder (`Package::beside`).
pub(super) fn backup_meta_path() -> String {
    format!("{META_DIR}/{BACKUP_META_FILE}")
}

/// The content of the `upriv-backup.json` of a zip written at `stamp`, the
/// filename stamp of its second.
pub(super) fn backup_meta_bytes(stamp: &str) -> Vec<u8> {
    let written_at = crate::time::filename_stamp_to_iso_millis(stamp).unwrap_or_default();
    serde_json::json!({
        "format_version": BACKUP_META_FORMAT_VERSION,
        "written_at": written_at,
    })
    .to_string()
    .into_bytes()
}

/// When the zip was written, from `bytes`, its `upriv-backup.json`: the
/// filename stamp of the second its `written_at` names
/// ([`crate::time::iso_millis_to_filename_stamp`]). `Ok(None)` when it does
/// not read, [`UprivError::FileTooNew`] when a newer Upriv wrote it.
pub(super) fn parse_backup_meta(bytes: &[u8]) -> BackupRead<String> {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(bytes) else {
        return Ok(None);
    };
    match Version::of_json(&value, BACKUP_META_FORMAT_VERSION) {
        Version::Readable => {}
        Version::TooNew(format_version) => {
            return Err(UprivError::FileTooNew {
                file: FileKind::Backup,
                format_version,
            })
        }
        Version::Unreadable => return Ok(None),
    }
    Ok(serde_json::from_value::<BackupMeta>(value)
        .ok()
        .and_then(|meta| crate::time::iso_millis_to_filename_stamp(&meta.written_at)))
}

/// When the zip `archive`, whose store sits in `package`, was written, from
/// the `upriv-backup.json` beside its vault folder. `Ok(None)` when that
/// file is missing, holds more than [`BACKUP_META_MAX_BYTES`], or does not
/// parse; `Err` when its read failed or a newer Upriv wrote it.
pub(super) fn backup_written_in<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    package: &Package,
) -> BackupRead<String> {
    let member = package.beside(&backup_meta_path());
    match try_read_small_zip_entry(archive, &member, BACKUP_META_MAX_BYTES)? {
        Some(bytes) => parse_backup_meta(&bytes),
        None => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backup_json_round_trips_the_stamp() {
        let bytes = backup_meta_bytes("20261207120000");
        assert_eq!(
            bytes,
            br#"{"format_version":1,"written_at":"2026-12-07T12:00:00.000Z"}"#
        );
        assert_eq!(
            parse_backup_meta(&bytes).unwrap().as_deref(),
            Some("20261207120000")
        );
    }

    #[test]
    fn backup_json_with_no_number_reads_as_one_and_a_higher_one_is_too_new() {
        assert_eq!(
            parse_backup_meta(br#"{"written_at":"2026-12-07T12:00:00.000Z"}"#)
                .unwrap()
                .as_deref(),
            Some("20261207120000")
        );
        assert!(matches!(
            parse_backup_meta(br#"{"format_version":2,"written_at":"2026-12-07T12:00:00.000Z"}"#),
            Err(UprivError::FileTooNew {
                file: FileKind::Backup,
                format_version: 2,
            })
        ));
        assert_eq!(
            parse_backup_meta(br#"{"format_version":"x","written_at":"2026-12-07T12:00:00.000Z"}"#)
                .unwrap(),
            None
        );
    }

    #[test]
    fn backup_json_ignores_unknown_fields_and_refuses_a_missing_or_invalid_written_at() {
        assert_eq!(
            parse_backup_meta(br#"{"written_at":"2026-12-07T12:00:00.250Z","reason":"close"}"#)
                .unwrap()
                .as_deref(),
            Some("20261207120000")
        );
        for refused in [
            &br#"{}"#[..],
            br#"{"reason":"close"}"#,
            br#"{"written_at":""}"#,
            br#"{"written_at":"20261207120000"}"#,
            br#"{"written_at":"2026-12-07T12:00:00Z"}"#,
            br#"{"written_at":"1969-12-07T12:00:00.000Z"}"#,
            br#"{"written_at":"2026-13-07T12:00:00.000Z"}"#,
            br#"{"written_at":20261207120000}"#,
            b"not json",
        ] {
            assert_eq!(
                parse_backup_meta(refused).unwrap(),
                None,
                "{}",
                String::from_utf8_lossy(refused)
            );
        }
    }
}
