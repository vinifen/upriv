//! What an older backup holds that the vault lost on the disk outside
//! Upriv, found with no key before rotation deletes that backup.
//!
//! A blob Upriv did not write since an older zip has the same bytes in the
//! newest zip, so the length and CRC-32 that each zip's central directory
//! holds for it match. One that differs changed under Upriv: a bit the drive
//! flipped, a sync tool's version, an older copy put back. A blob the newest
//! zip's positions list names (a file of its tree holds data in it) that the
//! newest zip does not hold is gone from `data/`. Either way the older zip
//! may hold the only copy that opens, so rotation keeps it in `saves/`
//! instead (`backup::apply_retention`).
//!
//! What Upriv already knows of the newest zip counts first: a blob it holds
//! damaged ([`super::persistence::WrittenZip::damaged`]) and the older one
//! does not is a finding whenever the bytes differ, however recent its last
//! change.
//!
//! Any other blob counts as not written since the older zip when its last
//! change on the disk is [`SETTLED_FOR`] or more before the time that zip's
//! `upriv-backup.json` holds (`super::backup_meta`): a drive moved between
//! machines whose clocks or time zones differ, or a FAT drive that keeps
//! local time, must never turn the vault's own writes into a finding. A blob
//! written in that window is not checked, and neither is one whose last
//! change the disk does not report. That time comes from listing the blob's
//! shard folder, once per folder whatever number of its blobs differ, so a
//! storage-access folder, where each listing is a call across the bridge,
//! costs at most one call per shard.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use crate::store::blob_path;
use crate::time::filename_stamp_to_time;

use super::zip_io::{open_backup, BackupRead};

/// How long before an older zip was written a blob must have last changed to
/// count as not written since.
const SETTLED_FOR: Duration = Duration::from_secs(24 * 60 * 60);

/// The blobs of an older backup whose data the newest backup no longer
/// holds, by file id, sorted.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(super) struct LostData {
    /// Bytes that changed though Upriv last wrote the blob well before the
    /// older backup, or that the newest backup is known to hold damaged.
    pub changed: Vec<String>,
    /// Blobs a file of the newest backup's tree holds data in that are gone.
    pub gone: Vec<String>,
}

impl LostData {
    pub(super) fn is_empty(&self) -> bool {
        self.changed.is_empty() && self.gone.is_empty()
    }
}

/// What the backup `older` holds that the vault lost outside Upriv by the
/// time `newest` was written from the store at `store_dir`, from one open of
/// each. `damaged` are the blobs `newest` is known to hold damaged and `older`
/// is not. `Ok(None)` when `older` reads and holds no backup
/// ([`open_backup`]). A failed comparison must keep the older copy
/// and its record for the next rotation.
pub(super) fn lost_since(
    older: &Path,
    newest: &Path,
    store_dir: &Path,
    damaged: &HashSet<&str>,
) -> BackupRead<LostData> {
    let Some(mut old) = open_backup(older)? else {
        return Ok(None);
    };
    let Some(before) = old.blob_sums()? else {
        return Ok(None);
    };
    let incomplete = || crate::error::UprivError::VaultStoreInvalid {
        path: newest.to_path_buf(),
        detail: "cannot compare the newest backup during rotation".into(),
    };
    let settled =
        filename_stamp_to_time(&old.written).and_then(|written| written.checked_sub(SETTLED_FOR));
    drop(old);
    let mut latest = open_backup(newest)?.ok_or_else(incomplete)?;
    let after = latest.blob_sums()?.ok_or_else(incomplete)?;
    let mut lost = LostData::default();
    let mut missing = Vec::new();
    let mut changed_at = ShardTimes::default();
    for (file_id, sums) in &before {
        match after.get(file_id) {
            Some(now) if now == sums => {}
            Some(_) => {
                let lost_here = damaged.contains(file_id.as_str())
                    || settled.is_some_and(|settled| {
                        changed_at
                            .of(store_dir, file_id)
                            .is_some_and(|at| at < settled)
                    });
                if lost_here {
                    lost.changed.push(file_id.clone());
                }
            }
            None => missing.push(file_id),
        }
    }
    // The newest zip's tree is read only when a blob of the older one is
    // not in it.
    if !missing.is_empty() {
        let tree = latest.positions().ok_or_else(incomplete)?;
        lost.gone = missing
            .into_iter()
            .filter(|file_id| tree.names(file_id))
            .cloned()
            .collect();
    }
    lost.changed.sort();
    lost.gone.sort();
    Ok(Some(lost))
}

/// When each blob of a store last changed on the disk, as its shard folder
/// lists it (a storage-access folder reports it there): each folder is
/// listed once, the first time one of its blobs is asked about.
#[derive(Default)]
struct ShardTimes {
    listed: HashMap<PathBuf, HashMap<OsString, SystemTime>>,
}

impl ShardTimes {
    /// When the blob `file_id` of the store at `store_dir` last changed;
    /// `None` when its folder does not list it with a time.
    fn of(&mut self, store_dir: &Path, file_id: &str) -> Option<SystemTime> {
        let blob = blob_path(store_dir, file_id).ok()?;
        let name = blob.file_name()?;
        let shard = blob.parent()?;
        if !self.listed.contains_key(shard) {
            self.listed.insert(shard.to_path_buf(), list_times(shard));
        }
        self.listed.get(shard)?.get(name).copied()
    }
}

/// Each entry of `shard` with the time it last changed. A folder that does
/// not list reads as empty.
fn list_times(shard: &Path) -> HashMap<OsString, SystemTime> {
    let Ok(entries) = crate::host_fs::read_dir(shard) else {
        return HashMap::new();
    };
    entries
        .flatten()
        .filter_map(|entry| Some((entry.file_name(), entry.modified()?)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_shard_folder_is_listed_once_for_every_blob_asked_about() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path();
        let ids = [
            "ab000000-0000-4000-8000-000000000001",
            "ab000000-0000-4000-8000-000000000002",
        ];
        let then = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        for id in ids {
            let blob = blob_path(store, id).unwrap();
            crate::host_fs::create_dir_all(blob.parent().unwrap()).unwrap();
            std::fs::write(&blob, b"blob").unwrap();
            std::fs::File::options()
                .write(true)
                .open(&blob)
                .unwrap()
                .set_modified(then)
                .unwrap();
        }
        let mut times = ShardTimes::default();

        assert_eq!(times.of(store, ids[0]), Some(then));
        // The folder was listed once: a blob gone since still reads as listed.
        std::fs::remove_file(blob_path(store, ids[1]).unwrap()).unwrap();
        assert_eq!(times.of(store, ids[1]), Some(then));
        assert_eq!(times.listed.len(), 1);
        assert_eq!(
            times.of(store, "cd000000-0000-4000-8000-000000000003"),
            None,
            "a folder that is not there lists nothing"
        );
    }
}
