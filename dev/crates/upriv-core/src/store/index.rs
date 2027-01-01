//! Sealed logical tree (`store/index/root.idx.enc` and a byte-identical `.copy`).
//! Empty vault = no files. The primary file is the commit and is written
//! first; the copy holds the previous tree until the primary is in place.
//!
//! The index is sealed under a **pair**: the index key of a keyring's write
//! key and the AAD of that keyring's header block ([`super::keys`]). An index
//! under any other pair does not open, so someone who holds an older key
//! cannot make a tree the vault accepts. When both files open and hold
//! different trees, the one with the higher save count is the vault's tree
//! (the primary on a tie): the primary after a crash between a seal's two
//! writes, the copy when the disk brought an older primary back.
//!
//! Beside the tree it holds the vault's storage value ([`VaultStorage`]),
//! the only value that lets an open write plain text to disk.
//!
//! In a vault that hides its file sizes, each index file's length is a Padmé
//! value ([`encode_index`]), so it tells little about how many files the
//! tree holds or how long their names are.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

use super::aead::{open_index, seal_index, AES_SIV_NONCE_LEN, AES_SIV_TAG_LEN, INDEX_KEY_LEN};
use super::anchor::StoreAnchor;
use super::chunk::validate_logical_path;
use super::header::index_aad;
use super::keys::{KeyId, Keyring};
use super::log_store_event;
use super::padme::padded_len;
use super::storage::VaultStorage;
use super::tree::parent_logical;
use crate::error::{Result, UprivError};
use crate::paths;
use crate::vault::wipe::{CopyPart, PreviousCopies};

pub const INDEX_DIR_NAME: &str = "index";
pub const INDEX_FILE_NAME: &str = "root.idx.enc";
pub const INDEX_COPY_FILE_NAME: &str = "root.idx.enc.copy";
pub const DATA_DIR_NAME: &str = "data";

/// Ciphertext the in-memory index no longer names, but the sealed index might.
/// Kept until the next successful seal so a rewrite cannot overwrite it early.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeadBlobSpan {
    pub file_id: String,
    pub offset: u64,
    pub len: u64,
}

/// Unlocked folder choices this vault trusts on one device
/// (`crate::device::ThisDevice::record_key`).
///
/// Sealed inside the encrypted index so an edit to unauthenticated
/// `vault_settings.toml` or `app_settings.toml` cannot turn on the unlocked folder or
/// redirect it to an unapproved path without the user confirming after unlock.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrustedUnlockedFolders {
    /// Independent per vault and device. Never exported with public settings.
    pub(crate) key: [u8; 32],
    /// Whether the user approved mounting an unlocked folder for an encrypted
    /// vault on this device.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub encrypted: bool,
    /// Approved unlocked-folder destination keys on this device
    /// (`"beside_data_folder"` for `{data_folder}/upriv-unlocked`, or the
    /// keyed binding of a row to its group and effective Upriv folder).
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub paths: BTreeSet<String>,
}

impl std::fmt::Debug for TrustedUnlockedFolders {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TrustedUnlockedFolders")
            .field("encrypted", &self.encrypted)
            .field("paths", &self.paths)
            .finish_non_exhaustive()
    }
}
impl Default for TrustedUnlockedFolders {
    fn default() -> Self {
        let mut key = [0; 32];
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut key);
        Self {
            key,
            encrypted: false,
            paths: BTreeSet::new(),
        }
    }
}
impl Drop for TrustedUnlockedFolders {
    fn drop(&mut self) {
        zeroize::Zeroize::zeroize(&mut self.key);
    }
}
impl TrustedUnlockedFolders {
    pub fn is_empty(&self) -> bool {
        !self.encrypted && self.paths.is_empty()
    }
}

/// The sealed logical tree. This is the **only** place a logical name exists:
/// names never reach `store/data/` filenames and never enter a chunk AAD, so
/// rename and move are index-only edits that rewrite no ciphertext.
///
/// Reading one checks the tree rules ([`VaultIndex::check_tree`]): a sealed
/// tree that breaks them does not open, like one whose tag fails.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(try_from = "IndexFile")]
pub struct VaultIndex {
    /// How many times this tree was sealed to the store: each seal counts one
    /// more ([`save_sealed_index`]). A recovery record carries the number of
    /// the seal it was written for, so a rebuild can tell the newer of two
    /// records for one path without trusting any clock.
    pub saves: u64,
    /// Some blob's key copy is behind the header: the pass makes it the
    /// header's ([`super::key_copy`]). Written only when true.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub key_copies_due: bool,
    /// Where the vault's files appear while it is open. An open writes plain
    /// text to disk only when this and the copy in `vault_settings.toml` both say so.
    /// Every seal carries it as it is; only the Storage change and a reset at
    /// open set it. Written only when it is not the default; a missing one
    /// reads as the default.
    #[serde(skip_serializing_if = "VaultStorage::is_default")]
    pub storage: VaultStorage,
    /// Unlocked-folder destinations approved by the user on each device
    /// (`ThisDevice::record_key`). An unapproved toggle or path asks for
    /// confirmation after unlock before mounting or writing plaintext.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub unlocked_folders: BTreeMap<String, TrustedUnlockedFolders>,
    /// Ask before a new or changed unlocked folder is used, on every device
    /// of this vault. Written only when `false`; a missing one reads `true`.
    /// `vault_settings.toml` holds its copy (`[unlocked_folder] confirm_changes`),
    /// which decides nothing.
    #[serde(skip_serializing_if = "is_true")]
    pub confirm_changes: bool,
    /// Every file and folder, in the order they joined the tree. Changed only
    /// through the methods below, which keep `lookup` in step with it.
    nodes: Vec<VaultNode>,
    /// Blobs an unlock found in `data/` with no file naming them, moved to the
    /// vault's `unclaimed/` folder. Not part of the tree.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unclaimed: Vec<UnclaimedBlob>,
    /// Blobs this tree let go of ([`ReleasedBlob`]), each with where its
    /// pieces were: the ones each seal dropped, and the ones a password
    /// change reserves for its next batch before they exist. Whichever index
    /// file a crash leaves, every blob of a seal cut short is named or listed
    /// here, so none reaches `unclaimed/` as unnamed. The first seal that flushes
    /// takes them out ([`Self::take_released`]), unless a file or an unclaimed
    /// entry names one again (a file emptied and written again keeps its id).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub released: Vec<ReleasedBlob>,
    /// Blobs that may hold dead pieces, by file id ([`Self::note_rewritten`]):
    /// pieces a range write, a truncate, or an undone pack left that the tree
    /// no longer names, which only the blob's own layout tells from the live
    /// ones, and records the blob's newest one does not link to; and blobs
    /// whose record could not be written ([`Self::list_rewritten`]). Each
    /// seal keeps only the ids a file names.
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    pub rewritten: BTreeSet<String>,
    /// Not sealed. Cleared after the index that abandoned these spans is flushed.
    #[serde(skip)]
    pub dead_until_seal: Vec<DeadBlobSpan>,
    /// Not sealed. Released blobs this session removed or moved without a
    /// flush that shows it on the disk: they stay listed in every seal of
    /// the session, so a power cut that brings one back still finds it
    /// released, and they are not tried again.
    #[serde(skip)]
    pub released_unflushed: Vec<String>,
    /// Not sealed. The folders of `data/` this session's take-outs removed
    /// or moved a blob from: a normal close removes each that is empty, once
    /// the session is gone, so no shard folder the session knows to be named
    /// on the disk goes while it lasts ([`super::chunk::KnownShards`]).
    #[serde(skip)]
    pub vacated: BTreeSet<PathBuf>,
    /// Not sealed. What this session's writes left for close to look at.
    #[serde(skip)]
    pub writes: SessionWrites,
    /// Not sealed. The vault hides its file sizes (`[security] hide_sizes`),
    /// as `vault_settings.toml` said when the session or the job on the closed vault
    /// began: each seal pads this index, and each record written pads its
    /// blob ([`super::record`]). Off for a store with no vault around it.
    #[serde(skip)]
    pub hide_sizes: bool,
    /// Not sealed. Where each path sits in `nodes`.
    #[serde(skip)]
    lookup: PathLookup,
}

/// [`VaultIndex::confirm_changes`] of an index without it.
fn default_true() -> bool {
    true
}

fn is_true(value: &bool) -> bool {
    *value
}

/// The sealed fields of [`VaultIndex`], as the index file holds them. The
/// store's number is outside the sealed tree, before its nonce, and the AAD
/// binds it ([`INDEX_MAGIC`]).
#[derive(Deserialize)]
struct IndexFile {
    #[serde(default)]
    saves: u64,
    #[serde(default)]
    key_copies_due: bool,
    #[serde(default)]
    storage: VaultStorage,
    #[serde(default)]
    unlocked_folders: BTreeMap<String, TrustedUnlockedFolders>,
    #[serde(default = "default_true")]
    confirm_changes: bool,
    #[serde(default)]
    nodes: Vec<VaultNode>,
    #[serde(default)]
    unclaimed: Vec<UnclaimedBlob>,
    #[serde(default)]
    released: Vec<ReleasedBlob>,
    #[serde(default)]
    rewritten: BTreeSet<String>,
}

impl TryFrom<IndexFile> for VaultIndex {
    type Error = String;

    fn try_from(file: IndexFile) -> std::result::Result<Self, String> {
        let lookup = PathLookup::of(&file.nodes);
        let index = Self {
            saves: file.saves,
            key_copies_due: file.key_copies_due,
            storage: file.storage,
            unlocked_folders: file.unlocked_folders,
            confirm_changes: file.confirm_changes,
            nodes: file.nodes,
            unclaimed: file.unclaimed,
            released: file.released,
            rewritten: file.rewritten,
            dead_until_seal: Vec::new(),
            released_unflushed: Vec::new(),
            vacated: BTreeSet::new(),
            writes: SessionWrites::default(),
            hide_sizes: false,
            lookup,
        };
        index.check_tree()?;
        Ok(index)
    }
}

/// The lookup is derived from the nodes, so it takes no part in equality.
impl PartialEq for VaultIndex {
    fn eq(&self, other: &Self) -> bool {
        self.saves == other.saves
            && self.key_copies_due == other.key_copies_due
            && self.storage == other.storage
            && self.unlocked_folders == other.unlocked_folders
            && self.confirm_changes == other.confirm_changes
            && self.nodes == other.nodes
            && self.unclaimed == other.unclaimed
            && self.released == other.released
            && self.rewritten == other.rewritten
            && self.dead_until_seal == other.dead_until_seal
            && self.released_unflushed == other.released_unflushed
            && self.vacated == other.vacated
            && self.writes == other.writes
            && self.hide_sizes == other.hide_sizes
    }
}

impl Eq for VaultIndex {}

impl Drop for VaultIndex {
    fn drop(&mut self) {
        fn zeroize_node(node: &mut VaultNode) {
            node.path.zeroize();
            if let Some(digest) = node.content_digest.as_mut() {
                digest.sha256.zeroize();
                digest.storage.zeroize();
            }
            if let VaultNodeKind::File { file_id, .. } = &mut node.kind {
                file_id.zeroize();
            }
        }
        for node in &mut self.nodes {
            zeroize_node(node);
        }
        for unclaimed in &mut self.unclaimed {
            unclaimed.name.zeroize();
            if let Some(file) = unclaimed.file.as_mut() {
                zeroize_node(file);
            }
        }
        for released in &mut self.released {
            released.name.zeroize();
        }
        // `BTreeMap` keys and `BTreeSet` elements are immutable in place, so
        // move them out into owned strings to zeroize before dropping.
        for (mut device, mut trusted) in std::mem::take(&mut self.unlocked_folders) {
            device.zeroize();
            for mut path in std::mem::take(&mut trusted.paths) {
                path.zeroize();
            }
        }
        for mut id in std::mem::take(&mut self.rewritten) {
            id.zeroize();
        }
        for name in &mut self.released_unflushed {
            name.zeroize();
        }
        for stream in &mut self.writes.streams {
            stream.file_id.zeroize();
            stream.path.zeroize();
        }
        for mut id in std::mem::take(&mut self.writes.rewritten_blobs) {
            id.zeroize();
        }
        for (mut id, _) in std::mem::take(&mut self.writes.records) {
            id.zeroize();
        }
    }
}

/// Where each node sits in [`VaultIndex`]'s list, so finding a path is one
/// probe, not a scan of every node. It is keyed by a hash of the path and
/// holds no second copy of any name. A hash two paths share is marked
/// [`Slot::Shared`], and a lookup that meets it scans the list, so a lookup
/// always answers what the list holds.
#[derive(Clone, Default)]
struct PathLookup {
    hasher: std::collections::hash_map::RandomState,
    slots: std::collections::HashMap<u64, Slot>,
}

#[derive(Clone, Copy)]
enum Slot {
    /// The one node whose path has this hash, by its place in the list.
    At(usize),
    /// More than one node has a path with this hash.
    Shared,
}

impl PathLookup {
    fn of(nodes: &[VaultNode]) -> Self {
        let mut lookup = Self::default();
        lookup.slots.reserve(nodes.len());
        for (at, node) in nodes.iter().enumerate() {
            lookup.insert(&node.path, at);
        }
        lookup
    }

    fn key(&self, path: &str) -> u64 {
        use std::hash::BuildHasher;
        self.hasher.hash_one(path)
    }

    fn insert(&mut self, path: &str, at: usize) {
        let key = self.key(path);
        self.slots
            .entry(key)
            .and_modify(|slot| *slot = Slot::Shared)
            .or_insert(Slot::At(at));
    }

    /// Drop the key of `path`, the node at `at`. A key two paths share stays
    /// shared, so its lookups keep scanning.
    fn forget(&mut self, at: usize, path: &str) {
        let key = self.key(path);
        if matches!(self.slots.get(&key), Some(Slot::At(place)) if *place == at) {
            self.slots.remove(&key);
        }
    }

    /// The nodes in `removed` left the list: each one's place before the
    /// removal, ascending, with its path. Their keys go, and every later node
    /// moves down one place for each removed node before it. Nothing is
    /// hashed but the removed paths.
    fn remove(&mut self, removed: &[(usize, &str)]) {
        for (at, path) in removed {
            self.forget(*at, path);
        }
        for slot in self.slots.values_mut() {
            if let Slot::At(at) = slot {
                let before = removed.partition_point(|(gone, _)| *gone < *at);
                *at -= before;
            }
        }
    }

    fn find(&self, nodes: &[VaultNode], path: &str) -> Option<usize> {
        match self.slots.get(&self.key(path))? {
            Slot::At(at) => nodes
                .get(*at)
                .is_some_and(|node| node.path == path)
                .then_some(*at),
            Slot::Shared => nodes.iter().position(|node| node.path == path),
        }
    }
}

impl std::fmt::Debug for PathLookup {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PathLookup")
            .field("slots", &self.slots.len())
            .finish()
    }
}

/// Most files appended from byte 0 at the same time that keep a running digest.
/// Past this the oldest stream is bound to its file as it is; a later append
/// to that file counts by its storage.
const MAX_DIGEST_STREAMS: usize = 16;

/// RAM-only bookkeeping of one open session, so close needs no extra disk reads.
#[derive(Clone)]
pub struct SessionWrites {
    /// Writers hash plaintext they already hold. Off when no close compares it.
    pub track_digests: bool,
    /// Blobs a range write or truncate left dead bytes in. Close packs only these.
    pub rewritten_blobs: std::collections::BTreeSet<String>,
    /// The newest recovery record of each blob this session opened for a
    /// write, `(start, length)` with its footer, by `file_id`. Found from the
    /// blob's last bytes, and kept here once chunks are written after it, so
    /// chunk placement still keeps off it ([`super::record`]).
    pub(crate) records: std::collections::HashMap<String, (u64, u64)>,
    /// Running digest of files written in order from byte 0, by `file_id`.
    streams: Vec<DigestStream>,
}

#[derive(Clone)]
struct DigestStream {
    file_id: String,
    /// Where the file is, kept in step by [`VaultIndex::move_tree`], so the
    /// digest is bound to its node without a walk of the tree.
    path: String,
    hasher: sha2::Sha256,
    len: u64,
}

impl Default for SessionWrites {
    fn default() -> Self {
        Self {
            track_digests: true,
            rewritten_blobs: Default::default(),
            records: Default::default(),
            streams: Vec::new(),
        }
    }
}

impl std::fmt::Debug for SessionWrites {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionWrites")
            .field("track_digests", &self.track_digests)
            .field("rewritten_blobs", &self.rewritten_blobs)
            .field("records", &self.records.len())
            .field("streams", &self.streams.len())
            .finish()
    }
}

/// Hasher state is not compared: two trackers over the same files and lengths
/// are the same bookkeeping.
impl PartialEq for SessionWrites {
    fn eq(&self, other: &Self) -> bool {
        self.track_digests == other.track_digests
            && self.rewritten_blobs == other.rewritten_blobs
            && self.records == other.records
            && self.streams.len() == other.streams.len()
            && self
                .streams
                .iter()
                .zip(&other.streams)
                .all(|(a, b)| a.file_id == b.file_id && a.path == b.path && a.len == b.len)
    }
}

impl Eq for SessionWrites {}

/// The digits of every hex text the store writes: lowercase only.
const HEX_DIGITS: &[u8; 16] = b"0123456789abcdef";

/// `bytes` in lowercase hex, two digits a byte.
pub(super) fn lower_hex(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        text.push(char::from(HEX_DIGITS[usize::from(byte >> 4)]));
        text.push(char::from(HEX_DIGITS[usize::from(byte & 0x0f)]));
    }
    text
}

/// `sha256:` and the digest `hasher` ends with, in lowercase hex.
pub(crate) fn sha256_hex(hasher: sha2::Sha256) -> String {
    use sha2::Digest;
    format!("sha256:{}", lower_hex(&hasher.finalize()))
}

/// The SHA-256 of an index file's bytes: what a positions list names the
/// index file it was written beside by (`vault::positions`).
pub(crate) fn index_file_hash(bytes: &[u8]) -> String {
    use sha2::Digest;
    let mut hasher = sha2::Sha256::new();
    hasher.update(bytes);
    sha256_hex(hasher)
}

impl SessionWrites {
    /// The running digest of `file_id` when it covers exactly `len` bytes.
    pub(crate) fn take_stream(&mut self, file_id: &str, len: u64) -> Option<sha2::Sha256> {
        let at = self.streams.iter().position(|s| s.file_id == file_id)?;
        let stream = self.streams.remove(at);
        (stream.len == len).then_some(stream.hasher)
    }

    pub(crate) fn forget_stream(&mut self, file_id: &str) {
        self.streams.retain(|s| s.file_id != file_id);
    }

    /// A pack moved this file to a new blob without changing its bytes.
    pub(crate) fn moved_blob(&mut self, from: &str, to: &str) {
        if let Some(stream) = self.streams.iter_mut().find(|s| s.file_id == from) {
            stream.file_id = to.to_string();
        }
        self.rewritten_blobs.remove(from);
        self.records.remove(from);
    }
}

/// What keeps a file from being read in full. The file stays in the tree with
/// this mark until the person deletes it, it is written again, or a read of
/// the whole file succeeds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileProblem {
    /// Its blob is gone, or ends before data the index names.
    Missing,
    /// Part of its data does not pass the chunk tag.
    Damaged,
    /// The disk reports an error reading part of its data, which may still
    /// be there for a later read.
    DiskError,
}

impl FileProblem {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::Damaged => "damaged",
            Self::DiskError => "disk_error",
        }
    }
}

/// A blob kept in the vault's `unclaimed/` folder because no file of the tree
/// names it. Only the person deletes it or puts it back.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UnclaimedBlob {
    /// Its file name in `unclaimed/`.
    pub name: String,
    /// Its length in bytes.
    pub size: u64,
    /// When the unlock found it unclaimed and moved it there, in Unix epoch
    /// milliseconds.
    pub found_at: u64,
    /// The file it holds, as something else of this vault named it: the
    /// record the blob carries, or the index in a backup zip. `None` when
    /// none does, so it cannot be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<VaultNode>,
}

/// A blob a seal let go of ([`VaultIndex::released`]), with where its pieces
/// were then, so whichever later seal takes it out overwrites the same bytes.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReleasedBlob {
    /// A blob of `data/` by its file id, one of `unclaimed/` by its name there.
    pub name: String,
    /// `None` for an unclaimed blob, and for a blob a password change released
    /// before it made it: only the blob's own newest record says where its
    /// pieces are.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<BlobLayout>,
}

/// Where a file's pieces lie in its blob: the file's size, and its chunk
/// offsets in chunk order as runs, each its first offset and how many pieces
/// follow one another from it, one full piece apart. A blob written in one go
/// is one run. A padded blob also says where the filler before its newest
/// record starts ([`VaultNode::filler_at`]).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BlobLayout {
    pub size: u64,
    pub runs: Vec<(u64, u32)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filler_at: Option<u64>,
}

/// Bytes in a [`ChunkVersion`].
pub(crate) const CHUNK_VERSION_LEN: usize = 8;
/// What [`ChunkVersion::of_nonce`] hashes before the nonce.
const CHUNK_VERSION_LABEL: &[u8] = b"upriv-chunk-version-v1";

/// The value one write of a chunk is sealed under: the first 8 bytes of
/// SHA-256 of a label and the chunk's fresh random nonce
/// ([`ChunkVersion::of_nonce`]). Each write has its own, and
/// [`super::header::chunk_aad`] binds it, so a stale copy of that chunk does
/// not open; with the key, a chunk opens from its own bytes. Held as its 8
/// bytes; the index and the AAD carry it as 16 lowercase hex digits.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct ChunkVersion([u8; CHUNK_VERSION_LEN]);

impl ChunkVersion {
    #[cfg(test)]
    pub(crate) const fn from_bytes(bytes: [u8; CHUNK_VERSION_LEN]) -> Self {
        Self(bytes)
    }

    /// The version of the chunk sealed under `nonce`.
    pub(crate) fn of_nonce(nonce: &[u8; super::aead::XCHACHA_NONCE_LEN]) -> Self {
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(CHUNK_VERSION_LABEL);
        hasher.update(nonce);
        let digest = hasher.finalize();
        let mut bytes = [0u8; CHUNK_VERSION_LEN];
        bytes.copy_from_slice(&digest[..CHUNK_VERSION_LEN]);
        Self(bytes)
    }

    pub(crate) const fn as_bytes(&self) -> &[u8; CHUNK_VERSION_LEN] {
        &self.0
    }

    /// The 16 lowercase hex digits the index and the AAD carry.
    pub fn hex(self) -> [u8; CHUNK_VERSION_LEN * 2] {
        let mut out = [0u8; CHUNK_VERSION_LEN * 2];
        for (pair, byte) in out.chunks_exact_mut(2).zip(self.0) {
            pair[0] = HEX_DIGITS[usize::from(byte >> 4)];
            pair[1] = HEX_DIGITS[usize::from(byte & 0x0f)];
        }
        out
    }

    /// Read 16 lowercase hex digits; anything else is not a version. An index
    /// holds one per chunk, so this runs millions of times on a large vault.
    fn parse(hex: &str) -> Option<Self> {
        /// Each byte's value as a lowercase hex digit; 0xff where it is none.
        const VALUES: [u8; 256] = {
            let mut values = [0xff; 256];
            let mut digit = 0;
            while digit < 16 {
                values[HEX_DIGITS[digit] as usize] = digit as u8;
                digit += 1;
            }
            values
        };
        let hex = hex.as_bytes();
        if hex.len() != CHUNK_VERSION_LEN * 2 {
            return None;
        }
        let mut bytes = [0u8; CHUNK_VERSION_LEN];
        for (byte, pair) in bytes.iter_mut().zip(hex.chunks_exact(2)) {
            let (high, low) = (VALUES[usize::from(pair[0])], VALUES[usize::from(pair[1])]);
            if (high | low) > 0x0f {
                return None;
            }
            *byte = (high << 4) | low;
        }
        Some(Self(bytes))
    }
}

impl std::fmt::Display for ChunkVersion {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let hex = self.hex();
        f.write_str(std::str::from_utf8(&hex).map_err(|_| std::fmt::Error)?)
    }
}

impl std::fmt::Debug for ChunkVersion {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Display::fmt(self, f)
    }
}

impl Serialize for ChunkVersion {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for ChunkVersion {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        struct HexVisitor;
        impl serde::de::Visitor<'_> for HexVisitor {
            type Value = ChunkVersion;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("16 lowercase hex digits")
            }

            fn visit_str<E: serde::de::Error>(
                self,
                hex: &str,
            ) -> std::result::Result<ChunkVersion, E> {
                ChunkVersion::parse(hex)
                    .ok_or_else(|| E::invalid_value(serde::de::Unexpected::Str(hex), &self))
            }
        }
        deserializer.deserialize_str(HexVisitor)
    }
}

/// One logical entry — a file or a directory. Directories are stored explicitly
/// so an empty folder is representable and a mount can `stat` it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VaultNode {
    pub path: String,
    pub kind: VaultNodeKind,
    /// Unix epoch milliseconds (see `crate::time::unix_millis`).
    pub created_at: u64,
    pub modified_at: u64,
    /// Plaintext digest for the close backup check, set by the write that
    /// already held the bytes. A digest bound to older storage is ignored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_digest: Option<ContentDigest>,
    /// Set when a read found this file's data missing or damaged. Sealed with
    /// the index so the mark stays across sessions; not vault content.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<FileProblem>,
    /// Where the filler of a padded blob starts: the random bytes before its
    /// newest record that round its size (Hide file sizes), present even
    /// when that filler is empty. No piece lies in it: placing one there
    /// moves this past the piece's slot. `None` for a blob with no filler.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filler_at: Option<u64>,
}

/// SHA-256 of a file's plaintext, bound to the storage it was written to.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContentDigest {
    /// `sha256:<hex>` of the plaintext bytes.
    pub sha256: String,
    /// [`VaultNode::storage_tag`] when it was computed. A rewrite, pack, or
    /// truncate moves the tag, so a stale digest is never reused.
    pub storage: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum VaultNodeKind {
    Dir,
    File {
        file_id: String,
        size: u64,
        /// One entry per chunk, aligned with `chunk_index`. Regenerated whenever
        /// that chunk is rewritten and bound into its AAD, so a stale blob
        /// cannot be replayed without the index key.
        chunk_versions: Vec<ChunkVersion>,
        /// The id of the key each chunk is sealed with, aligned with
        /// `chunk_versions`. [`KeyId::NONE`] marks a chunk that has no key: it
        /// was unreadable when a password change copied it, or its blob was
        /// missing then, and the key it was written with left the vault. It
        /// reads as damaged.
        chunk_keys: Vec<KeyId>,
        /// Byte offset of that chunk inside `store/data/<hh>/<file_id>.blob`.
        /// A rewrite stores the new ciphertext in a free span, or appends one.
        /// Bytes the index no longer names stay until that index is sealed,
        /// then they are packed when the waste is large enough to copy.
        chunk_offsets: Vec<u64>,
    },
}

/// Where one file's chunks are: version, key, and offset of each, in order.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ChunkList {
    pub versions: Vec<ChunkVersion>,
    pub keys: Vec<KeyId>,
    pub offsets: Vec<u64>,
}

impl ChunkList {
    pub(crate) fn with_capacity(count: usize) -> Self {
        Self {
            versions: Vec::with_capacity(count),
            keys: Vec::with_capacity(count),
            offsets: Vec::with_capacity(count),
        }
    }

    pub(crate) fn push(&mut self, version: ChunkVersion, key: KeyId, offset: u64) {
        self.versions.push(version);
        self.keys.push(key);
        self.offsets.push(offset);
    }

    pub(crate) fn len(&self) -> usize {
        self.versions.len()
    }
}

impl VaultNode {
    pub fn file(path: &str, file_id: String, size: u64, chunks: ChunkList) -> Self {
        let now = crate::time::unix_millis();
        Self {
            path: path.to_string(),
            kind: VaultNodeKind::File {
                file_id,
                size,
                chunk_versions: chunks.versions,
                chunk_keys: chunks.keys,
                chunk_offsets: chunks.offsets,
            },
            created_at: now,
            modified_at: now,
            content_digest: None,
            problem: None,
            filler_at: None,
        }
    }

    pub fn dir(path: &str) -> Self {
        let now = crate::time::unix_millis();
        Self {
            path: path.to_string(),
            kind: VaultNodeKind::Dir,
            created_at: now,
            modified_at: now,
            content_digest: None,
            problem: None,
            filler_at: None,
        }
    }

    /// Where a file's ciphertext lives: blob id, size, chunk versions and
    /// offsets. Chunk AAD binds the id and versions, so the same tag means the
    /// same plaintext. `None` for a directory.
    pub fn storage_tag(&self) -> Option<String> {
        use sha2::{Digest, Sha256};
        let VaultNodeKind::File {
            file_id,
            size,
            chunk_versions,
            chunk_offsets,
            ..
        } = &self.kind
        else {
            return None;
        };
        let mut hasher = Sha256::new();
        hasher.update(file_id.as_bytes());
        hasher.update(size.to_le_bytes());
        for version in chunk_versions {
            hasher.update([0]);
            hasher.update(version.hex());
        }
        for offset in chunk_offsets {
            hasher.update(offset.to_le_bytes());
        }
        Some(sha256_hex(hasher))
    }

    /// The plaintext digest when it still matches this file's storage.
    pub fn current_digest(&self) -> Option<&str> {
        let digest = self.content_digest.as_ref()?;
        (Some(digest.storage.as_str()) == self.storage_tag().as_deref())
            .then_some(digest.sha256.as_str())
    }

    /// Record `sha256` as the digest of this file's current storage.
    pub(crate) fn bind_digest(&mut self, sha256: String) {
        self.content_digest = self
            .storage_tag()
            .map(|storage| ContentDigest { sha256, storage });
    }

    pub fn is_dir(&self) -> bool {
        matches!(self.kind, VaultNodeKind::Dir)
    }

    /// `(file_id, size, chunk_versions)` for a file node; `None` for a directory.
    pub fn as_file(&self) -> Option<(&str, u64, &[ChunkVersion])> {
        match &self.kind {
            VaultNodeKind::Dir => None,
            VaultNodeKind::File {
                file_id,
                size,
                chunk_versions,
                ..
            } => Some((file_id.as_str(), *size, chunk_versions.as_slice())),
        }
    }

    /// Byte offset of each chunk inside `store/data/<hh>/<file_id>.blob`.
    pub fn chunk_offsets(&self) -> Option<&[u64]> {
        match &self.kind {
            VaultNodeKind::Dir => None,
            VaultNodeKind::File { chunk_offsets, .. } => Some(chunk_offsets.as_slice()),
        }
    }

    /// The key each chunk is sealed with.
    pub fn chunk_keys(&self) -> Option<&[KeyId]> {
        match &self.kind {
            VaultNodeKind::Dir => None,
            VaultNodeKind::File { chunk_keys, .. } => Some(chunk_keys.as_slice()),
        }
    }

    /// The chunk lists of a file node: versions, keys, and offsets.
    pub fn chunks(&self) -> Option<ChunkList> {
        match &self.kind {
            VaultNodeKind::Dir => None,
            VaultNodeKind::File {
                chunk_versions,
                chunk_keys,
                chunk_offsets,
                ..
            } => Some(ChunkList {
                versions: chunk_versions.clone(),
                keys: chunk_keys.clone(),
                offsets: chunk_offsets.clone(),
            }),
        }
    }

    /// Point this file at `file_id` and `chunks`, keeping its size, times,
    /// and marks. The blob there has no filler until its record writes one.
    /// A directory stays as it is.
    pub(crate) fn set_storage(&mut self, new_id: String, chunks: ChunkList) {
        if let VaultNodeKind::File {
            file_id,
            chunk_versions,
            chunk_keys,
            chunk_offsets,
            ..
        } = &mut self.kind
        {
            *file_id = new_id;
            *chunk_versions = chunks.versions;
            *chunk_keys = chunks.keys;
            *chunk_offsets = chunks.offsets;
            self.filler_at = None;
        }
    }
}

impl VaultIndex {
    pub fn empty() -> Self {
        Self {
            saves: 0,
            key_copies_due: false,
            storage: VaultStorage::default(),
            unlocked_folders: BTreeMap::new(),
            confirm_changes: true,
            nodes: Vec::new(),
            unclaimed: Vec::new(),
            released: Vec::new(),
            rewritten: BTreeSet::new(),
            dead_until_seal: Vec::new(),
            released_unflushed: Vec::new(),
            vacated: BTreeSet::new(),
            writes: SessionWrites::default(),
            hide_sizes: false,
            lookup: PathLookup::default(),
        }
    }

    /// Every file and folder of the tree.
    pub fn nodes(&self) -> &[VaultNode] {
        &self.nodes
    }

    pub fn clear_unsealed_holes(&mut self) {
        self.dead_until_seal.clear();
    }

    /// Keep `hasher` as the running digest of `file_id`, the file at `path`,
    /// which now holds `len` bytes. Past the cap, the oldest stream becomes
    /// its file's digest now.
    pub(crate) fn put_digest_stream(
        &mut self,
        file_id: &str,
        path: &str,
        hasher: sha2::Sha256,
        len: u64,
    ) {
        self.writes.forget_stream(file_id);
        if self.writes.streams.len() >= MAX_DIGEST_STREAMS {
            let oldest = self.writes.streams.remove(0);
            self.bind_stream(oldest);
        }
        self.writes.streams.push(DigestStream {
            file_id: file_id.to_string(),
            path: path.to_string(),
            hasher,
            len,
        });
    }

    /// Before close seals the index: each running digest becomes its file's
    /// digest. Binding once here keeps appends from re-hashing the chunk list.
    pub(crate) fn settle_digest_streams(&mut self) {
        for stream in std::mem::take(&mut self.writes.streams) {
            self.bind_stream(stream);
        }
    }

    /// Make `stream` the digest of the file at its path. A node there that is
    /// not that file at that length binds nothing: the stream's file was
    /// deleted or replaced.
    fn bind_stream(&mut self, stream: DigestStream) {
        let Some(node) = self.find_mut(&stream.path) else {
            return;
        };
        let covers = node
            .as_file()
            .is_some_and(|(id, size, _)| id == stream.file_id && size == stream.len);
        if covers {
            node.bind_digest(sha256_hex(stream.hasher));
        }
    }

    pub fn find(&self, path: &str) -> Option<&VaultNode> {
        self.position(path).map(|at| &self.nodes[at])
    }

    /// The node at `path`, to change anything but its path: only
    /// [`Self::move_tree`] moves a node, so the lookup stays in step.
    pub(crate) fn find_mut(&mut self, path: &str) -> Option<&mut VaultNode> {
        self.position(path).map(|at| &mut self.nodes[at])
    }

    fn position(&self, path: &str) -> Option<usize> {
        let at = self.lookup.find(&self.nodes, path);
        #[cfg(all(test, debug_assertions))]
        assert_eq!(
            at,
            self.nodes.iter().position(|node| node.path == path),
            "the lookup answers what the list holds for {path:?}"
        );
        at
    }

    /// Add `node` at a path no node has.
    pub(crate) fn push(&mut self, node: VaultNode) {
        debug_assert!(self.find(&node.path).is_none(), "{} is taken", node.path);
        self.lookup.insert(&node.path, self.nodes.len());
        self.nodes.push(node);
    }

    /// Add `node`, or put it in the place of the node that has its path.
    pub(crate) fn put(&mut self, node: VaultNode) {
        match self.position(&node.path) {
            Some(at) => self.nodes[at] = node,
            None => self.push(node),
        }
    }

    /// Take `path` and everything under it out of the tree. Returns what was
    /// taken, in tree order.
    pub(crate) fn remove_tree(&mut self, path: &str) -> Vec<VaultNode> {
        let prefix = format!("{path}/");
        let mut places = Vec::new();
        let mut removed = Vec::new();
        let mut kept = Vec::with_capacity(self.nodes.len());
        for (at, node) in std::mem::take(&mut self.nodes).into_iter().enumerate() {
            if node.path == path || node.path.starts_with(&prefix) {
                places.push(at);
                removed.push(node);
            } else {
                kept.push(node);
            }
        }
        self.nodes = kept;
        let gone: Vec<(usize, &str)> = places
            .into_iter()
            .zip(removed.iter().map(|node| node.path.as_str()))
            .collect();
        self.lookup.remove(&gone);
        removed
    }

    /// Move `from` and everything under it to `to`, marking each one modified
    /// at `now`. The caller checked that `to` is free. Each moved node keeps
    /// its place; only the moved paths are hashed again.
    pub(crate) fn move_tree(&mut self, from: &str, to: &str, now: u64) {
        let prefix = format!("{from}/");
        let mut moved: Vec<(usize, String)> = Vec::new();
        for (at, node) in self.nodes.iter_mut().enumerate() {
            let path = if node.path == from {
                to.to_string()
            } else if let Some(rest) = node.path.strip_prefix(&prefix) {
                format!("{to}/{rest}")
            } else {
                continue;
            };
            moved.push((at, std::mem::replace(&mut node.path, path)));
            node.modified_at = now;
        }
        // Every old key goes before any new one comes, so none is mistaken
        // for the other.
        for (at, old) in &moved {
            self.lookup.forget(*at, old);
        }
        for (at, _) in &moved {
            self.lookup.insert(&self.nodes[*at].path, *at);
        }
        // A running digest follows its file.
        for stream in &mut self.writes.streams {
            if stream.path == from {
                stream.path = to.to_string();
            } else if let Some(rest) = stream.path.strip_prefix(&prefix) {
                stream.path = format!("{to}/{rest}");
            }
        }
    }

    /// Each file's problem mark becomes what `mark` returns for it; returning
    /// the file's own mark keeps it.
    pub(crate) fn mark_files(&mut self, mut mark: impl FnMut(&VaultNode) -> Option<FileProblem>) {
        for node in &mut self.nodes {
            if node.as_file().is_some() {
                node.problem = mark(node);
            }
        }
    }

    /// Record what keeps the file at `path` from being read in full, or clear
    /// it with `None`. True when the mark changed. A folder or a missing path
    /// keeps no mark.
    pub fn mark_problem(&mut self, path: &str, problem: Option<FileProblem>) -> bool {
        match self.find_mut(path) {
            Some(node) if node.as_file().is_some() && node.problem != problem => {
                node.problem = problem;
                true
            }
            _ => false,
        }
    }

    /// The rules every tree Upriv seals keeps: each path is a valid store path
    /// ([`validate_logical_path`]: no `.` or `..` part, nothing absolute) that
    /// one node holds, the folder above each node is a folder node, and no two
    /// files name the same blob. Every edit keeps them, so a sealed tree that
    /// breaks one was not made by these edits: reading it fails, and no path
    /// in it reaches a plaintext folder or an export. The error names the node
    /// by its place in the list, never by its path, which may reach a log.
    pub(crate) fn check_tree(&self) -> std::result::Result<(), String> {
        let is_folder = |path: &str| {
            self.lookup
                .find(&self.nodes, path)
                .is_some_and(|at| self.nodes[at].is_dir())
        };
        let mut blobs: HashSet<&str> = HashSet::with_capacity(self.nodes.len());
        for (at, node) in self.nodes.iter().enumerate() {
            let problem = if validate_logical_path(&node.path).is_err() {
                "not a valid store path"
            } else if self.lookup.find(&self.nodes, &node.path) != Some(at) {
                "a path another node holds"
            } else if parent_logical(&node.path).is_some_and(|parent| !is_folder(parent)) {
                "no folder above it"
            } else if node
                .as_file()
                .is_some_and(|(file_id, _, _)| !blobs.insert(file_id))
            {
                "a blob another file names"
            } else {
                continue;
            };
            return Err(format!("node {at}: {problem}"));
        }
        Ok(())
    }

    /// Every chunk is on a key `held` returns true for, or on no key
    /// ([`KeyId::NONE`]): a tree that names a key its header does not hold
    /// does not open. The error names the node by its place in the list.
    pub(crate) fn check_keys(
        &self,
        held: &dyn Fn(KeyId) -> bool,
    ) -> std::result::Result<(), String> {
        for (at, node) in self.nodes.iter().enumerate() {
            let keys = node.chunk_keys().unwrap_or_default();
            if keys.iter().any(|key| !key.is_none() && !held(*key)) {
                return Err(format!(
                    "node {at}: a chunk on a key the header does not hold"
                ));
            }
        }
        Ok(())
    }

    /// Every file of the tree, then every unclaimed blob's file: what a key of
    /// the header serves.
    fn files_and_unclaimed(&self) -> impl Iterator<Item = &VaultNode> {
        self.nodes.iter().chain(
            self.unclaimed
                .iter()
                .filter_map(|entry| entry.file.as_ref()),
        )
    }

    /// The keys a chunk of a file, or of an unclaimed blob's file, is on.
    pub(crate) fn keys_in_use(&self) -> std::collections::BTreeSet<KeyId> {
        self.files_and_unclaimed()
            .filter_map(VaultNode::chunk_keys)
            .flatten()
            .copied()
            .filter(|key| !key.is_none())
            .collect()
    }

    /// Files of the tree, and unclaimed blobs' files, with a chunk on a key
    /// `wanted` picks. A chunk with no key counts for none.
    pub(crate) fn files_on_keys(&self, wanted: impl Fn(KeyId) -> bool) -> u64 {
        self.files_and_unclaimed()
            .filter_map(VaultNode::chunk_keys)
            .filter(|keys| keys.iter().any(|key| !key.is_none() && wanted(*key)))
            .count() as u64
    }

    /// Bytes of content on each key, by chunk: what converting that key's
    /// files would rewrite.
    pub(crate) fn bytes_on_keys(&self) -> std::collections::BTreeMap<KeyId, u64> {
        let mut bytes = std::collections::BTreeMap::new();
        for node in self.files_and_unclaimed() {
            let (Some((_, size, _)), Some(keys)) = (node.as_file(), node.chunk_keys()) else {
                continue;
            };
            for (at, key) in keys.iter().enumerate() {
                if key.is_none() {
                    continue;
                }
                let len = super::chunk::chunk_plain_len(size, at as u32, super::header::CHUNK_SIZE);
                *bytes.entry(*key).or_insert(0u64) += u64::from(len);
            }
        }
        bytes
    }

    /// Give every chunk on a key `keep` refuses no key ([`KeyId::NONE`]), in
    /// the tree and in unclaimed blobs' files: those keys leave the header, and
    /// such a chunk reads as damaged. True when a chunk changed.
    pub(crate) fn drop_keys(&mut self, keep: impl Fn(KeyId) -> bool) -> bool {
        let mut changed = false;
        let unclaimed = self
            .unclaimed
            .iter_mut()
            .filter_map(|entry| entry.file.as_mut());
        for node in self.nodes.iter_mut().chain(unclaimed) {
            if let VaultNodeKind::File { chunk_keys, .. } = &mut node.kind {
                for key in chunk_keys.iter_mut() {
                    if !key.is_none() && !keep(*key) {
                        *key = KeyId::NONE;
                        changed = true;
                    }
                }
            }
        }
        changed
    }

    /// List `entries` as released ([`Self::released`]) for the seal about to
    /// drop them, and return the names it added: [`Self::unlist_released`]
    /// takes them back when that seal fails, since the previous index, still
    /// on disk, names them. A name already listed keeps its entry.
    pub(crate) fn list_released(
        &mut self,
        entries: impl IntoIterator<Item = ReleasedBlob>,
    ) -> Vec<String> {
        let mut added = Vec::new();
        for entry in entries {
            if !self.released.iter().any(|listed| listed.name == entry.name) {
                added.push(entry.name.clone());
                self.released.push(entry);
            }
        }
        added
    }

    pub(crate) fn unlist_released(&mut self, added: &[String]) {
        self.released.retain(|entry| !added.contains(&entry.name));
    }

    /// Empty the released list after a seal that flushed, and return what of
    /// it to take out. An entry an unclaimed entry names, or a file with data, is
    /// not: one with a layout is a file emptied and written again under its
    /// id, whose blob joins the rewritten list, and one with none is a blob a
    /// password change reserved that its batch now names. An entry of
    /// [`Self::released_unflushed`] stays listed.
    pub(crate) fn take_released(&mut self) -> Vec<ReleasedBlob> {
        if self.released.is_empty() {
            return Vec::new();
        }
        let named: HashSet<String> = self
            .named_blobs()
            .chain(self.unclaimed.iter().map(|entry| entry.name.as_str()))
            .map(str::to_string)
            .collect();
        let mut taken = Vec::new();
        let mut kept = Vec::new();
        for entry in std::mem::take(&mut self.released) {
            if self.released_unflushed.contains(&entry.name) {
                kept.push(entry);
            } else if !named.contains(&entry.name) {
                taken.push(entry);
            } else if entry.layout.is_some() {
                self.note_rewritten(&entry.name);
            }
        }
        self.released = kept;
        taken
    }

    /// The blobs of `data/` the files with data name, by file id.
    pub(crate) fn named_blobs(&self) -> impl Iterator<Item = &str> {
        self.nodes
            .iter()
            .filter_map(VaultNode::as_file)
            .filter(|(_, size, _)| *size > 0)
            .map(|(file_id, _, _)| file_id)
    }

    /// True when the released list holds an entry the next take-out looks
    /// at: one this session did not already take out without a flush
    /// ([`Self::released_unflushed`]).
    pub(crate) fn has_released_to_take_out(&self) -> bool {
        self.released
            .iter()
            .any(|entry| !self.released_unflushed.contains(&entry.name))
    }

    /// A write left dead pieces in the blob `file_id`: it joins this
    /// session's edits, which the close packs, and the sealed rewritten list.
    pub(crate) fn note_rewritten(&mut self, file_id: &str) {
        self.writes.rewritten_blobs.insert(file_id.to_string());
        self.rewritten.insert(file_id.to_string());
    }

    /// The blob `file_id` joins the sealed rewritten list alone, for a normal
    /// close to go over; the session's edits, which the close packs, stay as
    /// they are. Either it got its first padded record, which links to none
    /// of the records before it, written while the vault showed its sizes, so
    /// they stay in the blob as dead spans; or a record of it could not be
    /// written, and that close writes one.
    pub(crate) fn list_rewritten(&mut self, file_id: &str) {
        self.rewritten.insert(file_id.to_string());
    }

    /// Empty the sealed rewritten list: a close in Don't overwrite, which
    /// leaves what the vault let go of where it is, and an open after a close
    /// that overwrote every dead span of the tree it sealed. The session's
    /// edits stay for the close's pack.
    pub(crate) fn clear_rewritten(&mut self) {
        self.rewritten.clear();
    }

    /// Every file with data joins the sealed rewritten list: an open found no
    /// positions list for its tree, so a session before it may have left
    /// pieces no sealed index names, or a record older than its file, in any
    /// blob. The next normal close writes the records that are behind and, in
    /// a mode that overwrites, goes over the dead spans. The session's edits,
    /// which the close packs, stay as they are.
    pub(crate) fn note_all_rewritten(&mut self) {
        let files = self
            .nodes
            .iter()
            .filter_map(VaultNode::as_file)
            .filter(|(_, size, _)| *size > 0);
        for (file_id, _, _) in files {
            self.rewritten.insert(file_id.to_string());
        }
    }

    /// Count the seal about to write this tree ([`Self::saves`]), and keep
    /// only the rewritten ids a file with data names.
    pub(crate) fn next_save(&mut self) {
        self.saves = self.saves.saturating_add(1);
        if self.rewritten.is_empty() {
            return;
        }
        let named: HashSet<&str> = self
            .nodes
            .iter()
            .filter_map(VaultNode::as_file)
            .filter(|(_, size, _)| *size > 0)
            .map(|(file_id, _, _)| file_id)
            .collect();
        self.rewritten.retain(|id| named.contains(id.as_str()));
    }

    /// Every path of the tree is where the lookup says. Each save runs this
    /// in debug test builds, and each lookup checks itself against a scan.
    #[cfg(test)]
    pub(crate) fn assert_lookup(&self) {
        for (at, node) in self.nodes.iter().enumerate() {
            assert_eq!(
                self.lookup.find(&self.nodes, &node.path),
                Some(at),
                "the lookup holds {:?} where the list does",
                node.path
            );
        }
    }

    /// Remove the node at `path`, and only it, reporting whether it existed.
    pub(crate) fn remove(&mut self, path: &str) -> bool {
        let Some(at) = self.position(path) else {
            return false;
        };
        let node = self.nodes.remove(at);
        self.lookup.remove(&[(at, node.path.as_str())]);
        true
    }
}

pub fn index_path(store_dir: impl AsRef<Path>) -> PathBuf {
    store_dir
        .as_ref()
        .join(INDEX_DIR_NAME)
        .join(INDEX_FILE_NAME)
}

pub fn index_copy_path(store_dir: impl AsRef<Path>) -> PathBuf {
    store_dir
        .as_ref()
        .join(INDEX_DIR_NAME)
        .join(INDEX_COPY_FILE_NAME)
}

/// The first bytes of every index file. The store's number follows as a u32
/// LE, then the AES-SIV nonce and the sealed tree:
///
/// ```text
/// 0    magic "UPRI"              4
/// 4    format_version (u32 LE)   4
/// 8    AES-SIV nonce            16
/// 24   synthetic IV, then the sealed tree
/// ```
const INDEX_MAGIC: [u8; 4] = *b"UPRI";
/// Bytes of an index file before its nonce.
const INDEX_PREFIX_LEN: usize = 8;

/// Bytes a seal adds in front of the sealed tree: the magic and the number,
/// AES-SIV's nonce, and its synthetic IV.
pub(super) const INDEX_FILE_HEAD_LEN: usize =
    INDEX_PREFIX_LEN + AES_SIV_NONCE_LEN + AES_SIV_TAG_LEN;

/// An index file's bytes: the magic, the store's number, then `sealed` (the
/// nonce and the sealed tree).
fn index_file_bytes(sealed: &[u8]) -> Vec<u8> {
    let mut file = Vec::with_capacity(INDEX_PREFIX_LEN + sealed.len());
    file.extend_from_slice(&INDEX_MAGIC);
    file.extend_from_slice(&super::header::STORE_FORMAT_VERSION.to_le_bytes());
    file.extend_from_slice(sealed);
    file
}

/// The nonce and the sealed tree of the index file `raw`. A file that does not
/// start with the magic, or whose number is not the header's, is one that
/// does not open: the header tells the store's number, and every store file
/// carries it.
fn sealed_part<'a>(path: &Path, raw: &'a [u8]) -> Result<&'a [u8]> {
    let invalid = |detail: String| UprivError::VaultStoreInvalid {
        path: path.to_path_buf(),
        detail,
    };
    if raw.len() < INDEX_PREFIX_LEN || raw[..4] != INDEX_MAGIC {
        return Err(invalid("not an index file".to_string()));
    }
    let number = u32::from_le_bytes(raw[4..8].try_into().expect("four bytes"));
    if number != super::header::STORE_FORMAT_VERSION {
        return Err(invalid(format!("index format_version {number}")));
    }
    Ok(&raw[INDEX_PREFIX_LEN..])
}

/// The index's plaintext: its JSON, then, when it hides sizes
/// ([`VaultIndex::hide_sizes`]), spaces up to the length whose sealed file is
/// a Padmé value. The decoder skips them as trailing whitespace.
pub fn encode_index(index: &VaultIndex) -> Result<Vec<u8>> {
    // Each save in debug test builds proves the edits kept the tree rules, so
    // the next read does not refuse a tree they made.
    #[cfg(all(test, debug_assertions))]
    {
        index.assert_lookup();
        if let Err(problem) = index.check_tree() {
            panic!("the tree keeps its rules: {problem}");
        }
    }
    let mut json = serde_json::to_vec(index).map_err(|error| UprivError::VaultStoreInvalid {
        path: PathBuf::from(INDEX_FILE_NAME),
        detail: format!("serialize index: {error}"),
    })?;
    if !index.hide_sizes {
        return Ok(json);
    }
    let len = padded_len(json.len() as u64, INDEX_FILE_HEAD_LEN as u64) as usize;
    // A buffer of its own, sized once: growing `json` could leave a copy of
    // the tree behind in memory freed unwiped.
    let mut padded = Vec::with_capacity(len);
    padded.extend_from_slice(&json);
    padded.resize(len, b' ');
    json.zeroize();
    Ok(padded)
}

pub fn decode_index(bytes: &[u8]) -> Result<VaultIndex> {
    serde_json::from_slice(bytes).map_err(|error| UprivError::VaultStoreInvalid {
        path: PathBuf::from(INDEX_FILE_NAME),
        detail: format!("invalid index: {error}"),
    })
}

/// What an index is sealed under: an index key, and the AAD of the header
/// block that key belongs to.
pub(crate) struct IndexPair<'a> {
    key: &'a [u8; INDEX_KEY_LEN],
    aad: Vec<u8>,
}

impl<'a> IndexPair<'a> {
    /// The pair `keys` seals under: its write key's index key and its own
    /// block's AAD.
    pub(crate) fn of(keys: &'a Keyring) -> Result<Self> {
        Ok(Self {
            key: keys.write_index(),
            aad: index_aad(keys.identity(), &keys.block().kdf)?,
        })
    }

    /// The pair of `block`, a block of the vault `keys` belongs to, when
    /// `keys` holds that block's write key.
    pub(crate) fn of_block(keys: &'a Keyring, block: &super::header::HeaderBlock) -> Option<Self> {
        Some(Self {
            key: keys.index_key(block.write_id())?,
            aad: index_aad(keys.identity(), &block.kdf).ok()?,
        })
    }
}

pub fn sealed_index_bytes(keys: &Keyring, index: &VaultIndex) -> Result<Vec<u8>> {
    let pair = IndexPair::of(keys)?;
    let plain = zeroize::Zeroizing::new(encode_index(index)?);
    Ok(index_file_bytes(&seal_index(pair.key, &plain, &pair.aad)?))
}

/// How a seal reached the disk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sealed {
    /// The new index is in place and flushed.
    Flushed,
    /// The new primary index is in place, but the previous index may still
    /// open: its folder could not be flushed, so a power cut may bring it
    /// back, or the copy could not be written and holds it. Keep every byte
    /// the previous index names until a later seal flushes.
    Unflushed,
}

/// What of a replaced index file a save overwrites ([`PreviousCopies`]): the
/// block that holds its nonce and synthetic IV.
pub(crate) const INDEX_FILE_PART: CopyPart = CopyPart::Head(4096);

/// Seal `index` into both index files and return the bytes written. The seal
/// counts one more save first ([`VaultIndex::saves`]); a seal that fails keeps
/// that count, so every later seal has a higher number than the records any
/// earlier attempt wrote. An error means both files are still the previous
/// index, so nothing changed for the next open. Once the primary is in place
/// the save stands, whatever becomes of the copy: a file not flushed or a copy
/// not written is [`Sealed::Unflushed`]; the caller logs it
/// ([`log_index_unflushed`]), since only it knows whether this is a save or
/// the index written again right after one. The index files it replaced go
/// as `previous` says ([`PreviousCopies::settle`]).
/// Nothing is written to a store that is no longer the one `anchor` holds.
pub(crate) fn save_sealed_index(
    anchor: &StoreAnchor,
    keys: &Keyring,
    index: &mut VaultIndex,
    previous: PreviousCopies,
) -> Result<(Vec<u8>, Sealed)> {
    let (sealed, unflushed) = write_sealed_index(anchor, keys, index, previous)?;
    let sealed_as = match unflushed {
        None => Sealed::Flushed,
        Some(_) => Sealed::Unflushed,
    };
    Ok((sealed, sealed_as))
}

/// [`save_sealed_index`], with the first error that left the save
/// [`Sealed::Unflushed`].
fn write_sealed_index(
    anchor: &StoreAnchor,
    keys: &Keyring,
    index: &mut VaultIndex,
    previous: PreviousCopies,
) -> Result<(Vec<u8>, Option<UprivError>)> {
    let store_dir = anchor.store();
    anchor.ensure_index()?;
    crate::host_fs::ensure_dir_private(&store_dir.join(INDEX_DIR_NAME))?;
    index.next_save();
    let sealed = sealed_index_bytes(keys, index)?;
    anchor.ensure(true)?;
    anchor.writing_index(&sealed);
    let primary = previous.write(&index_path(store_dir), &sealed);
    if let Err(paths::AtomicWriteError::NotWritten(error)) = primary {
        return Err(error);
    }
    anchor.wrote_index(&sealed);
    // A slow drive can go away during the first write.
    let copy = anchor
        .ensure(true)
        .map_err(paths::AtomicWriteError::NotWritten)
        .and_then(|()| previous.write(&index_copy_path(store_dir), &sealed));
    let mut replaced = Vec::new();
    let mut unflushed = 0;
    let mut failed = None;
    for written in [primary, copy] {
        match written {
            Ok(old) => replaced.extend(old.into_iter().map(|one| (one, INDEX_FILE_PART))),
            // Both live in one folder: once its flush failed for the primary,
            // a later flush that succeeds proves nothing.
            Err(paths::AtomicWriteError::Unflushed(error)) => {
                unflushed += 1;
                failed.get_or_insert(error);
            }
            // The next seal, or the next unlock, writes the copy.
            Err(paths::AtomicWriteError::NotWritten(error)) => {
                failed.get_or_insert(error);
            }
        }
    }
    previous.settle(store_dir, replaced, unflushed);
    Ok((sealed, failed))
}

/// [`save_sealed_index`] for a store being made: an index that may not
/// survive a power cut fails the creation. Returns the sealed bytes.
pub(crate) fn save_new_sealed_index(
    store_dir: &Path,
    keys: &Keyring,
    index: &mut VaultIndex,
) -> Result<Vec<u8>> {
    let anchor = StoreAnchor::open(store_dir);
    match write_sealed_index(&anchor, keys, index, PreviousCopies::Keep)? {
        (sealed, None) => Ok(sealed),
        (_, Some(error)) => Err(error),
    }
}

/// Which of the two index files.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IndexSlot {
    Primary,
    Copy,
}

impl IndexSlot {
    fn path(self, store_dir: &Path) -> PathBuf {
        match self {
            Self::Primary => index_path(store_dir),
            Self::Copy => index_copy_path(store_dir),
        }
    }

    fn file_name(self) -> &'static str {
        match self {
            Self::Primary => INDEX_FILE_NAME,
            Self::Copy => INDEX_COPY_FILE_NAME,
        }
    }

    fn twin(self) -> Self {
        match self {
            Self::Primary => Self::Copy,
            Self::Copy => Self::Primary,
        }
    }
}

/// The tree a store opens with: the index file that opened, the newer one
/// when both do.
pub(crate) struct LoadedIndex {
    pub index: VaultIndex,
    slot: IndexSlot,
    raw: Vec<u8>,
    /// The other index file is confirmed missing, unreadable as ciphertext, or
    /// holds another tree, and should be rewritten from this one. `false` when
    /// the twin already matches or failed to read due to an I/O error (`EIO`,
    /// `EACCES`, …), so a transient read failure never causes a newer file to
    /// be overwritten by an older copy.
    twin_differs: bool,
}

impl LoadedIndex {
    /// The hash of the index file that opened ([`index_file_hash`]). Once
    /// the twin is repaired, the primary index file holds these bytes.
    pub(crate) fn hash(&self) -> String {
        index_file_hash(&self.raw)
    }

    /// Write the other index file from this one when it differs, the file
    /// it replaces going as `previous` says. True when it was written.
    /// Called once a header and this index opened together.
    pub(crate) fn repair_twin(&self, store_dir: &Path, previous: PreviousCopies) -> Result<bool> {
        if !self.twin_differs {
            return Ok(false);
        }
        let twin = self.slot.twin();
        previous.write_alone(store_dir, &twin.path(store_dir), &self.raw, INDEX_FILE_PART)?;
        let fields = [("file", twin.file_name())];
        log_store_event(store_dir, "vault_index_restored", &fields);
        Ok(true)
    }
}

/// One index file that opened: its tree and its bytes.
struct OpenedFile {
    index: VaultIndex,
    raw: Vec<u8>,
}

/// Outcome of reading and unsealing one index slot.
enum IndexRead {
    Opened(Box<OpenedFile>),
    Invalid(UprivError),
    Missing,
    IoError(std::io::Error),
}

/// Open the index files of `store_dir` under `pairs`, each file under the
/// first pair that opens it. A tree with a chunk on a key `held` refuses does
/// not open. When both files open and hold different trees, the one with the
/// higher save count is the vault's tree, the primary on a tie. Nothing is
/// written here ([`LoadedIndex::repair_twin`]).
///
/// An I/O error (`EIO`, `EACCES`, …) on one slot falls back to the other slot
/// without marking the unreadable twin for repair. When neither file opens and
/// no file was read with invalid ciphertext, an I/O error propagates as
/// [`UprivError::Io`]; otherwise the error is [`UprivError::VaultIndexUnreadable`]
/// with why the primary was refused (the copy's when there is no primary), or
/// "missing index" when neither file exists.
pub(crate) fn load_index_files(
    store_dir: &Path,
    pairs: &[IndexPair<'_>],
    held: &dyn Fn(KeyId) -> bool,
) -> Result<LoadedIndex> {
    let open = |slot: IndexSlot| -> IndexRead {
        let path = slot.path(store_dir);
        let raw = match super::read_store_file(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return IndexRead::Missing;
            }
            Err(error) => return IndexRead::IoError(error),
        };
        let mut refused: Option<UprivError> = None;
        for pair in pairs {
            match unseal_index(&path, pair.key, &raw, &pair.aad).and_then(|index| {
                index
                    .check_keys(held)
                    .map_err(|problem| UprivError::VaultStoreInvalid {
                        path: path.clone(),
                        detail: problem,
                    })?;
                Ok(index)
            }) {
                Ok(index) => return IndexRead::Opened(Box::new(OpenedFile { index, raw })),
                Err(error) => {
                    refused.get_or_insert(error);
                }
            }
        }
        IndexRead::Invalid(refused.unwrap_or_else(|| UprivError::VaultStoreInvalid {
            path,
            detail: "no index key pair available".into(),
        }))
    };
    let primary = open(IndexSlot::Primary);
    let copy = open(IndexSlot::Copy);
    let (chosen, slot, twin_differs) = match (primary, copy) {
        (IndexRead::Opened(primary), IndexRead::Opened(copy)) => {
            let differ = primary.raw != copy.raw;
            if copy.index.saves > primary.index.saves {
                (copy, IndexSlot::Copy, differ)
            } else {
                (primary, IndexSlot::Primary, differ)
            }
        }
        (IndexRead::Opened(primary), IndexRead::Missing | IndexRead::Invalid(_)) => {
            (primary, IndexSlot::Primary, true)
        }
        (IndexRead::Missing | IndexRead::Invalid(_), IndexRead::Opened(copy)) => {
            (copy, IndexSlot::Copy, true)
        }
        (IndexRead::Opened(primary), IndexRead::IoError(_)) => {
            log_index_twin_unreadable(store_dir, IndexSlot::Copy);
            (primary, IndexSlot::Primary, false)
        }
        (IndexRead::IoError(_), IndexRead::Opened(copy)) => {
            log_index_twin_unreadable(store_dir, IndexSlot::Primary);
            (copy, IndexSlot::Copy, false)
        }
        (IndexRead::Invalid(error), _) | (_, IndexRead::Invalid(error)) => {
            let detail = match error {
                UprivError::VaultStoreInvalid { detail, .. } => detail,
                other => other.to_string(),
            };
            return Err(UprivError::VaultIndexUnreadable { detail });
        }
        (IndexRead::IoError(error), _) | (_, IndexRead::IoError(error)) => {
            return Err(error.into());
        }
        (IndexRead::Missing, IndexRead::Missing) => {
            return Err(UprivError::VaultIndexUnreadable {
                detail: "missing index".to_string(),
            });
        }
    };
    Ok(LoadedIndex {
        index: chosen.index,
        slot,
        raw: chosen.raw,
        twin_differs,
    })
}

/// Open `sealed` as an index under `pair`. Another copy of this vault, such
/// as a backup zip, may carry another header.
pub(crate) fn open_sealed_index(pair: &IndexPair<'_>, sealed: &[u8]) -> Result<VaultIndex> {
    unseal_index(Path::new(INDEX_FILE_NAME), pair.key, sealed, &pair.aad)
}

fn unseal_index(
    path: &Path,
    index_key: &[u8; INDEX_KEY_LEN],
    raw: &[u8],
    aad: &[u8],
) -> Result<VaultIndex> {
    let plain = open_index(index_key, sealed_part(path, raw)?, aad)?;
    decode_index(&plain)
}

fn log_index_twin_unreadable(store_dir: &Path, slot: IndexSlot) {
    let fields = [("file", slot.file_name())];
    log_store_event(store_dir, "vault_index_twin_unreadable", &fields);
}

/// A save put its index in place, but the folder that names it did not flush.
pub(super) fn log_index_unflushed(store_dir: &Path) {
    log_store_event(store_dir, "vault_index_unflushed", &[]);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;

    /// A chunk's version is in its AAD and the index, so it is pinned to a
    /// value computed apart from this code: the first 8 bytes of SHA-256 of
    /// the label and the nonce, in lowercase hex.
    #[test]
    fn a_chunk_version_is_the_start_of_sha256_of_its_label_and_nonce() {
        let nonce: [u8; super::super::aead::XCHACHA_NONCE_LEN] = std::array::from_fn(|i| i as u8);
        assert_eq!(&ChunkVersion::of_nonce(&nonce).hex(), b"4bc493ff247e545c");
    }

    /// The FIPS 180-2 `abc` vector, in the form a positions list and
    /// `persistence.json` name an index file by.
    #[test]
    fn an_index_file_hash_is_sha256_in_lowercase_hex() {
        assert_eq!(
            index_file_hash(b"abc"),
            "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn file_node_without_chunk_offsets_does_not_decode() {
        let json = br#"{
            "nodes": [{
                "path": "note.txt",
                "kind": {
                    "type": "file",
                    "file_id": "00000000-0000-0000-0000-000000000001",
                    "size": 1,
                    "chunk_versions": ["0123456789abcdef"]
                },
                "created_at": 1,
                "modified_at": 1
            }]
        }"#;
        let err = decode_index(json).unwrap_err();
        assert!(matches!(err, UprivError::VaultStoreInvalid { .. }));
    }

    #[test]
    fn a_primary_in_place_but_not_flushed_is_reported_as_such() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("store");
        super::super::create_empty_store(&dir, b"unflushed-ok", crate::test_support::FAST_KDF)
            .unwrap();
        let opened = super::super::open_store(&dir, b"unflushed-ok").unwrap();
        let mut index = opened.index.clone();
        index.push(VaultNode::dir("docs"));

        // Both files are put in place; neither folder flush lands.
        crate::paths::fail_folder_flushes(2);
        let (sealed, flushed) = save_sealed_index(
            &StoreAnchor::open(&dir),
            &opened.keys,
            &mut index,
            PreviousCopies::Keep,
        )
        .unwrap();
        crate::paths::fail_folder_flushes(0);
        assert_eq!(flushed, Sealed::Unflushed);
        assert_eq!(crate::host_fs::read(index_path(&dir)).unwrap(), sealed);
        assert_eq!(crate::host_fs::read(index_copy_path(&dir)).unwrap(), sealed);

        // Only the primary's flush fails: the copy's flush of the same folder
        // that follows proves nothing.
        crate::paths::fail_folder_flushes(1);
        let (_, flushed) = save_sealed_index(
            &StoreAnchor::open(&dir),
            &opened.keys,
            &mut index,
            PreviousCopies::Keep,
        )
        .unwrap();
        crate::paths::fail_folder_flushes(0);
        assert_eq!(flushed, Sealed::Unflushed);

        // Creating a store needs an index that survives a power cut.
        crate::paths::fail_folder_flushes(2);
        let refused = save_new_sealed_index(&dir, &opened.keys, &mut index);
        crate::paths::fail_folder_flushes(0);
        assert!(refused.is_err());
    }

    /// The index files of `dir` under the pair of `keys`.
    fn load(dir: &Path, keys: &Keyring) -> Result<LoadedIndex> {
        let pairs = [IndexPair::of(keys).unwrap()];
        load_index_files(dir, &pairs, &|id| keys.contains(id))
    }

    #[test]
    fn a_damaged_primary_index_is_restored_from_the_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("store");
        super::super::create_empty_store(&dir, b"index-copy-ok", crate::test_support::FAST_KDF)
            .unwrap();
        let primary = index_path(&dir);
        let copy = index_copy_path(&dir);
        let original = crate::host_fs::read(&primary).unwrap();
        assert_eq!(crate::host_fs::read(&copy).unwrap(), original);

        crate::host_fs::write(&primary, b"torn").unwrap();
        super::super::open_store(&dir, b"index-copy-ok").unwrap();
        assert_eq!(crate::host_fs::read(&primary).unwrap(), original);
        assert_eq!(crate::host_fs::read(&copy).unwrap(), original);

        crate::host_fs::remove_file(&primary).unwrap();
        super::super::open_store(&dir, b"index-copy-ok").unwrap();
        assert_eq!(crate::host_fs::read(&primary).unwrap(), original);

        crate::host_fs::write(&primary, b"torn").unwrap();
        crate::host_fs::write(&copy, b"torn").unwrap();
        assert!(super::super::open_store(&dir, b"index-copy-ok").is_err());
    }

    /// The file with more saves holds the vault's tree: the primary after a
    /// crash between a seal's two writes, the copy when the disk brought an
    /// older primary back. On a tie the primary wins. The other file is written
    /// from the winner only once a header opened with it.
    #[test]
    fn the_index_file_with_more_saves_wins_and_the_primary_on_a_tie() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("store");
        super::super::create_empty_store(&dir, b"other-copy-ok", crate::test_support::FAST_KDF)
            .unwrap();
        let opened = super::super::open_store(&dir, b"other-copy-ok").unwrap();
        let mut newer = opened.index.clone();
        newer.push(VaultNode::dir("docs"));
        newer.saves += 1;
        let sealed = sealed_index_bytes(&opened.keys, &newer).unwrap();
        let older = crate::host_fs::read(index_path(&dir)).unwrap();
        let files = [index_path(&dir), index_copy_path(&dir)];
        for (winner, other) in [(&files[0], &files[1]), (&files[1], &files[0])] {
            crate::host_fs::write(winner, &sealed).unwrap();
            crate::host_fs::write(other, &older).unwrap();
            let loaded = load(&dir, &opened.keys).unwrap();
            assert_eq!(loaded.index.nodes(), newer.nodes());
            // Nothing is written while loading.
            assert_eq!(crate::host_fs::read(other).unwrap(), older);
            assert!(loaded.repair_twin(&dir, PreviousCopies::Keep).unwrap());
            assert_eq!(crate::host_fs::read(other).unwrap(), sealed);
        }

        // The same save count in both: the primary.
        let mut tie = newer.clone();
        tie.push(VaultNode::dir("other"));
        let sealed_tie = sealed_index_bytes(&opened.keys, &tie).unwrap();
        crate::host_fs::write(index_copy_path(&dir), &sealed_tie).unwrap();
        assert_eq!(
            load(&dir, &opened.keys).unwrap().index.nodes(),
            newer.nodes()
        );

        // A copy that does not open is written back from the primary.
        crate::host_fs::write(index_copy_path(&dir), b"torn").unwrap();
        load(&dir, &opened.keys)
            .unwrap()
            .repair_twin(&dir, PreviousCopies::Keep)
            .unwrap();
        assert_eq!(
            crate::host_fs::read(index_copy_path(&dir)).unwrap(),
            crate::host_fs::read(index_path(&dir)).unwrap()
        );
    }

    /// An index opens only under the pair of the header block it was sealed
    /// for: the write key's index key and that block's unlock settings.
    #[test]
    fn an_index_sealed_under_another_pair_does_not_open() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("store");
        super::super::create_empty_store(&dir, b"pair-ok-ok", crate::test_support::FAST_KDF)
            .unwrap();
        let opened = super::super::open_store(&dir, b"pair-ok-ok").unwrap();
        let kdf = super::super::HeaderKdf::fresh(crate::test_support::FAST_KDF);
        let kek = kdf.derive_kek(b"pair-ok-ok").unwrap();
        // The same keys under other unlock settings: another AAD.
        let same_keys = opened.keys.draft().seal(2, kdf.clone(), &kek).unwrap();
        // A new write key under the same settings: another index key.
        let new_key = opened
            .keys
            .draft()
            .fresh(KeyId::new(2))
            .unwrap()
            .seal(2, opened.keys.block().kdf.clone(), &kek)
            .unwrap();
        for other in [&same_keys, &new_key] {
            let sealed = sealed_index_bytes(other, &opened.index).unwrap();
            crate::host_fs::write(index_path(&dir), &sealed).unwrap();
            crate::host_fs::write(index_copy_path(&dir), &sealed).unwrap();
            assert!(matches!(
                load(&dir, &opened.keys),
                Err(UprivError::VaultIndexUnreadable { .. })
            ));
            assert!(load(&dir, other).is_ok());
        }
    }

    /// A tree whose chunks name a key the header does not hold does not open.
    #[test]
    fn a_tree_on_a_key_the_header_does_not_hold_does_not_open() {
        let mut index = VaultIndex::empty();
        let mut chunks = ChunkList::with_capacity(1);
        chunks.push(VERSION, KeyId::new(7), 4096);
        index.push(VaultNode::file(
            "a.txt",
            "00000000-0000-4000-8000-000000000001".into(),
            5,
            chunks,
        ));
        assert!(index.check_keys(&|id| id == KeyId::new(1)).is_err());
        assert!(index.check_keys(&|id| id == KeyId::new(7)).is_ok());
        // A chunk with no key reads as damaged: it names no key to hold.
        index.drop_keys(|_| false);
        assert!(index.check_keys(&|_| false).is_ok());
        assert_eq!(
            index.find("a.txt").unwrap().chunk_keys().unwrap(),
            [KeyId::NONE]
        );
    }

    #[test]
    fn a_missing_copy_does_not_repair_a_broken_primary() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("store");
        super::super::create_empty_store(&dir, b"index-copy-ok", crate::test_support::FAST_KDF)
            .unwrap();
        let primary = index_path(&dir);
        let copy = index_copy_path(&dir);
        crate::host_fs::remove_file(&copy).unwrap();
        crate::host_fs::write(&primary, b"torn").unwrap();

        let err = super::super::open_store(&dir, b"index-copy-ok");
        assert!(matches!(err, Err(UprivError::VaultIndexUnreadable { .. })));
        assert_eq!(crate::host_fs::read(&primary).unwrap(), b"torn");
        assert!(!copy.host_exists());
    }

    /// An index file of `nodes`: each a folder (`None`) or an empty file
    /// naming that blob.
    fn index_file(nodes: &[(&str, Option<&str>)]) -> String {
        let nodes: Vec<String> = nodes
            .iter()
            .map(|(path, blob)| {
                let kind = match blob {
                    None => r#"{"type":"dir"}"#.to_string(),
                    Some(id) => format!(
                        r#"{{"type":"file","file_id":"{id}","size":0,"chunk_versions":[],"chunk_keys":[],"chunk_offsets":[]}}"#
                    ),
                };
                let path = serde_json::to_string(path).unwrap();
                format!(r#"{{"path":{path},"kind":{kind},"created_at":1,"modified_at":1}}"#)
            })
            .collect();
        format!(r#"{{"nodes":[{}]}}"#, nodes.join(","))
    }

    #[test]
    fn a_tree_that_breaks_its_rules_does_not_read() {
        let tree = [
            ("docs", None),
            ("docs/a.txt", Some("a")),
            ("b.txt", Some("b")),
        ];
        assert_eq!(
            decode_index(index_file(&tree).as_bytes())
                .unwrap()
                .nodes()
                .len(),
            3
        );

        let refused: [&[(&str, Option<&str>)]; 11] = [
            &[("../escape.txt", Some("a"))],
            &[("docs", None), ("docs/../../escape.txt", Some("a"))],
            &[("docs", None), ("docs/./escape.txt", Some("a"))],
            &[("/escape.txt", Some("a"))],
            &[("docs\\escape.txt", Some("a"))],
            &[("", None)],
            &[("a.txt", Some("a")), ("a.txt", Some("b"))],
            &[("docs", None), ("docs", Some("a"))],
            &[("docs/a.txt", Some("a"))],
            &[("docs", Some("a")), ("docs/a.txt", Some("b"))],
            &[("a.txt", Some("shared")), ("b.txt", Some("shared"))],
        ];
        for nodes in refused {
            let error = decode_index(index_file(nodes).as_bytes()).unwrap_err();
            let UprivError::VaultStoreInvalid { detail, .. } = error else {
                panic!("{nodes:?} is refused as an invalid index");
            };
            // A path of the tree never reaches the error, which may be logged.
            assert!(
                !detail.contains("escape") && !detail.contains("docs"),
                "{detail}"
            );
        }
    }

    #[test]
    fn a_sealed_tree_that_breaks_its_rules_is_read_from_the_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("store");
        super::super::create_empty_store(&dir, b"tree-rules-ok", crate::test_support::FAST_KDF)
            .unwrap();
        let opened = super::super::open_store(&dir, b"tree-rules-ok").unwrap();
        let primary = index_path(&dir);
        let copy = index_copy_path(&dir);
        let original = crate::host_fs::read(&primary).unwrap();
        // Sealed under the vault's own pair: only the tree is wrong.
        let escaping = index_file_bytes(
            &seal_index(
                opened.keys.write_index(),
                index_file(&[("../outside.txt", Some("a"))]).as_bytes(),
                &index_aad(opened.keys.identity(), &opened.keys.block().kdf).unwrap(),
            )
            .unwrap(),
        );

        crate::host_fs::write(&primary, &escaping).unwrap();
        super::super::open_store(&dir, b"tree-rules-ok").unwrap();
        assert_eq!(crate::host_fs::read(&primary).unwrap(), original);

        // Both refused: the error says why, not that the index is missing.
        crate::host_fs::write(&primary, &escaping).unwrap();
        crate::host_fs::write(&copy, &escaping).unwrap();
        let Err(UprivError::VaultIndexUnreadable { detail }) =
            super::super::open_store(&dir, b"tree-rules-ok")
        else {
            panic!("both index files are refused");
        };
        assert!(detail.contains("not a valid store path"), "{detail}");

        crate::host_fs::remove_file(&primary).unwrap();
        crate::host_fs::remove_file(&copy).unwrap();
        let Err(UprivError::VaultIndexUnreadable { detail }) =
            super::super::open_store(&dir, b"tree-rules-ok")
        else {
            panic!("no index file is there");
        };
        assert_eq!(detail, "missing index");
    }

    /// An index file starts with its magic and the store's number. One
    /// without the magic, or at a number other than the header's, does not
    /// open, so the copy serves; with both so, the index is lost.
    #[test]
    fn an_index_file_carries_the_magic_and_the_stores_number() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("store");
        super::super::create_empty_store(&dir, b"index-number-ok", crate::test_support::FAST_KDF)
            .unwrap();
        let primary = index_path(&dir);
        let copy = index_copy_path(&dir);
        let original = crate::host_fs::read(&primary).unwrap();
        assert_eq!(&original[..4], b"UPRI");
        assert_eq!(&original[4..8], 1u32.to_le_bytes().as_slice());
        super::super::open_store(&dir, b"index-number-ok").unwrap();

        let with = |edit: &dyn Fn(&mut Vec<u8>)| {
            let mut bytes = original.clone();
            edit(&mut bytes);
            bytes
        };
        let unmarked = with(&|bytes| bytes[0] = b'X');
        let newer = with(&|bytes| bytes[4..8].copy_from_slice(&2u32.to_le_bytes()));
        for refused in [&unmarked, &newer] {
            crate::host_fs::write(&primary, refused).unwrap();
            super::super::open_store(&dir, b"index-number-ok").unwrap();
            assert_eq!(crate::host_fs::read(&primary).unwrap(), original);

            crate::host_fs::write(&primary, refused).unwrap();
            crate::host_fs::write(&copy, refused).unwrap();
            assert!(matches!(
                super::super::open_store(&dir, b"index-number-ok"),
                Err(UprivError::VaultIndexUnreadable { .. })
            ));
            crate::host_fs::write(&primary, &original).unwrap();
            crate::host_fs::write(&copy, &original).unwrap();
        }
    }

    const VERSION: ChunkVersion =
        ChunkVersion::from_bytes([0xa1, 0xb2, 0xc3, 0xd4, 0xe5, 0xf6, 0x07, 0x18]);

    #[test]
    fn an_index_file_reads_back_and_seals_to_the_same_bytes() {
        let file = concat!(
            r#"{"saves":12,"nodes":["#,
            r#"{"path":"docs","kind":{"type":"dir"},"created_at":1,"modified_at":2},"#,
            r#"{"path":"docs/a.txt","kind":{"type":"file","#,
            r#""file_id":"00000000-0000-4000-8000-000000000001","size":5,"#,
            r#""chunk_versions":["a1b2c3d4e5f60718"],"chunk_keys":[1],"chunk_offsets":[4096]},"#,
            r#""created_at":3,"modified_at":4,"#,
            r#""content_digest":{"sha256":"sha256:aa","storage":"sha256:bb"},"#,
            r#""problem":"damaged"}],"#,
            r#""unclaimed":[{"name":"00000000-0000-4000-8000-000000000002.blob","size":64,"#,
            r#""found_at":7}]}"#,
        );
        let index = decode_index(file.as_bytes()).unwrap();
        let (_, _, versions) = index.find("docs/a.txt").unwrap().as_file().unwrap();
        assert_eq!(versions, [VERSION]);
        assert!(index.find("docs").unwrap().is_dir());
        assert_eq!(index.saves, 12);
        assert_eq!(index.storage, VaultStorage::default());
        assert_eq!(encode_index(&index).unwrap(), file.as_bytes());
    }

    #[test]
    fn the_storage_value_reads_back_and_is_written_only_when_not_the_default() {
        use super::super::{VaultPlainFiles, VaultStorageMode};
        let file = concat!(
            r#"{"saves":3,"#,
            r#""storage":{"mode":"plain_text","plain_files":"whole"},"nodes":[]}"#,
        );
        let mut index = decode_index(file.as_bytes()).unwrap();
        assert_eq!(index.storage.mode, VaultStorageMode::PlainText);
        assert_eq!(index.storage.plain_files, VaultPlainFiles::Whole);
        assert_eq!(encode_index(&index).unwrap(), file.as_bytes());

        index.storage = VaultStorage::default();
        let written = String::from_utf8(encode_index(&index).unwrap()).unwrap();
        assert!(!written.contains("storage"), "{written}");
    }

    #[test]
    fn an_index_without_a_storage_value_opens_as_encrypted() {
        let index = decode_index(br#"{"nodes":[]}"#).unwrap();
        assert_eq!(index.storage, VaultStorage::default());
        let index = decode_index(br#"{"storage":{"mode":"later"},"nodes":[]}"#).unwrap();
        assert_eq!(index.storage, VaultStorage::default());
    }

    /// A missing `confirm_changes` asks, and only `false` is written.
    #[test]
    fn an_index_asks_for_changed_folders_unless_it_says_false() {
        let mut index = decode_index(br#"{"nodes":[]}"#).unwrap();
        assert!(index.confirm_changes);
        let written = String::from_utf8(encode_index(&index).unwrap()).unwrap();
        assert!(!written.contains("confirm_changes"), "{written}");

        index.confirm_changes = false;
        let written = encode_index(&index).unwrap();
        assert!(String::from_utf8_lossy(&written).contains(r#""confirm_changes":false"#));
        assert!(!decode_index(&written).unwrap().confirm_changes);
    }

    #[test]
    fn a_seal_carries_the_storage_value_to_the_next_open() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("store");
        super::super::create_empty_store(&dir, b"storage-ok", crate::test_support::FAST_KDF)
            .unwrap();
        let mut opened = super::super::open_store(&dir, b"storage-ok").unwrap();
        opened.index.storage.mode = super::super::VaultStorageMode::PlainText;
        save_sealed_index(
            &StoreAnchor::open(&dir),
            &opened.keys,
            &mut opened.index,
            PreviousCopies::Keep,
        )
        .unwrap();
        let again = super::super::open_store(&dir, b"storage-ok").unwrap();
        assert!(again.index.storage.is_plain());
    }

    #[test]
    fn a_chunk_version_is_exactly_16_lowercase_hex_digits() {
        assert_eq!(ChunkVersion::parse("a1b2c3d4e5f60718"), Some(VERSION));
        assert_eq!(VERSION.to_string(), "a1b2c3d4e5f60718");
        assert_eq!(
            serde_json::to_string(&VERSION).unwrap(),
            "\"a1b2c3d4e5f60718\""
        );
        let every_digit =
            ChunkVersion::from_bytes([0x00, 0x0f, 0x10, 0x7f, 0x80, 0x9a, 0xf0, 0xff]);
        assert_eq!(
            ChunkVersion::parse(&every_digit.to_string()),
            Some(every_digit)
        );
        for refused in [
            "",
            "a1b2",
            "A1B2C3D4E5F60718",
            "a1b2c3d4e5f6071g",
            "a1b2c3d4e5f607180",
            " 1b2c3d4e5f60718",
        ] {
            assert_eq!(ChunkVersion::parse(refused), None, "{refused:?}");
            let json = format!("\"{refused}\"");
            assert!(
                serde_json::from_str::<ChunkVersion>(&json).is_err(),
                "{refused:?}"
            );
        }
    }

    /// Sealed digests name their storage by this tag, so it hashes each
    /// version as the 16 hex digits the index file holds.
    /// One chunk of [`VERSION`] on key 1 at `offset`.
    fn one_chunk(offset: u64) -> ChunkList {
        let mut chunks = ChunkList::with_capacity(1);
        chunks.push(VERSION, KeyId::new(1), offset);
        chunks
    }

    #[test]
    fn the_storage_tag_hashes_each_version_as_its_hex_digits() {
        use sha2::{Digest, Sha256};
        let node = VaultNode::file("a.txt", "id".into(), 5, one_chunk(40));
        let mut hasher = Sha256::new();
        hasher.update(b"id");
        hasher.update(5u64.to_le_bytes());
        hasher.update([0]);
        hasher.update(b"a1b2c3d4e5f60718");
        hasher.update(40u64.to_le_bytes());
        assert_eq!(node.storage_tag(), Some(sha256_hex(hasher)));
    }

    #[test]
    fn a_rewritten_file_keeps_its_place_in_the_tree() {
        let mut index = VaultIndex::empty();
        index.push(VaultNode::dir("a"));
        index.push(VaultNode::file("b", "one".into(), 1, one_chunk(4096)));
        index.push(VaultNode::dir("c"));
        index.put(VaultNode::file("b", "two".into(), 1, one_chunk(4096)));
        let paths: Vec<&str> = index
            .nodes()
            .iter()
            .map(|node| node.path.as_str())
            .collect();
        assert_eq!(paths, ["a", "b", "c"]);
        assert_eq!(index.find("b").unwrap().as_file().unwrap().0, "two");
    }

    #[test]
    fn a_slot_two_nodes_share_is_answered_by_a_scan() {
        let nodes = [
            VaultNode::dir("a"),
            VaultNode::dir("b"),
            VaultNode::dir("a"),
        ];
        let lookup = PathLookup::of(&nodes);
        assert_eq!(lookup.find(&nodes, "a"), Some(0));
        assert_eq!(lookup.find(&nodes, "b"), Some(1));
        assert_eq!(lookup.find(&nodes, "c"), None);
    }

    #[test]
    fn a_removal_moves_each_later_place_down_past_the_removed_ones() {
        let mut nodes: Vec<VaultNode> = ["a", "b", "c", "d", "a", "e"]
            .into_iter()
            .map(VaultNode::dir)
            .collect();
        let mut lookup = PathLookup::of(&nodes);
        // Take out `b` and `d`, by their places before the removal.
        nodes.remove(3);
        nodes.remove(1);
        lookup.remove(&[(1, "b"), (3, "d")]);
        assert_eq!(lookup.find(&nodes, "c"), Some(1));
        assert_eq!(lookup.find(&nodes, "e"), Some(3));
        // The key the two `a` nodes share still scans, and finds the first.
        assert_eq!(lookup.find(&nodes, "a"), Some(0));
        assert_eq!(lookup.find(&nodes, "b"), None);
        assert_eq!(lookup.find(&nodes, "d"), None);
    }

    /// Thousands of random changes; after each one every path in the list,
    /// and one that may not be, answers as a scan of the list does.
    #[test]
    fn the_lookup_answers_what_the_list_holds_through_any_change() {
        use rand::rngs::StdRng;
        use rand::{Rng, SeedableRng};
        fn random_path(rng: &mut StdRng) -> String {
            let depth = rng.gen_range(1..=3);
            (0..depth)
                .map(|_| format!("n{}", rng.gen_range(0..10)))
                .collect::<Vec<_>>()
                .join("/")
        }
        // The checks the tree edits make before they call the index, so the
        // walk keeps a tree that reads back.
        fn in_a_folder(index: &VaultIndex, path: &str) -> bool {
            super::super::tree::require_parent_dir(index, path).is_ok()
        }
        fn has_children(index: &VaultIndex, path: &str) -> bool {
            let inside = format!("{path}/");
            index
                .nodes()
                .iter()
                .any(|node| node.path.starts_with(&inside))
        }
        let mut rng = StdRng::seed_from_u64(0x5eed);
        let mut index = VaultIndex::empty();
        let mut blobs = 0u32;
        for _ in 0..4_000 {
            let path = random_path(&mut rng);
            // Mostly additions, so the tree grows large between removals.
            match rng.gen_range(0..12) {
                0..=3 if index.find(&path).is_none() && in_a_folder(&index, &path) => {
                    index.push(VaultNode::dir(&path));
                }
                4..=7
                    if in_a_folder(&index, &path)
                        && index.find(&path).is_none_or(|node| !node.is_dir()) =>
                {
                    blobs += 1;
                    index.put(VaultNode::file(
                        &path,
                        format!("blob-{blobs}"),
                        1,
                        one_chunk(4096),
                    ));
                }
                8 if !has_children(&index, &path) => {
                    index.remove(&path);
                }
                9 => {
                    index.remove_tree(&path);
                }
                10 => {
                    let to = random_path(&mut rng);
                    let taken = index.find(&to).is_some() || has_children(&index, &to);
                    let into_itself = to == path || to.starts_with(&format!("{path}/"));
                    if index.find(&path).is_some()
                        && in_a_folder(&index, &to)
                        && !taken
                        && !into_itself
                    {
                        index.move_tree(&path, &to, 0);
                    }
                }
                _ => index.mark_files(|node| match node.problem {
                    Some(_) => None,
                    None => Some(FileProblem::Damaged),
                }),
            }
            index.assert_lookup();
            let probe = random_path(&mut rng);
            let scanned = index.nodes().iter().find(|node| node.path == probe);
            assert_eq!(index.find(&probe), scanned);
        }
        assert!(index.nodes().len() > 50, "the walk built a real tree");

        // Sealed and read back, every path is where the lookup says.
        let loaded = decode_index(&encode_index(&index).unwrap()).unwrap();
        loaded.assert_lookup();
        assert_eq!(loaded, index);
    }

    /// The index files a save replaces, with a second name for each taken
    /// before it, so a test reads what the save left of them.
    #[cfg(unix)]
    mod previous_copies {
        use super::*;
        use crate::store::{create_empty_store, flush_index, open_store, OpenedStore};
        use crate::test_support::FAST_KDF;
        use crate::test_support::{keep_file, KeptFile};

        const PW: &[u8] = b"previous-copies-ok";

        /// A store whose sealed index names a folder a later save drops.
        /// Overwrites on the thread that makes it write zeros.
        struct Copies {
            _tmp: tempfile::TempDir,
            dir: PathBuf,
            opened: OpenedStore,
            kept: [KeptFile; 2],
            before: [Vec<u8>; 2],
        }

        impl Copies {
            fn new() -> Self {
                crate::vault::wipe::overwrite_with_zeros();
                let tmp = tempfile::tempdir().unwrap();
                let dir = tmp.path().join("vault").join(crate::paths::STORE_DIR_NAME);
                create_empty_store(&dir, PW, FAST_KDF).unwrap();
                let mut opened = open_store(&dir, PW).unwrap();
                opened.index.push(VaultNode::dir("deleted-name"));
                flush_index(&dir, &mut opened).unwrap();
                let kept = [index_copy_path(&dir), index_path(&dir)].map(|file| keep_file(&file));
                let before = [kept[0].read(), kept[1].read()];
                opened.index.remove("deleted-name");
                Self {
                    _tmp: tmp,
                    dir,
                    opened,
                    kept,
                    before,
                }
            }

            fn save(&mut self, previous: PreviousCopies) -> Result<Sealed> {
                save_sealed_index(
                    &StoreAnchor::open(&self.dir),
                    &self.opened.keys,
                    &mut self.opened.index,
                    previous,
                )
                .map(|(_, sealed)| sealed)
            }

            fn old(&self, at: usize) -> Vec<u8> {
                self.kept[at].read()
            }

            /// The old file `at` still opens as an index of this vault.
            fn opens(&self, at: usize) -> bool {
                let pair = IndexPair::of(&self.opened.keys).unwrap();
                open_sealed_index(&pair, &self.old(at)).is_ok()
            }

            /// Each old file lost the block that opens it, and kept the rest.
            fn assert_erased(&self) {
                for at in 0..2 {
                    let after = self.old(at);
                    let head = after.len().min(4096);
                    assert!(after[..head].iter().all(|byte| *byte == 0), "{at}");
                    assert_eq!(after[head..], self.before[at][head..]);
                    assert!(!self.opens(at));
                }
            }

            fn assert_kept(&self) {
                for at in 0..2 {
                    assert_eq!(self.old(at), self.before[at], "{at}");
                    assert!(self.opens(at));
                }
            }

            /// No aside file is left beside the index files.
            fn no_aside(&self) -> bool {
                crate::host_fs::read_dir(self.dir.join(INDEX_DIR_NAME))
                    .unwrap()
                    .all(|entry| {
                        !entry
                            .unwrap()
                            .file_name()
                            .to_string_lossy()
                            .contains(".old.")
                    })
            }
        }

        /// In a mode that overwrites, a save erases the head of each index
        /// file it replaced once both new ones are on the disk: the old index
        /// does not open, and the name it held is gone with it.
        #[test]
        fn a_save_that_erases_leaves_no_old_index_file_that_opens() {
            let mut copies = Copies::new();
            assert!(copies.opens(0) && copies.opens(1));
            assert_eq!(copies.save(PreviousCopies::Erase).unwrap(), Sealed::Flushed);
            copies.assert_erased();
        }

        /// Don't overwrite leaves the old files as they were, and so does a
        /// save whose folder did not flush, since a power cut could still
        /// bring an old name back.
        #[test]
        fn a_save_keeps_the_old_files_in_dont_overwrite_and_when_its_folder_does_not_flush() {
            let mut copies = Copies::new();
            assert_eq!(copies.save(PreviousCopies::Keep).unwrap(), Sealed::Flushed);
            copies.assert_kept();

            let mut copies = Copies::new();
            crate::paths::fail_folder_flushes(1);
            assert_eq!(
                copies.save(PreviousCopies::Erase).unwrap(),
                Sealed::Unflushed
            );
            copies.assert_kept();
        }

        /// Where no handle can keep a replaced file across the rename, it
        /// goes aside, is erased once the new one is in, and loses its name.
        /// An error before the new file is in puts it back as it was.
        #[test]
        fn the_aside_path_erases_the_replaced_file_and_puts_it_back_on_an_error() {
            crate::paths::write_aside(true);
            let mut copies = Copies::new();
            copies.save(PreviousCopies::Erase).unwrap();
            copies.assert_erased();
            assert!(copies.no_aside());

            let files = [index_path(&copies.dir), index_copy_path(&copies.dir)];
            let before = files
                .each_ref()
                .map(|file| crate::host_fs::read(file).unwrap());
            crate::paths::fail_aside_place_after(0);
            assert!(copies.save(PreviousCopies::Erase).is_err());
            let after = files
                .each_ref()
                .map(|file| crate::host_fs::read(file).unwrap());
            assert_eq!(after, before);
            assert!(copies.no_aside());
            crate::paths::write_aside(false);
        }

        /// Once the primary is in place the save stands. A copy that could not
        /// be written keeps the previous tree, so the seal is not flushed; the
        /// replaced primary is erased all the same, and the next save writes
        /// both files.
        #[test]
        fn a_save_whose_copy_write_fails_stands_and_the_next_one_writes_the_copy() {
            crate::paths::write_aside(true);
            let mut copies = Copies::new();
            crate::paths::fail_aside_place_after(1);
            assert_eq!(
                copies.save(PreviousCopies::Erase).unwrap(),
                Sealed::Unflushed
            );
            assert!(!copies.opens(1));
            assert!(copies.opens(0));
            let (primary, copy) = (index_path(&copies.dir), index_copy_path(&copies.dir));
            assert_eq!(crate::host_fs::read(&copy).unwrap(), copies.before[0]);
            let loaded = load(&copies.dir, &copies.opened.keys).unwrap();
            assert!(loaded.index.find("deleted-name").is_none());

            assert_eq!(copies.save(PreviousCopies::Erase).unwrap(), Sealed::Flushed);
            crate::paths::write_aside(false);
            assert_eq!(
                crate::host_fs::read(&copy).unwrap(),
                crate::host_fs::read(&primary).unwrap()
            );
            copies.assert_erased();
            assert!(copies.no_aside());
        }

        /// An aside file a crash left beside an index file is erased by the
        /// next save of it, and the open does not mind it meanwhile.
        #[test]
        fn an_aside_file_a_crash_left_is_erased_by_the_next_save() {
            crate::paths::write_aside(true);
            let mut copies = Copies::new();
            let primary = index_path(&copies.dir);
            let left = primary.with_file_name(format!("{INDEX_FILE_NAME}.old.1.2"));
            crate::host_fs::write(&left, crate::host_fs::read(&primary).unwrap()).unwrap();
            // As an earlier run's crash leaves it: the next launch looks again.
            crate::paths::new_run();
            let seen = keep_file(&left);
            open_store(&copies.dir, PW).unwrap();

            copies.save(PreviousCopies::Erase).unwrap();
            assert!(!left.host_exists());
            let after = seen.read();
            assert!(after[..after.len().min(4096)].iter().all(|byte| *byte == 0));
            assert!(copies.no_aside());
            crate::paths::write_aside(false);
        }

        /// A temporary file another process left beside an index file, as a
        /// crash in the middle of a save leaves it: a whole sealed index.
        fn temp_left_by_another_process(copies: &Copies) -> (PathBuf, KeptFile) {
            let primary = index_path(&copies.dir);
            let pid = std::process::id().wrapping_add(1);
            let left = primary.with_file_name(format!("{INDEX_FILE_NAME}.tmp.{pid}.7"));
            crate::host_fs::write(&left, crate::host_fs::read(&primary).unwrap()).unwrap();
            crate::paths::new_run();
            let seen = keep_file(&left);
            (left, seen)
        }

        /// In a mode that overwrites, the first save of an index file in a
        /// run erases the head of each temporary file another process left
        /// beside it, then removes it.
        #[test]
        fn a_temp_file_another_process_left_is_erased_then_removed() {
            let mut copies = Copies::new();
            let (left, seen) = temp_left_by_another_process(&copies);
            copies.save(PreviousCopies::Erase).unwrap();
            assert!(!left.host_exists());
            let after = seen.read();
            assert!(after[..after.len().min(4096)].iter().all(|byte| *byte == 0));
        }

        /// In Don't overwrite, that temporary file is removed as it is.
        #[test]
        fn a_temp_file_another_process_left_is_removed_as_it_is_in_dont_overwrite() {
            let mut copies = Copies::new();
            let (left, seen) = temp_left_by_another_process(&copies);
            let before = seen.read();
            copies.save(PreviousCopies::Keep).unwrap();
            assert!(!left.host_exists());
            assert_eq!(seen.read(), before);
        }
    }
}
