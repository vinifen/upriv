//! At-rest vault body: `header/vault.header` (+ `.copy`) + AES-SIV index (+ `.copy`) + one `.blob` per file.
//!
//! The header holds the vault's keys as a keyring ([`keys`]); every blob
//! starts with a copy of the header block it was written under
//! ([`key_copy`]), holds its file's chunks, and ends with recovery records
//! ([`record`]), so any blob plus the password opens its file. The index also
//! holds the storage value ([`storage`]), the only thing that lets an open
//! write plain text to disk. Create writes a non-secret seed file so wrap +
//! index + chunk AEAD can be validated.

use crate::host_fs::HostFsQuery;
mod aead;
mod anchor;
mod chunk;
mod erasing;
mod footprint;
mod header;
mod index;
mod kdf;
mod key_copy;
mod keys;
mod listing;
mod locked;
mod padme;
mod pass;
mod portable;
mod record;
mod storage;
mod tree;
mod unclaimed;
mod unlock;

use std::io::Read;
use std::path::Path;

use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};

use crate::error::{Result, UprivError};
use crate::held_folder::HeldFolder;
use crate::vault::wipe::PreviousCopies;

pub(crate) use aead::random_bytes;
pub(crate) use anchor::StoreAnchor;
#[cfg(all(test, unix))]
pub(crate) use chunk::fail_piece_writes;
pub(crate) use chunk::imported_node;
pub(crate) use chunk::{
    blob_file_id, blob_path, blobs_need_pack, chunk_count, chunk_layout, convert_files,
    convert_unclaimed_blob, dead_spans, flush_made_blob, layout_ranges, mutation_blob_ids,
    new_pieces_read, pack_blob_waste, pieces_end, read_file_chunks_keeping,
    read_logical_range_keeping, record_imported_file, recorded_ranges, seal_import_chunk,
    slot_ranges, slot_runs, BlobPackMode, BlobSpans, ChunkBlobMutation, DeadSpans, ImportBlob,
    KnownShards, PendingChunkWrites, RecordsDue, StagedBlobs, BLOB_FILE_SUFFIX,
};
pub use chunk::{
    read_logical_file, read_logical_range, seed_plaintext, truncate_logical_file,
    write_logical_file, write_logical_range, RetiredFileChunks, SEED_LOGICAL_PATH,
    VAULT_FS_MAX_INLINE_BYTES, VAULT_FS_TEXT_MAX_BYTES,
};
pub(crate) use erasing::{
    erasing_items, erasing_usage, move_into_waiting, remove_empty_erasing, remove_vacated,
};
pub(crate) use footprint::{largest_storable, stored_bytes};
#[cfg(test)]
pub(crate) use header::{chunk_aad, record_aad, wrap_aad};
pub use header::{
    create_header, ensure_danger_notice, header_bytes, load_header, HeaderBlock, HeaderKdf,
    VaultHeader, CHUNK_SIZE, HEADER_DIR_NAME, HEADER_FILE_NAME, STORE_DANGER_FILE_NAME,
    STORE_FORMAT_VERSION,
};
pub(crate) use header::{
    inspect_header_versions, parse_header_bytes, read_header_files, refuse_newer_header,
    refuse_newer_header_files, save_header, HeaderRead, HEADER_COPY_FILE_NAME,
};
pub(crate) use index::{index_file_hash, sha256_hex, INDEX_FILE_PART};
pub use index::{
    sealed_index_bytes, BlobLayout, ChunkList, ChunkVersion, ContentDigest, FileProblem,
    ReleasedBlob, Sealed, TrustedUnlockedFolders, UnclaimedBlob, VaultIndex, VaultNode,
    DATA_DIR_NAME, INDEX_COPY_FILE_NAME, INDEX_DIR_NAME, INDEX_FILE_NAME,
};
pub(crate) use kdf::passwords_equal;
#[cfg(test)]
pub(crate) use kdf::{derive_count, flip_derived_keks};
pub use kdf::{KdfCost, Kek, ARGON2_LANES};
pub(crate) use key_copy::KEY_COPY_LEN;
#[cfg(test)]
pub(crate) use key_copy::{read_key_copy, read_prefix};
pub(crate) use keys::KeyringDraft;
pub use keys::{KeyId, Keyring, MAX_KEYS};
pub use listing::{
    list_folders, problem_count, problem_files, search_tree, stat_paths, FileTreeNode,
    FolderListing, FolderMarks, FolderPresence, PathStat, ProblemFile, TreeEntry,
    SEARCH_MATCH_LIMIT,
};
pub use locked::harden_process_memory;
pub(crate) use padme::padme;
pub(crate) use pass::{pass_one, pass_targets, PassStep, PassTarget};
pub(crate) use portable::utf16_prefix;
pub use portable::{portable_name, portable_os_name};
#[cfg(all(test, unix))]
pub(crate) use record::fail_record_writes;
#[cfg(test)]
pub(crate) use record::list_blobs;
pub(crate) use record::{
    append_record, drop_filler, newest_record, read_record, rebuild_tree, record_chain,
    RebuildSources, Records, LARGEST_RECORDED_FILE,
};
#[cfg(all(test, unix))]
pub(crate) use record::{fail_record_appends, fake_record};
pub(crate) use storage::known_or_default;
pub use storage::{VaultPlainFiles, VaultStorage, VaultStorageMode};
pub use tree::{
    child_logical_path, delete_empty_directory, delete_logical_path, ensure_folder, file_name,
    from_ui_path, is_meta_folder, is_plain_internal, is_reserved_logical, is_skipped_on_import,
    is_upriv_name, mkdir_logical, move_logical_path, numbered_name, parent_logical,
    relocate_logical_path, relocate_replacing, rename_logical_path, to_ui_path, unique_file_name,
    unique_folder_name, INTERNAL_WORKSPACE_FILE, LOGICAL_NAME_MAX, META_DIR, PLAIN_RESERVED_PREFIX,
};
pub(crate) use tree::{first_free, join_name};
#[cfg(test)]
pub(crate) use unclaimed::unclaimed_blob_paths;
pub(crate) use unclaimed::{
    count_unnamed, newly_missing, put_back_unclaimed, remove_empty_unclaimed, settle_unclaimed,
    unclaimed_blob_id, unclaimed_dir, unclaimed_disk_bytes, undo_put_back, PutBackUnclaimed,
};
pub(crate) use unlock::{
    open_index_under, refuse_header_behind_files, restore_header, unlock, vault_identity,
    OpenedHeader, PendingChange, PendingSide, Unlock,
};

pub(crate) use tree::require_parent_dir;

use index::{save_new_sealed_index, save_sealed_index, VaultIndex as Index};

/// A store whose header and index opened together, steady (no password
/// change pending).
pub struct OpenedStore {
    pub header: VaultHeader,
    pub keys: Keyring,
    pub index: Index,
    /// The unlock wrote a header or index twin from the pair that opened.
    pub repaired: bool,
}

#[cfg(test)]
impl OpenedStore {
    /// What a seal of this store's tree writes its records and key copies
    /// with.
    pub(crate) fn records(&mut self) -> Records<'_> {
        Records {
            keys: &self.keys,
            index: &mut self.index,
        }
    }
}

/// Make `store_dir` with a new header under `password` at `cost` and persist
/// it. Caller writes the sealed index once (empty store or seed + flush) so
/// wrap stays in one place.
///
/// An empty password is refused when its key is derived (`store/kdf.rs`).
fn create_store_core(
    store_dir: &Path,
    password: &[u8],
    cost: KdfCost,
) -> Result<(VaultHeader, Keyring)> {
    crate::host_fs::create_dir_all_private(store_dir.join(INDEX_DIR_NAME))?;
    crate::host_fs::create_dir_all_private(store_dir.join(DATA_DIR_NAME))?;
    let folder = HeldFolder::open(store_dir)?;
    let (header, keys) = create_header(password, cost)?;
    // The derive takes a while, and another drive may have taken the path
    // meanwhile. A vault it holds there keeps its header.
    folder.ensure_same()?;
    for header in [
        VaultHeader::path(store_dir),
        VaultHeader::copy_path(store_dir),
    ] {
        if crate::host_fs::symlink_metadata(header).is_ok() {
            return Err(UprivError::VaultAlreadyExists(store_dir.to_path_buf()));
        }
    }
    save_header(store_dir, &header)?;
    Ok((header, keys))
}

#[cfg(test)]
pub fn create_empty_store(
    store_dir: impl AsRef<Path>,
    password: &[u8],
    cost: KdfCost,
) -> Result<VaultHeader> {
    let store_dir = store_dir.as_ref();
    let (header, keys) = create_store_core(store_dir, password, cost)?;
    save_new_sealed_index(store_dir, &keys, &mut Index::empty())?;
    Ok(header)
}

/// A store [`create_seeded_store`] made.
pub struct SeededStore {
    pub header: VaultHeader,
    /// The tree its first index holds.
    pub index: VaultIndex,
    /// The keyed id of that tree's contents ([`index_logical_hash`]).
    pub logical_hash: String,
    /// The bytes of that index file.
    pub sealed_index: Vec<u8>,
}

/// Create `store/` plus a non-secret seed chunk (`upriv-seed.txt` in the index),
/// with `storage` sealed in the first index. With `hide_sizes`, every blob and
/// the index are padded ([`VaultIndex::hide_sizes`]).
///
/// `initial_files` are `(logical_path, plaintext)` pairs sealed beside the seed
/// before the first index write — plaintext never leaves RAM.
pub fn create_seeded_store(
    store_dir: impl AsRef<Path>,
    password: &[u8],
    cost: KdfCost,
    storage: VaultStorage,
    hide_sizes: bool,
    initial_files: &[(&str, &[u8])],
) -> Result<SeededStore> {
    create_seeded_store_with_trust(
        store_dir,
        password,
        cost,
        storage,
        hide_sizes,
        initial_files,
        std::collections::BTreeMap::new(),
    )
}

pub(crate) fn create_seeded_store_with_trust(
    store_dir: impl AsRef<Path>,
    password: &[u8],
    cost: KdfCost,
    storage: VaultStorage,
    hide_sizes: bool,
    initial_files: &[(&str, &[u8])],
    unlocked_folders: std::collections::BTreeMap<String, TrustedUnlockedFolders>,
) -> Result<SeededStore> {
    let store_dir = store_dir.as_ref();
    let (header, keys) = create_store_core(store_dir, password, cost)?;
    let mut index = Index::empty();
    index.storage = storage;
    index.unlocked_folders = unlocked_folders;
    index.hide_sizes = hide_sizes;
    let seed = seed_plaintext(header.content_identity);
    let files =
        std::iter::once((SEED_LOGICAL_PATH, seed.as_slice())).chain(initial_files.iter().copied());
    for (logical_path, plaintext) in files {
        let (_retired, mutation) =
            chunk::write_logical_file(store_dir, &keys, &mut index, logical_path, plaintext)?;
        mutation.sync_before_index(&mut Records {
            keys: &keys,
            index: &mut index,
        })?;
    }
    let sealed_index = save_new_sealed_index(store_dir, &keys, &mut index)?;
    Ok(SeededStore {
        header,
        logical_hash: index_logical_hash(&index, &keys),
        index,
        sealed_index,
    })
}

/// Unlock an existing steady `store/` (empty or populated index) by the rule
/// of [`unlock`]. A pending password change is refused with
/// [`UprivError::PasswordChangeInterrupted`]: only an open and a rebuild settle
/// one. `data/` stays as it is: the unlocks that go on to change the store
/// match its blobs with the index ([`settle_unclaimed`]). A twin file it writes
/// again replaces the old one with its bytes left as they are.
///
/// Bypasses the in-app unlock throttle on purpose (library API). `open_vault` is
/// the throttled surface.
pub fn open_store(store_dir: impl AsRef<Path>, password: &[u8]) -> Result<OpenedStore> {
    match unlock(store_dir.as_ref(), password, PreviousCopies::Keep)? {
        Unlock::Steady(unlocked) => Ok(OpenedStore {
            header: unlocked.header,
            keys: unlocked.keys,
            index: unlocked.index,
            repaired: unlocked.repaired,
        }),
        Unlock::Pending(_) => Err(UprivError::PasswordChangeInterrupted),
        Unlock::IndexLost(lost) => Err(lost.why),
    }
}

/// The unlock effort of the newest header of `store_dir` ([`probe_header`]);
/// none from a header a newer Upriv wrote.
pub fn probe_kdf_cost(store_dir: impl AsRef<Path>) -> Option<KdfCost> {
    probe_header(store_dir)
        .ok()
        .flatten()
        .and_then(|probe| probe.kdf_cost)
}

/// Where a vault's password change stands, as its header says in the clear.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PasswordChangeState {
    None,
    /// A change started and neither finished nor stopped: a header file
    /// holds `change`. The next open or rebuild settles it.
    Pending,
    /// A change settled forward: the header holds a key below `since`, whose
    /// files wait to be rewritten (Finish).
    Unfinished,
}

/// What the header files of a store say with no password, for the list and
/// Info.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HeaderProbe {
    /// The unlock effort of the newest header.
    pub kdf_cost: Option<KdfCost>,
    /// Keys the newest header's top block holds.
    pub keys: usize,
    pub password_change: PasswordChangeState,
}

/// Read both header files of `store_dir` and describe the newest by
/// generation ([`HeaderProbe`]). `None` when no header file parses, and
/// [`UprivError::FileTooNew`] when either is a newer Upriv's. Nothing is
/// written.
pub fn probe_header(store_dir: impl AsRef<Path>) -> Result<Option<HeaderProbe>> {
    let files = read_header_files(store_dir.as_ref());
    refuse_newer_header(&files)?;
    let headers: Vec<&VaultHeader> = files
        .iter()
        .filter_map(HeaderRead::present)
        .filter_map(|file| file.header.as_ref().ok())
        .collect();
    let Some(newest) = headers
        .iter()
        .max_by_key(|header| header.newest_generation())
    else {
        return Ok(None);
    };
    let top = &newest.top;
    let password_change = if headers.iter().any(|header| header.change.is_some()) {
        PasswordChangeState::Pending
    } else if top.key_ids.iter().any(|id| *id < top.since) {
        PasswordChangeState::Unfinished
    } else {
        PasswordChangeState::None
    };
    Ok(Some(HeaderProbe {
        kdf_cost: newest.kdf_cost(),
        keys: top.key_ids.len(),
        password_change,
    }))
}

#[cfg(test)]
pub fn flush_index(store_dir: impl AsRef<Path>, store: &mut OpenedStore) -> Result<()> {
    let (_, sealed) = flush_index_parts(
        &StoreAnchor::open(store_dir.as_ref()),
        &store.keys,
        &mut store.index,
        PreviousCopies::Keep,
    )?;
    if sealed == Sealed::Flushed {
        store.index.clear_unsealed_holes();
    }
    Ok(())
}

#[cfg(test)]
pub fn sealed_index_contains(store_dir: &Path, keys: &Keyring, logical_path: &str) -> Result<bool> {
    let pairs = [index::IndexPair::of(keys)?];
    let held = |id: KeyId| keys.contains(id);
    let loaded = index::load_index_files(store_dir, &pairs, &held)?;
    Ok(loaded.index.find(logical_path).is_some())
}

/// Seal `index` into `store/index/` under the pair of `keys` and return the
/// sealed bytes, which are now the primary index file, and whether that file
/// is flushed. The seal counts one more save in `index`
/// ([`VaultIndex::saves`]). An error leaves the previous primary in place. A
/// seal that does not flush is logged (`vault_index_unflushed`). The index
/// files it replaces go as `previous` says. A store that is no longer the one
/// `anchor` holds is never written ([`StoreAnchor::ensure_index`]).
pub(crate) fn flush_index_parts(
    anchor: &StoreAnchor,
    keys: &Keyring,
    index: &mut Index,
    previous: PreviousCopies,
) -> Result<(Vec<u8>, Sealed)> {
    let (bytes, sealed) = save_sealed_index(anchor, keys, index, previous)?;
    if sealed == Sealed::Unflushed {
        index::log_index_unflushed(anchor.store());
    }
    Ok((bytes, sealed))
}

/// A warning about the store at `store_dir`: the id of its vault's folder, then
/// `fields`.
pub(crate) fn log_store_event(store_dir: &Path, event: &str, fields: &[(&str, &str)]) {
    let id = store_dir
        .parent()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str())
        .unwrap_or("");
    let mut line = vec![("id", id)];
    line.extend_from_slice(fields);
    crate::logging::log_event(crate::logging::LogLevel::Warn, event, &line);
}

/// The bytes of a header or index file. What stands in its place and is no
/// file, such as a folder, is not the store's: the file reads as missing, or a
/// pipe as an empty one, and the next write of it moves that aside
/// ([`PreviousCopies::write`]).
pub(crate) fn read_store_file(path: &Path) -> std::io::Result<Vec<u8>> {
    let mut options = crate::host_fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // A pipe would keep a blocking open waiting for its other end.
        options.custom_flags(libc::O_NONBLOCK);
    }
    let mut bytes = Vec::new();
    let read = options
        .open(path)
        .and_then(|mut file| file.read_to_end(&mut bytes));
    match read {
        Ok(_) => Ok(bytes),
        Err(_) if crate::host_fs::metadata(path).is_ok_and(|found| !found.host_is_file()) => {
            Err(std::io::ErrorKind::NotFound.into())
        }
        Err(error) => Err(error),
    }
}

/// SHA-256 of both header files and the primary index file (recovery A /
/// persistence `content_hash`): a header file that comes back from an earlier
/// time, either one, shows as a change outside Upriv. A missing file counts as
/// missing; the copy of the index stands in for a missing primary. Blobs are
/// not part of it.
pub fn content_hash_hex(store_dir: impl AsRef<Path>) -> Result<String> {
    let store_dir = store_dir.as_ref();
    let index_bytes = match read_store_file(&index::index_path(store_dir)) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            read_store_file(&index::index_copy_path(store_dir)).map_err(UprivError::from)?
        }
        Err(error) => return Err(error.into()),
    };
    content_hash_with_index(store_dir, &index_bytes)
}

/// True when `store_dir` holds a header file and neither index file: the
/// tree is gone while the vault can still unlock, so its list row is recovery.
pub(crate) fn index_files_missing(store_dir: impl AsRef<Path>) -> bool {
    let store_dir = store_dir.as_ref();
    let header_there = header::VaultHeader::path(store_dir).host_exists()
        || header::VaultHeader::copy_path(store_dir).host_exists();
    header_there
        && !index::index_path(store_dir).host_exists()
        && !index::index_copy_path(store_dir).host_exists()
}

/// [`content_hash_hex`] for a store whose primary index file holds
/// `sealed_index`, as [`flush_index_parts`] just wrote it. Reads the header
/// files only.
pub fn content_hash_with_index(store_dir: impl AsRef<Path>, sealed_index: &[u8]) -> Result<String> {
    let store_dir = store_dir.as_ref();
    let files = read_header_files(store_dir);
    let mut present_any = false;
    let mut hasher = Sha256::new();
    for slot in files {
        match slot {
            HeaderRead::Present(file) => {
                present_any = true;
                hasher.update(b"present\0");
                hasher.update((file.raw.len() as u64).to_le_bytes());
                hasher.update(&file.raw);
            }
            HeaderRead::Missing => hasher.update(b"missing\0"),
            HeaderRead::IoError(error) => return Err(error.into()),
        }
    }
    if !present_any {
        return Err(UprivError::VaultStoreInvalid {
            path: VaultHeader::path(store_dir),
            detail: "missing vault.header".into(),
        });
    }
    hasher.update(sealed_index);
    Ok(sha256_hex(hasher))
}

/// `.upriv-workspace.json` at the root: the file-manager layout is not a
/// vault change.
fn counts_as_vault_content(node: &VaultNode) -> bool {
    node.path != INTERNAL_WORKSPACE_FILE
}

/// Keyed stable id of the vault contents used to decide whether a close needs a
/// new backup zip: each path, whether it is a folder, and each file's size and
/// plaintext digest, authenticated with HMAC-SHA256 under the keyring's
/// `upriv-logical-hash-v1` subkey so `persistence.json` cannot act as an
/// offline zero-password plaintext confirmation oracle.
///
/// Blob ids, chunk versions, offsets, timestamps, and node order are not part
/// of it, so writing the same bytes again is not a change.
/// [`counts_as_vault_content`] decides which files count.
///
/// Writers keep digests from bytes they already hold, so nothing is read here.
/// A file without a current digest (written at random offsets, shrunk, or not
/// written since digests existed) counts by its storage instead: the same
/// storage is the same bytes, and different storage only costs one more zip.
pub fn index_logical_hash(index: &VaultIndex, keys: &Keyring) -> String {
    index_logical_hash_with_key(index, keys.write_logical_hash())
}

fn index_logical_hash_with_key(index: &VaultIndex, key: &[u8; 32]) -> String {
    let mut content: Vec<&VaultNode> = index
        .nodes()
        .iter()
        .filter(|node| counts_as_vault_content(node))
        .collect();
    content.sort_unstable_by(|left, right| left.path.cmp(&right.path));

    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC takes a key of any length");
    for node in content {
        mac.update(node.path.as_bytes());
        mac.update(&[0]);
        let Some((_, size, _)) = node.as_file() else {
            mac.update(b"dir\0");
            continue;
        };
        mac.update(&size.to_le_bytes());
        match node.current_digest() {
            Some(sha256) => {
                mac.update(b"content\0");
                mac.update(sha256.as_bytes());
            }
            None => {
                mac.update(b"storage\0");
                mac.update(node.storage_tag().unwrap_or_default().as_bytes());
            }
        }
        mac.update(&[0]);
    }
    let tag = mac.finalize();
    format!("hmac-sha256:{}", index::lower_hex(tag.as_bytes()))
}

/// The chunks of `node` that `blob`, the bytes of a blob, holds in a form
/// `keys` opens: each read at the offset the node names and opened under the
/// AAD of its index, length, and version, as a read of the file opens it. A
/// test reads with it what an overwrite left of a blob let go of.
#[cfg(all(test, unix))]
pub(crate) fn chunks_that_open(blob: &[u8], keys: &Keyring, node: &VaultNode) -> Vec<u32> {
    let Some((file_id, size, versions)) = node.as_file() else {
        return Vec::new();
    };
    let (Some(offsets), Some(key_ids)) = (node.chunk_offsets(), node.chunk_keys()) else {
        return Vec::new();
    };
    (0..versions.len())
        .filter(|&at| {
            let index = at as u32;
            let plain_len = chunk::chunk_plain_len(size, index, CHUNK_SIZE);
            let start = offsets[at] as usize;
            let Some(sealed) = blob.get(start..start + chunk::cipher_len(plain_len)) else {
                return false;
            };
            let Some(key) = keys.content(key_ids[at]) else {
                return false;
            };
            header::chunk_aad(keys.identity(), file_id, index, plain_len, versions[at])
                .is_ok_and(|aad| aead::decrypt_xchacha(key, sealed, &aad).is_ok())
        })
        .map(|at| at as u32)
        .collect()
}

/// The sealed index file `bytes` opens under the pair of `keys`' block.
#[cfg(all(test, unix))]
pub(crate) fn index_opens(bytes: &[u8], keys: &Keyring) -> bool {
    index::IndexPair::of(keys).is_ok_and(|pair| index::open_sealed_index(&pair, bytes).is_ok())
}

/// The header file `bytes` opens with `password`: it reads as a header, and
/// the keyring of a block it holds opens under the key the password derives.
#[cfg(all(test, unix))]
pub(crate) fn header_opens(bytes: &[u8], password: &[u8]) -> bool {
    let Ok(header) = header::parse_header_bytes(bytes) else {
        return false;
    };
    std::iter::once(&header.top)
        .chain(header.change.as_ref())
        .any(|block| {
            block
                .kdf
                .derive_kek(password)
                .is_ok_and(|kek| Keyring::open(header.content_identity, block, &kek).is_ok())
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;
    use crate::test_support::FAST_KDF;

    #[test]
    fn the_flushed_index_hashes_like_the_files_on_disk() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, b"correct-horse", FAST_KDF).expect("create");
        let mut opened = open_store(&dir, b"correct-horse").expect("open");
        opened.index.push(VaultNode::dir("docs"));
        let (sealed, flushed) = flush_index_parts(
            &StoreAnchor::open(&dir),
            &opened.keys,
            &mut opened.index,
            PreviousCopies::Keep,
        )
        .unwrap();
        assert_eq!(flushed, Sealed::Flushed);
        assert_eq!(
            content_hash_with_index(&dir, &sealed).unwrap(),
            content_hash_hex(&dir).unwrap()
        );
    }

    #[test]
    fn either_header_file_put_back_changes_the_hash() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, b"correct-horse", FAST_KDF).expect("create");
        let recorded = content_hash_hex(&dir).unwrap();
        for path in [VaultHeader::path(&dir), VaultHeader::copy_path(&dir)] {
            let bytes = crate::host_fs::read(&path).unwrap();
            let mut edited = bytes.clone();
            edited.push(b'\n');
            crate::host_fs::write(&path, &edited).unwrap();
            assert_ne!(content_hash_hex(&dir).unwrap(), recorded);
            crate::host_fs::remove_file(&path).unwrap();
            assert_ne!(content_hash_hex(&dir).unwrap(), recorded);
            crate::host_fs::write(&path, &bytes).unwrap();
            assert_eq!(content_hash_hex(&dir).unwrap(), recorded);
        }
    }

    #[test]
    fn create_open_round_trip_empty() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        let password = b"correct-horse";
        create_empty_store(&dir, password, FAST_KDF).expect("create");
        let opened = open_store(&dir, password).expect("open");
        assert!(opened.index.nodes().is_empty());
        assert_eq!(opened.header.kdf_cost(), Some(FAST_KDF));
        assert_eq!(opened.header.top.kdf.parallelism, ARGON2_LANES);
        assert_eq!(opened.header.top.generation, 1);
        assert_eq!(opened.keys.write_id(), KeyId::new(1));
        assert!(!opened.repaired);
        let hash = index_logical_hash(&opened.index, &opened.keys);
        assert!(hash.starts_with("hmac-sha256:"));
        assert_eq!(index_logical_hash(&opened.index, &opened.keys), hash);
    }

    /// A file node whose digest matches its storage.
    fn digested(mut node: VaultNode, sha256: &str) -> VaultNode {
        node.content_digest = Some(ContentDigest {
            sha256: sha256.into(),
            storage: node.storage_tag().expect("file"),
        });
        node
    }

    fn version(byte: u8) -> ChunkVersion {
        ChunkVersion::from_bytes([byte; 8])
    }

    /// One chunk of `version` at `offset`, on key 1.
    fn one_chunk(version: ChunkVersion, offset: u64) -> ChunkList {
        ChunkList {
            versions: vec![version],
            keys: vec![KeyId::new(1)],
            offsets: vec![offset],
        }
    }

    /// `node` with its first chunk written again.
    fn rewrite_first_chunk(mut node: VaultNode, to: ChunkVersion) -> VaultNode {
        if let index::VaultNodeKind::File { chunk_versions, .. } = &mut node.kind {
            chunk_versions[0] = to;
        }
        node
    }

    #[test]
    fn index_logical_hash_ignores_storage_timestamps_and_order() {
        let mut index = VaultIndex::empty();
        index.push(VaultNode::dir("docs"));
        index.push(digested(
            VaultNode::file(
                "docs/a.txt",
                "file-a".into(),
                4,
                one_chunk(version(1), 4096),
            ),
            "sha256:aaaa",
        ));
        index.push(digested(
            VaultNode::file("b.txt", "file-b".into(), 2, one_chunk(version(1), 4096)),
            "sha256:bbbb",
        ));
        let key = [0x42u8; 32];
        let before = index_logical_hash_with_key(&index, &key);
        let same = |other: &VaultIndex| index_logical_hash_with_key(other, &key) == before;

        // Same bytes written again: new blob, versions, offsets, times, and the
        // rewritten node moved to the end of the list.
        let mut rewritten = index.clone();
        let again = VaultNode::file("docs/a.txt", "a2".into(), 4, one_chunk(version(9), 4160));
        let mut again = digested(again, "sha256:aaaa");
        again.created_at += 1_000;
        again.modified_at += 5_000;
        assert!(rewritten.remove("docs/a.txt"));
        rewritten.push(again);
        assert!(same(&rewritten));

        let mut edited = index.clone();
        edited.put(digested(
            VaultNode::file("b.txt", "file-b".into(), 2, one_chunk(version(2), 4096)),
            "sha256:cccc",
        ));
        assert!(!same(&edited));

        let mut renamed = index.clone();
        renamed.move_tree("b.txt", "c.txt", 0);
        assert!(!same(&renamed));

        let mut folder = index.clone();
        folder.push(VaultNode::dir("empty"));
        assert!(!same(&folder));
    }

    /// RFC 2104 HMAC-SHA256 under the logical hash key of each path in order,
    /// a folder as `dir`, a file by its size and digest: a value computed
    /// apart from this code, so `persistence.json` keeps matching what the
    /// vault holds whatever SHA-256 and HMAC crates compute it.
    #[test]
    fn the_logical_hash_is_hmac_sha256_of_the_paths_sizes_and_digests() {
        let mut index = VaultIndex::empty();
        index.push(VaultNode::dir("docs"));
        index.push(digested(
            VaultNode::file(
                "docs/a.txt",
                "file-a".into(),
                4,
                one_chunk(version(1), 4096),
            ),
            "sha256:aaaa",
        ));
        index.push(digested(
            VaultNode::file("b.txt", "file-b".into(), 2, one_chunk(version(1), 4096)),
            "sha256:bbbb",
        ));
        assert_eq!(
            index_logical_hash_with_key(&index, &[0x42u8; 32]),
            "hmac-sha256:1ae2adb96a07c44e93d3384732adabbf3ee5e6895040a2650247d248fccda3bb"
        );
    }

    #[test]
    fn a_file_without_a_current_digest_counts_by_its_storage() {
        let mut index = VaultIndex::empty();
        let note = VaultNode::file("note.txt", "file".into(), 4, one_chunk(version(1), 4096));
        index.push(note.clone());
        let key = [0x42u8; 32];
        let by_storage = index_logical_hash_with_key(&index, &key);
        // Untouched, it is stable.
        assert_eq!(index_logical_hash_with_key(&index, &key), by_storage);

        // A chunk rewrite with no digest is a change, even if the bytes match.
        let mut rewritten = index.clone();
        rewritten.put(rewrite_first_chunk(note.clone(), version(2)));
        assert_ne!(index_logical_hash_with_key(&rewritten, &key), by_storage);

        // A digest left from older storage is ignored, not trusted.
        let stale = rewrite_first_chunk(digested(note.clone(), "sha256:aaaa"), version(2));
        assert!(stale.current_digest().is_none());
        rewritten.put(stale);
        assert_ne!(index_logical_hash_with_key(&rewritten, &key), by_storage);

        // The same file once it has a digest is a different id: one more zip.
        let mut digested_index = index.clone();
        digested_index.put(digested(note, "sha256:aaaa"));
        assert_ne!(
            index_logical_hash_with_key(&digested_index, &key),
            by_storage
        );
    }

    #[test]
    fn index_logical_hash_ignores_workspace_layout() {
        let key = [0x42u8; 32];
        let mut with_layout = VaultIndex::empty();
        with_layout.push(digested(
            VaultNode::file("note.txt", "file".into(), 4, one_chunk(version(1), 4096)),
            "sha256:aaaa",
        ));
        with_layout.push(VaultNode::file(
            INTERNAL_WORKSPACE_FILE,
            "layout".into(),
            2,
            one_chunk(version(3), 4096),
        ));
        let mut other_layout = with_layout.clone();
        other_layout.put(VaultNode::file(
            INTERNAL_WORKSPACE_FILE,
            "layout".into(),
            40,
            one_chunk(version(4), 4176),
        ));
        let same = index_logical_hash_with_key(&with_layout, &key);
        assert_eq!(index_logical_hash_with_key(&other_layout, &key), same);

        let mut edited = with_layout.clone();
        edited.put(digested(
            VaultNode::file("note.txt", "file".into(), 5, one_chunk(version(2), 4096)),
            "sha256:bbbb",
        ));
        assert_ne!(index_logical_hash_with_key(&edited, &key), same);

        // Different vault keys produce completely different MACs for identical contents.
        let other_key = [0x99u8; 32];
        assert_ne!(index_logical_hash_with_key(&with_layout, &other_key), same);
    }

    #[test]
    fn wrong_password_yields_no_plaintext() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, b"right-password", FAST_KDF).unwrap();
        assert!(matches!(
            open_store(&dir, b"wrong-password"),
            Err(UprivError::WrongPassword)
        ));
    }

    fn patch_both_headers(dir: &Path, edit: impl Fn(&mut serde_json::Value)) {
        for path in [
            header::VaultHeader::path(dir),
            header::VaultHeader::copy_path(dir),
        ] {
            let mut value: serde_json::Value =
                serde_json::from_str(&crate::host_fs::read_to_string(&path).unwrap()).unwrap();
            edit(&mut value);
            crate::host_fs::write(&path, serde_json::to_string(&value).unwrap()).unwrap();
        }
    }

    /// A header file a newer Upriv wrote, both or only one, stops the unlock
    /// before any key is derived: nothing is written, the twin at this
    /// Upriv's number included.
    #[test]
    fn a_header_at_a_higher_number_needs_a_newer_upriv() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, b"pw-ok-ok", FAST_KDF).unwrap();
        let primary = header::VaultHeader::path(&dir);
        let copy = header::VaultHeader::copy_path(&dir);
        let original = crate::host_fs::read(&copy).unwrap();
        let mut newer: serde_json::Value = serde_json::from_slice(&original).unwrap();
        newer["format_version"] = serde_json::json!(2);
        let newer = serde_json::to_vec(&newer).unwrap();

        crate::host_fs::write(&primary, &newer).unwrap();
        crate::host_fs::write(&copy, &newer).unwrap();
        let derived = crate::store::derive_count();
        let refused = |result: Result<OpenedStore>| {
            matches!(
                result,
                Err(UprivError::FileTooNew {
                    file: crate::settings::tolerant::FileKind::Header,
                    format_version: 2
                })
            )
        };
        assert!(refused(open_store(&dir, b"pw-ok-ok")));
        assert!(matches!(
            probe_header(&dir),
            Err(UprivError::FileTooNew { .. })
        ));

        crate::host_fs::write(&copy, &original).unwrap();
        assert!(refused(open_store(&dir, b"pw-ok-ok")));
        assert_eq!(crate::store::derive_count(), derived);
        assert_eq!(crate::host_fs::read(&primary).unwrap(), newer);
        assert_eq!(crate::host_fs::read(&copy).unwrap(), original);
    }

    #[test]
    fn unique_salts_across_vaults() {
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("a");
        let b = tmp.path().join("b");
        let ha = create_empty_store(&a, b"same-password-ok", FAST_KDF).unwrap();
        let hb = create_empty_store(&b, b"same-password-ok", FAST_KDF).unwrap();
        assert_ne!(ha.top.kdf.salt_b64, hb.top.kdf.salt_b64);
        assert_ne!(ha.content_identity, hb.content_identity);
        assert_ne!(ha.top.wrapped_keys_b64, hb.top.wrapped_keys_b64);
    }

    #[test]
    fn tamper_kdf_params_fails() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, b"pw-ok-ok-2", FAST_KDF).unwrap();
        patch_both_headers(&dir, |header| {
            header["kdf"]["memory_kib"] = serde_json::json!(64 * 1024);
        });
        assert!(matches!(
            open_store(&dir, b"pw-ok-ok-2"),
            Err(UprivError::WrongPassword)
        ));
    }

    #[test]
    fn password_bytes_are_exact_no_trim() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, b"  padded  ", FAST_KDF).unwrap();
        assert!(open_store(&dir, b"padded").is_err());
        open_store(&dir, b"  padded  ").expect("spaces are part of the password");
    }

    #[test]
    fn load_header_rejects_huge_memory_before_argon2() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, b"pw-ok-ok-3", FAST_KDF).unwrap();
        patch_both_headers(&dir, |header| {
            header["kdf"]["memory_kib"] = serde_json::json!((kdf::MAX_KDF_MEMORY_MIB + 1) * 1024);
        });
        assert!(matches!(
            load_header(&dir),
            Err(UprivError::VaultStoreInvalid { .. })
        ));
    }

    /// Every vault has 4 lanes: a header on any other count does not load,
    /// and nothing derives from it.
    #[test]
    fn load_header_rejects_a_block_on_other_than_four_lanes() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, b"pw-ok-ok-4", FAST_KDF).unwrap();
        patch_both_headers(&dir, |header| {
            header["kdf"]["parallelism"] = serde_json::json!(1);
        });
        assert!(matches!(
            load_header(&dir),
            Err(UprivError::VaultStoreInvalid { .. })
        ));
        assert!(open_store(&dir, b"pw-ok-ok-4").is_err());
    }

    #[test]
    fn create_seeded_store_round_trips_seed_chunk() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        let password = b"seed-round-trip-ok";
        create_seeded_store(
            &dir,
            password,
            FAST_KDF,
            VaultStorage::default(),
            false,
            &[],
        )
        .expect("create");
        let opened = open_store(&dir, password).expect("open");
        let expected = seed_plaintext(opened.header.content_identity);
        let got =
            read_logical_file(&dir, &opened.keys, &opened.index, SEED_LOGICAL_PATH).expect("seed");
        assert_eq!(got, expected);
        assert_eq!(opened.index.nodes().len(), 1);
        assert_eq!(opened.index.storage, VaultStorage::default());
    }

    #[test]
    fn create_seals_the_storage_value_it_is_given() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        let storage = VaultStorage {
            mode: VaultStorageMode::PlainText,
            plain_files: VaultPlainFiles::Whole,
        };
        create_seeded_store(&dir, b"seed-plain-ok", FAST_KDF, storage, false, &[]).expect("create");
        let opened = open_store(&dir, b"seed-plain-ok").expect("open");
        assert_eq!(opened.index.storage, storage);
    }

    /// With Hide file sizes on, every blob of a new store, each record's
    /// sealed bytes, and both index files are Padmé lengths, and the files
    /// read back.
    #[test]
    fn a_store_that_hides_sizes_has_only_padme_lengths() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        let password = b"seed-padded-ok";
        let body = vec![7u8; 300_000];
        create_seeded_store(
            &dir,
            password,
            FAST_KDF,
            VaultStorage::default(),
            true,
            &[("big.bin", &body)],
        )
        .expect("create");
        let padded = |len: u64| crate::store::padme::padme(len) == len;
        for index_file in [index::index_path(&dir), index::index_copy_path(&dir)] {
            assert!(padded(crate::host_fs::metadata(&index_file).unwrap().len()));
        }
        let opened = open_store(&dir, password).expect("open");
        for node in opened.index.nodes() {
            let (file_id, _, _) = node.as_file().unwrap();
            let blob = blob_path(&dir, file_id).unwrap();
            let mut file =
                crate::paths::open_nofollow(&blob, crate::paths::NofollowMode::Read).unwrap();
            let len = file.metadata().unwrap().len();
            assert!(padded(len), "{len}");
            let newest = newest_record(&mut file, len).unwrap();
            assert!(padded(newest.len - record::FOOTER_LEN), "{newest:?}");
            assert_eq!(
                newest.filler(node.filler_at).map(|(_, end)| end),
                Some(newest.start)
            );
            let record = read_record(&blob, file_id, &opened.keys, false).unwrap();
            assert_eq!(record.node.filler_at, node.filler_at);
        }
        let got = read_logical_file(&dir, &opened.keys, &opened.index, "big.bin").unwrap();
        assert_eq!(got, body);
    }

    #[test]
    fn create_seeded_store_seals_initial_files() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        let password = b"seed-initial-files";
        create_seeded_store(
            &dir,
            password,
            FAST_KDF,
            VaultStorage::default(),
            false,
            &[("README.md", b"# Hello\n")],
        )
        .expect("create");
        let opened = open_store(&dir, password).expect("open");
        let got =
            read_logical_file(&dir, &opened.keys, &opened.index, "README.md").expect("readme");
        assert_eq!(got, b"# Hello\n");
        assert_eq!(opened.index.nodes().len(), 2);
    }

    #[test]
    fn create_writes_matching_header_copy_and_danger_notice() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, b"copy-pair-ok", FAST_KDF).unwrap();
        let primary = crate::host_fs::read(header::VaultHeader::path(&dir)).unwrap();
        let copy = crate::host_fs::read(header::VaultHeader::copy_path(&dir)).unwrap();
        assert_eq!(primary, copy);
        assert!(dir.join(header::STORE_DANGER_FILE_NAME).host_is_file());
        let header = load_header(&dir).unwrap();
        assert_eq!(header.warning, header::HEADER_WARNING);
    }

    #[test]
    fn danger_notice_is_restored_when_missing_or_changed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("DANGER-DO-NOT-EDIT.md");
        let expected = include_bytes!("DANGER-DO-NOT-EDIT.md");
        header::ensure_danger_notice(dir.path()).unwrap();
        assert_eq!(crate::host_fs::read(&path).unwrap(), expected.as_slice());
        crate::host_fs::write(&path, b"edited").unwrap();
        header::ensure_danger_notice(dir.path()).unwrap();
        assert_eq!(crate::host_fs::read(&path).unwrap(), expected.as_slice());
    }

    #[test]
    fn load_header_does_not_rewrite_a_missing_primary() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, b"list-reads-copy", FAST_KDF).unwrap();
        crate::host_fs::remove_file(header::VaultHeader::path(&dir)).unwrap();
        let header = load_header(&dir).expect("the effort comes from the copy");
        assert_eq!(header.warning, header::HEADER_WARNING);
        assert!(!header::VaultHeader::path(&dir).host_exists());
    }

    #[test]
    fn broken_primary_reports_its_own_error_when_copy_is_absent() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, b"broken-primary", FAST_KDF).unwrap();
        let path = header::VaultHeader::path(&dir);
        crate::host_fs::write(&path, b"not-json").unwrap();
        crate::host_fs::remove_file(header::VaultHeader::copy_path(&dir)).unwrap();
        let err = load_header(&dir).expect_err("broken header");
        match err {
            UprivError::VaultStoreInvalid { detail, .. } => {
                assert!(detail.contains("invalid"), "{detail}");
            }
            other => panic!("expected invalid header, got {other:?}"),
        }
    }
}
