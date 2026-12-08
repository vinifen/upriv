//! `.upriv-meta/.upriv-backup.json`: when a backup was written. It sits
//! beside the vault folder of a backup's package, never inside it, so `<id>/`
//! holds what the vault's folder holds on the disk (`super::package`). Upriv
//! writes it once, with the zip, and never again: naming a backup renames
//! only its file.
//!
//! The file is `{"written":"YYYYMMDDHHmmss"}`, in UTC: the instant the
//! `Created` line of the zip's `README.md` gives. A field this app does not
//! know is ignored. A `written` that is missing or names no instant makes the
//! file unreadable, and a zip whose `.upriv-backup.json` does not read is no
//! backup.
//!
//! It sits outside the ciphertext, as a file name does: anyone who can write
//! the folder can change it. It orders and dates the rows of a listing, and
//! dates the window of the lost-data check (`super::lost_data`), nothing more.

use std::io::{Read, Seek};

use serde::Deserialize;
use zip::ZipArchive;

use super::package::Package;
use super::zip_io::{try_read_small_zip_entry, BackupRead};
use crate::store::META_DIR;

/// Its name in `.upriv-meta/`.
pub(super) const BACKUP_META_FILE: &str = ".upriv-backup.json";

/// The most of a zip's `.upriv-backup.json` Upriv reads.
const BACKUP_META_MAX_BYTES: u64 = 4 * 1024;

#[derive(Deserialize)]
struct BackupMeta {
    written: String,
}

/// Its path from the package folder (`Package::beside`).
pub(super) fn backup_meta_path() -> String {
    format!("{META_DIR}/{BACKUP_META_FILE}")
}

/// The content of the `.upriv-backup.json` of a zip written at `stamp`.
pub(super) fn backup_meta_bytes(stamp: &str) -> Vec<u8> {
    serde_json::json!({ "written": stamp })
        .to_string()
        .into_bytes()
}

/// When the zip was written, from `bytes`, its `.upriv-backup.json`: a stamp
/// that names an instant ([`crate::time::filename_stamp_to_time`]).
pub(super) fn parse_backup_meta(bytes: &[u8]) -> Option<String> {
    let meta: BackupMeta = serde_json::from_slice(bytes).ok()?;
    crate::time::filename_stamp_to_time(&meta.written).map(|_| meta.written)
}

/// When the zip `archive`, whose store sits in `package`, was written, from
/// the `.upriv-backup.json` beside its vault folder. `Ok(None)` when that
/// file is missing, holds more than [`BACKUP_META_MAX_BYTES`], or does not
/// parse; `Err` when its read failed.
pub(super) fn backup_written_in<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    package: &Package,
) -> BackupRead<String> {
    let member = package.beside(&backup_meta_path());
    let bytes = try_read_small_zip_entry(archive, &member, BACKUP_META_MAX_BYTES)?;
    Ok(bytes.as_deref().and_then(parse_backup_meta))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backup_json_round_trips_the_stamp() {
        let bytes = backup_meta_bytes("20261207120000");
        assert_eq!(bytes, br#"{"written":"20261207120000"}"#);
        assert_eq!(parse_backup_meta(&bytes).as_deref(), Some("20261207120000"));
    }

    #[test]
    fn backup_json_ignores_unknown_fields_and_refuses_a_missing_or_invalid_written() {
        assert_eq!(
            parse_backup_meta(br#"{"written":"20261207120000","reason":"close"}"#).as_deref(),
            Some("20261207120000")
        );
        for refused in [
            &br#"{}"#[..],
            br#"{"reason":"close"}"#,
            br#"{"written":""}"#,
            br#"{"written":"2026120712000"}"#,
            br#"{"written":"2026-12-07T12:00:00Z"}"#,
            br#"{"written":"19691207120000"}"#,
            br#"{"written":"20261307120000"}"#,
            br#"{"written":20261207120000}"#,
            b"not json",
        ] {
            assert_eq!(
                parse_backup_meta(refused),
                None,
                "{}",
                String::from_utf8_lossy(refused)
            );
        }
    }
}
