//! What an open vault does with a blob it lets go of: the blob of a file
//! deleted or replaced, the old blob a pack replaces, an unclaimed blob deleted
//! for good.
//!
//! The seal that drops a blob lists it as released ([`VaultIndex::released`]),
//! with where its pieces were then. After a seal that flushed, each entry is
//! taken out by the vault's Overwriting mode, read from `vault_settings.toml` then
//! ([`overwrite_mode`]):
//!
//! - Don't overwrite removes the blob;
//! - Overwrite the keys strips it, makes the strip durable, then removes it.
//!   The strip overwrites the key copy, the block that holds each piece's
//!   nonce, and every byte no live piece covers: old pieces, records, the
//!   tail, and of the filler before the newest record the block at each of
//!   its slots ([`layout_ranges`]). What stays is ciphertext no key opens;
//! - Overwrite everything strips it the same way, makes the strip durable,
//!   then moves it into the waiting folder ([`move_into_waiting`]), whose
//!   every byte the next normal close overwrites (`vault::erase`).
//!
//! A blob no sealed layout describes (an unclaimed blob, a blob a password change
//! released before it made it) is stripped as far as its newest record and
//! its grid tell ([`recorded_ranges`]), and waits in the waiting folder in
//! both modes that overwrite.
//!
//! An entry leaves the list once its blob is gone and its folder flushed, or
//! moved and both folders flushed. One still in place stays listed for the
//! next seal that flushes, and the log says `vault_released_kept`. One gone
//! with no flush that shows it stays listed in every seal of the session and
//! is not tried again ([`VaultIndex::released_unflushed`]), so a power cut
//! that brings it back still finds it released; the log says
//! `vault_released_unflushed`.
//!
//! A stop removes every entry not stripped yet with no overwrite, and the job
//! ends as the stop ended it ([`Job::end_as_stopped`]): the file manager's
//! delete answers so. A close of the vault told to hurry (Close now) does the
//! same. The delete is sealed before any of this, so nothing comes back.
//! `store/` never calls the delete engine: this module does.

use std::collections::{HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::thread::JoinHandle;

use uuid::Uuid;

use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::renames::Renames;
use crate::session::Job;
use crate::settings::load_vault_settings;
use crate::store::{
    blob_path, chunk_layout, layout_ranges, move_into_waiting, newest_record, read_record,
    recorded_ranges, remove_empty_unclaimed, unclaimed_blob_id, unclaimed_dir, BlobLayout, Keyring,
    ReleasedBlob, StoreAnchor, VaultIndex,
};

use super::erase::{DeleteMode, Eraser, Then};

/// The vault's Overwriting mode (`[security] overwrite`) as its `vault_settings.toml`
/// says now, or the default when it does not read.
pub(crate) fn overwrite_mode(vault_dir: &Path) -> DeleteMode {
    load_vault_settings(vault_dir).map_or(DeleteMode::default(), |settings| {
        settings.security.overwrite
    })
}

/// Take out what `index` lists as released after a seal of it that flushed,
/// by `mode`, as the module documentation says: a blob of `data/` by its
/// file id, one of `unclaimed/` by its name. `keys` reads the records of a blob no
/// sealed layout describes. The job's stop, and a close of this vault told to
/// hurry, end the strips where they are. Nothing is taken out of a store that
/// is no longer the one `anchor` holds.
pub(crate) fn take_out_released(
    anchor: &StoreAnchor,
    index: &mut VaultIndex,
    keys: &Keyring,
    mode: DeleteMode,
    job: &Job,
) {
    let entries = index.take_released();
    if entries.is_empty() {
        return;
    }
    let store_dir = anchor.store();
    let items: Vec<Item> = entries
        .into_iter()
        .filter_map(|entry| Item::of(store_dir, entry))
        .collect();
    // The close removes each of these folders the take-outs emptied.
    index.vacated.extend(
        items
            .iter()
            .filter(|item| !item.unclaimed)
            .filter_map(|item| item.path.parent().map(Path::to_path_buf)),
    );
    let ends = take_out(anchor, keys, mode, job, items);
    let vault_id = vault_id_of(store_dir);
    log_count(&vault_id, "vault_released_kept", ends.stayed.len());
    log_count(&vault_id, "vault_released_unflushed", ends.unsure.len());
    index
        .released_unflushed
        .extend(ends.unsure.iter().map(|entry| entry.name.clone()));
    index.list_released(ends.stayed.into_iter().chain(ends.unsure));
}

fn is_symlink(path: &Path) -> bool {
    crate::host_fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink())
}

/// Delete the unclaimed blobs `names` for good, by `mode`: Don't overwrite
/// removes each; the modes that overwrite strip each as far as its record
/// tells and move it into the waiting folder. A record leaves `index` once its
/// blob is gone or going, or its move is on the disk; the next unlock lists one
/// that comes back. A blob that stays keeps its record, and the first failure
/// is the error. A name `unclaimed/` does not hold is skipped. Nothing is
/// sealed: a record whose file is gone is dropped by the next unlock.
pub(crate) fn delete_unclaimed(
    anchor: &StoreAnchor,
    index: &mut VaultIndex,
    keys: &Keyring,
    names: &[String],
    mode: DeleteMode,
    job: &Job,
) -> Result<()> {
    let store_dir = anchor.store();
    let unclaimed = unclaimed_dir(store_dir);
    if is_symlink(&unclaimed) {
        return Err(UprivError::VaultStoreInvalid {
            path: unclaimed,
            detail: "unclaimed directory is a symlink".into(),
        });
    }
    let items = names
        .iter()
        .filter(|name| index.unclaimed.iter().any(|entry| &entry.name == *name))
        .filter_map(|name| {
            let entry = ReleasedBlob {
                name: name.clone(),
                layout: None,
            };
            Item::of(store_dir, entry)
        })
        .collect();
    let ends = take_out(anchor, keys, mode, job, items);
    let unsure = ends.unsure.iter().map(|entry| &entry.name);
    let gone: HashSet<&str> = ends.gone.iter().chain(unsure).map(String::as_str).collect();
    index
        .unclaimed
        .retain(|entry| !gone.contains(&entry.name.as_str()));
    match ends.error {
        Some(error) if !ends.stayed.is_empty() => Err(error),
        _ => Ok(()),
    }
}

/// A released blob, and where it is.
struct Item {
    entry: ReleasedBlob,
    path: PathBuf,
    /// Its file id, which names it in the waiting folder.
    id: Uuid,
    /// It is in `unclaimed/`.
    unclaimed: bool,
}

impl Item {
    /// `None` for a name that is no blob of this store.
    fn of(store_dir: &Path, entry: ReleasedBlob) -> Option<Self> {
        let (path, id, unclaimed) = match unclaimed_blob_id(&entry.name) {
            Some(id) => {
                let unclaimed = unclaimed_dir(store_dir);
                if is_symlink(&unclaimed) {
                    return None;
                }
                (unclaimed.join(&entry.name), id, true)
            }
            None => {
                let id = Uuid::parse_str(&entry.name).ok()?;
                if is_symlink(&store_dir.join(crate::store::DATA_DIR_NAME)) {
                    return None;
                }
                let path = blob_path(store_dir, &entry.name).ok()?;
                if path.parent().is_some_and(is_symlink) {
                    return None;
                }
                (path, id, false)
            }
        };
        Some(Self {
            entry,
            path,
            id,
            unclaimed,
        })
    }

    /// The layout its newest record gives the file it holds.
    fn record_layout(&self, keys: &Keyring) -> Option<BlobLayout> {
        let record = read_record(&self.path, &self.id.to_string(), keys, false)?;
        chunk_layout(&record.node)
    }
}

/// Where the items of one take-out ended.
#[derive(Default)]
struct Ends {
    /// Gone for good, by name: removed, or moved into the waiting folder, and
    /// on the disk. A blob already gone counts.
    gone: Vec<String>,
    /// Still in place.
    stayed: Vec<ReleasedBlob>,
    /// Gone with no flush that shows it.
    unsure: Vec<ReleasedBlob>,
    /// The first failure.
    error: Option<UprivError>,
}

impl Ends {
    fn failed(&mut self, error: impl Into<UprivError>) {
        self.error.get_or_insert(error.into());
    }
}

fn take_out(
    anchor: &StoreAnchor,
    keys: &Keyring,
    mode: DeleteMode,
    job: &Job,
    items: Vec<Item>,
) -> Ends {
    let mut ends = Ends::default();
    if items.is_empty() {
        return ends;
    }
    let store_dir = anchor.store();
    if let Some(vault_dir) = store_dir.parent() {
        job.follow_close_of(vault_dir);
    }
    let unclaimed = items.iter().any(|item| item.unclaimed);
    if mode.overwrites() {
        strip(anchor, keys, mode, job, items, &mut ends);
    } else {
        remove(anchor, items, &mut ends);
    }
    if unclaimed {
        remove_empty_unclaimed(store_dir);
    }
    ends
}

/// Don't overwrite: remove each blob, then flush the folders that named them.
fn remove(anchor: &StoreAnchor, items: Vec<Item>, ends: &mut Ends) {
    let mut changed = Renames::default();
    let mut removed = Vec::new();
    for item in items {
        if let Err(lost) = anchor.recheck(true) {
            ends.failed(lost);
            ends.stayed.push(item.entry);
            continue;
        }
        match crate::host_fs::remove_file(&item.path) {
            Ok(()) => {
                changed.name_changed(&item.path);
                removed.push(item.entry);
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                ends.gone.push(item.entry.name)
            }
            Err(error) => {
                ends.failed(error);
                ends.stayed.push(item.entry);
            }
        }
    }
    settle_names(changed, removed, ends);
}

/// The modes that overwrite: strip each blob, make the strips durable, then
/// remove it or move it into the waiting folder. After a stop, what was not
/// stripped yet is removed with no overwrite ([`remove_fast`]).
fn strip(
    anchor: &StoreAnchor,
    keys: &Keyring,
    mode: DeleteMode,
    job: &Job,
    items: Vec<Item>,
    ends: &mut Ends,
) {
    let store_dir = anchor.store();
    let mut eraser = Eraser::new(job);
    let mut handed: Vec<Item> = Vec::new();
    let mut left: Vec<Item> = Vec::new();
    let mut failed = false;
    let mut stopped = false;
    let mut items = items.into_iter();
    for item in items.by_ref() {
        if let Err(lost) = anchor.recheck(true) {
            failed = true;
            ends.failed(lost);
            ends.stayed.push(item.entry);
            continue;
        }
        // A blob no sealed layout describes waits for the overwrite of every
        // byte in both modes.
        let then = match (mode, &item.entry.layout) {
            (DeleteMode::Keys, Some(_)) => Then::Remove,
            _ => Then::Keep,
        };
        // The blob's last footer, read from the file the strip has open,
        // says where its filler ends.
        let stripped = match &item.entry.layout {
            Some(layout) => eraser.ranges(
                &item.path,
                |file, len| {
                    layout_ranges(layout, len, newest_record(file, len))
                        .unwrap_or_else(|| vec![(0, len)])
                },
                then,
            ),
            None => eraser.ranges(
                &item.path,
                |file, len| {
                    let record = item.record_layout(keys);
                    recorded_ranges(record.as_ref(), len, newest_record(file, len))
                },
                then,
            ),
        };
        match stripped {
            Ok(()) => handed.push(item),
            Err(UprivError::JobStopped) => {
                stopped = true;
                job.end_as_stopped();
                left.push(item);
                break;
            }
            Err(error) => {
                failed = true;
                ends.failed(error);
                handed.push(item);
            }
        }
    }
    left.extend(items);
    if stopped {
        let pending: HashSet<PathBuf> = eraser.discard_batch().into_iter().collect();
        let kept: HashSet<PathBuf> = eraser.take_kept().into_iter().collect();
        for item in handed {
            if pending.contains(&item.path) || kept.contains(&item.path) {
                left.push(item);
            } else if !failed {
                ends.gone.push(item.entry.name);
            } else {
                match crate::host_fs::symlink_metadata(&item.path) {
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {
                        ends.unsure.push(item.entry)
                    }
                    _ => ends.stayed.push(item.entry),
                }
            }
        }
        remove_fast(store_dir, left, ends);
        return;
    }
    if let Err(error) = eraser.settle() {
        failed = true;
        ends.failed(error);
    }
    let kept: HashSet<PathBuf> = eraser.take_kept().into_iter().collect();
    for item in handed {
        if kept.contains(&item.path) {
            left.push(item);
        } else if !failed {
            ends.gone.push(item.entry.name);
        } else {
            // After a failure only the disk tells what the engine did with it.
            match crate::host_fs::symlink_metadata(&item.path) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    ends.unsure.push(item.entry)
                }
                _ => ends.stayed.push(item.entry),
            }
        }
    }
    move_into_waiting_all(store_dir, left, ends);
}

/// Above this count, a stopped delete unlinks the remaining blobs on a
/// background thread so Stop returns immediately even for huge folders.
const FAST_UNLINK_SYNC_MAX: usize = 64;

static FAST_UNLINK: LazyLock<Mutex<HashMap<PathBuf, Vec<JoinHandle<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Wait for any background unlinks started by a stopped delete in `store_dir`.
/// Called on close before removing vacated shard folders and writing backups.
pub(crate) fn finish_fast_unlinks(store_dir: &Path) {
    let handles = {
        let mut map = FAST_UNLINK
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        map.remove(store_dir).unwrap_or_default()
    };
    for handle in handles {
        let _ = handle.join();
    }
}

/// Stopped overwrite: unlink each remaining blob without overwriting or
/// flushing shard folders. Large batches run on a background thread so Stop
/// returns right away; `close_vault` joins them before backing up. The
/// released ones stay listed, and the next open takes out what a crash or a
/// file in use left behind.
fn remove_fast(store_dir: &Path, items: Vec<Item>, ends: &mut Ends) {
    if items.is_empty() {
        return;
    }
    if items.len() > FAST_UNLINK_SYNC_MAX {
        let (paths, entries): (Vec<PathBuf>, Vec<ReleasedBlob>) = items
            .into_iter()
            .map(|item| (item.path, item.entry))
            .unzip();
        let anchor = StoreAnchor::open(store_dir);
        if let Ok(handle) = std::thread::Builder::new()
            .name("upriv-fast-unlink".into())
            .spawn(move || {
                for path in paths {
                    if anchor.recheck(true).is_err() {
                        break;
                    }
                    let _ = crate::host_fs::remove_file(&path);
                }
            })
        {
            let mut map = FAST_UNLINK
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            let entry = map.entry(store_dir.to_path_buf()).or_default();
            entry.retain(|existing| !existing.is_finished());
            entry.push(handle);
            ends.unsure.extend(entries);
        } else {
            // No thread to be had: the next seal that flushes tries again.
            ends.stayed.extend(entries);
        }
        return;
    }
    for item in items {
        match crate::host_fs::remove_file(&item.path) {
            Ok(()) => ends.gone.push(item.entry.name),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                ends.gone.push(item.entry.name)
            }
            Err(error) => {
                ends.failed(error);
                ends.stayed.push(item.entry);
            }
        }
    }
}

/// Move each blob into the waiting folder, then flush the moves.
fn move_into_waiting_all(store_dir: &Path, items: Vec<Item>, ends: &mut Ends) {
    if items.is_empty() {
        return;
    }
    let mut made = false;
    let mut moves = Renames::default();
    let mut moved = Vec::new();
    for item in items {
        match move_into_waiting(&item.path, store_dir, item.id, &mut made, &mut moves) {
            Ok(_) => moved.push(item.entry),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                ends.gone.push(item.entry.name)
            }
            Err(error) => {
                ends.failed(error);
                ends.stayed.push(item.entry);
            }
        }
    }
    settle_names(moves, moved, ends);
}

/// The blobs `done` left the folders `changed` holds: each is gone once
/// `changed` is flushed, and unsure when that fails.
fn settle_names(mut changed: Renames, done: Vec<ReleasedBlob>, ends: &mut Ends) {
    match changed.flush() {
        Ok(()) => ends.gone.extend(done.into_iter().map(|entry| entry.name)),
        Err(error) => {
            ends.failed(error);
            ends.unsure.extend(done);
        }
    }
}

fn vault_id_of(store_dir: &Path) -> String {
    store_dir
        .parent()
        .and_then(|vault_dir| vault_dir.file_name())
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_string()
}

/// One line with how many entries ended as `event` says, when any did.
fn log_count(vault_id: &str, event: &str, count: usize) {
    if count == 0 {
        return;
    }
    let count = count.to_string();
    log_event(
        LogLevel::Warn,
        event,
        &[("id", vault_id), ("count", count.as_str())],
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;
    use crate::paths::{DataFolder, ERASING_DIR_NAME, STORE_DIR_NAME};
    #[cfg(unix)]
    use crate::session::stop_job;
    use crate::session::with_open_session;
    use crate::store::{
        create_empty_store, delete_logical_path, flush_index, open_store, write_logical_file,
        OpenedStore, VaultNode, CHUNK_SIZE, KEY_COPY_LEN,
    };
    #[cfg(unix)]
    use crate::test_support::test_job_id;
    #[cfg(unix)]
    use crate::test_support::OTHER_KDF;
    use crate::test_support::{open_vault_overwriting, patterned, FAST_KDF};
    use crate::vault::close_vault;
    use crate::vault::fs::{fs_flush, fs_read_file, fs_truncate, fs_write_file, fs_write_range};

    /// The tests that read bytes through a second name of each file, which
    /// these build.
    #[cfg(unix)]
    use {
        crate::paths::UNCLAIMED_DIR_NAME,
        crate::session::ClosingGuard,
        crate::store::INTERNAL_WORKSPACE_FILE,
        crate::test_support::{keep_file, KeptFile},
        crate::vault::fs::{fs_delete, fs_unclaimed_delete, fs_unclaimed_list},
        crate::vault::open_vault,
        std::sync::atomic::Ordering,
    };

    const PW: &[u8] = b"pass-word-ok";
    /// Bytes a piece adds to its plaintext: its nonce and its tag.
    const PIECE_OVERHEAD: u64 = 24 + 16;
    const CHUNK: u64 = CHUNK_SIZE as u64;

    /// What a strip of the blob whose bytes are `before` and whose live pieces
    /// `node` gives overwrites, worked out from the layout rule: its key copy,
    /// the 4096-byte blocks of each piece's nonce, and every byte from the key
    /// copy's end on that no live piece covers, but the filler before its
    /// newest record, of which only the block at each slot of the last
    /// piece's grid goes.
    fn expected_strip(node: &VaultNode, before: &[u8]) -> Vec<(u64, u64)> {
        let len = before.len() as u64;
        let (_, size, _) = node.as_file().unwrap();
        let mut pieces: Vec<(u64, u64)> = node
            .chunk_offsets()
            .unwrap()
            .iter()
            .enumerate()
            .map(|(at, &offset)| {
                let plain = (size - at as u64 * CHUNK).min(CHUNK);
                (offset, plain + PIECE_OVERHEAD)
            })
            .collect();
        pieces.sort_unstable();
        let block = |offset: u64| {
            let start = offset / 4096 * 4096;
            (start, (offset + 24).div_ceil(4096) * 4096 - start)
        };
        let mut ranges = vec![(0, KEY_COPY_LEN)];
        let mut cursor = KEY_COPY_LEN;
        for &(offset, piece) in &pieces {
            ranges.push((cursor, offset - cursor));
            ranges.push(block(offset));
            cursor = offset + piece;
        }
        let newest = crate::store::newest_record(&mut std::io::Cursor::new(before), len);
        match newest.and_then(|newest| newest.filler(node.filler_at)) {
            Some((start, end)) => {
                ranges.push((cursor, start - cursor));
                let spacing = CHUNK + PIECE_OVERHEAD;
                let mut slot = pieces.last().unwrap().0 + spacing;
                while slot < end {
                    if slot >= start {
                        ranges.push(block(slot));
                    }
                    slot += spacing;
                }
                ranges.push((end, len - end));
            }
            None => ranges.push((cursor, len - cursor)),
        }
        ranges
    }

    /// `before` with `ranges` zeroed.
    fn zeroed(before: &[u8], ranges: &[(u64, u64)]) -> Vec<u8> {
        let mut out = before.to_vec();
        for &(start, len) in ranges {
            let end = (start + len).min(out.len() as u64) as usize;
            out[(start as usize).min(end)..end].fill(0);
        }
        out
    }

    fn vault_dir(root: &DataFolder) -> PathBuf {
        root.vault_dir("notes").unwrap()
    }

    #[cfg(unix)]
    fn erasing(root: &DataFolder) -> PathBuf {
        vault_dir(root).join(ERASING_DIR_NAME)
    }

    fn node_of(root: &DataFolder, path: &str) -> VaultNode {
        with_open_session(&vault_dir(root), |session| {
            Ok(session.index.find(path).unwrap().clone())
        })
        .unwrap()
    }

    fn blob_of(root: &DataFolder, node: &VaultNode) -> PathBuf {
        let store = root.vault_store_dir("notes").unwrap();
        blob_path(&store, node.as_file().unwrap().0).unwrap()
    }

    fn released_names(root: &DataFolder) -> Vec<String> {
        with_open_session(&vault_dir(root), |session| {
            Ok(session
                .index
                .released
                .iter()
                .map(|entry| entry.name.clone())
                .collect())
        })
        .unwrap()
    }

    /// `a.bin`, three full pieces and a short one, written and sealed with
    /// its record. Returns its node, its blob, and the blob's bytes.
    #[cfg(unix)]
    fn sealed_file(root: &DataFolder) -> (VaultNode, PathBuf, Vec<u8>) {
        fs_write_file(root, "notes", "/a.bin", &patterned(3 * CHUNK + 1000, 1)).unwrap();
        let node = node_of(root, "a.bin");
        let blob = blob_of(root, &node);
        let bytes = crate::host_fs::read(&blob).unwrap();
        let last = *node.chunk_offsets().unwrap().last().unwrap();
        assert!(
            bytes.len() as u64 > last + 1000 + PIECE_OVERHEAD,
            "a record follows the pieces"
        );
        (node, blob, bytes)
    }

    /// Overwrite the keys: the deleted file's key copy, the blocks of its
    /// pieces' nonces, and its record are zeros; every other byte is as it
    /// was; nothing waits.
    #[cfg(unix)]
    #[test]
    fn overwrite_the_keys_strips_a_deleted_file_then_removes_it() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        let (node, blob, before) = sealed_file(&root);
        let seen = keep_file(&blob);
        fs_delete(&root, "notes", &["/a.bin".into()], None).unwrap();
        assert!(!blob.host_exists());
        let strip = expected_strip(&node, &before);
        assert_eq!(seen.read(), zeroed(&before, &strip));
        assert!(!erasing(&root).host_exists(), "nothing waits");
        assert!(released_names(&root).is_empty());
        close_vault(&root, "notes").unwrap();
    }

    /// Don't overwrite removes the blob and leaves every byte.
    #[cfg(unix)]
    #[test]
    fn dont_overwrite_removes_a_deleted_file_as_it_is() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::None);
        let (_, blob, before) = sealed_file(&root);
        let seen = keep_file(&blob);
        fs_delete(&root, "notes", &["/a.bin".into()], None).unwrap();
        assert!(!blob.host_exists());
        assert_eq!(seen.read(), before);
        assert!(!erasing(&root).host_exists());
        close_vault(&root, "notes").unwrap();
    }

    /// Overwrite everything strips the blob the same way, then moves it into
    /// the waiting folder under its file id.
    #[cfg(unix)]
    #[test]
    fn overwrite_everything_strips_a_deleted_file_then_moves_it_into_the_waiting_folder() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::All);
        let (node, blob, before) = sealed_file(&root);
        fs_delete(&root, "notes", &["/a.bin".into()], None).unwrap();
        assert!(!blob.host_exists());
        let item = erasing(&root).join(format!("{}.blob", node.as_file().unwrap().0));
        let strip = expected_strip(&node, &before);
        assert_eq!(
            crate::host_fs::read(&item).unwrap(),
            zeroed(&before, &strip)
        );
        assert!(released_names(&root).is_empty());
        close_vault(&root, "notes").unwrap();
    }

    /// A file edited in the session is stripped by the layout its delete
    /// sealed: the old piece the edit replaced is overwritten whole, nonce
    /// included, and only the live pieces' bodies stay.
    #[cfg(unix)]
    #[test]
    fn a_file_edited_in_the_session_loses_every_old_piece_nonce_included() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        fs_write_file(&root, "notes", "/a.bin", &patterned(2 * CHUNK, 2)).unwrap();
        let old_first = node_of(&root, "a.bin").chunk_offsets().unwrap()[0];
        fs_write_range(&root, "notes", "/a.bin", 10, b"edited").unwrap();
        fs_flush(&root, "notes").unwrap();
        let node = node_of(&root, "a.bin");
        assert_ne!(node.chunk_offsets().unwrap()[0], old_first, "placed anew");
        let blob = blob_of(&root, &node);
        let seen = keep_file(&blob);
        let before = seen.read();
        fs_delete(&root, "notes", &["/a.bin".into()], None).unwrap();
        let after = seen.read();
        let strip = expected_strip(&node, &before);
        assert_eq!(after, zeroed(&before, &strip));
        let old = old_first as usize;
        assert!(after[old..old + CHUNK as usize]
            .iter()
            .all(|byte| *byte == 0));
        close_vault(&root, "notes").unwrap();
    }

    /// A seal that does not flush takes nothing out, not even the strip; the
    /// next seal that flushes does.
    #[cfg(unix)]
    #[test]
    fn an_unflushed_seal_takes_nothing_out_and_the_next_one_does() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        let (node, blob, before) = sealed_file(&root);
        let seen = keep_file(&blob);
        crate::paths::fail_folder_flushes(2);
        fs_write_file(&root, "notes", "/a.bin", b"replaced").unwrap();
        crate::paths::fail_folder_flushes(0);
        assert!(blob.host_exists());
        assert_eq!(seen.read(), before);

        fs_write_file(&root, "notes", "/b.txt", b"flushed").unwrap();
        assert!(!blob.host_exists());
        let strip = expected_strip(&node, &before);
        assert_eq!(seen.read(), zeroed(&before, &strip));
        close_vault(&root, "notes").unwrap();
    }

    /// A file emptied under a seal that did not flush, then written again,
    /// keeps its id: the next seal that flushes finds its blob named again,
    /// leaves it, and lists it as rewritten.
    #[test]
    fn a_file_emptied_and_written_again_keeps_its_blob_as_rewritten() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        fs_write_file(&root, "notes", "/a.txt", &patterned(CHUNK + 10, 4)).unwrap();
        let node = node_of(&root, "a.txt");
        let id = node.as_file().unwrap().0.to_string();
        let blob = blob_of(&root, &node);
        crate::paths::fail_folder_flushes(2);
        fs_truncate(&root, "notes", "/a.txt", 0).unwrap();
        crate::paths::fail_folder_flushes(0);
        assert_eq!(released_names(&root), std::slice::from_ref(&id));

        fs_write_range(&root, "notes", "/a.txt", 0, b"again").unwrap();
        fs_flush(&root, "notes").unwrap();
        assert!(blob.host_exists());
        assert_eq!(node_of(&root, "a.txt").as_file().unwrap().0, id);
        assert!(released_names(&root).is_empty());
        let rewritten = with_open_session(&vault_dir(&root), |session| {
            Ok(session.index.rewritten.contains(&id))
        })
        .unwrap();
        assert!(rewritten);
        assert_eq!(fs_read_file(&root, "notes", "/a.txt").unwrap(), b"again");
        close_vault(&root, "notes").unwrap();
    }

    /// A take-out whose strip did not reach the disk keeps its entry; after a
    /// crash, the layout the delete sealed gives the next session the same
    /// strip.
    #[cfg(unix)]
    #[test]
    fn a_take_out_cut_off_is_done_again_from_the_sealed_layout_after_a_crash() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        let (node, blob, before) = sealed_file(&root);
        let seen = keep_file(&blob);
        super::super::erase::fail_batch_flushes(1);
        fs_delete(&root, "notes", &["/a.bin".into()], None).unwrap();
        assert!(blob.host_exists(), "its strip is not on the disk");
        // The power cut loses the strip the cache held, and the session.
        std::fs::write(&blob, &before).unwrap();
        assert!(crate::session::abandon_session(&vault_dir(&root)));

        open_vault(&root, "notes", PW).unwrap();
        assert!(fs_read_file(&root, "notes", "/a.bin").is_err());
        fs_write_file(&root, "notes", "/b.txt", b"next").unwrap();
        assert!(!blob.host_exists());
        let strip = expected_strip(&node, &before);
        assert_eq!(seen.read(), zeroed(&before, &strip));
        close_vault(&root, "notes").unwrap();
    }

    /// A move into the waiting folder whose folders do not flush may not be
    /// on the disk: its entry stays listed through the close's seal, which
    /// does not try it again, and the next session finds it gone.
    #[cfg(unix)]
    #[test]
    fn a_move_whose_folder_flush_fails_stays_listed_until_the_next_session() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::All);
        let (node, blob, _) = sealed_file(&root);
        let id = node.as_file().unwrap().0.to_string();
        crate::paths::fail_name_flushes(1);
        fs_delete(&root, "notes", &["/a.bin".into()], None).unwrap();
        crate::paths::fail_name_flushes(0);
        assert!(!blob.host_exists());
        assert_eq!(released_names(&root), std::slice::from_ref(&id));
        close_vault(&root, "notes").unwrap();
        assert!(!erasing(&root).host_exists(), "the close erased it");
        let store = root.vault_store_dir("notes").unwrap();
        let on_disk = open_store(&store, PW).unwrap();
        let listed: Vec<&str> = on_disk
            .index
            .released
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(listed, [id.as_str()], "the close's seal still lists it");

        open_vault(&root, "notes", PW).unwrap();
        fs_write_file(&root, "notes", "/b.txt", b"next").unwrap();
        assert!(released_names(&root).is_empty());
        close_vault(&root, "notes").unwrap();
    }

    /// A file at `path` written into the closed vault's store with its
    /// record, under a seal that never came: the next unlock moves its blob to
    /// `unclaimed/`, named by that record. Returns its name there and the file
    /// the record names.
    #[cfg(unix)]
    fn unclaimed_file(root: &DataFolder, path: &str) -> (String, VaultNode) {
        close_vault(root, "notes").unwrap();
        let store = root.vault_store_dir("notes").unwrap();
        let mut opened = open_store(&store, PW).unwrap();
        let (_, made) = write_logical_file(
            &store,
            &opened.keys,
            &mut opened.index,
            path,
            &patterned(CHUNK + 500, 3),
        )
        .unwrap();
        made.sync_before_index(&mut opened.records()).unwrap();
        let node = opened.index.find(path).unwrap().clone();
        drop(opened);
        open_vault(root, "notes", PW).unwrap();
        let name = format!("{}.blob", node.as_file().unwrap().0);
        (name, node)
    }

    /// Unclaimed data's Delete for good: the modes that overwrite strip the
    /// blob as far as its record tells, then it waits; Don't overwrite
    /// removes it; a name `unclaimed/` does not hold is skipped.
    #[cfg(unix)]
    #[test]
    fn an_unclaimed_blob_deleted_for_good_follows_the_mode() {
        for mode in [DeleteMode::Keys, DeleteMode::All, DeleteMode::None] {
            let (_tmp, root) = open_vault_overwriting(mode);
            let (name, node) = unclaimed_file(&root, "docs.txt");
            let unclaimed = fs_unclaimed_list(&root, "notes").unwrap();
            assert_eq!(unclaimed.len(), 1, "{mode:?}");
            assert_eq!(unclaimed[0].name, name);
            let path = vault_dir(&root).join(UNCLAIMED_DIR_NAME).join(&name);
            let seen = keep_file(&path);
            let before = seen.read();

            let stray = ["00000000-0000-4000-8000-000000000001.blob".to_string()];
            fs_unclaimed_delete(&root, "notes", &stray, None).unwrap();
            assert_eq!(fs_unclaimed_list(&root, "notes").unwrap().len(), 1);

            fs_unclaimed_delete(&root, "notes", std::slice::from_ref(&name), None).unwrap();
            assert!(fs_unclaimed_list(&root, "notes").unwrap().is_empty());
            assert!(!path.host_exists());
            assert!(!vault_dir(&root).join(UNCLAIMED_DIR_NAME).host_exists());
            let item = erasing(&root).join(&name);
            if mode.overwrites() {
                let strip = expected_strip(&node, &before);
                assert_eq!(
                    crate::host_fs::read(&item).unwrap(),
                    zeroed(&before, &strip),
                    "{mode:?}"
                );
            } else {
                assert!(!erasing(&root).host_exists());
                assert_eq!(seen.read(), before);
            }
            close_vault(&root, "notes").unwrap();
        }
    }

    /// A Stop of Unclaimed data's Delete for good removes the blob it has not
    /// stripped without overwriting, and its job ends as the stop ended it.
    #[cfg(unix)]
    #[test]
    fn a_stopped_delete_for_good_leaves_the_blob_whole_and_ends_as_stopped() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        let (name, _) = unclaimed_file(&root, "docs.txt");
        let path = vault_dir(&root).join(UNCLAIMED_DIR_NAME).join(&name);
        let seen = keep_file(&path);
        let before = seen.read();
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        stop_job(&id).unwrap();
        with_open_session(&vault_dir(&root), |session| {
            delete_unclaimed(
                &session.anchor,
                &mut session.index,
                &session.keys,
                std::slice::from_ref(&name),
                DeleteMode::Keys,
                &job,
            )
        })
        .unwrap();
        assert!(job.ends_as_stopped());
        assert!(!path.host_exists());
        assert!(!erasing(&root).host_exists());
        assert_eq!(seen.read(), before);
        assert!(fs_unclaimed_list(&root, "notes").unwrap().is_empty());
        close_vault(&root, "notes").unwrap();
    }

    /// A stop with many blobs left removes them behind the answer. Their
    /// entries stay listed until the next open, so a blob a crash or a file in
    /// use keeps on the disk is taken out then, never set aside as unclaimed.
    #[cfg(unix)]
    #[test]
    fn a_large_stopped_delete_stays_listed_until_the_next_open() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        let count = FAST_UNLINK_SYNC_MAX + 1;
        for at in 0..count {
            fs_write_file(&root, "notes", &format!("/{at}.txt"), b"text").unwrap();
        }
        let all: Vec<String> = (0..count).map(|at| format!("/{at}.txt")).collect();
        let kept = blob_of(&root, &node_of(&root, "0.txt"));
        let bytes = crate::host_fs::read(&kept).unwrap();
        let id = test_job_id();
        let stop = id.clone();
        crate::paths::observe_atomic_writes(Some(Box::new(move || {
            let _ = stop_job(&stop);
        })));
        let deleted = fs_delete(&root, "notes", &all, Some(&id));
        crate::paths::observe_atomic_writes(None);
        assert!(deleted.unwrap().stopped);
        finish_fast_unlinks(&root.vault_store_dir("notes").unwrap());
        assert!(!kept.host_exists());
        assert_eq!(released_names(&root).len(), count);

        // The removal of one never reached the disk.
        close_vault(&root, "notes").unwrap();
        crate::host_fs::create_dir_all(kept.parent().unwrap()).unwrap();
        crate::host_fs::write(&kept, bytes).unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        fs_write_file(&root, "notes", "/after.txt", b"text").unwrap();
        assert!(!kept.host_exists());
        assert!(released_names(&root).is_empty());
        assert!(fs_unclaimed_list(&root, "notes").unwrap().is_empty());
        close_vault(&root, "notes").unwrap();
    }

    /// The app's own file an unlock finds unclaimed is listed as released,
    /// and the seal that walk asks for takes it out by the mode, as its record
    /// tells: nobody reviews it.
    #[cfg(unix)]
    #[test]
    fn the_apps_own_unclaimed_file_is_taken_out_at_the_open() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        let (name, _) = unclaimed_file(&root, INTERNAL_WORKSPACE_FILE);
        assert!(fs_unclaimed_list(&root, "notes").unwrap().is_empty());
        assert!(released_names(&root).is_empty());
        assert!(!vault_dir(&root).join(UNCLAIMED_DIR_NAME).host_exists());
        let item = erasing(&root).join(&name);
        let bytes = crate::host_fs::read(&item).unwrap();
        assert!(bytes[..KEY_COPY_LEN as usize].iter().all(|byte| *byte == 0));
        close_vault(&root, "notes").unwrap();
    }

    /// A closed store with `paths` written and sealed with their records,
    /// then deleted from the tree under a seal that lists their blobs as
    /// released, as a delete leaves them for its take-out. Overwrites on the
    /// thread that makes it write zeros.
    struct Released {
        _tmp: tempfile::TempDir,
        vault_dir: PathBuf,
        store: PathBuf,
        opened: OpenedStore,
        nodes: Vec<VaultNode>,
        blobs: Vec<PathBuf>,
    }

    impl Released {
        fn new(paths: &[&str]) -> Self {
            crate::vault::wipe::overwrite_with_zeros();
            let tmp = tempfile::tempdir().unwrap();
            let vault_dir = tmp.path().join("notes");
            let store = vault_dir.join(STORE_DIR_NAME);
            create_empty_store(&store, PW, FAST_KDF).unwrap();
            let mut opened = open_store(&store, PW).unwrap();
            for (at, path) in paths.iter().enumerate() {
                let (_, made) = write_logical_file(
                    &store,
                    &opened.keys,
                    &mut opened.index,
                    path,
                    &patterned(CHUNK + 300, at as u8),
                )
                .unwrap();
                made.sync_before_index(&mut opened.records()).unwrap();
            }
            flush_index(&store, &mut opened).unwrap();
            let mut nodes = Vec::new();
            let mut blobs = Vec::new();
            for path in paths {
                let node = opened.index.find(path).unwrap().clone();
                blobs.push(blob_path(&store, node.as_file().unwrap().0).unwrap());
                nodes.push(node);
                let retired = delete_logical_path(&mut opened.index, path).unwrap();
                opened
                    .index
                    .list_released(retired.into_iter().map(|one| one.released()));
            }
            flush_index(&store, &mut opened).unwrap();
            Self {
                _tmp: tmp,
                vault_dir,
                store,
                opened,
                nodes,
                blobs,
            }
        }

        fn take_out(&mut self, mode: DeleteMode, job: &Job) {
            take_out_released(
                &StoreAnchor::open(&self.store),
                &mut self.opened.index,
                &self.opened.keys,
                mode,
                job,
            );
        }

        fn item(&self, at: usize) -> PathBuf {
            let id = self.nodes[at].as_file().unwrap().0;
            self.vault_dir
                .join(ERASING_DIR_NAME)
                .join(format!("{id}.blob"))
        }
    }

    /// A stop before a strip removes the blobs at once without overwriting,
    /// leaves nothing waiting in `erasing/`, and nothing of them comes back
    /// at the next unlock.
    #[cfg(unix)]
    #[test]
    fn a_stop_removes_what_is_not_stripped_at_once_without_overwriting() {
        let mut released = Released::new(&["a.txt", "b.txt"]);
        let seen: Vec<KeptFile> = released.blobs.iter().map(|blob| keep_file(blob)).collect();
        let before: Vec<Vec<u8>> = seen.iter().map(KeptFile::read).collect();
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        stop_job(&id).unwrap();
        released.take_out(DeleteMode::Keys, &job);
        for (at, bytes) in before.iter().enumerate() {
            assert!(!released.blobs[at].host_exists());
            assert_eq!(&seen[at].read(), bytes);
        }
        assert!(!released.vault_dir.join(ERASING_DIR_NAME).host_exists());
        assert!(released.opened.index.released.is_empty());

        let mut reopened = open_store(&released.store, PW).unwrap();
        crate::store::settle_unclaimed(
            &released.store,
            &reopened.keys,
            &mut reopened.index,
            &Vec::new,
        );
        assert!(reopened.index.unclaimed.is_empty());
        assert!(reopened.index.find("a.txt").is_none());
    }

    /// The file manager's delete is a job: its Stop ends the overwrite of
    /// what the delete let go of, removes remaining blobs at once without
    /// overwriting, and answers `stopped`. A mount's delete names no job, and
    /// nothing stops it.
    #[cfg(unix)]
    #[test]
    fn the_file_managers_delete_answers_stopped_when_its_stop_ends_the_overwrite() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        let (_node, blob, _before) = sealed_file(&root);
        let seen = keep_file(&blob);
        let before = seen.read();
        fs_write_file(&root, "notes", "/b.txt", b"second").unwrap();
        let other = blob_of(&root, &node_of(&root, "b.txt"));
        let id = test_job_id();
        let stop = id.clone();
        // The seal's index write comes before its take-out.
        crate::paths::observe_atomic_writes(Some(Box::new(move || {
            let _ = stop_job(&stop);
        })));
        let deleted = fs_delete(&root, "notes", &["/a.bin".into()], Some(&id));
        crate::paths::observe_atomic_writes(None);
        assert!(deleted.unwrap().stopped);
        assert!(fs_read_file(&root, "notes", "/a.bin").is_err(), "sealed");
        assert!(!blob.host_exists());
        assert!(!erasing(&root).host_exists());
        assert_eq!(seen.read(), before);
        assert!(released_names(&root).is_empty());

        let mounted = fs_delete(&root, "notes", &["/b.txt".into()], None).unwrap();
        assert!(!mounted.stopped);
        assert!(!other.host_exists());
        close_vault(&root, "notes").unwrap();
        assert!(!erasing(&root).host_exists());
    }

    /// A close of the vault told to hurry (Close now) removes what the
    /// take-out has not stripped, with no overwrite, and nothing waits.
    #[cfg(unix)]
    #[test]
    fn a_hurried_close_removes_what_is_not_stripped_with_no_overwrite() {
        let mut released = Released::new(&["a.txt"]);
        let seen = keep_file(&released.blobs[0]);
        let before = seen.read();
        let closing = ClosingGuard::enter(&released.vault_dir);
        closing.hurry().store(true, Ordering::Relaxed);
        released.take_out(DeleteMode::All, &Job::untracked());
        drop(closing);
        assert!(!released.blobs[0].host_exists());
        assert_eq!(seen.read(), before);
        assert!(!released.vault_dir.join(ERASING_DIR_NAME).host_exists());
        assert!(released.opened.index.released.is_empty());
    }

    /// A released blob of `data/` with no sealed layout, which a password
    /// change cut short leaves, is stripped as its own record tells and waits
    /// in the waiting folder.
    #[test]
    fn a_released_blob_with_no_layout_is_stripped_by_its_record_and_waits() {
        let mut released = Released::new(&["a.txt"]);
        for entry in &mut released.opened.index.released {
            entry.layout = None;
        }
        let before = crate::host_fs::read(&released.blobs[0]).unwrap();
        released.take_out(DeleteMode::Keys, &Job::untracked());
        assert!(!released.blobs[0].host_exists());
        let strip = expected_strip(&released.nodes[0], &before);
        assert_eq!(
            crate::host_fs::read(released.item(0)).unwrap(),
            zeroed(&before, &strip)
        );
        assert!(released.opened.index.released.is_empty());
    }

    /// A released blob whose file the tree names again with data (a file
    /// emptied and written again under its id) is not taken out: it joins
    /// the rewritten list.
    #[test]
    fn a_blob_the_tree_names_again_is_not_taken_out_and_joins_the_rewritten_list() {
        let mut released = Released::new(&["a.txt"]);
        let node = released.nodes[0].clone();
        let id = node.as_file().unwrap().0.to_string();
        released.opened.index.push(node);
        released.take_out(DeleteMode::Keys, &Job::untracked());
        assert!(released.blobs[0].host_exists());
        assert!(released.opened.index.released.is_empty());
        assert!(released.opened.index.rewritten.contains(&id));
    }

    #[test]
    fn unreadable_settings_read_as_the_default_mode() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(overwrite_mode(tmp.path()), DeleteMode::Keys);
    }

    /// The node of the blob `file_id` in `index`.
    #[cfg(unix)]
    fn node_by_id<'a>(index: &'a crate::store::VaultIndex, file_id: &str) -> &'a VaultNode {
        index
            .nodes()
            .iter()
            .find(|node| node.as_file().is_some_and(|(id, _, _)| id == file_id))
            .unwrap()
    }

    /// What the bytes of a blob let go of give someone who has the vault's
    /// keys and its password: whether its key copy opens, which pieces of
    /// `node`, its layout then, still open, and whether any record opens.
    /// The bytes go through `scratch` as a file, as a recovery tool reads.
    #[cfg(unix)]
    fn openings(
        bytes: &[u8],
        node: &VaultNode,
        keys: &crate::store::Keyring,
        scratch: &Path,
    ) -> (bool, Vec<u32>, bool) {
        let file_id = node.as_file().unwrap().0;
        crate::host_fs::create_dir_all(scratch).unwrap();
        let file = scratch.join(format!("{file_id}.blob"));
        crate::host_fs::write(&file, bytes).unwrap();
        let key_copy = crate::store::read_key_copy(&file)
            .unwrap()
            .is_some_and(|copy| {
                let kek = copy.prefix.kdf.derive_kek(PW).unwrap();
                copy.open(&kek).is_ok()
            });
        let pieces = crate::store::chunks_that_open(bytes, keys, node);
        let record = crate::store::read_record(&file, file_id, keys, true).is_some();
        (key_copy, pieces, record)
    }

    /// The goal of Overwrite the keys, end to end: once deletes, a file
    /// saved whole, edits, a header the Unlock effort change replaced, and a
    /// backup a close rotated away are done, nothing Upriv let go of opens
    /// with the vault's keys and its password, and no name of a deleted file
    /// reads: not a blob, an old piece of an edited or cut file, an index or
    /// header file a write replaced, or the rotated backup.
    #[cfg(unix)]
    #[test]
    fn overwrite_the_keys_leaves_nothing_let_go_of_that_opens() {
        use crate::store::{
            blob_file_id, header_opens, index_opens, VaultHeader, INDEX_COPY_FILE_NAME,
            INDEX_DIR_NAME, INDEX_FILE_NAME,
        };
        use crate::test_support::{data_folder_with, quiet_settings};
        let (tmp, root) = data_folder_with(&[]);
        let mut settings = quiet_settings("notes", "Notes");
        settings.backup.enabled = true;
        settings.backup.keep_last = 1;
        crate::vault::create_vault(&root, settings, PW, FAST_KDF).unwrap();
        let store = root.vault_store_dir("notes").unwrap();
        let scratch = tmp.path().join("scratch");
        let index_files = [
            store.join(INDEX_DIR_NAME).join(INDEX_FILE_NAME),
            store.join(INDEX_DIR_NAME).join(INDEX_COPY_FILE_NAME),
        ];
        let mut index_links: Vec<(String, KeptFile)> = Vec::new();
        let mut link_index = |round: &str| {
            for file in &index_files {
                index_links.push((format!("{round}:{}", file.display()), keep_file(file)));
            }
        };

        // The first session; its close writes the backup the second rotates.
        open_vault(&root, "notes", PW).unwrap();
        fs_write_file(&root, "notes", "/gone.txt", b"a name to forget").unwrap();
        fs_write_file(&root, "notes", "/replaced.bin", &patterned(CHUNK + 700, 2)).unwrap();
        fs_write_file(&root, "notes", "/cut.bin", &patterned(3 * CHUNK, 3)).unwrap();
        // Past what a close packs, so its edit leaves dead spans in place.
        let big = patterned(9 * 1024 * 1024 + 500, 4);
        crate::vault::fs_write_from_reader(&root, "notes", "/big.bin", &mut big.as_slice())
            .unwrap();
        close_vault(&root, "notes").unwrap();
        let first = open_store(&store, PW).unwrap();

        // The Unlock effort change writes a new header and index.
        let old_headers: Vec<KeptFile> =
            [VaultHeader::path(&store), VaultHeader::copy_path(&store)]
                .iter()
                .map(|file| keep_file(file))
                .collect();
        link_index("kdf");
        crate::vault::change_vault_kdf(&root, "notes", PW, OTHER_KDF, &test_job_id()).unwrap();
        let second = open_store(&store, PW).unwrap();

        // The second session lets go of blobs, pieces, index files, and the
        // backup of the first.
        let blobs: Vec<(String, KeptFile)> = second
            .index
            .nodes()
            .iter()
            .filter_map(|node| node.as_file())
            .filter(|(_, size, _)| *size > 0)
            .map(|(id, _, _)| {
                let blob = blob_path(&store, id).unwrap();
                (id.to_string(), keep_file(&blob))
            })
            .collect();
        let backups = crate::vault::list_backups(&root, "notes").unwrap();
        assert_eq!(backups.len(), 1);
        let rotated = keep_file(
            &crate::vault::backup::locate_backup_zip(&root, "notes", &backups[0].key).unwrap(),
        );
        open_vault(&root, "notes", PW).unwrap();
        link_index("delete");
        fs_delete(&root, "notes", &["/gone.txt".into()], None).unwrap();
        link_index("save");
        fs_write_file(&root, "notes", "/replaced.bin", &patterned(CHUNK + 900, 5)).unwrap();
        link_index("close");
        fs_truncate(&root, "notes", "/cut.bin", CHUNK + 10).unwrap();
        fs_write_range(
            &root,
            "notes",
            "/big.bin",
            5 * CHUNK + 17,
            b"edited in place",
        )
        .unwrap();
        close_vault(&root, "notes").unwrap();
        let last = open_store(&store, PW).unwrap();
        assert!(last.index.find("gone.txt").is_none());
        assert_eq!(crate::vault::list_backups(&root, "notes").unwrap().len(), 1);
        assert!(!erasing(&root).host_exists(), "nothing waits");

        // Blobs: one let go of opens nothing; one still in use opens only the
        // pieces its tree still names.
        let (mut let_go, mut dead) = (0, 0);
        for (id, link) in &blobs {
            let before = node_by_id(&second.index, id);
            let bytes = link.read();
            let (key_copy, pieces, record) = openings(&bytes, before, &second.keys, &scratch);
            if link.same_as_path(&blob_path(&store, id).unwrap()) {
                let now = node_by_id(&last.index, id);
                let piece = |node: &VaultNode, at: usize| {
                    let offset = node.chunk_offsets().unwrap().get(at).copied();
                    (offset, node.as_file().unwrap().2.get(at).copied())
                };
                let count = before.as_file().unwrap().2.len();
                let kept: Vec<u32> = (0..count)
                    .filter(|&at| piece(now, at) == piece(before, at))
                    .map(|at| at as u32)
                    .collect();
                assert_eq!(pieces, kept, "{id}");
                assert!(key_copy && record, "{id} is in use and opens");
                dead += count - kept.len();
            } else {
                let_go += 1;
                assert!(!key_copy, "{id}");
                assert!(pieces.is_empty(), "{id}: {pieces:?}");
                assert!(!record, "{id}");
            }
        }
        assert!(let_go >= 2, "the deleted file and the file saved whole");
        assert!(dead > 0, "an edit left old pieces in a blob still in use");

        // Index and header files a write replaced open under neither block;
        // the ones in use do.
        assert!(index_opens(
            &std::fs::read(&index_files[0]).unwrap(),
            &last.keys
        ));
        assert!(header_opens(
            &std::fs::read(VaultHeader::path(&store)).unwrap(),
            PW
        ));
        for (label, link) in &index_links {
            if index_files.iter().any(|live| link.same_as_path(live)) {
                continue;
            }
            let bytes = link.read();
            assert!(!index_opens(&bytes, &first.keys), "{label}");
            assert!(!index_opens(&bytes, &second.keys), "{label}");
        }
        for link in &old_headers {
            assert!(!header_opens(&link.read(), PW));
        }

        // The backup rotation removed: its header, its index, and each blob.
        let raw = rotated.read();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(&raw)).unwrap();
        let (mut keyed, mut zipped) = (0, 0);
        for at in 0..archive.len() {
            let entry = archive.by_index_raw(at).unwrap();
            if entry.is_dir() {
                continue;
            }
            let start = entry.data_start() as usize;
            let bytes = &raw[start..start + entry.compressed_size() as usize];
            let Some(name) = entry.name().strip_prefix("notes/").map(str::to_string) else {
                assert_eq!(entry.name(), ".upriv-meta/upriv-backup.json");
                continue;
            };
            if name.starts_with("store/header/") {
                assert!(!header_opens(bytes, PW), "{name}");
                keyed += 1;
            } else if name.starts_with("store/index/") {
                assert!(!index_opens(bytes, &first.keys), "{name}");
                keyed += 1;
            } else if let Some(id) = name
                .strip_prefix("store/data/")
                .and_then(|blob| blob_file_id(Path::new(blob)))
            {
                let node = node_by_id(&first.index, id);
                let (key_copy, pieces, record) = openings(bytes, node, &first.keys, &scratch);
                assert!(
                    !key_copy && pieces.is_empty() && !record,
                    "{name}: {pieces:?}"
                );
                zipped += 1;
            }
        }
        assert_eq!(keyed, 4, "both header files and both index files");
        assert_eq!(
            zipped,
            blobs.len(),
            "every blob of the first session was in it"
        );
    }
}
