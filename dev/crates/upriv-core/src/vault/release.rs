//! What an open vault does with a blob it lets go of: the blob of a file
//! deleted or replaced, the old blob a pack replaces, a Set-aside blob deleted
//! for good.
//!
//! The seal that drops a blob lists it as released ([`VaultIndex::released`]),
//! with where its pieces were then. After a seal that flushed, each entry is
//! taken out by the vault's Overwriting mode, read from `config.toml` then
//! ([`release_setting`]):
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
//! A blob no sealed layout describes (a held blob, a blob a password change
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
//! A stop moves every entry not stripped yet whole into the waiting folder.
//! A close of the vault told to hurry (Close now) removes it with no
//! overwrite instead, as Close now removes what waits. The delete is sealed
//! before any of this, so nothing comes back. `store/` never calls the delete
//! engine: this module does.

use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};

use uuid::Uuid;

use crate::config::{load_vault_config, VaultConfig};
use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::session::Job;
use crate::store::{
    blob_path, chunk_layout, held_blob_id, held_dir, layout_ranges, move_into_waiting,
    newest_record, read_record, recorded_ranges, remove_empty_held, BlobLayout, Keyring,
    ReleasedBlob, StagedBlobs, VaultIndex,
};

use super::erase::{DeleteMode, Eraser, Then};
use super::wipe::{PreviousCopies, WipeOptions};

/// How an open vault lets go of a blob: its Overwriting mode, and how an
/// overwrite writes (`[security]` of `config.toml`).
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct ReleaseSetting {
    pub mode: DeleteMode,
    pub wipe: WipeOptions,
}

impl ReleaseSetting {
    /// The setting the vault config `config` holds.
    pub(crate) fn of(config: &VaultConfig) -> Self {
        Self {
            mode: config.security.overwrite,
            wipe: WipeOptions::from_vault_config(config),
        }
    }

    /// What a save does with the header and index files it replaces: in the
    /// modes that overwrite, the part that opens each is overwritten.
    pub(crate) fn previous_copies(&self) -> PreviousCopies {
        if self.mode.overwrites() {
            PreviousCopies::Erase(self.wipe)
        } else {
            PreviousCopies::Keep
        }
    }
}

/// The vault's own [`ReleaseSetting`] as its `config.toml` says now, or the
/// defaults when it does not read.
pub(crate) fn release_setting(vault_dir: &Path) -> ReleaseSetting {
    load_vault_config(vault_dir).map_or_else(
        |_| ReleaseSetting::default(),
        |config| ReleaseSetting::of(&config),
    )
}

/// Take out what `index` lists as released after a seal of it that flushed,
/// by `setting`, as the module documentation says: a blob of `data/` by its
/// file id, one of `held/` by its name. `keys` reads the records of a blob no
/// sealed layout describes. The job's stop, and a close of this vault told to
/// hurry, end the strips where they are.
pub(crate) fn take_out_released(
    store_dir: &Path,
    index: &mut VaultIndex,
    keys: &Keyring,
    setting: ReleaseSetting,
    job: &Job,
) {
    let entries = index.take_released();
    if entries.is_empty() {
        return;
    }
    let items: Vec<Item> = entries
        .into_iter()
        .filter_map(|entry| Item::of(store_dir, entry))
        .collect();
    // The close removes each of these folders the take-outs emptied.
    index.vacated.extend(
        items
            .iter()
            .filter(|item| !item.held)
            .filter_map(|item| item.path.parent().map(Path::to_path_buf)),
    );
    let ends = take_out(store_dir, keys, setting, job, items);
    let vault_id = vault_id_of(store_dir);
    log_count(&vault_id, "vault_released_kept", ends.stayed.len());
    log_count(&vault_id, "vault_released_unflushed", ends.unsure.len());
    index
        .released_unflushed
        .extend(ends.unsure.iter().map(|entry| entry.name.clone()));
    index.list_released(ends.stayed.into_iter().chain(ends.unsure));
}

/// Delete the held blobs `names` for good, by `setting`: Don't overwrite
/// removes each; the modes that overwrite strip each as far as its record
/// tells and move it into the waiting folder. A record leaves `index` once its
/// blob is gone, or its move is on the disk. A blob that stays keeps its
/// record, and the first failure is the error. A name that is not held is
/// skipped. Nothing is sealed: a record whose file is gone is dropped by the
/// next unlock.
pub(crate) fn delete_held(
    store_dir: &Path,
    index: &mut VaultIndex,
    keys: &Keyring,
    names: &[String],
    setting: ReleaseSetting,
    job: &Job,
) -> Result<()> {
    let items = names
        .iter()
        .filter(|name| index.held.iter().any(|entry| &entry.name == *name))
        .filter_map(|name| {
            let entry = ReleasedBlob {
                name: name.clone(),
                layout: None,
            };
            Item::of(store_dir, entry)
        })
        .collect();
    let ends = take_out(store_dir, keys, setting, job, items);
    index.held.retain(|entry| !ends.gone.contains(&entry.name));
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
    /// It is in `held/`.
    held: bool,
}

impl Item {
    /// `None` for a name that is no blob of this store.
    fn of(store_dir: &Path, entry: ReleasedBlob) -> Option<Self> {
        let (path, id, held) = match held_blob_id(&entry.name) {
            Some(id) => (held_dir(store_dir).join(&entry.name), id, true),
            None => {
                let id = Uuid::parse_str(&entry.name).ok()?;
                (blob_path(store_dir, &entry.name).ok()?, id, false)
            }
        };
        Some(Self {
            entry,
            path,
            id,
            held,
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
    store_dir: &Path,
    keys: &Keyring,
    setting: ReleaseSetting,
    job: &Job,
    items: Vec<Item>,
) -> Ends {
    let mut ends = Ends::default();
    if items.is_empty() {
        return ends;
    }
    if let Some(vault_dir) = store_dir.parent() {
        job.follow_close_of(vault_dir);
    }
    let held = items.iter().any(|item| item.held);
    if setting.mode.overwrites() {
        strip(store_dir, keys, setting, job, items, &mut ends);
    } else {
        remove(items, &mut ends);
    }
    if held {
        remove_empty_held(store_dir);
    }
    ends
}

/// Don't overwrite: remove each blob, then flush the folders that named them.
fn remove(items: Vec<Item>, ends: &mut Ends) {
    let mut folders = StagedBlobs::default();
    let mut removed = Vec::new();
    for item in items {
        match crate::host_fs::remove_file(&item.path) {
            Ok(()) => {
                folders.add_moved(&item.path);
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
    settle_names(folders, removed, ends);
}

/// The modes that overwrite: strip each blob, make the strips durable, then
/// remove it or move it into the waiting folder. After a stop, what was not
/// stripped yet moves there whole.
fn strip(
    store_dir: &Path,
    keys: &Keyring,
    setting: ReleaseSetting,
    job: &Job,
    items: Vec<Item>,
    ends: &mut Ends,
) {
    let mut eraser = Eraser::new(setting.wipe, job);
    let mut handed: Vec<Item> = Vec::new();
    let mut left: Vec<Item> = Vec::new();
    let mut failed = false;
    let mut items = items.into_iter();
    for item in items.by_ref() {
        // A blob no sealed layout describes waits for the overwrite of every
        // byte in both modes.
        let then = match (setting.mode, &item.entry.layout) {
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
            Err(UprivError::JobCancelled) => {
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

/// Move each blob into the waiting folder, then flush the folders the moves
/// changed.
fn move_into_waiting_all(store_dir: &Path, items: Vec<Item>, ends: &mut Ends) {
    if items.is_empty() {
        return;
    }
    let mut made = false;
    let mut folders = StagedBlobs::default();
    let mut moved = Vec::new();
    for item in items {
        match move_into_waiting(&item.path, store_dir, item.id, &mut made) {
            Ok(target) => {
                folders.add_moved(&item.path);
                folders.add_moved(&target);
                moved.push(item.entry);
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
    settle_names(folders, moved, ends);
}

/// The blobs `done` left the folders `folders` holds: each is gone once
/// those folders are flushed, and unsure when a flush fails.
fn settle_names(mut folders: StagedBlobs, done: Vec<ReleasedBlob>, ends: &mut Ends) {
    match folders.sync_moves() {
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
    use crate::config::vault_config::VaultWipePattern;
    #[allow(unused_imports)]
    use crate::host_fs::HostFsQuery;
    use crate::paths::{VaultRoot, ERASING_DIR_NAME, STORE_DIR_NAME};
    use crate::session::{cancel_job, with_open_session};
    use crate::store::{
        create_empty_store, delete_logical_path, flush_index, open_store, write_logical_file,
        KdfUnlockPreset, OpenedStore, VaultNode, CHUNK_SIZE, KEY_COPY_LEN,
    };
    use crate::test_support::{open_vault_overwriting, patterned, test_job_id};
    use crate::vault::close_vault;
    use crate::vault::fs::{fs_flush, fs_read_file, fs_truncate, fs_write_file, fs_write_range};

    /// The tests that read bytes through a second name of each file, which
    /// these build.
    #[cfg(unix)]
    use {
        crate::paths::HELD_DIR_NAME,
        crate::session::ClosingGuard,
        crate::store::INTERNAL_WORKSPACE_FILE,
        crate::test_support::hard_link,
        crate::vault::fs::{fs_delete, fs_held_delete, fs_held_list},
        crate::vault::open_vault,
        std::sync::atomic::Ordering,
    };

    const PW: &[u8] = b"pass-word-ok";
    /// Bytes a piece adds to its plaintext: its nonce and its tag.
    const PIECE_OVERHEAD: u64 = 24 + 16;
    const CHUNK: u64 = CHUNK_SIZE as u64;

    fn zeros(mode: DeleteMode) -> ReleaseSetting {
        ReleaseSetting {
            mode,
            wipe: WipeOptions {
                passes: 1,
                pattern: VaultWipePattern::Zeros,
            },
        }
    }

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

    fn vault_dir(root: &VaultRoot) -> PathBuf {
        root.vault_dir("notes").unwrap()
    }

    #[cfg(unix)]
    fn erasing(root: &VaultRoot) -> PathBuf {
        vault_dir(root).join(ERASING_DIR_NAME)
    }

    fn node_of(root: &VaultRoot, path: &str) -> VaultNode {
        with_open_session(&vault_dir(root), |session| {
            Ok(session.index.find(path).unwrap().clone())
        })
        .unwrap()
    }

    fn blob_of(root: &VaultRoot, node: &VaultNode) -> PathBuf {
        let store = root.vault_store_dir("notes").unwrap();
        blob_path(&store, node.as_file().unwrap().0).unwrap()
    }

    fn released_names(root: &VaultRoot) -> Vec<String> {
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
    fn sealed_file(root: &VaultRoot) -> (VaultNode, PathBuf, Vec<u8>) {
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
        let (tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        let (node, blob, before) = sealed_file(&root);
        let seen = hard_link(&blob, &tmp.path().join("links"));
        fs_delete(&root, "notes", "/a.bin").unwrap();
        assert!(!blob.host_exists());
        let strip = expected_strip(&node, &before);
        assert_eq!(std::fs::read(&seen).unwrap(), zeroed(&before, &strip));
        assert!(!erasing(&root).host_exists(), "nothing waits");
        assert!(released_names(&root).is_empty());
        close_vault(&root, "notes").unwrap();
    }

    /// Don't overwrite removes the blob and leaves every byte.
    #[cfg(unix)]
    #[test]
    fn dont_overwrite_removes_a_deleted_file_as_it_is() {
        let (tmp, root) = open_vault_overwriting(DeleteMode::None);
        let (_, blob, before) = sealed_file(&root);
        let seen = hard_link(&blob, &tmp.path().join("links"));
        fs_delete(&root, "notes", "/a.bin").unwrap();
        assert!(!blob.host_exists());
        assert_eq!(std::fs::read(&seen).unwrap(), before);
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
        fs_delete(&root, "notes", "/a.bin").unwrap();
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
        let (tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        fs_write_file(&root, "notes", "/a.bin", &patterned(2 * CHUNK, 2)).unwrap();
        let old_first = node_of(&root, "a.bin").chunk_offsets().unwrap()[0];
        fs_write_range(&root, "notes", "/a.bin", 10, b"edited").unwrap();
        fs_flush(&root, "notes").unwrap();
        let node = node_of(&root, "a.bin");
        assert_ne!(node.chunk_offsets().unwrap()[0], old_first, "placed anew");
        let blob = blob_of(&root, &node);
        let seen = hard_link(&blob, &tmp.path().join("links"));
        let before = std::fs::read(&seen).unwrap();
        fs_delete(&root, "notes", "/a.bin").unwrap();
        let after = std::fs::read(&seen).unwrap();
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
        let (tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        let (node, blob, before) = sealed_file(&root);
        let seen = hard_link(&blob, &tmp.path().join("links"));
        crate::paths::fail_folder_flushes(2);
        fs_write_file(&root, "notes", "/a.bin", b"replaced").unwrap();
        crate::paths::fail_folder_flushes(0);
        assert!(blob.host_exists());
        assert_eq!(std::fs::read(&seen).unwrap(), before);

        fs_write_file(&root, "notes", "/b.txt", b"flushed").unwrap();
        assert!(!blob.host_exists());
        let strip = expected_strip(&node, &before);
        assert_eq!(std::fs::read(&seen).unwrap(), zeroed(&before, &strip));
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
        let (tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        let (node, blob, before) = sealed_file(&root);
        let seen = hard_link(&blob, &tmp.path().join("links"));
        super::super::erase::fail_batch_flushes(1);
        fs_delete(&root, "notes", "/a.bin").unwrap();
        assert!(blob.host_exists(), "its strip is not on the disk");
        // The power cut loses the strip the cache held, and the session.
        std::fs::write(&seen, &before).unwrap();
        assert!(crate::session::abandon_session(&vault_dir(&root)));

        open_vault(&root, "notes", PW).unwrap();
        assert!(fs_read_file(&root, "notes", "/a.bin").is_err());
        fs_write_file(&root, "notes", "/b.txt", b"next").unwrap();
        assert!(!blob.host_exists());
        let strip = expected_strip(&node, &before);
        assert_eq!(std::fs::read(&seen).unwrap(), zeroed(&before, &strip));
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
        crate::paths::fail_blob_folder_flushes(1);
        fs_delete(&root, "notes", "/a.bin").unwrap();
        crate::paths::fail_blob_folder_flushes(0);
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
    /// record, under a seal that never came: the next unlock sets its blob
    /// aside, named by that record. Returns its held name and the file the
    /// record names.
    #[cfg(unix)]
    fn held_file(root: &VaultRoot, path: &str) -> (String, VaultNode) {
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

    /// Set-aside data's Delete for good: the modes that overwrite strip the
    /// blob as far as its record tells, then it waits; Don't overwrite
    /// removes it; a name that is not held is skipped.
    #[cfg(unix)]
    #[test]
    fn a_held_blob_deleted_for_good_follows_the_mode() {
        for mode in [DeleteMode::Keys, DeleteMode::All, DeleteMode::None] {
            let (tmp, root) = open_vault_overwriting(mode);
            let (name, node) = held_file(&root, "docs.txt");
            let held = fs_held_list(&root, "notes").unwrap();
            assert_eq!(held.len(), 1, "{mode:?}");
            assert_eq!(held[0].name, name);
            let path = vault_dir(&root).join(HELD_DIR_NAME).join(&name);
            let seen = hard_link(&path, &tmp.path().join("links"));
            let before = std::fs::read(&seen).unwrap();

            let stray = ["00000000-0000-4000-8000-000000000001.blob".to_string()];
            fs_held_delete(&root, "notes", &stray).unwrap();
            assert_eq!(fs_held_list(&root, "notes").unwrap().len(), 1);

            fs_held_delete(&root, "notes", std::slice::from_ref(&name)).unwrap();
            assert!(fs_held_list(&root, "notes").unwrap().is_empty());
            assert!(!path.host_exists());
            assert!(!vault_dir(&root).join(HELD_DIR_NAME).host_exists());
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
                assert_eq!(std::fs::read(&seen).unwrap(), before);
            }
            close_vault(&root, "notes").unwrap();
        }
    }

    /// The app's own file set aside by an unlock is listed as released, and
    /// the seal that walk asks for takes it out by the mode, as its record
    /// tells: nobody reviews it.
    #[cfg(unix)]
    #[test]
    fn the_apps_own_held_file_is_taken_out_at_the_open() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        let (name, _) = held_file(&root, INTERNAL_WORKSPACE_FILE);
        assert!(fs_held_list(&root, "notes").unwrap().is_empty());
        assert!(released_names(&root).is_empty());
        assert!(!vault_dir(&root).join(HELD_DIR_NAME).host_exists());
        let item = erasing(&root).join(&name);
        let bytes = crate::host_fs::read(&item).unwrap();
        assert!(bytes[..KEY_COPY_LEN as usize].iter().all(|byte| *byte == 0));
        close_vault(&root, "notes").unwrap();
    }

    /// A closed store with `paths` written and sealed with their records,
    /// then deleted from the tree under a seal that lists their blobs as
    /// released, as a delete leaves them for its take-out.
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
            let tmp = tempfile::tempdir().unwrap();
            let vault_dir = tmp.path().join("notes");
            let store = vault_dir.join(STORE_DIR_NAME);
            create_empty_store(&store, PW, KdfUnlockPreset::M32).unwrap();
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

        fn take_out(&mut self, setting: ReleaseSetting, job: &Job) {
            take_out_released(
                &self.store,
                &mut self.opened.index,
                &self.opened.keys,
                setting,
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

    /// A stop before a strip moves the blob whole into the waiting folder,
    /// and it leaves the list once the move is on the disk; nothing of it
    /// comes back at the next unlock.
    #[test]
    fn a_stop_moves_what_is_not_stripped_whole_into_the_waiting_folder() {
        let mut released = Released::new(&["a.txt", "b.txt"]);
        let before: Vec<Vec<u8>> = released
            .blobs
            .iter()
            .map(|blob| crate::host_fs::read(blob).unwrap())
            .collect();
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        cancel_job(&id).unwrap();
        released.take_out(zeros(DeleteMode::Keys), &job);
        for (at, bytes) in before.iter().enumerate() {
            assert!(!released.blobs[at].host_exists());
            assert_eq!(&crate::host_fs::read(released.item(at)).unwrap(), bytes);
        }
        assert!(released.opened.index.released.is_empty());

        let mut reopened = open_store(&released.store, PW).unwrap();
        crate::store::settle_held(
            &released.store,
            &reopened.keys,
            &mut reopened.index,
            &Vec::new,
        );
        assert!(reopened.index.held.is_empty());
        assert!(reopened.index.find("a.txt").is_none());
    }

    /// A close of the vault told to hurry (Close now) removes what the
    /// take-out has not stripped, with no overwrite, and nothing waits.
    #[cfg(unix)]
    #[test]
    fn a_hurried_close_removes_what_is_not_stripped_with_no_overwrite() {
        let mut released = Released::new(&["a.txt"]);
        let seen = hard_link(&released.blobs[0], &released.vault_dir.join("links"));
        let before = std::fs::read(&seen).unwrap();
        let closing = ClosingGuard::enter(&released.vault_dir);
        closing.hurry().store(true, Ordering::Relaxed);
        released.take_out(zeros(DeleteMode::All), &Job::untracked());
        drop(closing);
        assert!(!released.blobs[0].host_exists());
        assert_eq!(std::fs::read(&seen).unwrap(), before);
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
        released.take_out(zeros(DeleteMode::Keys), &Job::untracked());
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
        released.take_out(zeros(DeleteMode::Keys), &Job::untracked());
        assert!(released.blobs[0].host_exists());
        assert!(released.opened.index.released.is_empty());
        assert!(released.opened.index.rewritten.contains(&id));
    }

    #[test]
    fn an_unreadable_config_reads_as_the_default_setting() {
        let tmp = tempfile::tempdir().unwrap();
        let setting = release_setting(tmp.path());
        assert_eq!(setting.mode, DeleteMode::Keys);
        assert_eq!(setting.wipe.passes, WipeOptions::default().passes);
    }
}
