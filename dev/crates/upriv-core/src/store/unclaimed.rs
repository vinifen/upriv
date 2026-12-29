//! Blobs no file of the tree names.
//!
//! The unlock that starts a session, and the one before a password or
//! Unlock effort change, walks `data/` once and matches it with the index:
//!
//! - a file whose blob is gone is marked [`FileProblem::Missing`], and loses
//!   the mark once the blob is back. A blob is there only as a regular file at
//!   its own path, where every read looks for it ([`in_its_place`]);
//! - a blob found in another shard folder of `data/`, or right in `data/`, where
//!   another program put it, goes back to its own place when that place is empty and its first
//!   chunk opens as its file's ([`blobs_to_return`]). Any other one is unnamed,
//!   as below. Nothing moves while its own folder cannot be listed;
//! - every regular file `<id>.blob` no file names, and the index did not
//!   release, moves to the vault's `unclaimed/` folder, beside `store/`, whatever
//!   its length, and the index records it ([`UnclaimedBlob`]). It may hold the
//!   newest bytes of a file whose index never reached the disk, so only the
//!   person deletes it. A copy a sync tool made beside a blob (`<id> (1).blob`,
//!   `<id>.sync-conflict-….blob`: a name that starts with the id and ends in
//!   `.blob`) moves there too, whatever names the id: it may hold another
//!   device's version of the file, and in `unclaimed/` the pass and a password
//!   change reach its key copy. Anything in `data/` that is not a regular file
//!   is left where it is and logged, and so is a file whose name is no blob's;
//! - a blob the index lists as released ([`VaultIndex::released`]) stays in
//!   `data/` or `unclaimed/`: one a seal let go of, which the first seal that
//!   flushes takes out (`vault::release`). When the walk marks a file missing
//!   for the first time, the index may be older than the blobs, so the
//!   released blobs are moved to `unclaimed/` like any other unnamed blob,
//!   taken off the list, and none is deleted. A file already marked missing
//!   before does not count;
//! - an unclaimed blob the tree names again goes back to `data/`, when its
//!   first chunk opens as its file's.
//!
//! An unclaimed blob whose key copy is behind the header turns the pass on
//! ([`VaultIndex::key_copies_due`]), so it carries the header's key copy once
//! the pass ends: a blob that came from an older copy of the vault keeps no
//! earlier key or cost.
//!
//! A newly unclaimed blob is matched with what this vault still has that names it:
//! the recovery record the blob carries ([`super::record`]), then each backup
//! zip, newest first. The first file naming its id whose first chunk opens
//! from it is the file it holds. A blob that holds an internal file of the
//! app is listed as released by its name in `unclaimed/`, so the seal the walk
//! asks for takes it out. Chunk AAD binds a version only an index or a record
//! holds, so a blob none of them names cannot be read: it stays an unnamed
//! piece until the person deletes it.
//! Backups and store zips copy `store/` only, so they leave `unclaimed/` out. The
//! folder is removed once nothing is in it ([`remove_empty_unclaimed`]).

use crate::host_fs::HostFsQuery;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};

use uuid::Uuid;

use super::chunk::{blob_path, first_chunk_opens, BLOB_FILE_SUFFIX};
use super::header::{parse_header_bytes, HEADER_COPY_FILE_NAME, HEADER_DIR_NAME, HEADER_FILE_NAME};
use super::index::{
    open_sealed_index, FileProblem, IndexPair, ReleasedBlob, UnclaimedBlob, VaultIndex, VaultNode,
    DATA_DIR_NAME, INDEX_COPY_FILE_NAME, INDEX_DIR_NAME, INDEX_FILE_NAME,
};
use super::key_copy::read_prefix;
use super::keys::Keyring;
use super::record::read_record;
use super::tree::{
    child_logical_path, file_name, is_reserved_logical, mkdir_logical, parent_logical,
    unique_file_name,
};
use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::paths::{STORE_DIR_NAME, UNCLAIMED_DIR_NAME};
use crate::renames::{refused, Renames};

/// Largest header a backup zip may hand the match.
const MAX_SOURCE_HEADER_BYTES: u64 = 64 * 1024;
/// Largest index a backup zip may hand the match.
const MAX_SOURCE_INDEX_BYTES: u64 = 256 * 1024 * 1024;

/// The vault's `unclaimed/` folder, beside `store_dir`.
pub(crate) fn unclaimed_dir(store_dir: &Path) -> PathBuf {
    store_dir
        .parent()
        .unwrap_or(store_dir)
        .join(UNCLAIMED_DIR_NAME)
}

/// What [`settle_unclaimed`] did.
pub(crate) struct SettledBlobs {
    /// The unclaimed records, the released list, or the pass changed: the
    /// caller seals them at once.
    pub(crate) seal: bool,
    /// Blobs put back in their own place from another shard folder of `data/`.
    pub(crate) returned: usize,
}

/// Match `data/` and `unclaimed/` with `index`, as the module documentation says,
/// with `keys` to read records and key copies and `backup_zips` (this vault's,
/// newest first) to name what no record does. Every change lands in `index`
/// (marks, unclaimed records, the released list, `key_copies_due`). A folder
/// that cannot be listed leaves what it holds as it is: an absence it did not
/// see proves nothing.
pub(crate) fn settle_unclaimed(
    store_dir: &Path,
    keys: &Keyring,
    index: &mut VaultIndex,
    backup_zips: &dyn Fn() -> Vec<PathBuf>,
) -> SettledBlobs {
    let unclaimed = unclaimed_dir(store_dir);
    let listing = list_unclaimed(&unclaimed);
    let present = !matches!(listing, UnclaimedListing::Absent);
    let mut unclaimed_files = match listing {
        UnclaimedListing::Absent => Some(HashSet::new()),
        UnclaimedListing::Names(names) => Some(names),
        UnclaimedListing::Unlisted => None,
    };
    let released = index.released.len();
    let pass_due = index.key_copies_due;
    let opens = |blob: &Path, node: &VaultNode| first_chunk_opens(blob, keys, node);
    let (moved, returned) = walk_data(
        store_dir,
        &unclaimed,
        keys,
        index,
        unclaimed_files.as_mut(),
        &opens,
    );
    let walked = index.released.len() != released || index.key_copies_due != pass_due;
    let Some(unclaimed_files) = unclaimed_files else {
        return SettledBlobs {
            seal: walked,
            returned,
        };
    };
    let recorded = index.unclaimed.len();
    index
        .unclaimed
        .retain(|entry| unclaimed_files.contains(&entry.name));
    let dropped = index.unclaimed.len() != recorded || walked;
    // An unclaimed file the index released is a copy a password change made before
    // its seal landed, or the app's own file: like a released blob of
    // `data/`, it stays where it is for the first seal that flushes to take
    // out.
    let mut unknown: Vec<&String> = unclaimed_files
        .iter()
        .filter(|name| !index.unclaimed.iter().any(|entry| &entry.name == *name))
        .filter(|name| !index.released.iter().any(|entry| &entry.name == *name))
        .collect();
    let seal = if unknown.is_empty() {
        dropped
    } else {
        unknown.sort();
        let unknown: Vec<String> = unknown.into_iter().cloned().collect();
        let (added, named) = name_unclaimed(&unclaimed, keys, index, unknown, backup_zips);
        let id = vault_id_of(store_dir);
        let moved = moved.to_string();
        let named = named.to_string();
        log_event(
            LogLevel::Warn,
            "vault_blobs_unclaimed",
            &[
                ("id", id.as_str()),
                ("moved", moved.as_str()),
                ("named", named.as_str()),
            ],
        );
        dropped || added > 0
    };
    // Every blob may have gone back to `data/`, or been an app file deleted.
    // A folder that was not there, and that the walk moved nothing into, is
    // not looked for again.
    if present || moved > 0 {
        remove_empty_unclaimed(store_dir);
    }
    SettledBlobs { seal, returned }
}

/// True when `path` is a real directory and not a symlink.
pub(crate) fn is_real_dir(path: &Path) -> bool {
    crate::host_fs::symlink_metadata(path)
        .is_ok_and(|meta| !meta.file_type().is_symlink() && meta.is_dir())
}

/// True when `path` exists as a symlink.
pub(crate) fn is_symlink(path: &Path) -> bool {
    crate::host_fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink())
}

/// True when a file of `index` with data names a blob `data/` does not hold
/// and was not marked missing before: what the walk of [`settle_unclaimed`] would
/// mark missing for the first time. Reads only folder listings and moves
/// nothing, for an unlock that must decide before it writes (a pending
/// password change). A shard that cannot be listed counts as holding its
/// blobs, and a blob in a folder that is not its own is not missing: the walk
/// finds it.
pub(crate) fn newly_missing(store_dir: &Path, index: &VaultIndex) -> bool {
    let named: HashSet<Uuid> = index
        .nodes()
        .iter()
        .filter(|node| node.problem != Some(FileProblem::Missing))
        .filter_map(|node| node.as_file())
        .filter(|(_, size, _)| *size > 0)
        .filter_map(|(file_id, _, _)| Uuid::parse_str(file_id).ok())
        .collect();
    let Some(mut walk) = list_data(store_dir, &named) else {
        return false;
    };
    walk.present
        .extend(walk.misplaced.iter().map(|(id, _)| *id));
    named
        .iter()
        .any(|id| !walk.present.contains(id) && !walk.unlisted_shard(id))
}

/// Remove the `unclaimed/` folder of the store at `store_dir` once nothing is in
/// it: the last item went back or was deleted. A folder that still holds
/// anything, a blob or a file another app left, stays: removing a folder
/// refuses one that is not empty, on every system.
pub(crate) fn remove_empty_unclaimed(store_dir: &Path) {
    let unclaimed = unclaimed_dir(store_dir);
    if is_symlink(&unclaimed) {
        return;
    }
    let _ = crate::host_fs::remove_dir(unclaimed);
}

/// `unclaimed/` as [`list_unclaimed`] finds it.
enum UnclaimedListing {
    /// No `unclaimed/` folder.
    Absent,
    /// The unclaimed blob names in it ([`unclaimed_blob_id`]). Anything else there,
    /// such as a file an OS file manager left, is not the vault's and is
    /// left alone.
    Names(HashSet<String>),
    /// A link in its place, or a folder that cannot be listed in full.
    Unlisted,
}

/// List `unclaimed/`. A folder that is not there costs one look, which a phone's
/// storage-access bridge pays as a provider query.
fn list_unclaimed(unclaimed: &Path) -> UnclaimedListing {
    match crate::host_fs::symlink_metadata(unclaimed) {
        Ok(meta) if meta.file_type().is_symlink() => return UnclaimedListing::Unlisted,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return UnclaimedListing::Absent;
        }
        _ => {}
    }
    let entries = match crate::host_fs::read_dir(unclaimed) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return UnclaimedListing::Absent;
        }
        Err(_) => return UnclaimedListing::Unlisted,
    };
    let mut names = HashSet::new();
    for entry in entries {
        let Ok(entry) = entry else {
            return UnclaimedListing::Unlisted;
        };
        if let Some(name) = entry.file_name().to_str() {
            if unclaimed_blob_id(name).is_some() {
                names.insert(name.to_string());
            }
        }
    }
    UnclaimedListing::Names(names)
}

/// Every unclaimed blob of the store at `store_dir`, by its path in `unclaimed/`
/// ([`list_unclaimed`]). Empty when `unclaimed/` is not there or cannot be listed.
#[cfg(test)]
pub(crate) fn unclaimed_blob_paths(store_dir: &Path) -> Vec<PathBuf> {
    let unclaimed = unclaimed_dir(store_dir);
    let UnclaimedListing::Names(names) = list_unclaimed(&unclaimed) else {
        return Vec::new();
    };
    let mut names: Vec<String> = names.into_iter().collect();
    names.sort();
    names.into_iter().map(|name| unclaimed.join(name)).collect()
}

/// Bytes the unclaimed blobs of the store at `store_dir` take on disk: the files
/// [`list_unclaimed`] names, so anything else left in `unclaimed/` is not counted.
/// Nothing when `unclaimed/` is not there.
pub(crate) fn unclaimed_disk_bytes(store_dir: &Path) -> Result<u64> {
    let unclaimed = unclaimed_dir(store_dir);
    if is_symlink(&unclaimed) {
        return Ok(0);
    }
    let entries = match crate::host_fs::read_dir(unclaimed) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error.into()),
    };
    let mut total: u64 = 0;
    for entry in entries {
        let entry = entry?;
        let named = entry
            .file_name()
            .to_str()
            .is_some_and(|name| unclaimed_blob_id(name).is_some());
        let file_type = entry.file_type()?;
        if !named || file_type.is_symlink() || !file_type.host_is_file() {
            continue;
        }
        let len = match entry.known_len() {
            Some(len) => len,
            None => {
                // Length from lstat. A link swapped in after the type check is skipped.
                let meta = crate::host_fs::symlink_metadata(entry.path())?;
                if meta.file_type().is_symlink() || !meta.host_is_file() {
                    continue;
                }
                meta.len()
            }
        };
        total = total.saturating_add(len);
    }
    Ok(total)
}

/// The blob id an unclaimed file name carries: `<id>.blob`, or `<id>.<n>.blob` when
/// that name was taken.
pub(crate) fn unclaimed_blob_id(name: &str) -> Option<Uuid> {
    let stem = name.strip_suffix(BLOB_FILE_SUFFIX)?;
    let id = stem.split_once('.').map_or(stem, |(id, _)| id);
    Uuid::parse_str(id).ok()
}

/// The name a blob of `id` takes in `unclaimed/`. A record whose file is gone keeps
/// its name, so a blob that went back to `data/` before its seal landed comes
/// back to the record that still names it.
fn unclaimed_name_for(id: Uuid, unclaimed_files: &HashSet<String>, index: &VaultIndex) -> String {
    if let Some(entry) = index.unclaimed.iter().find(|entry| {
        unclaimed_blob_id(&entry.name) == Some(id) && !unclaimed_files.contains(&entry.name)
    }) {
        return entry.name.clone();
    }
    let first = format!("{id}{BLOB_FILE_SUFFIX}");
    if !unclaimed_files.contains(&first) {
        return first;
    }
    (2u32..)
        .map(|n| format!("{id}.{n}{BLOB_FILE_SUFFIX}"))
        .find(|name| !unclaimed_files.contains(name))
        .unwrap_or(first)
}

/// What `data/` holds.
#[derive(Default)]
struct DataWalk {
    /// Blobs the tree names or releases, each in its own place.
    present: HashSet<Uuid>,
    /// Those found anywhere else in `data/`.
    misplaced: Vec<(Uuid, PathBuf)>,
    /// Regular files `<id>.blob` no file names and the index did not release,
    /// and every copy a sync tool made beside a blob.
    unnamed: Vec<(Uuid, PathBuf)>,
    /// Of those, the copies a sync tool made.
    copies: usize,
    /// Anything named like a blob that is not a regular file, and any file
    /// whose name is no blob's: left as it is.
    odd: usize,
    /// Shards that could not be listed in full.
    unlisted: HashSet<String>,
}

impl DataWalk {
    /// True when the shard folder of the blob `id` could not be listed.
    fn unlisted_shard(&self, id: &Uuid) -> bool {
        self.unlisted.contains(&id.simple().to_string()[..2])
    }
}

/// The ids of the blobs the files of `index` name.
fn named_ids(index: &VaultIndex) -> HashSet<Uuid> {
    index
        .nodes()
        .iter()
        .filter_map(|node| node.as_file())
        .filter_map(|(file_id, _, _)| Uuid::parse_str(file_id).ok())
        .collect()
}

/// The ids of the blobs `index` names or releases.
fn referenced_ids(index: &VaultIndex) -> HashSet<Uuid> {
    let mut ids = named_ids(index);
    ids.extend(released_ids(index));
    ids
}

/// The ids of the blobs `index` released.
fn released_ids(index: &VaultIndex) -> HashSet<Uuid> {
    index
        .released
        .iter()
        .filter_map(|entry| Uuid::parse_str(&entry.name).ok())
        .collect()
}

/// What `data/` holds, against the ids `referenced`: each blob in its shard
/// folders, and each one right in it. `None` when it cannot be listed, or is a
/// link.
fn list_data(store_dir: &Path, referenced: &HashSet<Uuid>) -> Option<DataWalk> {
    let mut walk = DataWalk::default();
    let data = store_dir.join(DATA_DIR_NAME);
    if is_symlink(&data) {
        return None;
    }
    let entries = match crate::host_fs::read_dir(&data) {
        Ok(entries) => entries,
        // No `data/` at all: every blob is gone.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(walk),
        Err(_) => return None,
    };
    for entry in entries {
        // An entry that cannot be read could be any shard.
        let entry = entry.ok()?;
        match blob_shard_name(&entry) {
            Some(shard) if !list_shard(store_dir, &entry.path(), referenced, &mut walk) => {
                walk.unlisted.insert(shard);
            }
            Some(_) => {}
            None if !sort_entry(store_dir, &entry, referenced, &mut walk) => return None,
            None => {}
        }
    }
    Some(walk)
}

/// How many blobs of `data/` the next unlock moves to `unclaimed/`, with the
/// tree `index` under `keys` ([`walk_data`]).
pub(crate) fn count_unnamed(store_dir: &Path, keys: &Keyring, index: &VaultIndex) -> usize {
    let Some(walk) = list_data(store_dir, &referenced_ids(index)) else {
        return 0;
    };
    let opens = |blob: &Path, node: &VaultNode| first_chunk_opens(blob, keys, node);
    let back = blobs_to_return(&walk, index, &opens).len();
    let misplaced = walk.misplaced.iter();
    walk.unnamed.len() + misplaced.filter(|(id, _)| !walk.unlisted_shard(id)).count() - back
}

/// Of the blobs found outside their own place, the ones that go back there,
/// by id: the place is empty, a file of `index` names the blob, and its first
/// chunk `opens` as that file's, since that chunk binds a version only this
/// write had. The first that opens, when two carry one id.
fn blobs_to_return(
    walk: &DataWalk,
    index: &VaultIndex,
    opens: &dyn Fn(&Path, &VaultNode) -> bool,
) -> HashMap<Uuid, PathBuf> {
    let mut back = HashMap::new();
    if walk.misplaced.is_empty() {
        return back;
    }
    let files: HashMap<Uuid, &VaultNode> = index
        .nodes()
        .iter()
        .filter_map(|node| Some((Uuid::parse_str(node.as_file()?.0).ok()?, node)))
        .collect();
    for (id, path) in &walk.misplaced {
        let free = !walk.present.contains(id) && !walk.unlisted_shard(id);
        if free && !back.contains_key(id) && files.get(id).is_some_and(|node| opens(path, node)) {
            back.insert(*id, path.clone());
        }
    }
    back
}

/// Walk `data/`: mark files whose blob is gone, put back the blobs that are
/// theirs, from another place in `data/` ([`blobs_to_return`]) or from
/// `unclaimed/` ([`take_back`]), and move blobs no file names to `unclaimed/`.
/// When a file is marked missing for the first time, the released blobs go to
/// `unclaimed/` too and leave the list. `unclaimed_files` is `None` when
/// `unclaimed/` could not be listed: then nothing moves into it or out of it.
/// `opens` says whether a blob's first chunk opens as a file's. Returns how
/// many blobs moved to `unclaimed/`, and how many went back from another
/// place in `data/`.
fn walk_data(
    store_dir: &Path,
    unclaimed: &Path,
    keys: &Keyring,
    index: &mut VaultIndex,
    mut unclaimed_files: Option<&mut HashSet<String>>,
    opens: &dyn Fn(&Path, &VaultNode) -> bool,
) -> (usize, usize) {
    let released = released_ids(index);
    let Some(mut walk) = list_data(store_dir, &referenced_ids(index)) else {
        return (0, 0);
    };
    for (event, count) in [
        ("vault_data_odd_entries", walk.odd),
        ("vault_sync_copies_found", walk.copies),
        ("vault_store_odd_files", odd_store_files(store_dir)),
    ] {
        if count > 0 {
            log_event(
                LogLevel::Warn,
                event,
                &[
                    ("id", vault_id_of(store_dir).as_str()),
                    ("count", count.to_string().as_str()),
                ],
            );
        }
    }
    // Every move is flushed before the seal that records it.
    let mut moves = Renames::default();
    let mut newly_missing = false;
    let to_return = blobs_to_return(&walk, index, opens);
    let mut returned: HashSet<Uuid> = HashSet::new();
    index.mark_files(|node| {
        // An empty file has no blob.
        let Some((file_id, size, _)) = node.as_file() else {
            return node.problem;
        };
        let Ok(id) = Uuid::parse_str(file_id) else {
            return node.problem;
        };
        if size == 0 || walk.unlisted_shard(&id) {
            return node.problem;
        }
        if to_return
            .get(&id)
            .is_some_and(|from| put_in_place(store_dir, &id, from, &mut moves))
        {
            returned.insert(id);
        }
        let present = walk.present.contains(&id)
            || returned.contains(&id)
            || unclaimed_files
                .as_deref_mut()
                .is_some_and(|unclaimed_files| {
                    take_back(
                        store_dir,
                        unclaimed,
                        node,
                        unclaimed_files,
                        &mut moves,
                        opens,
                    )
                });
        match node.problem {
            Some(FileProblem::Missing) if !present => Some(FileProblem::Missing),
            _ if !present => {
                newly_missing = true;
                Some(FileProblem::Missing)
            }
            Some(FileProblem::Missing) => None,
            kept => kept,
        }
    });
    index.key_copies_due |= returned.iter().any(|id| {
        blob_path(store_dir, &id.to_string()).is_ok_and(|blob| key_copy_behind(&blob, keys))
    });
    // What did not go back is a blob no file names, or one more with the id of
    // a file that has its own.
    for (id, path) in std::mem::take(&mut walk.misplaced) {
        let went_back = returned.contains(&id) && to_return.get(&id) == Some(&path);
        if !went_back && !walk.unlisted_shard(&id) {
            walk.unnamed.push((id, path));
        }
    }
    if newly_missing && !released.is_empty() {
        // The index may be older than the blobs: what it released may hold a
        // file's only copy. Unclaimed, never deleted.
        let named = named_ids(index);
        for id in released.iter().filter(|id| !named.contains(*id)) {
            if let Ok(path) = blob_path(store_dir, &id.to_string()) {
                if walk.present.contains(id) && path.host_is_file() {
                    walk.unnamed.push((*id, path));
                }
            }
        }
        index.released.clear();
        log_event(
            LogLevel::Warn,
            "vault_released_unclaimed",
            &[("id", vault_id_of(store_dir).as_str())],
        );
    }
    let mut moved = 0;
    if let Some(unclaimed_files) = unclaimed_files {
        moved = move_unclaimed(
            unclaimed,
            keys,
            &walk.unnamed,
            unclaimed_files,
            index,
            &mut moves,
        );
    }
    // Not tried again: the next unlock walks both folders anew.
    if moves.flush().is_err() {
        log_event(
            LogLevel::Warn,
            "vault_unclaimed_unflushed",
            &[("id", vault_id_of(store_dir).as_str())],
        );
    }
    // Only how many: the line names no vault, no file, and no folder.
    if !returned.is_empty() {
        log_event(
            LogLevel::Warn,
            "vault_blobs_returned",
            &[("count", returned.len().to_string().as_str())],
        );
    }
    (moved, returned.len())
}

/// How many files of `header/` and `index/` are none of the store's: a copy
/// a sync tool made beside a header or index file (`vault.header (1)`,
/// `root.idx.sync-conflict-<…>.enc`), left as it is. The files of a write
/// under way (`<name>.tmp.<pid>.<nonce>`) or a replaced file waiting for its
/// overwrite (`.old.`) are the store's.
fn odd_store_files(store_dir: &Path) -> usize {
    const OWN: [&str; 4] = [
        HEADER_FILE_NAME,
        HEADER_COPY_FILE_NAME,
        INDEX_FILE_NAME,
        INDEX_COPY_FILE_NAME,
    ];
    [HEADER_DIR_NAME, INDEX_DIR_NAME]
        .iter()
        .filter_map(|dir| crate::host_fs::read_dir(store_dir.join(dir)).ok())
        .flat_map(|entries| entries.flatten())
        .filter(|entry| {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            !OWN.contains(&name.as_ref())
                && !crate::paths::is_temp_file_name(&name)
                && !name.contains(crate::paths::ASIDE_MARK)
        })
        .count()
}

/// The two hex digits of a shard folder under `data/`, lowercase.
fn blob_shard_name(entry: &crate::host_fs::DirEntry) -> Option<String> {
    let name = entry.file_name();
    let name = name.to_str()?;
    (name.len() == 2 && name.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then(|| name.to_ascii_lowercase())
}

/// Sort what one shard folder holds into `walk`. False when the folder could
/// not be listed in full (including when a symlink stands in for the shard).
fn list_shard(
    store_dir: &Path,
    shard: &Path,
    referenced: &HashSet<Uuid>,
    walk: &mut DataWalk,
) -> bool {
    if !is_real_dir(shard) {
        return false;
    }
    let Ok(children) = crate::host_fs::read_dir(shard) else {
        return false;
    };
    let mut complete = true;
    for child in children {
        complete &= child.is_ok_and(|child| sort_entry(store_dir, &child, referenced, walk));
    }
    complete
}

/// Sort one entry of `data/` or of a shard folder into `walk`. False when its
/// kind cannot be read.
fn sort_entry(
    store_dir: &Path,
    entry: &crate::host_fs::DirEntry,
    referenced: &HashSet<Uuid>,
    walk: &mut DataWalk,
) -> bool {
    let file_name = entry.file_name();
    let Some((id, copy)) = file_name.to_str().and_then(blob_entry_id) else {
        walk.odd += 1;
        return true;
    };
    // The kind comes with the listing, so a vault of many files pays no
    // question per blob. A link is not followed: it is no blob of this vault.
    match entry.file_type() {
        Ok(kind) if kind.host_is_file() => {}
        Ok(_) => {
            walk.odd += 1;
            return true;
        }
        Err(_) => return false,
    }
    let path = entry.path();
    if copy || !referenced.contains(&id) {
        walk.unnamed.push((id, path));
        walk.copies += usize::from(copy);
    } else if in_its_place(store_dir, &path, &id) {
        walk.present.insert(id);
    } else {
        walk.misplaced.push((id, path));
    }
    true
}

/// True when the regular file `found` in `data/` is where every read
/// looks for the blob `id`. A path that differs from that one only by case is
/// the same file on Windows, on macOS, and on FAT and exFAT, and another one
/// elsewhere, so there the blob's own path is asked: while it answers, the
/// blob is in its place.
fn in_its_place(store_dir: &Path, found: &Path, id: &Uuid) -> bool {
    let Ok(own) = blob_path(store_dir, &id.to_string()) else {
        return false;
    };
    let in_data =
        |path: &Path| Some(Path::new(path.parent()?.file_name()?).join(path.file_name()?));
    let (Some(at), Some(place)) = (in_data(found), in_data(&own)) else {
        return false;
    };
    at == place
        || (at.as_os_str().eq_ignore_ascii_case(&place)
            && crate::host_fs::symlink_metadata(&own).is_ok_and(|meta| meta.is_file()))
}

/// The blob id a name in `data/` carries, and whether the name is a
/// copy a sync tool made beside the blob: `<id>.blob` is the blob, and a name
/// that starts with the id and ends in `.blob` with more between them
/// (`<id> (1).blob`, `<id>.sync-conflict-<…>.blob`) is a copy.
fn blob_entry_id(name: &str) -> Option<(Uuid, bool)> {
    let stem = name.strip_suffix(BLOB_FILE_SUFFIX)?;
    if let Ok(id) = Uuid::parse_str(stem) {
        return Some((id, false));
    }
    let id = Uuid::parse_str(stem.get(..uuid::fmt::Hyphenated::LENGTH)?).ok()?;
    Some((id, true))
}

/// Move each blob no file names into `unclaimed/`, through `moves`.
/// One that cannot move stays in `data/` for the next unlock. A moved blob
/// whose key copy is behind `keys`' block, or does not read, turns the pass on.
fn move_unclaimed(
    unclaimed: &Path,
    keys: &Keyring,
    unnamed: &[(Uuid, PathBuf)],
    unclaimed_files: &mut HashSet<String>,
    index: &mut VaultIndex,
    moves: &mut Renames,
) -> usize {
    if unnamed.is_empty()
        || is_symlink(unclaimed)
        || crate::host_fs::ensure_dir_private(unclaimed).is_err()
    {
        return 0;
    }
    moves.name_changed(unclaimed);
    let mut moved = 0;
    for (id, path) in unnamed {
        let name = unclaimed_name_for(*id, unclaimed_files, index);
        let target = unclaimed.join(&name);
        if moves.rename(path, &target).is_ok() {
            unclaimed_files.insert(name);
            moved += 1;
            if key_copy_behind(&target, keys) {
                index.key_copies_due = true;
            }
        }
    }
    moved
}

/// True when the blob at `path` carries no key copy that reads, or one of
/// this vault behind the block `keys` came from. A newer Upriv's key copy is
/// not behind.
pub(crate) fn key_copy_behind(path: &Path, keys: &Keyring) -> bool {
    match read_prefix(path) {
        Err(_) => false,
        Ok(None) => true,
        Ok(Some(prefix)) => {
            prefix.identity == keys.identity() && prefix.generation < keys.block().generation
        }
    }
}

/// Put an unclaimed blob of the file `node` back into `data/` when the tree names
/// it again, through `moves`. True when it is there now.
///
/// Only a blob whose first chunk `opens` as this file's goes back, the first
/// by number (`<id>.blob`, `<id>.2.blob`, …): that chunk binds a version only
/// this write had. Any other blob that carries the id, such as an older copy
/// of the file, stays unclaimed under its own name, where the person can
/// still read it.
fn take_back(
    store_dir: &Path,
    unclaimed: &Path,
    node: &VaultNode,
    unclaimed_files: &mut HashSet<String>,
    moves: &mut Renames,
    opens: &dyn Fn(&Path, &VaultNode) -> bool,
) -> bool {
    let Some(id) = node
        .as_file()
        .and_then(|(file_id, _, _)| Uuid::parse_str(file_id).ok())
    else {
        return false;
    };
    let mut carriers: Vec<&String> = unclaimed_files
        .iter()
        .filter(|name| unclaimed_blob_id(name) == Some(id))
        .collect();
    carriers.sort_by_key(|name| unclaimed_number(name));
    let Some(name) = carriers
        .into_iter()
        .find(|name| opens(&unclaimed.join(name.as_str()), node))
        .cloned()
    else {
        return false;
    };
    let moved = !is_symlink(unclaimed)
        && !is_symlink(&store_dir.join(DATA_DIR_NAME))
        && put_in_place(store_dir, &id, &unclaimed.join(&name), moves);
    if moved {
        unclaimed_files.remove(&name);
    }
    moved
}

/// Move the blob at `from` to the place of the blob `id` in `data/`, through
/// `moves`, never over what is there. True when it is there now.
fn put_in_place(store_dir: &Path, id: &Uuid, from: &Path, moves: &mut Renames) -> bool {
    let Ok(target) = blob_path(store_dir, &id.to_string()) else {
        return false;
    };
    !is_symlink(from)
        && target.parent().is_some_and(|shard| {
            moves.name_changed(shard);
            !is_symlink(shard) && crate::host_fs::ensure_dir_private(shard).is_ok()
        })
        && moves.rename(from, &target).is_ok()
}

/// The number an unclaimed blob name carries: 1 for `<id>.blob`, `n` for
/// `<id>.<n>.blob`, in the order [`unclaimed_name_for`] gives them.
fn unclaimed_number(name: &str) -> u32 {
    name.strip_suffix(BLOB_FILE_SUFFIX)
        .and_then(|stem| stem.split_once('.'))
        .and_then(|(_, number)| number.parse().ok())
        .unwrap_or(1)
}

/// An unclaimed file not recorded yet, and the file it holds once a source names it.
struct Unknown {
    /// Its name in `unclaimed/`; empty for a blob still in `data/`.
    name: String,
    path: PathBuf,
    id: Option<Uuid>,
    /// The file it holds, and the save count of the tree that named it.
    file: Option<(u64, VaultNode)>,
}

/// True when every blob that carries an id has its file.
fn all_named(open: &[Unknown]) -> bool {
    open.iter()
        .all(|unknown| unknown.id.is_none() || unknown.file.is_some())
}

/// Name the blobs of `open` that `source` names by their id.
fn name_from_index(open: &mut [Unknown], source: &VaultIndex, keys: &Keyring) {
    let by_id: HashMap<Uuid, &VaultNode> = source
        .nodes()
        .iter()
        .filter_map(|node| {
            let (file_id, size, _) = node.as_file()?;
            (size > 0).then_some(())?;
            Some((Uuid::parse_str(file_id).ok()?, node))
        })
        .collect();
    for unknown in open.iter_mut().filter(|unknown| unknown.file.is_none()) {
        let Some(&node) = unknown.id.and_then(|id| by_id.get(&id)) else {
            continue;
        };
        if first_chunk_opens(&unknown.path, keys, node) {
            unknown.file = Some((source.saves, node.clone()));
        }
    }
}

/// Name the blobs of `open` from the record each one carries
/// ([`super::record`]): the newest one, as the seal that wrote it saw the file.
fn name_from_records(open: &mut [Unknown], keys: &Keyring) {
    for unknown in open.iter_mut().filter(|unknown| unknown.file.is_none()) {
        let Some(id) = unknown.id else {
            continue;
        };
        let Some(record) = read_record(&unknown.path, &id.to_string(), keys, false) else {
            continue;
        };
        if first_chunk_opens(&unknown.path, keys, &record.node) {
            unknown.file = Some((record.save, record.node));
        }
    }
}

/// What this vault's backups tell a rebuild ([`name_from_backups`]).
pub(super) struct BackupNames {
    /// For each blob, the file of the first backup that names it, with the
    /// save count of that backup's tree; `None` for a blob no backup names.
    pub files: Vec<Option<(u64, VaultNode)>>,
    /// The tree of the newest backup whose index opens: the one source of
    /// the folders and the empty files, which have no blob.
    pub newest: Option<VaultIndex>,
}

/// Name each blob of `blobs` (`(path, file id)`) from this vault's backup
/// zips, newest first (`backup_zips`): the first whose index names the id and
/// whose first chunk opens from the blob. Each answer carries the save count
/// of that backup's tree, so it can be weighed against the blob's own record.
/// The newest zip whose index opens is read whatever the blobs need, for its
/// tree; an older one only while a blob is still unnamed.
pub(super) fn name_from_backups(
    blobs: &[(PathBuf, String)],
    keys: &Keyring,
    backup_zips: &dyn Fn() -> Vec<PathBuf>,
) -> BackupNames {
    let mut open: Vec<Unknown> = blobs
        .iter()
        .map(|(path, id)| Unknown {
            name: String::new(),
            path: path.clone(),
            id: Uuid::parse_str(id).ok(),
            file: None,
        })
        .collect();
    let mut newest = None;
    for zip in backup_zips() {
        if newest.is_some() && all_named(&open) {
            break;
        }
        let Some(source) = backup_index(&zip, keys) else {
            continue;
        };
        name_from_index(&mut open, &source, keys);
        newest.get_or_insert(source);
    }
    let files = open
        .into_iter()
        .map(|unknown| {
            unknown.file.map(|(saves, mut node)| {
                node.problem = None;
                (saves, node)
            })
        })
        .collect();
    BackupNames { files, newest }
}

/// Record each of the `unknown` unclaimed files in `index`, with the file it holds
/// when a source names it: the record the blob carries, then each backup zip.
/// One that holds an internal file of the app is listed as released instead.
/// Returns how many were recorded or released, and how many of the recorded
/// hold a file.
fn name_unclaimed(
    unclaimed: &Path,
    keys: &Keyring,
    index: &mut VaultIndex,
    unknown: Vec<String>,
    backup_zips: &dyn Fn() -> Vec<PathBuf>,
) -> (usize, usize) {
    let mut open: Vec<Unknown> = unknown
        .into_iter()
        .map(|name| Unknown {
            id: unclaimed_blob_id(&name),
            path: unclaimed.join(&name),
            name,
            file: None,
        })
        .collect();
    name_from_records(&mut open, keys);
    if !all_named(&open) {
        for zip in backup_zips() {
            if let Some(source) = backup_index(&zip, keys) {
                name_from_index(&mut open, &source, keys);
                if all_named(&open) {
                    break;
                }
            }
        }
    }
    let now = crate::time::unix_millis();
    let recorded = index.unclaimed.len();
    let mut released = 0;
    let mut named = 0;
    for Unknown {
        name, path, file, ..
    } in open
    {
        let file = file.map(|(_, node)| node);
        if file
            .as_ref()
            .is_some_and(|file| is_reserved_logical(&file.path))
        {
            // The app's own file, such as the file-manager layout: nobody
            // reviews it, so the seal this walk asks for takes it out.
            index.list_released([ReleasedBlob { name, layout: None }]);
            released += 1;
            continue;
        }
        // A folder or a link in `unclaimed/` is not an unclaimed blob.
        let Ok(meta) = crate::host_fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let file = file.map(|mut file| {
            file.problem = None;
            file
        });
        named += usize::from(file.is_some());
        index.unclaimed.push(UnclaimedBlob {
            name,
            size: meta.len(),
            found_at: now,
            file,
        });
    }
    (index.unclaimed.len() - recorded + released, named)
}

/// The index of the backup zip at `zip`, when it is a copy of this vault and
/// `keys` holds the key its index is sealed with: the write key of the
/// backup's header. A backup from before a password change was sealed with a
/// key the vault no longer holds, so it names nothing.
fn backup_index(zip: &Path, keys: &Keyring) -> Option<VaultIndex> {
    let file = crate::paths::open_nofollow(zip, crate::paths::NofollowMode::Read).ok()?;
    let mut archive = zip::ZipArchive::new(std::io::BufReader::new(file)).ok()?;
    let envelope = crate::vault::StoreEnvelope::find(&archive)?;
    let header_name = envelope.member(&format!(
        "{STORE_DIR_NAME}/{HEADER_DIR_NAME}/{HEADER_FILE_NAME}"
    ));
    let index_name = envelope.member(&format!(
        "{STORE_DIR_NAME}/{INDEX_DIR_NAME}/{INDEX_FILE_NAME}"
    ));
    let backup_header = parse_header_bytes(&zip_entry(
        &mut archive,
        &header_name,
        MAX_SOURCE_HEADER_BYTES,
    )?)
    .ok()?;
    if backup_header.content_identity != keys.identity() {
        return None;
    }
    let pair = IndexPair::of_block(keys, &backup_header.top)?;
    let sealed = zip_entry(&mut archive, &index_name, MAX_SOURCE_INDEX_BYTES)?;
    open_sealed_index(&pair, &sealed).ok()
}

fn zip_entry<R: Read + std::io::Seek>(
    archive: &mut zip::ZipArchive<R>,
    name: &str,
    max: u64,
) -> Option<Vec<u8>> {
    let entry = archive.by_name(name).ok()?;
    if entry.size() > max {
        return None;
    }
    let mut bytes = Vec::with_capacity(entry.size() as usize);
    entry.take(max).read_to_end(&mut bytes).ok()?;
    Some(bytes)
}

fn vault_id_of(store_dir: &Path) -> String {
    store_dir
        .parent()
        .and_then(|parent| parent.file_name())
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_string()
}

/// An unclaimed blob put back into the tree, so a seal that fails can undo it.
#[derive(Debug)]
pub(crate) struct PutBackUnclaimed {
    /// Its logical path in the tree.
    pub path: String,
    unclaimed_path: PathBuf,
    blob: PathBuf,
}

impl PutBackUnclaimed {
    /// Where the blob is in `data/`.
    pub(crate) fn blob(&self) -> &Path {
        &self.blob
    }
}

/// Move the blobs of `put_back` back into `unclaimed/` after the seal that
/// would name them in `data/` failed. Their records are back with the index
/// the caller restores. One that cannot go back is found by the next unlock.
pub(crate) fn undo_put_back(put_back: &[PutBackUnclaimed]) {
    let mut moves = Renames::default();
    for one in put_back {
        let _ = moves.rename(&one.blob, &one.unclaimed_path);
    }
    let _ = moves.flush();
}

/// Put the unclaimed files `names` back into the tree: each blob moves into
/// `data/`, and its file comes back at its own path, or at a free name beside
/// it when that path is taken. A folder it was in that is gone is made again;
/// one that is a file now leaves it at the top of the vault. The moves are
/// flushed before this returns, so the caller's seal names blobs that are on
/// disk.
///
/// An error undoes the moves of this call; the caller restores `index`.
pub(crate) fn put_back_unclaimed(
    store_dir: &Path,
    index: &mut VaultIndex,
    names: &[String],
) -> Result<Vec<PutBackUnclaimed>> {
    let mut put_back: Vec<PutBackUnclaimed> = Vec::new();
    let mut moves = Renames::default();
    let moved = names.iter().try_for_each(|name| {
        put_back.push(put_back_one(store_dir, index, name, &mut moves)?);
        Ok(())
    });
    if let Err(error) = moved.and_then(|()| moves.flush()) {
        undo_put_back(&put_back);
        return Err(error);
    }
    Ok(put_back)
}

fn put_back_one(
    store_dir: &Path,
    index: &mut VaultIndex,
    name: &str,
    moves: &mut Renames,
) -> Result<PutBackUnclaimed> {
    let unclaimed = unclaimed_dir(store_dir);
    if is_symlink(&unclaimed) {
        return Err(UprivError::VaultStoreInvalid {
            path: unclaimed,
            detail: "unclaimed directory is a symlink".into(),
        });
    }
    let data = store_dir.join(DATA_DIR_NAME);
    if is_symlink(&data) {
        return Err(UprivError::VaultStoreInvalid {
            path: data,
            detail: "data directory is a symlink".into(),
        });
    }
    let not_found = || UprivError::VaultUnclaimedNotFound(name.to_string());
    let at = index
        .unclaimed
        .iter()
        .position(|entry| entry.name == name)
        .ok_or_else(not_found)?;
    let mut node = index.unclaimed[at].file.clone().ok_or_else(not_found)?;
    let (file_id, _, _) = node.as_file().ok_or_else(not_found)?;
    // A file of the tree under the same id holds its blob's name, and an id
    // names one file: the copy goes back only once that file is deleted.
    let in_use = || UprivError::VaultUnclaimedInUse(name.to_string());
    if index
        .nodes()
        .iter()
        .any(|other| other.as_file().is_some_and(|(id, _, _)| id == file_id))
    {
        return Err(in_use());
    }
    let blob = blob_path(store_dir, file_id)?;
    let unclaimed_path = unclaimed.join(name);
    if is_symlink(&unclaimed_path) {
        return Err(not_found());
    }
    let parent = put_back_parent(index, &node.path)?;
    let base = file_name(&node.path).to_string();
    let free = unique_file_name(index, &parent, &base);
    node.path = child_logical_path(&parent, &free)?;
    if let Some(shard) = blob.parent() {
        if is_symlink(shard) {
            return Err(UprivError::VaultStoreInvalid {
                path: shard.to_path_buf(),
                detail: "blob shard directory is a symlink".into(),
            });
        }
        crate::host_fs::ensure_dir_private(shard)?;
        moves.name_changed(shard);
    }
    moves
        .rename(&unclaimed_path, &blob)
        .map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound => not_found(),
            std::io::ErrorKind::AlreadyExists => in_use(),
            _ => refused(error),
        })?;
    let path = node.path.clone();
    index.push(node);
    index.unclaimed.remove(at);
    Ok(PutBackUnclaimed {
        path,
        unclaimed_path,
        blob,
    })
}

/// The folder an unclaimed file goes back into: the one it was in, made again where
/// it is gone, or the top of the vault when a file now stands in its way.
fn put_back_parent(index: &mut VaultIndex, path: &str) -> Result<String> {
    let Some(parent) = parent_logical(path) else {
        return Ok(String::new());
    };
    let mut missing: Vec<String> = Vec::new();
    let mut prefix = String::new();
    for part in parent.split('/') {
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(part);
        match index.find(&prefix) {
            Some(node) if node.is_dir() => {}
            Some(_) => return Ok(String::new()),
            None => missing.push(prefix.clone()),
        }
    }
    for folder in missing {
        mkdir_logical(index, &folder)?;
    }
    Ok(parent.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::chunk::{read_logical_file, write_logical_file, write_logical_range};
    use crate::store::index::{index_copy_path, index_path};
    use crate::store::key_copy::KEY_COPY_LEN;
    use crate::store::tree::INTERNAL_WORKSPACE_FILE;
    use crate::store::{create_empty_store, flush_index, open_store, OpenedStore};
    use crate::test_support::FAST_KDF;

    const PW: &[u8] = b"unclaimed-blobs-ok";

    struct Store {
        _tmp: tempfile::TempDir,
        dir: PathBuf,
    }

    impl Store {
        fn new() -> Self {
            let tmp = tempfile::tempdir().unwrap();
            let dir = tmp.path().join("vault").join(STORE_DIR_NAME);
            create_empty_store(&dir, PW, FAST_KDF).unwrap();
            Self { _tmp: tmp, dir }
        }

        fn open(&self) -> OpenedStore {
            open_store(&self.dir, PW).unwrap()
        }

        /// Write `path` whole and seal, with no record on its blob.
        fn write(&self, opened: &mut OpenedStore, path: &str, body: &[u8]) {
            write_logical_file(&self.dir, &opened.keys, &mut opened.index, path, body).unwrap();
            flush_index(&self.dir, opened).unwrap();
        }

        fn read(&self, opened: &OpenedStore, path: &str) -> Vec<u8> {
            read_logical_file(&self.dir, &opened.keys, &opened.index, path).unwrap()
        }

        /// Open and settle, with `zips` as the backups.
        fn settle(&self, zips: Vec<PathBuf>) -> OpenedStore {
            let mut opened = self.open();
            let backups = move || zips.clone();
            settle_unclaimed(&self.dir, &opened.keys, &mut opened.index, &backups);
            opened
        }

        fn unclaimed(&self) -> PathBuf {
            unclaimed_dir(&self.dir)
        }

        fn blob_of(&self, opened: &OpenedStore, path: &str) -> PathBuf {
            let (file_id, _, _) = opened.index.find(path).unwrap().as_file().unwrap();
            blob_path(&self.dir, file_id).unwrap()
        }

        /// `a.txt` sealed, then `docs/b.txt` made and recorded for a seal that
        /// never reached the disk. Returns its blob, which only its own record
        /// names.
        fn made_and_recorded(&self) -> PathBuf {
            let mut opened = self.open();
            self.write(&mut opened, "a.txt", b"first");
            mkdir_logical(&mut opened.index, "docs").unwrap();
            let (_, made) = write_logical_file(
                &self.dir,
                &opened.keys,
                &mut opened.index,
                "docs/b.txt",
                b"second",
            )
            .unwrap();
            made.sync_before_index(&mut opened.records()).unwrap();
            self.blob_of(&opened, "docs/b.txt")
        }

        /// Put the index files back to `sealed`, as an older index brought back.
        fn put_index(&self, sealed: &[u8]) {
            crate::host_fs::write(index_path(&self.dir), sealed).unwrap();
            crate::host_fs::write(index_copy_path(&self.dir), sealed).unwrap();
        }
    }

    #[test]
    fn a_shard_name_is_a_blob_a_sync_copy_of_one_or_neither() {
        let id = "0f8fad5b-d9cb-469f-a165-70867728950e";
        let uuid = Uuid::parse_str(id).unwrap();
        assert_eq!(blob_entry_id(&format!("{id}.blob")), Some((uuid, false)));
        for copy in [
            format!("{id} (1).blob"),
            format!("{id}.sync-conflict-20261203-101500-ABCDEFG.blob"),
            format!("{id} (Laptop's conflicted copy 2026-12-03).blob"),
            format!("{id}-DESKTOP-1A2B.blob"),
        ] {
            assert_eq!(blob_entry_id(&copy), Some((uuid, true)), "{copy}");
        }
        for other in [
            format!("{id}.blob.tmp"),
            format!(".syncthing.{id}.blob.tmp"),
            "notes.blob".to_string(),
            "desktop.ini".to_string(),
        ] {
            assert_eq!(blob_entry_id(&other), None, "{other}");
        }
    }

    /// `a.txt` sealed, its blob carrying a record. Returns its blob.
    fn sealed_and_recorded(store: &Store) -> PathBuf {
        let mut opened = store.open();
        let (_, made) = write_logical_file(
            &store.dir,
            &opened.keys,
            &mut opened.index,
            "a.txt",
            b"first",
        )
        .unwrap();
        made.sync_before_index(&mut opened.records()).unwrap();
        flush_index(&store.dir, &mut opened).unwrap();
        store.blob_of(&opened, "a.txt")
    }

    #[test]
    fn a_sync_copy_beside_a_blob_is_unclaimed_and_goes_back_once_its_file_is_gone() {
        let store = Store::new();
        let blob = sealed_and_recorded(&store);
        let id = crate::store::blob_file_id(&blob).unwrap().to_string();
        let copy = blob.with_file_name(format!("{id} (1).blob"));
        crate::host_fs::copy(&blob, &copy).unwrap();
        let stray = blob.with_file_name("desktop.ini");
        crate::host_fs::write(&stray, b"[.ShellClassInfo]").unwrap();

        let mut opened = store.settle(Vec::new());

        assert!(!copy.host_exists(), "the copy is moved to unclaimed/");
        assert!(blob.host_exists(), "the blob the tree names stays");
        assert!(
            stray.host_exists(),
            "a file that is no blob is left as it is"
        );
        assert_eq!(store.read(&opened, "a.txt"), b"first");
        assert_eq!(opened.index.unclaimed.len(), 1);
        let unclaimed = opened.index.unclaimed[0].clone();
        assert_eq!(unclaimed.file.as_ref().unwrap().path, "a.txt");

        let names = std::slice::from_ref(&unclaimed.name);
        let err = put_back_unclaimed(&store.dir, &mut opened.index, names).unwrap_err();
        assert!(matches!(err, UprivError::VaultUnclaimedInUse(_)), "{err:?}");
        assert!(store.unclaimed().join(&unclaimed.name).host_exists());
        assert_eq!(opened.index.unclaimed.len(), 1);

        // Its file deleted, the copy goes back in its place.
        opened.index.remove("a.txt");
        crate::host_fs::remove_file(&blob).unwrap();
        let put_back = put_back_unclaimed(&store.dir, &mut opened.index, names).unwrap();
        assert_eq!(put_back[0].path, "a.txt");
        assert_eq!(store.read(&opened, "a.txt"), b"first");
    }

    #[test]
    fn open_store_leaves_data_as_it_is() {
        let store = Store::new();
        let blob = store.made_and_recorded();
        store.open();
        assert!(blob.host_exists());
        assert!(!store.unclaimed().host_exists());
    }

    #[test]
    fn a_blob_only_its_record_names_is_unclaimed_and_named() {
        let store = Store::new();
        let blob = store.made_and_recorded();

        let mut opened = store.settle(Vec::new());
        assert!(!blob.host_exists());
        assert_eq!(opened.index.unclaimed.len(), 1);
        let unclaimed = opened.index.unclaimed[0].clone();
        let unclaimed_path = store.unclaimed().join(&unclaimed.name);
        assert_eq!(unclaimed.file.as_ref().unwrap().path, "docs/b.txt");
        assert_eq!(
            unclaimed.size,
            crate::host_fs::metadata(&unclaimed_path).unwrap().len()
        );

        // Put back where it was: its folder, never sealed, is made again.
        assert!(opened.index.find("docs").is_none());
        let put_back = put_back_unclaimed(
            &store.dir,
            &mut opened.index,
            std::slice::from_ref(&unclaimed.name),
        )
        .unwrap();
        assert_eq!(put_back[0].path, "docs/b.txt");
        assert!(opened.index.unclaimed.is_empty());
        assert!(opened.index.find("docs").unwrap().is_dir());
        assert_eq!(store.read(&opened, "docs/b.txt"), b"second");
        assert!(!unclaimed_path.host_exists());
    }

    #[test]
    fn an_unclaimed_file_whose_path_is_taken_comes_back_beside_it() {
        let store = Store::new();
        store.made_and_recorded();
        let mut opened = store.settle(Vec::new());
        let name = opened.index.unclaimed[0].name.clone();
        mkdir_logical(&mut opened.index, "docs").unwrap();
        store.write(&mut opened, "docs/b.txt", b"newer");

        let put_back = put_back_unclaimed(&store.dir, &mut opened.index, &[name]).unwrap();
        assert_eq!(put_back[0].path, "docs/b_2.txt");
        assert_eq!(store.read(&opened, "docs/b.txt"), b"newer");
        assert_eq!(store.read(&opened, "docs/b_2.txt"), b"second");
    }

    #[test]
    fn an_unclaimed_file_whose_folder_is_a_file_now_comes_back_at_the_top() {
        let store = Store::new();
        store.made_and_recorded();
        let mut opened = store.settle(Vec::new());
        let name = opened.index.unclaimed[0].name.clone();
        store.write(&mut opened, "docs", b"a file");

        let put_back = put_back_unclaimed(&store.dir, &mut opened.index, &[name]).unwrap();
        assert_eq!(put_back[0].path, "b.txt");
        assert_eq!(store.read(&opened, "b.txt"), b"second");
    }

    #[test]
    fn an_undone_put_back_returns_the_blob_to_unclaimed() {
        let store = Store::new();
        store.made_and_recorded();
        let mut opened = store.settle(Vec::new());
        let name = opened.index.unclaimed[0].name.clone();
        let put_back =
            put_back_unclaimed(&store.dir, &mut opened.index, std::slice::from_ref(&name)).unwrap();
        undo_put_back(&put_back);
        assert!(store.unclaimed().join(&name).host_exists());

        // A name `unclaimed/` does not hold refuses the whole call and moves nothing.
        let mut opened = store.settle(Vec::new());
        let err = put_back_unclaimed(
            &store.dir,
            &mut opened.index,
            &[name.clone(), "missing.blob".into()],
        )
        .unwrap_err();
        assert!(
            matches!(err, UprivError::VaultUnclaimedNotFound(_)),
            "{err:?}"
        );
        assert!(store.unclaimed().join(&name).host_exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_put_back_whose_move_may_not_be_on_the_disk_is_undone() {
        let store = Store::new();
        store.made_and_recorded();
        let mut opened = store.settle(Vec::new());
        let name = opened.index.unclaimed[0].name.clone();
        crate::paths::fail_name_flushes(1);
        let names = std::slice::from_ref(&name);
        assert!(put_back_unclaimed(&store.dir, &mut opened.index, names).is_err());
        assert!(store.unclaimed().join(&name).host_exists());
    }

    #[test]
    fn a_backup_zip_names_an_unclaimed_blob_when_no_record_does() {
        let store = Store::new();
        let mut opened = store.open();
        store.write(&mut opened, "a.txt", b"first");
        let older = crate::host_fs::read(index_path(&store.dir)).unwrap();
        mkdir_logical(&mut opened.index, "docs").unwrap();
        store.write(&mut opened, "docs/b.txt", b"second");
        let blob = store.blob_of(&opened, "docs/b.txt");
        // A backup made while the index named `docs/b.txt`; the blob has no
        // record of its own.
        let zip = store.dir.parent().unwrap().join("backup.zip");
        let header = crate::host_fs::read(crate::store::VaultHeader::path(&store.dir)).unwrap();
        let named = crate::host_fs::read(index_path(&store.dir)).unwrap();
        write_zip(&zip, &header, &named);
        // Then an older index came back.
        store.put_index(&older);

        let opened = store.settle(vec![zip]);
        assert!(!blob.host_exists());
        assert_eq!(opened.index.unclaimed.len(), 1);
        assert_eq!(
            opened.index.unclaimed[0].file.as_ref().unwrap().path,
            "docs/b.txt"
        );
    }

    #[test]
    fn a_blob_with_no_record_and_no_index_naming_it_stays_a_piece() {
        let store = Store::new();
        let mut opened = store.open();
        store.write(&mut opened, "a.txt", b"first");
        // Made, never recorded, never sealed.
        write_logical_file(
            &store.dir,
            &opened.keys,
            &mut opened.index,
            "b.txt",
            b"second",
        )
        .unwrap();
        drop(opened);

        let opened = store.settle(Vec::new());
        assert_eq!(opened.index.unclaimed.len(), 1);
        assert!(opened.index.unclaimed[0].file.is_none());
    }

    fn write_zip(path: &Path, header: &[u8], index: &[u8]) {
        use std::io::Write;
        let file = std::fs::File::create(path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let options =
            zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Stored);
        zip.start_file("notes/store/header/vault.header", options)
            .unwrap();
        zip.write_all(header).unwrap();
        zip.start_file("notes/store/index/root.idx.enc", options)
            .unwrap();
        zip.write_all(index).unwrap();
        zip.finish().unwrap();
    }

    #[test]
    fn every_unnamed_blob_is_unclaimed_whatever_its_length_and_none_is_deleted() {
        let store = Store::new();
        let long = blob_path(&store.dir, "00000000-0000-4000-8000-000000000099").unwrap();
        let short = blob_path(&store.dir, "00000000-0000-4000-8000-000000000098").unwrap();
        let empty = blob_path(&store.dir, "00000000-0000-4000-8000-000000000097").unwrap();
        crate::host_fs::create_dir_all(long.parent().unwrap()).unwrap();
        crate::host_fs::write(&long, vec![7u8; 9000]).unwrap();
        crate::host_fs::write(&short, vec![7u8; 3]).unwrap();
        crate::host_fs::write(&empty, b"").unwrap();

        let mut opened = store.settle(Vec::new());
        let mut names: Vec<(String, u64)> = opened
            .index
            .unclaimed
            .iter()
            .map(|unclaimed| (unclaimed.name.clone(), unclaimed.size))
            .collect();
        names.sort();
        assert_eq!(
            names,
            [
                ("00000000-0000-4000-8000-000000000097.blob".to_string(), 0),
                ("00000000-0000-4000-8000-000000000098.blob".to_string(), 3),
                (
                    "00000000-0000-4000-8000-000000000099.blob".to_string(),
                    9000
                ),
            ]
        );
        assert!(opened
            .index
            .unclaimed
            .iter()
            .all(|unclaimed| unclaimed.file.is_none()));
        // Their key copies do not read, so the pass is due.
        assert!(opened.index.key_copies_due);

        // A piece cannot be put back: only the person deletes it.
        let name = opened.index.unclaimed[0].name.clone();
        let names = std::slice::from_ref(&name);
        let err = put_back_unclaimed(&store.dir, &mut opened.index, names).unwrap_err();
        assert!(
            matches!(err, UprivError::VaultUnclaimedNotFound(_)),
            "{err:?}"
        );
        assert_eq!(opened.index.unclaimed.len(), 3);
        assert!(store.unclaimed().join(&name).host_exists());
    }

    #[cfg(unix)]
    #[test]
    fn an_entry_of_data_that_is_no_regular_file_is_left_where_it_is() {
        let store = Store::new();
        let link = blob_path(&store.dir, "00000000-0000-4000-8000-000000000099").unwrap();
        let folder = blob_path(&store.dir, "00000000-0000-4000-8000-000000000098").unwrap();
        crate::host_fs::create_dir_all(link.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink("/etc/hostname", &link).unwrap();
        crate::host_fs::create_dir_all(&folder).unwrap();

        let opened = store.settle(Vec::new());
        assert!(opened.index.unclaimed.is_empty());
        assert!(crate::host_fs::symlink_metadata(&link).is_ok());
        assert!(folder.host_is_dir());
    }

    #[test]
    fn a_file_in_unclaimed_that_is_not_a_blob_is_left_alone() {
        let store = Store::new();
        crate::host_fs::create_dir_all(store.unclaimed()).unwrap();
        crate::host_fs::write(store.unclaimed().join(".DS_Store"), vec![7u8; 64]).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            let odd = std::ffi::OsStr::from_bytes(b"odd-\xff");
            std::fs::write(store.unclaimed().join(odd), b"x").unwrap();
        }
        let piece = blob_path(&store.dir, "00000000-0000-4000-8000-000000000099").unwrap();
        crate::host_fs::create_dir_all(piece.parent().unwrap()).unwrap();
        crate::host_fs::write(&piece, vec![7u8; 64]).unwrap();

        let opened = store.settle(Vec::new());
        let names: Vec<&str> = opened
            .index
            .unclaimed
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(names, ["00000000-0000-4000-8000-000000000099.blob"]);
        assert!(store.unclaimed().join(".DS_Store").host_exists());
    }

    #[test]
    fn an_unclaimed_blob_the_tree_names_again_goes_back_to_data() {
        let store = Store::new();
        let mut opened = store.open();
        store.write(&mut opened, "a.txt", b"first");
        let blob = store.blob_of(&opened, "a.txt");
        crate::host_fs::create_dir_all(store.unclaimed()).unwrap();
        crate::host_fs::replace_unflushed(&blob, store.unclaimed().join(blob.file_name().unwrap()))
            .unwrap();

        let opened = store.settle(Vec::new());
        assert!(blob.host_exists());
        assert!(opened.index.unclaimed.is_empty());
        assert_eq!(opened.index.find("a.txt").unwrap().problem, None);
        assert_eq!(store.read(&opened, "a.txt"), b"first");
        assert!(!store.unclaimed().host_exists(), "an emptied folder goes");
    }

    /// The unlock removes an empty `unclaimed/`, and leaves one that holds a file
    /// another app put there.
    #[test]
    fn an_unlock_removes_an_empty_unclaimed_folder_and_keeps_one_with_a_stray_file() {
        let store = Store::new();
        crate::host_fs::create_dir_all(store.unclaimed()).unwrap();
        store.settle(Vec::new());
        assert!(!store.unclaimed().host_exists());

        crate::host_fs::create_dir_all(store.unclaimed()).unwrap();
        let stray = store.unclaimed().join(".DS_Store");
        crate::host_fs::write(&stray, b"finder").unwrap();
        let opened = store.settle(Vec::new());
        assert!(opened.index.unclaimed.is_empty());
        assert!(stray.host_exists());
    }

    /// A blob the index lists as released is one a seal let go of: the
    /// unlock leaves it in `data/` for the session to delete, and records
    /// nothing to review.
    #[test]
    fn a_released_blob_stays_in_data_and_is_not_found() {
        let store = Store::new();
        let mut opened = store.open();
        store.write(&mut opened, "a.txt", b"first");
        let old = store.blob_of(&opened, "a.txt");
        store.write(&mut opened, "a.txt", b"second");
        assert!(old.host_exists(), "a store-level write leaves the old blob");
        let old_id = old.file_stem().unwrap().to_str().unwrap().to_string();
        let entry = ReleasedBlob {
            name: old_id,
            layout: None,
        };
        opened.index.released.push(entry.clone());
        flush_index(&store.dir, &mut opened).unwrap();

        let opened = store.settle(Vec::new());
        assert!(old.host_exists());
        assert!(opened.index.unclaimed.is_empty());
        assert_eq!(opened.index.released, [entry]);
        assert!(!store.unclaimed().host_exists());
    }

    /// When the unlock marks a file missing for the first time, the index may
    /// be older than the blobs: what it released is unclaimed, named by its
    /// record, and taken off the list. Nothing is deleted.
    #[test]
    fn released_blobs_are_unclaimed_when_a_file_goes_missing_for_the_first_time() {
        let store = Store::new();
        let mut opened = store.open();
        store.write(&mut opened, "gone.txt", b"lost");
        let (_, made) = write_logical_file(
            &store.dir,
            &opened.keys,
            &mut opened.index,
            "a.txt",
            b"only",
        )
        .unwrap();
        made.sync_before_index(&mut opened.records()).unwrap();
        let only = store.blob_of(&opened, "a.txt");
        let id = only.file_stem().unwrap().to_str().unwrap().to_string();
        // An index that releases the blob holding a file's only copy, while
        // another file's blob is gone.
        opened.index.remove("a.txt");
        opened.index.released.push(ReleasedBlob {
            name: id,
            layout: None,
        });
        flush_index(&store.dir, &mut opened).unwrap();
        crate::host_fs::remove_file(store.blob_of(&opened, "gone.txt")).unwrap();

        let opened = store.settle(Vec::new());
        assert_eq!(
            opened.index.find("gone.txt").unwrap().problem,
            Some(FileProblem::Missing)
        );
        assert!(opened.index.released.is_empty());
        assert!(!only.host_exists());
        assert_eq!(opened.index.unclaimed.len(), 1);
        assert_eq!(
            opened.index.unclaimed[0].file.as_ref().unwrap().path,
            "a.txt"
        );

        // Missing before, it does not count again: nothing new is unclaimed.
        let mut opened = opened;
        flush_index(&store.dir, &mut opened).unwrap();
        assert!(!newly_missing(&store.dir, &opened.index));
    }

    #[test]
    fn newly_missing_reads_without_moving_anything() {
        let store = Store::new();
        let mut opened = store.open();
        store.write(&mut opened, "a.txt", b"first");
        assert!(!newly_missing(&store.dir, &opened.index));
        let blob = store.blob_of(&opened, "a.txt");
        let parked = store.dir.join("parked");
        crate::host_fs::replace_unflushed(&blob, &parked).unwrap();
        assert!(newly_missing(&store.dir, &opened.index));
        assert!(!store.unclaimed().host_exists());
        crate::host_fs::replace_unflushed(&parked, &blob).unwrap();
        assert!(!newly_missing(&store.dir, &opened.index));
    }

    #[test]
    fn an_unclaimed_blob_whose_key_copy_is_good_does_not_turn_the_pass_on() {
        let store = Store::new();
        store.made_and_recorded();
        let opened = store.settle(Vec::new());
        assert_eq!(opened.index.unclaimed.len(), 1);
        assert!(!opened.index.key_copies_due);
        let path = store.unclaimed().join(&opened.index.unclaimed[0].name);
        assert!(!key_copy_behind(&path, &opened.keys));
        // A blob of this vault behind the header turns it on.
        let mut bytes = crate::host_fs::read(&path).unwrap();
        assert!(bytes.len() as u64 > KEY_COPY_LEN);
        bytes[0] = b'X';
        crate::host_fs::write(&path, &bytes).unwrap();
        assert!(key_copy_behind(&path, &opened.keys));
    }

    /// `a.txt` sealed as `first`, then changed in place to `FIRST`. Returns its
    /// blob and that blob's bytes before the change.
    fn changed_in_place(store: &Store) -> (PathBuf, Vec<u8>) {
        let blob = sealed_and_recorded(store);
        let older = crate::host_fs::read(&blob).unwrap();
        let mut opened = store.open();
        write_logical_range(
            &store.dir,
            &opened.keys,
            &mut opened.index,
            "a.txt",
            0,
            b"FIRST",
        )
        .unwrap();
        flush_index(&store.dir, &mut opened).unwrap();
        (blob, older)
    }

    /// The place of `blob` in the shard folder `folder` of `data/`, made.
    fn in_folder(store: &Store, folder: &str, blob: &Path) -> PathBuf {
        let folder = store.dir.join(DATA_DIR_NAME).join(folder);
        crate::host_fs::create_dir_all(&folder).unwrap();
        folder.join(blob.file_name().unwrap())
    }

    /// A shard folder that is not the one of `blob`.
    fn other_folder(blob: &Path) -> &'static str {
        if blob.parent().unwrap().ends_with("00") {
            "01"
        } else {
            "00"
        }
    }

    /// Open and settle, with how many blobs went back and how many the walk
    /// counts for `unclaimed/` beforehand.
    fn settle_counted(store: &Store) -> (OpenedStore, usize, usize) {
        let mut opened = store.open();
        let unnamed = count_unnamed(&store.dir, &opened.keys, &opened.index);
        let settled = settle_unclaimed(&store.dir, &opened.keys, &mut opened.index, &Vec::new);
        (opened, settled.returned, unnamed)
    }

    #[test]
    fn a_blob_in_another_folder_goes_back_to_its_place() {
        let store = Store::new();
        let blob = sealed_and_recorded(&store);
        let moved = in_folder(&store, other_folder(&blob), &blob);
        crate::host_fs::rename_unflushed(&blob, &moved).unwrap();
        assert!(!newly_missing(&store.dir, &store.open().index));

        let (opened, returned, unnamed) = settle_counted(&store);
        assert_eq!((returned, unnamed), (1, 0));
        assert!(blob.host_exists() && !moved.host_exists());
        assert_eq!(opened.index.find("a.txt").unwrap().problem, None);
        assert_eq!(store.read(&opened, "a.txt"), b"first");
        assert!(opened.index.unclaimed.is_empty());
        assert!(!store.unclaimed().host_exists());

        // Nothing is said again, also after a stop that came before a seal.
        let (opened, returned, _) = settle_counted(&store);
        assert_eq!(returned, 0);
        assert_eq!(store.read(&opened, "a.txt"), b"first");
    }

    /// A blob right in `data/`, a folder above its own, goes back too, one no
    /// file names is unclaimed, and anything else there stays.
    #[test]
    fn a_blob_beside_the_shard_folders_is_looked_at_like_any_other() {
        let store = Store::new();
        let blob = sealed_and_recorded(&store);
        let data = store.dir.join(DATA_DIR_NAME);
        let moved = data.join(blob.file_name().unwrap());
        crate::host_fs::rename_unflushed(&blob, &moved).unwrap();
        let unnamed_blob = data.join(format!("{}{BLOB_FILE_SUFFIX}", Uuid::new_v4()));
        let other = data.join("notes.txt");
        for file in [&unnamed_blob, &other] {
            crate::host_fs::write(file, b"put here by hand").unwrap();
        }
        assert!(!newly_missing(&store.dir, &store.open().index));

        let (opened, returned, unnamed) = settle_counted(&store);
        assert_eq!((returned, unnamed), (1, 1));
        assert!(blob.host_exists() && !moved.host_exists());
        assert_eq!(store.read(&opened, "a.txt"), b"first");
        assert!(!unnamed_blob.host_exists() && other.host_exists());
        assert_eq!(opened.index.unclaimed.len(), 1);
    }

    /// A blob whose key copy is behind the header turns the pass on once it is
    /// back.
    #[test]
    fn a_blob_that_goes_back_behind_the_header_turns_the_pass_on() {
        let store = Store::new();
        let blob = sealed_and_recorded(&store);
        let moved = in_folder(&store, other_folder(&blob), &blob);
        let mut bytes = crate::host_fs::read(&blob).unwrap();
        bytes[0] = b'X';
        crate::host_fs::write(&moved, &bytes).unwrap();
        crate::host_fs::remove_file(&blob).unwrap();

        let (opened, returned, _) = settle_counted(&store);
        assert_eq!(returned, 1);
        assert!(opened.index.key_copies_due);
    }

    /// The place of the file is taken by its own blob, so the other one is
    /// unclaimed, and nothing is said about a blob that went back.
    #[test]
    fn a_second_blob_in_another_folder_is_unclaimed() {
        let store = Store::new();
        let (blob, older) = changed_in_place(&store);
        let second = in_folder(&store, other_folder(&blob), &blob);
        crate::host_fs::write(&second, &older).unwrap();

        let (opened, returned, unnamed) = settle_counted(&store);
        assert_eq!((returned, unnamed), (0, 1));
        assert!(blob.host_exists() && !second.host_exists());
        assert_eq!(store.read(&opened, "a.txt"), b"FIRST");
        assert_eq!(opened.index.unclaimed.len(), 1);
    }

    /// An older copy of the file, in another folder while the file's own blob is
    /// gone, does not open as the file: it stays unclaimed under the name its
    /// record gives, unlock after unlock.
    #[test]
    fn an_older_copy_in_another_folder_is_unclaimed_and_stays_so() {
        let store = Store::new();
        let (blob, older) = changed_in_place(&store);
        crate::host_fs::remove_file(&blob).unwrap();
        let copy = in_folder(&store, other_folder(&blob), &blob);
        crate::host_fs::write(&copy, &older).unwrap();

        for unlock in 0..2 {
            let (mut opened, returned, unnamed) = settle_counted(&store);
            assert_eq!((returned, unnamed), (0, usize::from(unlock == 0)));
            assert!(!blob.host_exists() && !copy.host_exists());
            assert_eq!(
                opened.index.find("a.txt").unwrap().problem,
                Some(FileProblem::Missing)
            );
            let unclaimed = &opened.index.unclaimed;
            assert_eq!(unclaimed.len(), 1);
            assert_eq!(unclaimed[0].file.as_ref().unwrap().path, "a.txt");
            flush_index(&store.dir, &mut opened).unwrap();
        }
    }

    /// Two blobs of the file's id in folders that are not its own: the one that
    /// opens as the file goes back, the other is unclaimed.
    #[test]
    fn of_two_blobs_out_of_place_the_one_that_opens_goes_back() {
        let store = Store::new();
        let (blob, older) = changed_in_place(&store);
        let folders: Vec<&str> = ["00", "01", "02"]
            .into_iter()
            .filter(|folder| !blob.parent().unwrap().ends_with(folder))
            .collect();
        let first = in_folder(&store, folders[0], &blob);
        crate::host_fs::write(&first, &older).unwrap();
        crate::host_fs::rename_unflushed(&blob, in_folder(&store, folders[1], &blob)).unwrap();

        let (opened, returned, unnamed) = settle_counted(&store);
        assert_eq!((returned, unnamed), (1, 1));
        assert_eq!(store.read(&opened, "a.txt"), b"FIRST");
        assert_eq!(opened.index.unclaimed.len(), 1);
    }

    /// The shard folder named in capitals: the same folder on a system that
    /// does not tell case apart, where the blob is in its place and nothing
    /// moves, and another one elsewhere, where the blob goes back.
    #[test]
    fn a_shard_folder_in_capitals_keeps_every_file_readable() {
        let store = Store::new();
        let mut opened = store.open();
        // Until a folder name holds a letter.
        let blob = (0..)
            .find_map(|at| {
                let name = format!("{at}.txt");
                store.write(&mut opened, &name, b"first");
                let blob = store.blob_of(&opened, &name);
                let folder = blob.parent()?.file_name()?.to_str()?.to_string();
                (folder != folder.to_ascii_uppercase()).then_some((name, blob))
            })
            .unwrap();
        let (name, blob) = blob;
        let own = blob.parent().unwrap();
        let folder = own.file_name().unwrap().to_str().unwrap();
        let capitals = own.with_file_name(folder.to_ascii_uppercase());
        // Two steps, since one that changes only the case may do nothing.
        let aside = own.with_file_name("aside");
        crate::host_fs::rename_unflushed(own, &aside).unwrap();
        crate::host_fs::rename_unflushed(&aside, &capitals).unwrap();
        let told_apart = !blob.host_exists();

        let (opened, returned, unnamed) = settle_counted(&store);
        assert_eq!((returned, unnamed), (usize::from(told_apart), 0));
        assert_eq!(store.read(&opened, &name), b"first");
        assert!(opened.index.unclaimed.is_empty());
        assert!(opened
            .index
            .nodes()
            .iter()
            .all(|node| node.problem.is_none()));
    }

    /// What has a blob's name and is no regular file is no blob: the file reads
    /// as missing, and the folder or link stays as it is.
    #[test]
    fn a_folder_with_the_name_of_a_blob_is_not_its_file() {
        let store = Store::new();
        let blob = sealed_and_recorded(&store);
        let kept = in_folder(&store, other_folder(&blob), &blob);
        crate::host_fs::rename_unflushed(&blob, &kept).unwrap();
        crate::host_fs::create_dir_all(&blob).unwrap();

        // The blob found elsewhere is the file's, and its place is taken.
        let (opened, returned, _) = settle_counted(&store);
        assert_eq!(returned, 0);
        assert!(blob.host_is_dir());
        assert_eq!(
            opened.index.find("a.txt").unwrap().problem,
            Some(FileProblem::Missing)
        );
        assert_eq!(opened.index.unclaimed.len(), 1);
    }

    /// While the folder of a blob cannot be listed, nothing says its place is
    /// empty.
    #[cfg(unix)]
    #[test]
    fn nothing_moves_while_the_folder_of_the_blob_cannot_be_listed() {
        let store = Store::new();
        let blob = sealed_and_recorded(&store);
        let moved = in_folder(&store, other_folder(&blob), &blob);
        crate::host_fs::rename_unflushed(&blob, &moved).unwrap();
        let own = blob.parent().unwrap();
        crate::host_fs::remove_dir(own).unwrap();
        std::os::unix::fs::symlink("/nowhere", own).unwrap();

        let (opened, returned, unnamed) = settle_counted(&store);
        assert_eq!((returned, unnamed), (0, 0));
        assert!(moved.host_exists());
        assert_eq!(opened.index.find("a.txt").unwrap().problem, None);
        assert!(opened.index.unclaimed.is_empty());
    }

    /// Two unclaimed blobs carry the file's id: the one whose first chunk opens as
    /// the file's goes back, though its number comes later.
    #[test]
    fn the_unclaimed_blob_that_opens_as_the_file_goes_back_when_two_carry_its_id() {
        let store = Store::new();
        let (blob, older) = changed_in_place(&store);
        let first = blob.file_name().unwrap().to_str().unwrap().to_string();
        let id = first.strip_suffix(BLOB_FILE_SUFFIX).unwrap();
        let second = format!("{id}.2{BLOB_FILE_SUFFIX}");
        crate::host_fs::create_dir_all(store.unclaimed()).unwrap();
        crate::host_fs::write(store.unclaimed().join(&first), &older).unwrap();
        crate::host_fs::replace_unflushed(&blob, store.unclaimed().join(&second)).unwrap();
        assert_eq!(
            (unclaimed_number(&first), unclaimed_number(&second)),
            (1, 2)
        );

        let opened = store.settle(Vec::new());
        assert_eq!(store.read(&opened, "a.txt"), b"FIRST");
        assert_eq!(opened.index.find("a.txt").unwrap().problem, None);
        assert!(!store.unclaimed().join(&second).host_exists());
        assert!(
            store.unclaimed().join(&first).host_exists(),
            "the older copy stays unclaimed"
        );
    }

    #[test]
    fn a_record_keeps_its_name_when_its_blob_came_back_to_data() {
        let store = Store::new();
        let blob = store.made_and_recorded();
        let id = blob.file_stem().unwrap().to_str().unwrap().to_string();
        // Another file already used the first name, so the blob moves to `unclaimed/` as
        // `<id>.2.blob`.
        let first = format!("{id}{BLOB_FILE_SUFFIX}");
        crate::host_fs::create_dir_all(store.unclaimed()).unwrap();
        crate::host_fs::write(store.unclaimed().join(&first), vec![7u8; 64]).unwrap();
        let mut opened = store.settle(Vec::new());
        let unclaimed = opened
            .index
            .unclaimed
            .iter()
            .find(|entry| entry.file.is_some())
            .unwrap()
            .clone();
        assert_eq!(unclaimed.name, format!("{id}.2{BLOB_FILE_SUFFIX}"));
        // The stray file goes, as the person's delete takes it.
        crate::host_fs::remove_file(store.unclaimed().join(&first)).unwrap();
        opened.index.unclaimed.retain(|entry| entry.name != first);
        flush_index(&store.dir, &mut opened).unwrap();
        // A put back moved it into `data/`, and its seal never came.
        let mut putting_back = opened.index.clone();
        let names = std::slice::from_ref(&unclaimed.name);
        put_back_unclaimed(&store.dir, &mut putting_back, names).unwrap();
        assert!(blob.host_exists());

        let opened = store.settle(Vec::new());
        assert!(!blob.host_exists());
        assert_eq!(opened.index.unclaimed, vec![unclaimed.clone()]);
        assert!(store.unclaimed().join(&unclaimed.name).host_exists());
    }

    /// Nobody reviews the app's own file: the walk lists it as released by
    /// its name in `unclaimed/`, and asks for the seal that takes it out.
    #[test]
    fn an_unclaimed_blob_of_an_internal_file_is_listed_as_released() {
        let store = Store::new();
        let mut opened = store.open();
        store.write(&mut opened, "a.txt", b"first");
        let previous = crate::host_fs::read(index_path(&store.dir)).unwrap();
        let (_, made) = write_logical_file(
            &store.dir,
            &opened.keys,
            &mut opened.index,
            INTERNAL_WORKSPACE_FILE,
            b"{}",
        )
        .unwrap();
        made.sync_before_index(&mut opened.records()).unwrap();
        let layout = store.blob_of(&opened, INTERNAL_WORKSPACE_FILE);
        let name = layout.file_name().unwrap().to_str().unwrap().to_string();
        store.put_index(&previous);

        let mut opened = store.open();
        let settled = settle_unclaimed(&store.dir, &opened.keys, &mut opened.index, &Vec::new);
        assert!(settled.seal, "the walk asks for a seal");
        assert!(!layout.host_exists());
        assert!(opened.index.unclaimed.is_empty());
        assert_eq!(
            opened.index.released,
            [ReleasedBlob {
                name: name.clone(),
                layout: None,
            }]
        );
        assert!(store.unclaimed().join(&name).host_exists());

        // The next unlock before that seal leaves it listed, and records
        // nothing to review.
        flush_index(&store.dir, &mut opened).unwrap();
        let opened = store.settle(Vec::new());
        assert!(opened.index.unclaimed.is_empty());
        assert_eq!(opened.index.released.len(), 1);
    }

    #[test]
    fn a_record_whose_file_is_gone_is_dropped() {
        let store = Store::new();
        let piece = blob_path(&store.dir, "00000000-0000-4000-8000-000000000099").unwrap();
        crate::host_fs::create_dir_all(piece.parent().unwrap()).unwrap();
        crate::host_fs::write(&piece, vec![7u8; 64]).unwrap();
        let mut opened = store.settle(Vec::new());
        flush_index(&store.dir, &mut opened).unwrap();
        let name = opened.index.unclaimed[0].name.clone();
        crate::host_fs::remove_file(store.unclaimed().join(name)).unwrap();

        let opened = store.settle(Vec::new());
        assert!(opened.index.unclaimed.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_data_shard_is_not_traversed() {
        let store = Store::new();
        let outside = tempfile::tempdir().unwrap();
        let victim_id = "ab000000-0000-4000-8000-000000000001";
        let victim = outside
            .path()
            .join(format!("{victim_id}{BLOB_FILE_SUFFIX}"));
        std::fs::write(&victim, b"outside-victim-bytes").unwrap();

        let data = store.dir.join(DATA_DIR_NAME);
        crate::host_fs::create_dir_all(&data).unwrap();
        let shard_link = data.join("ab");
        std::os::unix::fs::symlink(outside.path(), &shard_link).unwrap();

        let opened = store.settle(Vec::new());
        assert!(opened.index.unclaimed.is_empty());
        assert!(
            victim.exists(),
            "outside file must not be moved to unclaimed/"
        );
        assert_eq!(std::fs::read(&victim).unwrap(), b"outside-victim-bytes");
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_unclaimed_dir_is_not_traversed_or_written() {
        let store = Store::new();
        let outside = tempfile::tempdir().unwrap();
        let outside_blob = outside.path().join(format!(
            "00000000-0000-4000-8000-000000000077{BLOB_FILE_SUFFIX}"
        ));
        std::fs::write(&outside_blob, b"outside-file").unwrap();

        std::os::unix::fs::symlink(outside.path(), store.unclaimed()).unwrap();

        let piece = blob_path(&store.dir, "00000000-0000-4000-8000-000000000088").unwrap();
        crate::host_fs::create_dir_all(piece.parent().unwrap()).unwrap();
        crate::host_fs::write(&piece, vec![5u8; 32]).unwrap();

        let opened = store.settle(Vec::new());
        assert!(opened.index.unclaimed.is_empty());
        assert!(
            piece.exists(),
            "unnamed blob must not be moved through symlinked unclaimed/"
        );
        assert_eq!(unclaimed_disk_bytes(&store.dir).unwrap(), 0);
        assert!(outside_blob.exists());
    }
}
