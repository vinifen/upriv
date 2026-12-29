//! Logical files as XChaCha20-Poly1305 chunks under `store/data/`.
//!
//! One operating-system file per logical file:
//! `store/data/<hh>/<file_id>.blob`. It starts with the key copy
//! ([`super::key_copy`]), then holds the file's chunks, each
//! `nonce(24) || ciphertext || tag(16)`, then its recovery records
//! ([`super::record`]), the newest one after random filler when the vault
//! hides its sizes. The sealed index stores each chunk's byte offset,
//! version, and key. A rewrite writes the new ciphertext into a free span
//! when one fits, a padded blob's filler included, otherwise it appends. The
//! previous generation stays until the index that names the new offset is
//! sealed. Dead spans are packed after that seal when they are large, and
//! again on close when the waste is worth a copy. Logical paths live only in
//! the sealed index.
//!
//! A read opens each chunk with the key its index entry names; a write seals
//! with the keyring's write key.

use crate::host_fs::HostFsQuery;
use std::collections::HashSet;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use sha2::{Digest, Sha256};
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use super::aead::{
    decrypt_xchacha, encrypt_xchacha_with_nonce, random_bytes, XCHACHA_NONCE_LEN, XCHACHA_TAG_LEN,
};
use super::header::{chunk_aad, CHUNK_SIZE};
use super::index::{
    sha256_hex, BlobLayout, ChunkList, ChunkVersion, DeadBlobSpan, FileProblem, ReleasedBlob,
    SessionWrites, VaultIndex, VaultNode, DATA_DIR_NAME,
};
use super::key_copy::{write_key_copy, KEY_COPY_LEN};
use super::keys::{KeyId, Keyring};
use super::record::{newest_record, read_record, NewestRecord, Records};
use crate::error::{Result, UprivError};
use crate::failure::io_is_disk_read;

pub const BLOB_FILE_SUFFIX: &str = ".blob";

pub const SEED_LOGICAL_PATH: &str = "upriv-seed.txt";

/// Max plaintext of one read (`vault_fs_read`, `vault_fs_read_range`) or one
/// range written. Larger files go through the range calls.
pub const VAULT_FS_MAX_INLINE_BYTES: u64 = 4 * 1024 * 1024;

/// Max plaintext of a whole file replaced in one call (`vault_fs_write`). A
/// save of the editor goes in one, so a failure leaves the file as it was.
pub const VAULT_FS_TEXT_MAX_BYTES: u64 = 16 * 1024 * 1024;

/// The zero bytes a write past the end fills in.
fn hash_zeros(hasher: &mut Sha256, mut len: u64) {
    const ZEROS: [u8; 4096] = [0; 4096];
    while len > 0 {
        let n = len.min(ZEROS.len() as u64) as usize;
        hasher.update(&ZEROS[..n]);
        len -= n as u64;
    }
}

pub fn seed_plaintext(content_identity: Uuid) -> Vec<u8> {
    format!(
        "Upriv seed v1\ncontent_identity={content_identity}\nThis file is written at vault create to prove chunk AEAD round-trip.\nIt is not a secret.\n"
    )
    .into_bytes()
}

fn parse_file_id(file_id: &str) -> Result<Uuid> {
    Uuid::parse_str(file_id).map_err(|_| UprivError::VaultStoreInvalid {
        path: PathBuf::from(DATA_DIR_NAME),
        detail: "file_id is not a UUID".into(),
    })
}

pub(super) fn cipher_len(plain_len: u32) -> usize {
    plain_len as usize + XCHACHA_NONCE_LEN + XCHACHA_TAG_LEN
}

fn blob_file_name(file_id: &Uuid) -> String {
    format!("{file_id}{BLOB_FILE_SUFFIX}")
}

/// Path of this file's blob: `store/data/<hh>/<file_id>.blob`, where `<hh>`
/// is the first two hex digits of the id, so blobs spread across 256 directories.
pub fn blob_path(store_dir: impl AsRef<Path>, file_id: &str) -> Result<PathBuf> {
    let file_id = parse_file_id(file_id)?;
    let simple = file_id.simple().to_string();
    Ok(store_dir
        .as_ref()
        .join(DATA_DIR_NAME)
        .join(&simple[..2])
        .join(blob_file_name(&file_id)))
}

pub fn chunk_count(file_size: u64, chunk_size: u32) -> u32 {
    if file_size == 0 {
        return 0;
    }
    let size = u64::from(chunk_size.max(1));
    file_size.div_ceil(size) as u32
}

/// The file at `logical_path` cannot be read in full.
fn unreadable(logical_path: &str, problem: FileProblem) -> UprivError {
    UprivError::VaultFileUnreadable {
        path: logical_path.to_string(),
        problem,
    }
}

/// A chunk list that does not match the recorded size cannot be read: the
/// sealed index is the authority on length.
fn require_chunk_lists(logical_path: &str, count: u32, chunks: &ChunkList) -> Result<()> {
    let count = count as usize;
    if chunks.versions.len() == count && chunks.keys.len() == count && chunks.offsets.len() == count
    {
        return Ok(());
    }
    Err(unreadable(logical_path, FileProblem::Damaged))
}

pub fn chunk_plain_len(file_size: u64, chunk_index: u32, chunk_size: u32) -> u32 {
    let start = u64::from(chunk_index) * u64::from(chunk_size);
    if start >= file_size {
        return 0;
    }
    (file_size - start).min(u64::from(chunk_size)) as u32
}

pub(crate) fn validate_logical_path(path: &str) -> Result<()> {
    let invalid = path.is_empty()
        || path.starts_with('/')
        || path.contains('\0')
        || path.contains('\\')
        || path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..");
    if invalid {
        return Err(UprivError::VaultStoreInvalid {
            path: PathBuf::from(path),
            detail: "invalid logical path".into(),
        });
    }
    Ok(())
}

/// One logical file, held open so every chunk is written once and the caller
/// flushes it once.
struct OpenBlob {
    file: crate::host_fs::File,
    path: PathBuf,
    position: u64,
    created: bool,
    rollback_len: u64,
    /// The blob's newest recovery record, `(start, length)` ([`open_blob`]):
    /// chunk placement keeps off it, so it stays readable until a later one
    /// replaces it.
    record: Option<(u64, u64)>,
}

/// Opening the blob of the file at `logical_path` failed. A blob that is gone
/// means its data is missing; a link or a special file in its place (refused
/// as `InvalidInput`) is damaged data; a disk that cannot read it is a problem
/// of this file. Anything else is an I/O failure that says nothing about the
/// file.
fn blob_open_error(logical_path: &str, error: std::io::Error) -> UprivError {
    match error.kind() {
        std::io::ErrorKind::NotFound => unreadable(logical_path, FileProblem::Missing),
        std::io::ErrorKind::InvalidInput => unreadable(logical_path, FileProblem::Damaged),
        _ if io_is_disk_read(&error) => unreadable(logical_path, FileProblem::DiskError),
        _ => error.into(),
    }
}

impl OpenBlob {
    /// Make the blob of `file_id`, its key copy written first from the block
    /// `keys` came from. Its first chunk goes right after it.
    fn create(store_dir: &Path, file_id: &str, keys: &Keyring) -> Result<Self> {
        Self::create_at(blob_path(store_dir, file_id)?, file_id, keys)
    }

    /// [`Self::create`] at `path`, which need not be in `data/`: an unclaimed
    /// blob a password change copies stays in `unclaimed/`.
    fn create_at(path: PathBuf, file_id: &str, keys: &Keyring) -> Result<Self> {
        if let Some(shard) = path.parent() {
            // Never `data/` above it: a store that lost it is another one.
            crate::host_fs::ensure_dir_private(shard)?;
        }
        Self::create_in(path, file_id, keys)
    }

    /// [`Self::create_at`] in a folder that exists: `path` may reach it
    /// through a held folder (`/proc/self/fd`).
    fn create_in(path: PathBuf, file_id: &str, keys: &Keyring) -> Result<Self> {
        let mut file = crate::paths::open_nofollow(&path, crate::paths::NofollowMode::CreateNew)?;
        let written = write_key_copy(&mut file, keys, parse_file_id(file_id)?);
        if let Err(error) = written {
            drop(file);
            let _ = crate::host_fs::remove_file(&path);
            return Err(error);
        }
        Ok(Self {
            file,
            path,
            position: KEY_COPY_LEN,
            created: true,
            rollback_len: 0,
            record: None,
        })
    }

    fn append(path: PathBuf, logical_path: &str) -> Result<Self> {
        let mut file = crate::paths::open_nofollow(&path, crate::paths::NofollowMode::ReadWrite)
            .map_err(|error| blob_open_error(logical_path, error))?;
        let position = file.metadata()?.len();
        let record = newest_record(&mut file, position).map(NewestRecord::span);
        Ok(Self {
            file,
            path,
            position,
            created: false,
            rollback_len: position,
            record,
        })
    }

    /// Keep chunk placement off the newest record.
    fn protect_record(&self, occupied: &mut Vec<(u64, u64)>) {
        occupied.extend(self.record);
    }

    /// Write `bytes` at `offset`. A drive with no room left stops a write
    /// part way: the blob is cut back to its length, so it still ends with
    /// what it ended with, its newest record for one.
    fn write_bytes(&mut self, offset: u64, bytes: &[u8]) -> Result<()> {
        let written = (|| {
            self.file.seek(SeekFrom::Start(offset))?;
            #[cfg(test)]
            failed_piece_write(&mut self.file)?;
            self.file.write_all(bytes)
        })();
        if written.is_err() && offset.saturating_add(bytes.len() as u64) > self.position {
            let _ = self.file.set_len(self.position);
        }
        Ok(written?)
    }

    fn append_bytes(&mut self, bytes: &[u8]) -> Result<u64> {
        self.write_bytes(self.position, bytes)?;
        let offset = self.position;
        self.position += bytes.len() as u64;
        Ok(offset)
    }

    /// Write `bytes` at `offset`, the start of a free slot of `slot` bytes
    /// ([`SlotCursor`]). A slot that reaches past the blob's end is reserved
    /// whole, so the blob ends on its grid and the next rewrite of the same
    /// size can reuse the span this one abandons.
    fn place_at(&mut self, bytes: &[u8], offset: u64, slot: u64) -> Result<u64> {
        let need = bytes.len() as u64;
        if need == 0 || need > slot {
            return Err(UprivError::VaultStoreInvalid {
                path: self.path.clone(),
                detail: "chunk ciphertext does not fit its slot".into(),
            });
        }
        self.write_bytes(offset, bytes)?;
        let reserve_end = offset.saturating_add(slot);
        if reserve_end > self.position {
            self.file.set_len(reserve_end)?;
            // A storage-access fd often rejects the preallocation and still
            // keeps the bytes just written. Do not treat that as a longer file.
            let grown = self
                .file
                .metadata()
                .is_ok_and(|meta| meta.len() >= reserve_end);
            self.position = if grown {
                reserve_end
            } else {
                self.position.max(offset.saturating_add(need))
            };
        }
        Ok(offset)
    }

    fn mutation(&self) -> ChunkBlobMutation {
        if self.created {
            ChunkBlobMutation {
                created: vec![self.path.clone()],
                ..ChunkBlobMutation::default()
            }
        } else {
            ChunkBlobMutation {
                truncate_to: vec![(self.path.clone(), self.rollback_len)],
                ..ChunkBlobMutation::default()
            }
        }
    }
}

/// The blob of the file at `logical_path`, open for writing. `allow_create`
/// makes a missing blob for a file that has no chunks yet.
///
/// Its newest record is the one its last bytes end with. Once this session
/// writes chunks after it, the blob no longer ends with it, so `writes` keeps
/// where it is for every later write of the session.
fn open_blob(
    store_dir: &Path,
    file_id: &str,
    allow_create: bool,
    logical_path: &str,
    writes: &mut SessionWrites,
    keys: &Keyring,
) -> Result<OpenBlob> {
    let path = blob_path(store_dir, file_id)?;
    match crate::host_fs::entry_kind(&path) {
        Ok(crate::host_fs::EntryKind::File) => {
            let mut blob = OpenBlob::append(path, logical_path)?;
            match blob.record {
                Some(span) => {
                    writes.records.insert(file_id.to_string(), span);
                }
                None => blob.record = writes.records.get(file_id).copied(),
            }
            Ok(blob)
        }
        Ok(_) => Err(unreadable(logical_path, FileProblem::Damaged)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && allow_create => {
            OpenBlob::create(store_dir, file_id, keys)
        }
        Err(error) => Err(blob_open_error(logical_path, error)),
    }
}

/// The free slots of one blob, in offset order: each gap between `occupied`
/// spans that holds a whole slot, from the key copy's end on, then past them
/// all. Every answer is on the blob's grid: the key copy's end, the end of an
/// occupied span (a piece's reserved slot, or the newest record), or a whole
/// number of slots after one. So a piece starts at `4096 + i × slot`, or at a
/// record's end `+ i × slot`, and never inside another piece's slot. The
/// spans are sorted once, and the cursor only moves forward, so a write that
/// places many pieces costs one sort.
struct SlotCursor {
    spans: Vec<(u64, u64)>,
    next: usize,
    at: u64,
    slot: u64,
}

impl SlotCursor {
    fn new(mut occupied: Vec<(u64, u64)>, slot: u64) -> Self {
        occupied.retain(|(_, len)| *len > 0);
        occupied.sort_unstable_by_key(|(off, _)| *off);
        Self {
            spans: occupied,
            next: 0,
            at: KEY_COPY_LEN,
            slot,
        }
    }

    /// The next free slot, which the cursor then moves past.
    fn take(&mut self) -> u64 {
        while let Some(&(off, len)) = self.spans.get(self.next) {
            if off >= self.at.saturating_add(self.slot) {
                break;
            }
            self.at = self.at.max(off.saturating_add(len));
            self.next += 1;
        }
        let at = self.at;
        self.at = at.saturating_add(self.slot);
        at
    }
}

/// Spans abandoned by an earlier write in this process that the sealed index
/// might still name, each a whole slot. A later write in the same unsealed
/// sequence must not reuse them.
fn protect_unsealed(index: &VaultIndex, file_id: &str, occupied: &mut Vec<(u64, u64)>) {
    for dead in &index.dead_until_seal {
        if dead.file_id == file_id && dead.len > 0 {
            occupied.push((dead.offset, dead.len));
        }
    }
}

/// Live ciphertext of the chunks at `offsets`, each `plain_lens` long, as the
/// slots they keep: a whole slot, unless the next chunk starts sooner. The
/// last chunk always keeps a whole slot, so the next piece starts on its grid
/// even where the blob ends sooner.
fn occupied_spans(offsets: &[u64], plain_lens: &[u32], slot: u64) -> Vec<(u64, u64)> {
    let mut items: Vec<(u64, u64)> = offsets
        .iter()
        .zip(plain_lens)
        .map(|(off, plain)| (*off, cipher_len(*plain) as u64))
        .collect();
    items.sort_unstable_by_key(|(off, _)| *off);
    let mut spans = Vec::with_capacity(items.len());
    for index in 0..items.len() {
        let (off, cipher) = items[index];
        let len = match items.get(index + 1) {
            Some((next, _)) if next.saturating_sub(off) < slot => cipher,
            _ => slot,
        };
        spans.push((off, len));
    }
    spans
}

/// The blob of a file that left the tree or was replaced, and where its
/// pieces were then. The seal that drops it lists it as released.
#[derive(Debug, Clone)]
pub struct RetiredFileChunks {
    pub file_id: String,
    pub layout: BlobLayout,
}

impl RetiredFileChunks {
    /// The blob of the file `node`; `None` for a folder.
    pub(crate) fn of(node: &VaultNode) -> Option<Self> {
        let (file_id, _, _) = node.as_file()?;
        Some(Self {
            file_id: file_id.to_string(),
            layout: chunk_layout(node)?,
        })
    }

    /// The entry the seal that drops this blob lists.
    pub(crate) fn released(self) -> ReleasedBlob {
        ReleasedBlob {
            name: self.file_id,
            layout: Some(self.layout),
        }
    }
}

/// Bytes of the block that holds a piece's nonce, which a strip overwrites
/// whole so the disk need not read it first.
const STRIP_BLOCK: u64 = 4096;

/// The [`BlobLayout`] of a file node: its size, its chunk offsets as runs,
/// and where its filler starts. `None` for a folder.
pub(crate) fn chunk_layout(node: &VaultNode) -> Option<BlobLayout> {
    let (_, size, _) = node.as_file()?;
    let spacing = cipher_len(CHUNK_SIZE) as u64;
    let mut runs: Vec<(u64, u32)> = Vec::new();
    for &offset in node.chunk_offsets()? {
        match runs.last_mut() {
            Some((start, count))
                if u64::from(*count)
                    .checked_mul(spacing)
                    .and_then(|run| start.checked_add(run))
                    == Some(offset)
                    && *count < u32::MAX =>
            {
                *count += 1;
            }
            _ => runs.push((offset, 1)),
        }
    }
    Some(BlobLayout {
        size,
        runs,
        filler_at: node.filler_at,
    })
}

/// The bytes the blob of the file `node` holds up to the end of its last
/// piece; zero for a folder or an empty file.
pub(crate) fn pieces_end(node: &VaultNode) -> u64 {
    let size = node.as_file().map_or(0, |(_, size, _)| size);
    let offsets = node.chunk_offsets().unwrap_or_default();
    offsets
        .iter()
        .enumerate()
        .map(|(at, offset)| {
            let plain = chunk_plain_len(size, at as u32, CHUNK_SIZE);
            offset.saturating_add(cipher_len(plain) as u64)
        })
        .max()
        .unwrap_or(0)
}

/// The chunk offsets `layout` holds, in chunk order. `None` when its runs do
/// not give exactly one offset per chunk of its size.
fn layout_offsets(layout: &BlobLayout) -> Option<Vec<u64>> {
    let spacing = cipher_len(CHUNK_SIZE) as u64;
    let count = chunk_count(layout.size, CHUNK_SIZE) as usize;
    let mut offsets = Vec::new();
    for &(start, pieces) in &layout.runs {
        if pieces == 0 {
            return None;
        }
        for step in 0..u64::from(pieces) {
            if offsets.len() == count {
                return None;
            }
            offsets.push(start.checked_add(step.checked_mul(spacing)?)?);
        }
    }
    (offsets.len() == count).then_some(offsets)
}

/// What a strip overwrites in a blob `blob_len` bytes long whose live pieces
/// `layout` gives: its key copy, the 4096-byte blocks that hold each piece's
/// nonce, and every byte from the key copy's end to the blob's end that no
/// piece covers (old pieces, records, old filler, the tail). The filler
/// before its newest record, `newest` as its last footer gives it, holds
/// nothing and is left out ([`NewestRecord::filler`]), except the block at
/// the start of each slot of the last live piece's grid that lies in it
/// ([`filler_slot_blocks`]). Sorted, merged, and clipped to the blob. `None`
/// when the layout does not hold one piece per chunk, or its pieces overlap
/// or start inside the key copy: then only the whole overwrite is sure.
pub(crate) fn layout_ranges(
    layout: &BlobLayout,
    blob_len: u64,
    newest: Option<NewestRecord>,
) -> Option<Vec<(u64, u64)>> {
    let offsets = layout_offsets(layout)?;
    let mut pieces: Vec<(u64, u64)> = offsets
        .iter()
        .enumerate()
        .map(|(at, &offset)| {
            let plain = chunk_plain_len(layout.size, at as u32, CHUNK_SIZE);
            (offset, cipher_len(plain) as u64)
        })
        .collect();
    pieces.sort_unstable();
    let mut ranges = vec![(0, KEY_COPY_LEN)];
    let mut cursor = KEY_COPY_LEN;
    for &(offset, len) in &pieces {
        if offset < cursor {
            return None;
        }
        if offset > cursor {
            ranges.push((cursor, offset - cursor));
        }
        ranges.push(nonce_blocks(offset)?);
        cursor = offset.checked_add(len)?;
    }
    let filler = newest
        .and_then(|newest| newest.filler(layout.filler_at))
        .filter(|&(start, _)| start >= cursor);
    match (filler, pieces.last()) {
        (Some((start, end)), Some(&(last, _))) => {
            ranges.push((cursor, start - cursor));
            ranges.extend(filler_slot_blocks(last, (start, end)));
            ranges.push((end, blob_len.saturating_sub(end)));
        }
        _ => ranges.push((cursor, blob_len.saturating_sub(cursor))),
    }
    Some(merge_ranges(ranges, blob_len))
}

/// The 4096-byte blocks at the start of each slot of the grid of the live
/// piece at `last`, the last one before the filler `[start, end)`, that
/// starts in that filler. The filler holds no piece, but every piece starts
/// on its blob's grid ([`SlotCursor`]), so a piece a session placed there
/// before a crash ended it, which no sealed index names, has its nonce in
/// one of these blocks.
fn filler_slot_blocks(last: u64, (start, end): (u64, u64)) -> Vec<(u64, u64)> {
    let spacing = cipher_len(CHUNK_SIZE) as u64;
    let mut blocks = Vec::new();
    let mut slot = start
        .checked_sub(last)
        .and_then(|gap| gap.div_ceil(spacing).checked_mul(spacing))
        .and_then(|reach| last.checked_add(reach));
    while let Some(at) = slot.filter(|at| *at < end) {
        blocks.extend(nonce_blocks(at));
        slot = at.checked_add(spacing);
    }
    blocks
}

/// What a strip reaches in a blob `blob_len` bytes long that no sealed
/// layout describes: an unclaimed blob, or one a password change released before
/// it made it. The ranges of its newest record's layout, `record`, when one
/// reads ([`layout_ranges`], with `newest` as the blob's last footer gives
/// it), and the block of every slot of its grid from the key copy's end,
/// where a blob written in one go keeps its pieces. A piece placed after
/// that record inside an old piece's body may keep its nonce, so such a blob
/// waits for an overwrite of every byte as well.
pub(crate) fn recorded_ranges(
    record: Option<&BlobLayout>,
    blob_len: u64,
    newest: Option<NewestRecord>,
) -> Vec<(u64, u64)> {
    let mut ranges = record
        .and_then(|layout| layout_ranges(layout, blob_len, newest))
        .unwrap_or_else(|| vec![(0, KEY_COPY_LEN)]);
    let spacing = cipher_len(CHUNK_SIZE) as u64;
    let mut slot = KEY_COPY_LEN;
    while slot < blob_len {
        match nonce_blocks(slot) {
            Some(blocks) => ranges.push(blocks),
            None => break,
        }
        slot = slot.saturating_add(spacing);
    }
    merge_ranges(ranges, blob_len)
}

/// Where each run of slots of the blob of the file `node` starts, in offset
/// order, for the positions list (`vault::positions`): its first live piece,
/// then each live piece that is not on the grid of the run before it. Every
/// piece starts on its blob's grid ([`SlotCursor`]), so every live piece is a
/// run's start or the start of one of its slots. Starts only: no count, no
/// length. `None` for a folder.
pub(crate) fn slot_runs(node: &VaultNode) -> Option<Vec<u64>> {
    let spacing = cipher_len(CHUNK_SIZE) as u64;
    let mut offsets = node.chunk_offsets()?.to_vec();
    offsets.sort_unstable();
    let mut runs: Vec<u64> = Vec::new();
    for offset in offsets {
        match runs.last() {
            Some(&start) if (offset - start) % spacing == 0 => {}
            _ => runs.push(offset),
        }
    }
    Some(runs)
}

/// What a delete with no key overwrites in a blob `blob_len` bytes long by
/// the slot rule, from where its runs start (`starts`, from the positions
/// list) and its records (`records`, newest first, as its footers give them:
/// [`super::record::record_chain`]): its key copy, the 4096-byte block or
/// blocks at the start of every slot of every run, every record, and every
/// byte between the key copy and the first run. A run's slots reach where
/// the next run starts, and the last run's reach the newest record's start,
/// so no run tells where a file's data ends. Sorted, merged, and clipped to
/// the blob. `None` when the starts do not fit the blob (none, out of order,
/// inside the key copy, or past the newest record's start) or no record is
/// given: then only the whole overwrite is sure.
pub(crate) fn slot_ranges(
    starts: &[u64],
    records: &[(u64, u64)],
    blob_len: u64,
) -> Option<Vec<(u64, u64)>> {
    let (&first, &last) = (starts.first()?, starts.last()?);
    let &(newest_record_start, _) = records.first()?;
    let fits = first >= KEY_COPY_LEN
        && last < newest_record_start
        && starts.windows(2).all(|pair| pair[0] < pair[1]);
    if !fits {
        return None;
    }
    let spacing = cipher_len(CHUNK_SIZE) as u64;
    let mut ranges = vec![(0, KEY_COPY_LEN), (KEY_COPY_LEN, first - KEY_COPY_LEN)];
    let ends = starts
        .iter()
        .skip(1)
        .copied()
        .chain(std::iter::once(newest_record_start));
    for (&start, end) in starts.iter().zip(ends) {
        let mut slot = start;
        while slot < end {
            ranges.push(nonce_blocks(slot)?);
            slot = slot.checked_add(spacing)?;
        }
    }
    ranges.extend_from_slice(records);
    Some(merge_ranges(ranges, blob_len))
}

/// A live blob, and the `(offset, len)` ranges of it no live piece or newest
/// record covers.
pub(crate) type BlobSpans = (PathBuf, Vec<(u64, u64)>);

/// What a normal close overwrites inside the blobs of the rewritten list
/// ([`VaultIndex::rewritten`]), from the index it just sealed: in each, every
/// byte between the key copy and the newest record that no live piece covers,
/// but of the filler before that record only the block at the start of each
/// slot in it ([`filler_slot_blocks`]).
#[derive(Debug, Default)]
pub(crate) struct DeadSpans {
    /// Each blob with dead bytes.
    pub blobs: Vec<BlobSpans>,
    /// Every listed blob was measured. One that does not end with a record,
    /// or does not read, or whose record this close could not write, keeps
    /// its spans for a later close.
    pub complete: bool,
}

/// The dead spans of every blob `index` lists as rewritten ([`DeadSpans`]).
/// Each blob ends with a record of its file as it is, which the seal of a
/// close writes ([`StagedBlobs::stage_outdated`]). One of `unrecorded`, by
/// file id, whose record that seal could not write, is not measured: the
/// record it still ends with may name pieces that are dead now, which a
/// rebuild would look for. A blob that is gone has none.
pub(crate) fn dead_spans(store_dir: &Path, index: &VaultIndex, unrecorded: &[String]) -> DeadSpans {
    let mut spans = DeadSpans {
        blobs: Vec::new(),
        complete: true,
    };
    for node in index.nodes() {
        let Some((file_id, size, _)) = node.as_file() else {
            continue;
        };
        if size == 0 || !index.rewritten.contains(file_id) {
            continue;
        }
        if unrecorded.iter().any(|id| id == file_id) {
            spans.complete = false;
            continue;
        }
        match blob_dead_spans(store_dir, node, file_id) {
            Ok(Some((blob, ranges))) if !ranges.is_empty() => spans.blobs.push((blob, ranges)),
            Ok(_) => {}
            Err(_) => spans.complete = false,
        }
    }
    spans
}

/// The dead spans of the blob of the file `node`: `None` when it is gone. An
/// error when it does not read, does not end with a record, or holds pieces
/// that overlap, start inside the key copy, or reach past that record. The
/// blocks of the filler's slots are cut at its ends, so no live byte and
/// not the newest record is touched.
fn blob_dead_spans(store_dir: &Path, node: &VaultNode, file_id: &str) -> Result<Option<BlobSpans>> {
    let blob = blob_path(store_dir, file_id)?;
    let mut file = match crate::paths::open_nofollow(&blob, crate::paths::NofollowMode::Read) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let len = file.metadata()?.len();
    let invalid = |detail: &str| UprivError::VaultStoreInvalid {
        path: PathBuf::from(&node.path),
        detail: detail.into(),
    };
    let newest = newest_record(&mut file, len)
        .ok_or_else(|| invalid("a rewritten blob does not end with a record"))?;
    let record_start = newest.start;
    let layout = chunk_layout(node).ok_or_else(|| invalid("a folder has no blob"))?;
    let offsets = layout_offsets(&layout).ok_or_else(|| invalid("bad chunk list"))?;
    let mut pieces: Vec<(u64, u64)> = offsets
        .iter()
        .enumerate()
        .map(|(at, &offset)| {
            let plain = chunk_plain_len(layout.size, at as u32, CHUNK_SIZE);
            (offset, cipher_len(plain) as u64)
        })
        .collect();
    pieces.sort_unstable();
    let mut ranges = Vec::new();
    let mut cursor = KEY_COPY_LEN;
    for &(offset, piece) in &pieces {
        let end = offset
            .checked_add(piece)
            .filter(|end| offset >= cursor && *end <= record_start)
            .ok_or_else(|| invalid("a live piece lies over another or past the record"))?;
        if offset > cursor {
            ranges.push((cursor, offset - cursor));
        }
        cursor = end;
    }
    let filler = newest
        .filler(node.filler_at)
        .filter(|&(start, _)| start >= cursor);
    match (filler, pieces.last()) {
        (Some((start, end)), Some(&(last, _))) => {
            ranges.push((cursor, start - cursor));
            ranges.extend(filler_slot_blocks(last, (start, end)).into_iter().map(
                |(block, len)| {
                    let from = block.max(start);
                    (from, (block + len).min(end) - from)
                },
            ));
        }
        _ => ranges.push((cursor, record_start.saturating_sub(cursor))),
    }
    Ok(Some((blob, merge_ranges(ranges, record_start))))
}

/// The 4096-byte blocks that hold the nonce of a piece at `offset`, as
/// `(start, len)`: one block, or two when the nonce crosses a block's end.
fn nonce_blocks(offset: u64) -> Option<(u64, u64)> {
    let start = offset - offset % STRIP_BLOCK;
    let end = offset
        .checked_add(XCHACHA_NONCE_LEN as u64)?
        .div_ceil(STRIP_BLOCK)
        .checked_mul(STRIP_BLOCK)?;
    Some((start, end - start))
}

/// `ranges` sorted, joined where they touch or overlap, and clipped to
/// `[0, len)`.
fn merge_ranges(mut ranges: Vec<(u64, u64)>, len: u64) -> Vec<(u64, u64)> {
    ranges.sort_unstable();
    let mut merged: Vec<(u64, u64)> = Vec::with_capacity(ranges.len());
    for (start, range) in ranges {
        if start >= len {
            break;
        }
        if range == 0 {
            continue;
        }
        let end = start.saturating_add(range).min(len);
        match merged.last_mut() {
            Some((last_start, last_len)) if start <= *last_start + *last_len => {
                *last_len = (*last_len).max(end - *last_start);
            }
            _ => merged.push((start, end - start)),
        }
    }
    merged
}

/// One logical file put back when a pack seal does not land.
#[derive(Debug, Clone)]
struct PackNodeRollback {
    logical_path: String,
    file_id: String,
    chunks: ChunkList,
    content_digest: Option<super::index::ContentDigest>,
    filler_at: Option<u64>,
}

/// Blobs created by a mutation, plus objects the sealed index no longer names.
/// Delete `created` if the seal fails with the previous index still in place;
/// let `superseded` go only after a seal that flushed.
#[derive(Debug, Default, Clone)]
pub struct ChunkBlobMutation {
    pub created: Vec<PathBuf>,
    /// Appends to roll back when the index is not sealed. `(path, length before this write)`.
    pub truncate_to: Vec<(PathBuf, u64)>,
    /// Blobs no file names after this write, each with where its pieces
    /// were before it.
    pub superseded: Vec<(PathBuf, BlobLayout)>,
    /// Blobs whose file lost chunks with none written: nothing to flush, but
    /// their newest record no longer matches, so the close writes one
    /// ([`StagedBlobs`]).
    trimmed: Vec<PathBuf>,
    /// Nodes a pack rewrote. Restored without cloning the rest of the index.
    pack_rollback: Vec<PackNodeRollback>,
}

/// Flush the blob at `path`, made whole with its record, and the folders that
/// name it, before an index names it: an unclaimed blob a password change rewrote.
pub(crate) fn flush_made_blob(path: &Path) -> Result<()> {
    let mut staged = StagedBlobs::default();
    staged.add(&ChunkBlobMutation {
        created: vec![path.to_path_buf()],
        ..ChunkBlobMutation::default()
    });
    staged.flush(|_| true)
}

impl ChunkBlobMutation {
    pub fn merge(&mut self, other: Self) {
        self.created.extend(other.created);
        self.truncate_to.extend(other.truncate_to);
        self.superseded.extend(other.superseded);
        self.trimmed.extend(other.trimmed);
        self.pack_rollback.extend(other.pack_rollback);
    }

    /// Put packed nodes back to the file id and offsets from before the pack.
    pub(crate) fn restore_packed_nodes(&self, index: &mut VaultIndex) {
        for item in &self.pack_rollback {
            let Some(node) = index.find_mut(&item.logical_path) else {
                continue;
            };
            let packed_id = node.as_file().map(|(file_id, _, _)| file_id.to_string());
            node.set_storage(item.file_id.clone(), item.chunks.clone());
            node.content_digest = item.content_digest.clone();
            node.filler_at = item.filler_at;
            if let Some(packed_id) = packed_id {
                index.writes.moved_blob(&packed_id, &item.file_id);
                // The old blob still holds its dead bytes.
                index.note_rewritten(&item.file_id);
            }
        }
    }

    pub fn discard_created(&self) {
        for path in &self.created {
            let _ = crate::host_fs::remove_file(path);
        }
        let mut shortest: Vec<(&Path, u64)> = Vec::new();
        for (path, len) in &self.truncate_to {
            if self.created.iter().any(|created| created == path) {
                continue;
            }
            if let Some((_, best)) = shortest.iter_mut().find(|(seen, _)| *seen == path) {
                if *len < *best {
                    *best = *len;
                }
            } else {
                shortest.push((path, *len));
            }
        }
        for (path, len) in shortest {
            if let Ok(file) =
                crate::paths::open_nofollow(path, crate::paths::NofollowMode::ReadWrite)
            {
                let _ = file.set_len(len);
            }
        }
    }

    /// The blobs the new index no longer names, each with where its pieces
    /// were, as the seal that names this write's blobs lists them.
    pub(crate) fn superseded_entries(&self) -> Vec<ReleasedBlob> {
        self.superseded
            .iter()
            .filter_map(|(path, layout)| {
                Some(ReleasedBlob {
                    name: blob_file_id(path)?.to_string(),
                    layout: Some(layout.clone()),
                })
            })
            .collect()
    }

    /// Record and flush what this write put on disk ([`StagedBlobs::sync`]).
    /// Call it before the index that names those bytes is sealed, with that
    /// index in `records`. Only for a write that made all its blobs: a flush
    /// that fails here is not remembered, so the caller deletes them. A write
    /// that grew a blob is flushed with the session's staged blobs instead.
    pub(crate) fn sync_before_index(&self, records: &mut Records<'_>) -> Result<()> {
        debug_assert!(
            self.truncate_to.is_empty() && self.trimmed.is_empty(),
            "a grown blob is staged"
        );
        let mut staged = StagedBlobs::default();
        staged.add(self);
        staged.sync(records, RecordsDue::Made)
    }
}

/// Which blobs a seal writes recovery records to ([`super::record`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RecordsDue {
    /// The blobs made since the last seal.
    Made,
    /// Also every blob written since its last record: the seal of a close.
    All,
}

/// Blobs written since the last seal, and the folders that name them.
///
/// [`StagedBlobs::sync`] puts all of it on disk before an index names those
/// bytes: each blob, each folder that holds a new blob, then the folder above
/// it (`data/`, which names the shard folders), unless that folder is a shard
/// folder a flush of `data/` already named on the disk this session
/// ([`KnownShards`]). Whoever made a shard folder, a session flushes `data/`
/// for it once.
///
/// Before that flush it appends the recovery records the seal owes
/// ([`super::record`]): one to each new staged blob and, at a close,
/// one to each blob written
/// or trimmed since its last record. In a vault that hides its sizes, a
/// close puts that record in place of the old one when it fits
/// ([`super::record::swap_records`]). While a pass is due
/// ([`VaultIndex::key_copies_due`]), it also writes the header's key copy
/// into each existing blob it flushes, with that flush; a blob made since
/// the last seal has it already. It reads none.
///
/// A blob whose flush failed is never flushed again, since a second `fsync`
/// can report success for bytes the first one lost. Its files are copied to a
/// new blob before the next seal ([`Self::failed_ids`]). When a folder's flush
/// fails, every blob staged under it counts as failed the same way: its name
/// may not be on disk, and only a copy under a new name, flushed with its own
/// folder, is trusted.
#[derive(Debug, Default)]
pub(crate) struct StagedBlobs {
    /// Every blob written, made or grown, still to flush.
    written: HashSet<PathBuf>,
    /// Blobs made since the last seal: their key copy is the one they were
    /// made with.
    created: HashSet<PathBuf>,
    /// Blobs made since the last seal, which records them.
    made: HashSet<PathBuf>,
    /// Blobs written or trimmed after their last record. Kept from seal to
    /// seal until the close records them ([`RecordsDue::All`]).
    behind: HashSet<PathBuf>,
    /// Folders that hold a blob made or moved in since the last seal.
    holders: HashSet<PathBuf>,
    /// Blobs whose flush failed.
    failed: HashSet<PathBuf>,
    /// A copy of the failed blobs could not be flushed either.
    copy_failed: bool,
    /// Blobs the last sync owed a record whose record could not be written.
    unrecorded: Vec<PathBuf>,
    /// The shard folders whose names are on the disk. Only Unix flushes a
    /// folder.
    #[cfg_attr(not(unix), allow(dead_code))]
    shards: KnownShards,
}

/// The shard folders of one store's `data/` that a flush of `data/` named on
/// the disk during this session, shared by the session's seals and its
/// import workers, so a new blob in one flushes its shard folder but not
/// `data/` again. A folder becomes known only after a flush of `data/` that
/// came after it existed succeeded; a failed one teaches nothing.
///
/// A known shard folder stays on the disk while the session lasts: a
/// take-out only records the shard folders it empties
/// ([`VaultIndex::vacated`]), and the close removes them once the session is
/// gone. A change that removes a shard folder during a session takes it out
/// of this set first. `unclaimed/` and `erasing/` are removed and made again
/// during a session, so only folders right under `data/` are ever known.
#[derive(Debug, Clone, Default)]
pub(crate) struct KnownShards(Arc<Mutex<ShardNames>>);

/// What [`KnownShards`] holds.
#[derive(Debug, Default)]
struct ShardNames {
    /// The shard folders a flush of `data/` named on the disk.
    paths: HashSet<PathBuf>,
    /// The shard folders an import flushed `data/` after, each with the
    /// device and inode it had then: a folder put in its place is not known.
    #[cfg(target_os = "linux")]
    imports: std::collections::HashMap<PathBuf, (u64, u64)>,
    /// The session's `data/`, opened at its unlock, which its imports write
    /// under; the error when it did not open.
    #[cfg(target_os = "linux")]
    data: Option<std::io::Result<Arc<std::fs::File>>>,
}

#[cfg_attr(not(unix), allow(dead_code))]
impl KnownShards {
    /// Whether `other` is this very set: the same session, not one opened
    /// later on the same vault.
    pub(crate) fn same_session(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }

    fn lock(&self) -> MutexGuard<'_, ShardNames> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Note every shard folder of `folders` as named on the disk: a flush of
    /// `data/` that came after each existed succeeded.
    fn learn<'a>(&self, folders: impl IntoIterator<Item = &'a PathBuf>) {
        let shards = folders.into_iter().filter(|folder| is_shard_folder(folder));
        self.lock().paths.extend(shards.cloned());
    }
}

/// A folder right under a store's `data/`: a shard folder.
#[cfg_attr(not(unix), allow(dead_code))]
fn is_shard_folder(folder: &Path) -> bool {
    folder
        .parent()
        .and_then(Path::file_name)
        .is_some_and(|name| name == DATA_DIR_NAME)
}

impl StagedBlobs {
    /// An empty set that leaves `data/` alone for the shard folders `shards`
    /// knows, and teaches it the ones its flushes name.
    #[cfg(unix)]
    pub(crate) fn knowing(shards: &KnownShards) -> Self {
        Self {
            shards: shards.clone(),
            ..Self::default()
        }
    }

    /// The shard folders this set's flushes learn, to share with the import
    /// workers of its session.
    pub(crate) fn shards(&self) -> &KnownShards {
        &self.shards
    }

    pub(crate) fn add(&mut self, mutation: &ChunkBlobMutation) {
        for path in &mutation.created {
            self.add_holder_of(path);
            self.written.insert(path.clone());
            self.created.insert(path.clone());
            self.made.insert(path.clone());
        }
        for (path, _) in &mutation.truncate_to {
            if self.failed.contains(path) {
                continue;
            }
            if !self.written.contains(path) {
                self.written.insert(path.clone());
            }
            self.note_behind(path);
        }
        for path in &mutation.trimmed {
            if !self.failed.contains(path) {
                self.note_behind(path);
            }
        }
    }

    /// Stage behind its record every blob `index` lists as rewritten that
    /// does not end with a record of its file as it is, so the seal of a close
    /// ends each with one ([`RecordsDue::All`]): a session that crashed wrote
    /// pieces and no record, and a record may have failed. The dead spans of
    /// a blob end where its newest record starts ([`dead_spans`]), and only
    /// the pieces that record names are kept, so an older one would send a
    /// rebuild to overwritten pieces. A blob this session staged already is
    /// not read again, and one that does not read, or whose records do not
    /// open, is left to that close's spans.
    pub(crate) fn stage_outdated(&mut self, store_dir: &Path, index: &VaultIndex, keys: &Keyring) {
        for node in index.nodes() {
            let Some((file_id, size, _)) = node.as_file() else {
                continue;
            };
            if size == 0 || !index.rewritten.contains(file_id) {
                continue;
            }
            let Ok(path) = blob_path(store_dir, file_id) else {
                continue;
            };
            if self.behind.contains(&path) || self.made.contains(&path) {
                continue;
            }
            let ends_with_record =
                crate::paths::open_nofollow(&path, crate::paths::NofollowMode::Read).and_then(
                    |mut file| {
                        let len = file.metadata()?.len();
                        Ok(newest_record(&mut file, len).is_some())
                    },
                );
            let outdated = match ends_with_record {
                Ok(true) => read_record(&path, file_id, keys, false)
                    .is_some_and(|record| record.node.kind != node.kind),
                Ok(false) => true,
                Err(_) => false,
            };
            if outdated {
                self.behind.insert(path);
            }
        }
    }

    /// A blob that changed after its last record. One made since the last
    /// seal gets its record at that seal anyway.
    fn note_behind(&mut self, path: &Path) {
        if !self.made.contains(path) && !self.behind.contains(path) {
            self.behind.insert(path.to_path_buf());
        }
    }

    fn add_holder_of(&mut self, blob: &Path) {
        if let Some(folder) = blob.parent() {
            if !self.holders.contains(folder) {
                self.holders.insert(folder.to_path_buf());
            }
        }
    }

    /// The file ids of the blobs written since the last seal and not flushed.
    pub(crate) fn written_ids(&self) -> Vec<String> {
        ids_of(&self.written)
    }

    /// The file ids of the blobs whose flush failed since the last seal.
    pub(crate) fn failed_ids(&self) -> Vec<String> {
        ids_of(&self.failed)
    }

    /// A copy of the failed blobs could not be flushed either: on a disk
    /// whose flushes keep failing, the timed retry of the seal waits for the
    /// next change or close rather than copy the same files again.
    pub(crate) fn note_copy_failed(&mut self) {
        self.copy_failed = true;
    }

    pub(crate) fn copy_failed(&self) -> bool {
        self.copy_failed
    }

    /// The file ids of the blobs whose record the last sync could not write.
    pub(crate) fn unrecorded_ids(&self) -> Vec<String> {
        ids_of(&self.unrecorded)
    }

    /// After a seal: everything staged is on disk or was copied. The blobs
    /// behind their records stay for the close, except the failed ones, whose
    /// files the seal moved to copies.
    pub(crate) fn clear(&mut self) {
        let failed = std::mem::take(&mut self.failed);
        self.behind.retain(|path| !failed.contains(path));
        self.written.clear();
        self.created.clear();
        self.made.clear();
        self.holders.clear();
        self.copy_failed = false;
        self.unrecorded.clear();
    }

    /// Drop staged tracking for a blob whose file has been deleted before the
    /// next seal, so the seal does not sync or append records to a dead blob.
    #[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
    pub(crate) fn forget(&mut self, path: &Path) {
        self.written.remove(path);
        self.created.remove(path);
        self.made.remove(path);
        self.behind.remove(path);
        self.failed.remove(path);
    }

    /// The pass after an open or inside a change wrote to the blob at `path`
    /// (its key copy, [`super::pass`], or its size): flush it now, through
    /// this set, so a failed flush marks it like any other
    /// ([`Self::failed_ids`]). The flush also covers any chunk a write staged
    /// in that blob. A blob whose flush failed before is not flushed again.
    pub(crate) fn flush_now(&mut self, path: &Path) -> Result<()> {
        if self.failed.contains(path) {
            return Ok(());
        }
        match flush_present(crate::paths::sync_file_durable(path)) {
            Ok(()) => {
                self.written.remove(path);
                Ok(())
            }
            Err(error) => {
                self.note_failed(path);
                Err(error)
            }
        }
    }

    /// Blobs are written and not flushed.
    pub(crate) fn has_written(&self) -> bool {
        !self.written.is_empty()
    }

    /// The blob at `path` could not be written where it is: the next seal
    /// copies its files, as after a failed flush.
    pub(crate) fn note_failed(&mut self, path: &Path) {
        self.written.remove(path);
        self.failed.insert(path.to_path_buf());
    }

    /// The blob at `path` is one whose flush failed: the next seal copies
    /// its files.
    pub(crate) fn has_failed(&self, path: &Path) -> bool {
        self.failed.contains(path)
    }

    /// Append the records `due` ([`super::record::append_records`]), from the
    /// tree in `records`, which the caller seals next, and the key copies a
    /// due pass owes; then [`Self::flush`]. A close of a vault that hides its
    /// sizes first swaps the records of the blobs behind theirs
    /// ([`super::record::swap_records`]); one whose swap did not reach the
    /// disk counts as failed, and the sync fails once the rest is flushed.
    pub(crate) fn sync(&mut self, records: &mut Records<'_>, due: RecordsDue) -> Result<()> {
        let mut owed: Vec<PathBuf> = self
            .made
            .drain()
            .filter(|path| !self.failed.contains(path))
            .collect();
        let mut unrecorded = Vec::new();
        let mut swap_failed = false;
        if due == RecordsDue::All {
            let behind: Vec<PathBuf> = self
                .behind
                .drain()
                .filter(|path| !self.failed.contains(path))
                .collect();
            if records.index.hide_sizes {
                let swapped = super::record::swap_records(records, behind);
                for path in swapped.swapped {
                    self.written.insert(path);
                }
                swap_failed = !swapped.failed.is_empty();
                for path in swapped.failed {
                    self.written.remove(&path);
                    self.failed.insert(path);
                }
                unrecorded = swapped.unrecorded;
                owed.extend(swapped.to_append);
            } else {
                owed.extend(behind);
            }
        }
        let appended = super::record::append_records(records, &owed);
        for path in appended.recorded {
            if !self.written.contains(&path) {
                self.written.insert(path);
            }
        }
        unrecorded.extend(appended.failed);
        // The next normal close writes the record of each.
        for file_id in ids_of(&unrecorded) {
            records.index.list_rewritten(&file_id);
        }
        self.unrecorded = unrecorded;
        if records.index.key_copies_due {
            self.write_key_copies(records.keys);
        }
        let index = &*records.index;
        let flushed = self.flush(|blob| {
            let id = blob_file_id(blob);
            index
                .nodes()
                .iter()
                .filter(|node| node.problem.is_none())
                .filter_map(VaultNode::as_file)
                .any(|(file_id, size, _)| size > 0 && Some(file_id) == id)
        });
        if swap_failed {
            flushed?;
            return Err(std::io::Error::other("a record swap did not reach the disk").into());
        }
        flushed
    }

    /// Write the header's key copy into each grown blob this sync flushes. A
    /// blob it cannot be written to counts as failed: its files are copied.
    fn write_key_copies(&mut self, keys: &Keyring) {
        let grown: Vec<PathBuf> = self
            .written
            .iter()
            .filter(|path| !self.created.contains(*path))
            .cloned()
            .collect();
        for path in grown {
            let written = blob_file_id(&path)
                .and_then(|id| Uuid::parse_str(id).ok())
                .ok_or(())
                .and_then(|file_id| {
                    let mut file =
                        crate::paths::open_nofollow(&path, crate::paths::NofollowMode::ReadWrite)
                            .map_err(|_| ())?;
                    write_key_copy(&mut file, keys, file_id).map_err(|_| ())
                });
            if written.is_err() {
                self.written.remove(&path);
                self.failed.insert(path);
            }
        }
    }

    /// Flush every staged blob, then [`Self::folders`]. A blob that is gone
    /// and that no whole file names (`named`) holds nothing to flush; one that
    /// a whole file names fails like any flush, so no index is sealed over it.
    /// A blob whose flush fails moves to the failed set, and the error is
    /// returned once every other blob is flushed. A folder whose flush fails
    /// moves every blob staged under it to the failed set. Once every folder
    /// is flushed, each shard folder among them is known to be named on the
    /// disk.
    fn flush(&mut self, named: impl Fn(&Path) -> bool) -> Result<()> {
        let mut first_error = None;
        for path in &self.written {
            let Err(error) = crate::paths::sync_file_durable(path) else {
                continue;
            };
            if is_gone(&error) && !named(path) {
                continue;
            }
            self.failed.insert(path.clone());
            first_error.get_or_insert(error);
        }
        self.written.retain(|path| !self.failed.contains(path));
        if let Some(error) = first_error {
            return Err(error);
        }
        #[cfg(unix)]
        {
            let failed_folder = self.folders().into_iter().find_map(|folder| {
                flush_present(flush_folder(folder))
                    .err()
                    .map(|error| (folder.to_path_buf(), error))
            });
            if let Some((folder, error)) = failed_folder {
                self.fail_under(&folder);
                return Err(error);
            }
            // Each shard folder that was not known had `data/` flushed after
            // it, so its name is on the disk now.
            self.shards.learn(&self.holders);
        }
        Ok(())
    }

    /// Every blob staged under `folder` counts as failed, and `folder` is not
    /// flushed again for them.
    #[cfg(unix)]
    fn fail_under(&mut self, folder: &Path) {
        let under: Vec<PathBuf> = self
            .written
            .iter()
            .filter(|path| path.starts_with(folder))
            .cloned()
            .collect();
        for path in under {
            self.written.remove(&path);
            self.failed.insert(path);
        }
        self.holders.retain(|holder| !holder.starts_with(folder));
    }

    /// The folders a sync flushes, each once: the folders that hold a new
    /// blob, then the folder above each (`data/` above a shard folder),
    /// except above a shard folder whose name is known to be on the disk.
    #[cfg_attr(not(any(unix, test)), allow(dead_code))]
    fn folders(&self) -> Vec<&Path> {
        let known = self.shards.lock();
        let mut folders: Vec<&Path> = self.holders.iter().map(PathBuf::as_path).collect();
        for holder in &self.holders {
            if known.paths.contains(holder) {
                continue;
            }
            if let Some(above) = holder.parent() {
                if !folders.contains(&above) {
                    folders.push(above);
                }
            }
        }
        folders
    }
}

fn ids_of<'a>(blobs: impl IntoIterator<Item = &'a PathBuf>) -> Vec<String> {
    blobs
        .into_iter()
        .filter_map(|path| blob_file_id(path))
        .map(str::to_string)
        .collect()
}

/// Flush one folder that names staged blobs.
#[cfg(unix)]
fn flush_folder(folder: &Path) -> Result<()> {
    #[cfg(test)]
    crate::paths::check_name_flush(folder)?;
    crate::paths::sync_dir(folder)
}

fn is_gone(error: &UprivError) -> bool {
    matches!(error, UprivError::Io(error) if error.kind() == std::io::ErrorKind::NotFound)
}

/// A path that went away holds nothing to flush.
fn flush_present(flushed: Result<()>) -> Result<()> {
    match flushed {
        Err(error) if is_gone(&error) => Ok(()),
        other => other,
    }
}

/// Encrypt `plaintext` into `store/data/` and record it in `index` (caller seals the index).
///
/// The file's previous blob stays on disk and is returned
/// ([`RetiredFileChunks`]): the seal that names the new one lists it as
/// released, so a crash before that seal still decrypts the old generation.
pub fn write_logical_file(
    store_dir: impl AsRef<Path>,
    keys: &Keyring,
    index: &mut VaultIndex,
    logical_path: &str,
    plaintext: &[u8],
) -> Result<(Option<RetiredFileChunks>, ChunkBlobMutation)> {
    validate_logical_path(logical_path)?;
    let store_dir = store_dir.as_ref();
    if let Some(node) = index.find(logical_path) {
        if node.as_file().is_none() {
            return Err(UprivError::VaultStoreInvalid {
                path: PathBuf::from(logical_path),
                detail: "logical path is a directory".into(),
            });
        }
    }
    let previous = index
        .find(logical_path)
        .and_then(|node| Some((RetiredFileChunks::of(node)?, node.created_at)));
    let created_at = previous.as_ref().map(|(_, created_at)| *created_at);

    let file_id = Uuid::new_v4().to_string();
    let file_size = plaintext.len() as u64;
    let count = chunk_count(file_size, CHUNK_SIZE);
    let mut chunks = ChunkList::with_capacity(count as usize);
    let mutation = if count == 0 {
        ChunkBlobMutation::default()
    } else {
        let mut blob = OpenBlob::create(store_dir, &file_id, keys)?;
        let written = (|| {
            for (chunk_index, slice) in plaintext.chunks(CHUNK_SIZE as usize).enumerate() {
                let (version, key, offset) =
                    append_chunk(&mut blob, keys, &file_id, chunk_index as u32, slice)?;
                chunks.push(version, key, offset);
            }
            Ok(())
        })();
        let mutation = blob.mutation();
        if let Err(error) = written {
            mutation.discard_created();
            return Err(error);
        }
        mutation
    };

    if let Some((retired, _)) = &previous {
        index.writes.forget_stream(&retired.file_id);
    }
    let mut node = VaultNode::file(logical_path, file_id.clone(), file_size, chunks);
    if let Some(created_at) = created_at {
        node.created_at = created_at;
    }
    let hasher = index.writes.track_digests.then(|| {
        let mut hasher = Sha256::new();
        hasher.update(plaintext);
        node.bind_digest(sha256_hex(hasher.clone()));
        hasher
    });
    index.put(node);
    if let Some(hasher) = hasher {
        // A later write at the end keeps extending this digest.
        index.put_digest_stream(&file_id, logical_path, hasher, file_size);
    }
    Ok((previous.map(|(retired, _)| retired), mutation))
}

/// What a read does with a chunk whose data is missing or damaged, or that
/// the disk does not read.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Unreadable {
    /// Fail with [`UprivError::VaultFileUnreadable`].
    Fail,
    /// Note the problem and carry on, so the file keeps its size and every
    /// readable part stays where it was.
    Keep,
    /// As [`Self::Keep`], for a copy that takes the blob's place: what the
    /// disk does not read fails, since a later read may still bring it back
    /// and the copy would lose it.
    Replace,
}

impl Unreadable {
    fn keeps(self, problem: FileProblem) -> bool {
        match self {
            Self::Fail => false,
            Self::Keep => true,
            Self::Replace => problem != FileProblem::DiskError,
        }
    }
}

/// The chunks of one file, read in order. Where [`Unreadable`] keeps the
/// problem, a blob that cannot be opened leaves every chunk unread, and each
/// chunk that fails is unread on its own: [`Self::chunk`] hands on zeros of its
/// length, [`Self::try_chunk`] hands on nothing.
struct ChunkReader<'a> {
    keys: &'a Keyring,
    logical_path: &'a str,
    file_id: &'a str,
    size: u64,
    chunks: ChunkList,
    /// `None` once the blob could not be opened, or its chunk lists do not
    /// match the size (a mode that keeps it).
    blob: Option<BlobRead>,
    mode: Unreadable,
    /// The first problem met and kept.
    problem: Option<FileProblem>,
}

impl<'a> ChunkReader<'a> {
    /// The chunks of `node` from its blob in `data/`. `None` for a file with
    /// no chunks.
    fn open(
        store_dir: &Path,
        keys: &'a Keyring,
        node: &'a VaultNode,
        mode: Unreadable,
    ) -> Result<Option<Self>> {
        let file_id = node.as_file().map_or("", |(file_id, _, _)| file_id);
        let path = blob_path(store_dir, file_id);
        Self::open_at(path, keys, node, mode)
    }

    /// [`Self::open`] from the blob at `path`, which an unclaimed blob's file
    /// names in `unclaimed/`.
    fn open_at(
        path: Result<PathBuf>,
        keys: &'a Keyring,
        node: &'a VaultNode,
        mode: Unreadable,
    ) -> Result<Option<Self>> {
        let directory = || UprivError::VaultStoreInvalid {
            path: PathBuf::from(&node.path),
            detail: "logical path is a directory".into(),
        };
        let (file_id, size, _) = node.as_file().ok_or_else(directory)?;
        let chunks = node.chunks().ok_or_else(directory)?;
        parse_file_id(file_id)?;
        let path = path?;
        if chunk_count(size, CHUNK_SIZE) == 0 {
            return Ok(None);
        }
        let mut reader = Self {
            keys,
            logical_path: &node.path,
            file_id,
            size,
            chunks,
            blob: None,
            mode,
            problem: None,
        };
        // The sealed index is the authority on length. A list that disagrees
        // with the recorded size fails before any blob is opened.
        let opened = require_chunk_lists(&node.path, reader.count(), &reader.chunks)
            .and_then(|()| open_blob_read(path, &node.path));
        match opened {
            Ok(blob) => reader.blob = Some(blob),
            Err(error) => reader.absorb(error)?,
        }
        Ok(Some(reader))
    }

    fn count(&self) -> u32 {
        chunk_count(self.size, CHUNK_SIZE)
    }

    /// Note a problem the mode keeps; fail with anything else.
    fn absorb(&mut self, error: UprivError) -> Result<()> {
        match error {
            UprivError::VaultFileUnreadable { problem, .. } if self.mode.keeps(problem) => {
                self.problem.get_or_insert(problem);
                Ok(())
            }
            other => Err(other),
        }
    }

    fn plain_len(&self, index: u32) -> u32 {
        chunk_plain_len(self.size, index, CHUNK_SIZE)
    }

    fn sealed(&self, index: u32) -> SealedChunk<'a> {
        let at = index as usize;
        SealedChunk {
            logical_path: self.logical_path,
            file_id: self.file_id,
            index,
            plain_len: self.plain_len(index),
            version: self.chunks.versions[at],
            key: self.chunks.keys[at],
            offset: self.chunks.offsets[at],
        }
    }

    /// Plaintext of chunk `index`, or `None` when it cannot be read and the
    /// mode keeps that problem.
    fn try_chunk(&mut self, index: u32) -> Result<Option<Zeroizing<Vec<u8>>>> {
        let chunk = self.sealed(index);
        let Some(blob) = self.blob.as_mut() else {
            return Ok(None);
        };
        match decrypt_one_chunk(blob, self.keys, chunk) {
            Ok(plain) => Ok(Some(plain)),
            Err(error) => self.absorb(error).map(|()| None),
        }
    }

    /// The sealed bytes of chunk `index` as its blob holds them, with zeros
    /// where the blob holds none: what a copy carries for a chunk it cannot
    /// read ([`carry_unreadable`]).
    fn raw_chunk(&mut self, index: u32) -> Result<Vec<u8>> {
        let chunk = self.sealed(index);
        let mut bytes = vec![0u8; cipher_len(chunk.plain_len)];
        let Some(blob) = self.blob.as_mut() else {
            return Ok(bytes);
        };
        blob.file.seek(SeekFrom::Start(chunk.offset))?;
        let mut filled = 0;
        while filled < bytes.len() {
            match blob.file.read(&mut bytes[filled..]) {
                Ok(0) => break,
                Ok(read) => filled += read,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(bytes)
    }

    /// Plaintext of chunk `index`, or zeros of its length when it cannot be
    /// read and the mode keeps that problem.
    fn chunk(&mut self, index: u32) -> Result<Zeroizing<Vec<u8>>> {
        let plain_len = self.plain_len(index);
        Ok(self
            .try_chunk(index)?
            .unwrap_or_else(|| Zeroizing::new(vec![0u8; plain_len as usize])))
    }
}

/// Decrypt the file `node` one chunk at a time, in order, and hand each chunk
/// to `sink`, for work that keeps every file, such as an export. A chunk
/// reaches `sink` only after its tag and AAD check out, and its buffer is
/// wiped when `sink` drops it. A chunk whose data is missing or damaged
/// reaches `sink` as zeros of its length, so the file keeps its size and every
/// readable part stays where it was. Returns what kept the file from being
/// read in full. Any other failure ends the read.
pub(crate) fn read_file_chunks_keeping(
    store_dir: &Path,
    keys: &Keyring,
    node: &VaultNode,
    sink: impl FnMut(Zeroizing<Vec<u8>>) -> Result<()>,
) -> Result<Option<FileProblem>> {
    read_chunks(store_dir, keys, node, Unreadable::Keep, sink)
}

/// Whether every piece of the file `node` that `before`, the entry of the same
/// blob in an older tree, does not hold still opens. With no `before`, every
/// piece counts.
pub(crate) fn new_pieces_read(
    store_dir: &Path,
    keys: &Keyring,
    node: &VaultNode,
    before: Option<&VaultNode>,
) -> Result<bool> {
    let held = before.and_then(VaultNode::chunks).unwrap_or_default();
    let Some(mut reader) = ChunkReader::open(store_dir, keys, node, Unreadable::Keep)? else {
        return Ok(true);
    };
    for index in 0..reader.count() {
        let at = index as usize;
        let is_new = held.offsets.get(at) != reader.chunks.offsets.get(at)
            || held.versions.get(at) != reader.chunks.versions.get(at);
        if is_new && reader.try_chunk(index)?.is_none() {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Each chunk of `node` in order, as its length in the index says, so the
/// chunks add up to the file size.
fn read_chunks(
    store_dir: &Path,
    keys: &Keyring,
    node: &VaultNode,
    mode: Unreadable,
    mut sink: impl FnMut(Zeroizing<Vec<u8>>) -> Result<()>,
) -> Result<Option<FileProblem>> {
    let Some(mut reader) = ChunkReader::open(store_dir, keys, node, mode)? else {
        return Ok(None);
    };
    for index in 0..reader.count() {
        sink(reader.chunk(index)?)?;
    }
    Ok(reader.problem)
}

/// Decrypt one logical file into RAM. Tag / AAD failure returns no plaintext:
/// missing or damaged data fails with [`UprivError::VaultFileUnreadable`].
pub fn read_logical_file(
    store_dir: impl AsRef<Path>,
    keys: &Keyring,
    index: &VaultIndex,
    logical_path: &str,
) -> Result<Vec<u8>> {
    let node = index
        .find(logical_path)
        .ok_or_else(|| UprivError::VaultPathNotFound(logical_path.into()))?;
    let size = node.as_file().map_or(0, |(_, size, _)| size);
    let mut out = Vec::with_capacity(usize::try_from(size).unwrap_or(0));
    let sink = |chunk: Zeroizing<Vec<u8>>| {
        out.extend_from_slice(&chunk);
        Ok(())
    };
    read_chunks(store_dir.as_ref(), keys, node, Unreadable::Fail, sink)?;
    Ok(out)
}

struct BlobRead {
    file: crate::host_fs::File,
    path: PathBuf,
}

fn open_blob_read(path: PathBuf, logical_path: &str) -> Result<BlobRead> {
    let file = crate::paths::open_nofollow(&path, crate::paths::NofollowMode::Read)
        .map_err(|error| blob_open_error(logical_path, error))?;
    Ok(BlobRead { file, path })
}

struct SealedChunk<'a> {
    /// The file this chunk belongs to, named by a read that cannot finish.
    logical_path: &'a str,
    file_id: &'a str,
    index: u32,
    plain_len: u32,
    version: ChunkVersion,
    /// The key it is sealed with.
    key: KeyId,
    offset: u64,
}

/// Read and open one chunk with the key its index entry names. A blob that
/// ends before the chunk means its data is missing; a tag that fails, or a
/// chunk with no key or on a key the keyring does not hold, means it is
/// damaged; and a disk that cannot give its bytes back is a disk error. Each
/// names the file in [`UprivError::VaultFileUnreadable`].
fn decrypt_one_chunk(
    blob: &mut BlobRead,
    keys: &Keyring,
    chunk: SealedChunk<'_>,
) -> Result<Zeroizing<Vec<u8>>> {
    let Some(content_key) = keys.content(chunk.key) else {
        return Err(unreadable(chunk.logical_path, FileProblem::Damaged));
    };
    let cipher_len = cipher_len(chunk.plain_len);
    blob.file
        .seek(SeekFrom::Start(chunk.offset))
        .map_err(|error| UprivError::VaultStoreInvalid {
            path: blob.path.clone(),
            detail: format!("chunk seek: {error}"),
        })?;
    let mut bytes = vec![0u8; cipher_len];
    blob.file.read_exact(&mut bytes).map_err(|error| {
        if error.kind() == std::io::ErrorKind::UnexpectedEof {
            unreadable(chunk.logical_path, FileProblem::Missing)
        } else if io_is_disk_read(&error) {
            unreadable(chunk.logical_path, FileProblem::DiskError)
        } else {
            UprivError::VaultStoreInvalid {
                path: blob.path.clone(),
                detail: format!("chunk read: {error}"),
            }
        }
    })?;
    let aad = chunk_aad(
        keys.identity(),
        chunk.file_id,
        chunk.index,
        chunk.plain_len,
        chunk.version,
    )?;
    let plain = match decrypt_xchacha(content_key, &bytes, &aad) {
        Ok(plain) => plain,
        Err(UprivError::WrongPassword) => {
            return Err(unreadable(chunk.logical_path, FileProblem::Damaged));
        }
        Err(error) => return Err(error),
    };
    if plain.len() != chunk.plain_len as usize {
        return Err(unreadable(chunk.logical_path, FileProblem::Damaged));
    }
    Ok(plain)
}

fn decrypt_from_open(
    blob: &mut OpenBlob,
    keys: &Keyring,
    chunk: SealedChunk<'_>,
) -> Result<Zeroizing<Vec<u8>>> {
    let mut read = BlobRead {
        file: blob.file.try_clone()?,
        path: blob.path.clone(),
    };
    decrypt_one_chunk(&mut read, keys, chunk)
}

/// Seal one chunk with the write key under a fresh random nonce, whose
/// version the AAD binds ([`ChunkVersion::of_nonce`]).
fn seal_chunk(
    keys: &Keyring,
    file_id: &str,
    chunk_index: u32,
    plaintext: &[u8],
) -> Result<(ChunkVersion, Vec<u8>)> {
    let nonce = random_bytes::<XCHACHA_NONCE_LEN>();
    let version = ChunkVersion::of_nonce(&nonce);
    let aad = chunk_aad(
        keys.identity(),
        file_id,
        chunk_index,
        plaintext.len() as u32,
        version,
    )?;
    let bytes = encrypt_xchacha_with_nonce(keys.write_content(), &nonce, plaintext, &aad)?;
    Ok((version, bytes))
}

/// Ciphertext for one chunk, sealed before it is appended to the blob.
pub(crate) struct SealedPiece {
    pub version: ChunkVersion,
    /// The key it is sealed with: the keyring's write key.
    pub key: KeyId,
    pub plaintext_len: u32,
    pub bytes: Vec<u8>,
}

pub(crate) fn seal_import_chunk(
    keys: &Keyring,
    file_id: &str,
    chunk_index: u32,
    plaintext: &[u8],
) -> Result<SealedPiece> {
    let (version, bytes) = seal_chunk(keys, file_id, chunk_index, plaintext)?;
    Ok(SealedPiece {
        version,
        key: keys.write_id(),
        plaintext_len: plaintext.len() as u32,
        bytes,
    })
}

#[cfg(target_os = "linux")]
mod import_dirs;

/// A new blob that receives chunks already sealed on another thread.
pub(crate) struct ImportBlob {
    #[cfg(target_os = "linux")]
    dirs: Option<import_dirs::ImportDirs>,
    inner: OpenBlob,
}

impl ImportBlob {
    /// Make the blob of `file_id` in `store_dir`, its key copy first. On
    /// native Linux it is made through the session's `data/`, held since the
    /// unlock (`shards`), and its shard folder, held until the file is named.
    pub(crate) fn create(
        store_dir: &Path,
        file_id: &str,
        keys: &Keyring,
        shards: &KnownShards,
    ) -> Result<Self> {
        #[cfg(not(target_os = "linux"))]
        let _ = shards;
        #[cfg(target_os = "linux")]
        if !crate::host_fs::is_bridge_path(store_dir) {
            let path = blob_path(store_dir, file_id)?;
            let dirs = import_dirs::ImportDirs::open(&path, shards)?;
            let mut inner = OpenBlob::create_in(dirs.anchored(&path), file_id, keys)?;
            inner.path = path;
            return Ok(Self {
                inner,
                dirs: Some(dirs),
            });
        }
        Ok(Self {
            #[cfg(target_os = "linux")]
            dirs: None,
            inner: OpenBlob::create(store_dir, file_id, keys)?,
        })
    }

    pub(crate) fn append(&mut self, bytes: &[u8]) -> Result<u64> {
        self.inner.append_bytes(bytes)
    }

    /// Check ownership separately from length. A short write can leave an
    /// incomplete blob that is still ours to discard.
    fn check(&self, check_len: bool) -> Result<()> {
        #[cfg(not(target_os = "linux"))]
        let _ = check_len;
        #[cfg(target_os = "linux")]
        if let Some(dirs) = &self.dirs {
            use std::os::unix::fs::MetadataExt;
            dirs.verify()?;
            let held = self.inner.file.metadata()?;
            let named = std::fs::symlink_metadata(&self.inner.path)?;
            if held.dev() != named.dev()
                || held.ino() != named.ino()
                || held.nlink() != 1
                || (check_len && held.len() != self.inner.position)
            {
                return Err(std::io::Error::other("import blob changed").into());
            }
        }
        Ok(())
    }

    /// The blob is still the one this import made, at its path, with every
    /// byte it wrote: only then is the file named.
    pub(crate) fn verify(&self) -> Result<()> {
        self.check(true)
    }

    /// Take out the blob an import made and did not name (`mutation` still
    /// lists it as made), while it is still this import's: one that another
    /// took the place of stays.
    pub(crate) fn discard(&self, mutation: &ChunkBlobMutation) {
        if mutation.created.is_empty() || self.check(false).is_err() {
            return;
        }
        #[cfg(target_os = "linux")]
        if let Some(dirs) = &self.dirs {
            if std::fs::remove_file(dirs.anchored(&self.inner.path)).is_err() {
                crate::logging::log_event(
                    crate::logging::LogLevel::Warn,
                    "import_cleanup_failed",
                    &[],
                );
            }
            return;
        }
        mutation.discard_created();
    }

    /// Append the blob's first record, for `node` and the seal numbered
    /// `save`, padded when `hide_sizes`, on the handle that wrote the blob, so
    /// one flush of it covers both. Answers where the blob's filler starts
    /// ([`VaultNode::filler_at`]).
    pub(crate) fn record(
        &mut self,
        keys: &Keyring,
        node: &VaultNode,
        save: u64,
        hide_sizes: bool,
    ) -> Result<Option<u64>> {
        self.verify()?;
        let blob = &mut self.inner;
        let filler = super::record::record_made_blob(
            &blob.path,
            &mut blob.file,
            keys,
            node,
            save,
            hide_sizes,
        )?;
        blob.position = blob.file.stream_position()?;
        Ok(filler)
    }

    /// The handle that wrote the blob, whose flush tells of every write to it
    /// that failed.
    pub(crate) fn file(&self) -> &crate::host_fs::File {
        &self.inner.file
    }

    /// The bytes written to the blob.
    pub(crate) fn written(&self) -> u64 {
        self.inner.position
    }

    /// Put the folders that name `blobs`, each already flushed, on the disk:
    /// each shard folder once, many at once, then `data/` when `shards` does
    /// not know one of them, which it knows from then on. An index names a
    /// blob only after this.
    pub(crate) fn flush_folders(blobs: &[&Self], shards: &KnownShards) -> Result<()> {
        #[cfg(target_os = "linux")]
        if let Some(dirs) = blobs.iter().map(|blob| blob.dirs.as_ref()).collect() {
            return import_dirs::ImportDirs::sync(dirs, shards);
        }
        #[cfg(unix)]
        {
            let mut staged = StagedBlobs::knowing(shards);
            for blob in blobs {
                staged.add_holder_of(&blob.inner.path);
            }
            let folders = staged.folders();
            let (holders, above) = folders.split_at(staged.holders.len());
            crate::vault::new_files::flush_each(holders.iter(), |folder| flush_folder(folder))?;
            above.iter().try_for_each(|folder| flush_folder(folder))?;
            shards.learn(&staged.holders);
        }
        #[cfg(not(unix))]
        let _ = (blobs, shards);
        Ok(())
    }

    pub(crate) fn mutation(&self) -> ChunkBlobMutation {
        self.inner.mutation()
    }
}

/// Record a file whose chunks are already in its blob. `content_sha256` is the
/// digest of the plaintext the sealer read, when it hashed it, and
/// `filler_at` where the filler starts that the import wrote before the
/// blob's first record.
pub(crate) fn record_imported_file(
    index: &mut VaultIndex,
    logical_path: &str,
    file_id: String,
    file_size: u64,
    chunks: ChunkList,
    content_sha256: Option<String>,
    filler_at: Option<u64>,
) -> Result<Option<RetiredFileChunks>> {
    validate_logical_path(logical_path)?;
    // A folder deleted while an import ran must not leave its files without it.
    super::tree::require_parent_dir(index, logical_path)?;
    let previous = match index.find(logical_path) {
        None => None,
        Some(node) => {
            let Some(retired) = RetiredFileChunks::of(node) else {
                return Err(UprivError::VaultStoreInvalid {
                    path: PathBuf::from(logical_path),
                    detail: "logical path is a directory".into(),
                });
            };
            Some((retired, node.created_at))
        }
    };
    let created_at = previous.as_ref().map(|(_, created_at)| *created_at);
    if let Some((retired, _)) = &previous {
        index.writes.forget_stream(&retired.file_id);
    }
    let mut node = imported_node(logical_path, file_id, file_size, chunks, content_sha256);
    node.filler_at = filler_at;
    if let Some(created_at) = created_at {
        node.created_at = created_at;
    }
    index.put(node);
    Ok(previous.map(|(retired, _)| retired))
}

/// The entry of a file whose chunks an import sealed into its blob, as
/// [`record_imported_file`] names it: made now, with the plaintext digest when
/// the sealer took one. A file it replaces keeps its creation time.
pub(crate) fn imported_node(
    logical_path: &str,
    file_id: String,
    file_size: u64,
    chunks: ChunkList,
    content_sha256: Option<String>,
) -> VaultNode {
    let mut node = VaultNode::file(logical_path, file_id, file_size, chunks);
    if let Some(sha256) = content_sha256 {
        node.bind_digest(sha256);
    }
    node
}

/// Seal one chunk with the write key and append it: its version, key, and
/// offset.
fn append_chunk(
    blob: &mut OpenBlob,
    keys: &Keyring,
    file_id: &str,
    chunk_index: u32,
    plaintext: &[u8],
) -> Result<(ChunkVersion, KeyId, u64)> {
    let (version, bytes) = seal_chunk(keys, file_id, chunk_index, plaintext)?;
    let offset = blob.append_bytes(&bytes)?;
    Ok((version, keys.write_id(), offset))
}

/// Seal one chunk with the write key and place it in the free slot at `at`
/// ([`SlotCursor`]): its version, key, and offset.
fn place_chunk(
    blob: &mut OpenBlob,
    keys: &Keyring,
    file_id: &str,
    chunk_index: u32,
    plaintext: &[u8],
    at: u64,
) -> Result<(ChunkVersion, KeyId, u64)> {
    let (version, bytes) = seal_chunk(keys, file_id, chunk_index, plaintext)?;
    let slot = cipher_len(CHUNK_SIZE) as u64;
    let offset = blob.place_at(&bytes, at, slot)?;
    Ok((version, keys.write_id(), offset))
}

/// Where a blob's filler starts ([`VaultNode::filler_at`]) once a piece is
/// placed at `offset`: past that piece's slot when the slot reaches into it,
/// so the filler never holds a piece. A piece placed past the newest record
/// takes it past that record, and the blob has no filler to keep.
fn filler_after(filler_at: Option<u64>, offset: u64) -> Option<u64> {
    let slot = cipher_len(CHUNK_SIZE) as u64;
    filler_at.map(|at| at.max(offset.saturating_add(slot)))
}

/// Decrypt `[offset, offset+len)` of a logical file. `len == 0` is an empty
/// read. Missing or damaged data fails with [`UprivError::VaultFileUnreadable`].
pub fn read_logical_range(
    store_dir: impl AsRef<Path>,
    keys: &Keyring,
    index: &VaultIndex,
    logical_path: &str,
    offset: u64,
    len: u64,
) -> Result<Vec<u8>> {
    let read = LogicalRange {
        logical_path,
        offset,
        len,
    };
    read_range(store_dir.as_ref(), keys, index, read, Unreadable::Fail).map(|(bytes, _)| bytes)
}

/// [`read_logical_range`] for the plaintext folder, which keeps every file:
/// missing or damaged parts read as zeros. Returns what kept the range from
/// being read in full.
pub(crate) fn read_logical_range_keeping(
    store_dir: &Path,
    keys: &Keyring,
    index: &VaultIndex,
    logical_path: &str,
    offset: u64,
    len: u64,
) -> Result<(Vec<u8>, Option<FileProblem>)> {
    let read = LogicalRange {
        logical_path,
        offset,
        len,
    };
    read_range(store_dir, keys, index, read, Unreadable::Keep)
}

#[derive(Clone, Copy)]
struct LogicalRange<'a> {
    logical_path: &'a str,
    offset: u64,
    len: u64,
}

fn read_range(
    store_dir: &Path,
    keys: &Keyring,
    index: &VaultIndex,
    read: LogicalRange<'_>,
    mode: Unreadable,
) -> Result<(Vec<u8>, Option<FileProblem>)> {
    let LogicalRange {
        logical_path,
        offset,
        len,
    } = read;
    validate_logical_path(logical_path)?;
    let node = index
        .find(logical_path)
        .ok_or_else(|| UprivError::VaultPathNotFound(logical_path.into()))?;
    let size =
        node.as_file()
            .map(|(_, size, _)| size)
            .ok_or_else(|| UprivError::VaultStoreInvalid {
                path: PathBuf::from(logical_path),
                detail: "logical path is a directory".into(),
            })?;
    if len == 0 || offset >= size {
        return Ok((Vec::new(), None));
    }
    let Some(mut reader) = ChunkReader::open(store_dir, keys, node, mode)? else {
        return Ok((Vec::new(), None));
    };
    let end = size.min(offset.saturating_add(len));
    let chunk_size = u64::from(CHUNK_SIZE);
    let first = (offset / chunk_size) as u32;
    let last = ((end - 1) / chunk_size) as u32;
    let mut out = Vec::with_capacity((end - offset) as usize);
    for chunk_index in first..=last {
        let plain = reader.chunk(chunk_index)?;
        let chunk_start = u64::from(chunk_index) * chunk_size;
        let from = offset.saturating_sub(chunk_start).min(plain.len() as u64) as usize;
        let to = (end.saturating_sub(chunk_start) as usize).min(plain.len());
        if from < to {
            out.extend_from_slice(&plain[from..to]);
        }
    }
    Ok((out, reader.problem))
}

/// Overwrite `[offset, offset+data.len)` keeping unchanged chunks (O(touched chunks)).
/// A hole past EOF is filled with zeros (POSIX `pwrite` shape).
pub fn write_logical_range(
    store_dir: impl AsRef<Path>,
    keys: &Keyring,
    index: &mut VaultIndex,
    logical_path: &str,
    offset: u64,
    data: &[u8],
) -> Result<ChunkBlobMutation> {
    validate_logical_path(logical_path)?;
    if index.find(logical_path).is_none() {
        if offset != 0 {
            return Err(UprivError::VaultPathNotFound(logical_path.into()));
        }
        let (_retired, mutation) = write_logical_file(store_dir, keys, index, logical_path, data)?;
        return Ok(mutation);
    }
    let store_dir = store_dir.as_ref();
    let chunk_size = CHUNK_SIZE;
    let (file_id, old_size, old_chunks, created_at, mut filler_at) = {
        let node = index.find(logical_path).expect("checked");
        let (Some((file_id, size, _)), Some(chunks)) = (node.as_file(), node.chunks()) else {
            return Err(UprivError::VaultStoreInvalid {
                path: PathBuf::from(logical_path),
                detail: "logical path is a directory".into(),
            });
        };
        (
            file_id.to_string(),
            size,
            chunks,
            node.created_at,
            node.filler_at,
        )
    };
    let write_end = offset.saturating_add(data.len() as u64);
    let new_size = old_size.max(write_end);
    if offset > old_size {
        require_room_for_zeros(store_dir, chunk_size, old_size, write_end)?;
    }
    let old_count = chunk_count(old_size, chunk_size);
    require_chunk_lists(logical_path, old_count, &old_chunks)?;
    // The chunks the blob holds: the file's own, then each new one once it is
    // written. A write past the end fills every chunk up to it, in order.
    let mut chunks = old_chunks;
    let mut plain_lens: Vec<u32> = (0..old_count)
        .map(|index| chunk_plain_len(old_size, index, chunk_size))
        .collect();
    let slot = cipher_len(chunk_size) as u64;
    let mut mutation = ChunkBlobMutation::default();

    let union_start = if offset > old_size { old_size } else { offset };
    let union_end = write_end;
    let written = (|| {
        if union_end > union_start {
            let mut blob = open_blob(
                store_dir,
                &file_id,
                old_count == 0,
                logical_path,
                &mut index.writes,
                keys,
            )?;
            if blob.created {
                // A new blob has no filler until its record writes one.
                filler_at = None;
            }
            let first = (union_start / u64::from(chunk_size)) as u32;
            let last = ((union_end - 1) / u64::from(chunk_size)) as u32;
            let mut abandoned: Vec<(u64, u64)> = Vec::new();
            // The slots the new chunks of a blob that was there before go
            // to, found once the rewrites of this write are placed.
            let mut appends: Option<SlotCursor> = None;
            let appended = (|| -> Result<()> {
                for chunk_index in first..=last {
                    let at = chunk_index as usize;
                    let existing = chunk_index < old_count;
                    let this_len = chunk_plain_len(new_size, chunk_index, chunk_size) as usize;
                    let chunk_start = u64::from(chunk_index) * u64::from(chunk_size);
                    let patch_from = offset.max(chunk_start);
                    let patch_to = write_end.min(chunk_start + this_len as u64);
                    let full_overwrite =
                        patch_from == chunk_start && patch_to == chunk_start + this_len as u64;
                    let mut buf = Zeroizing::new(vec![0u8; this_len]);
                    if existing && !full_overwrite {
                        let old = decrypt_from_open(
                            &mut blob,
                            keys,
                            SealedChunk {
                                logical_path,
                                file_id: &file_id,
                                index: chunk_index,
                                plain_len: plain_lens[at],
                                version: chunks.versions[at],
                                key: chunks.keys[at],
                                offset: chunks.offsets[at],
                            },
                        )?;
                        let n = old.len().min(buf.len());
                        buf[..n].copy_from_slice(&old[..n]);
                    }
                    if patch_from < patch_to {
                        let src = (patch_from - offset) as usize;
                        let dst = (patch_from - chunk_start) as usize;
                        let n = (patch_to - patch_from) as usize;
                        buf[dst..dst + n].copy_from_slice(&data[src..src + n]);
                    }
                    if existing {
                        // Placed beside the bytes the sealed index still names.
                        abandoned.push((chunks.offsets[at], slot));
                        let mut occupied = occupied_spans(&chunks.offsets, &plain_lens, slot);
                        occupied.extend(abandoned.iter().copied());
                        protect_unsealed(index, &file_id, &mut occupied);
                        blob.protect_record(&mut occupied);
                        let free = SlotCursor::new(occupied, slot).take();
                        let (version, key, chunk_offset) =
                            place_chunk(&mut blob, keys, &file_id, chunk_index, &buf, free)?;
                        filler_at = filler_after(filler_at, chunk_offset);
                        chunks.versions[at] = version;
                        chunks.keys[at] = key;
                        chunks.offsets[at] = chunk_offset;
                        plain_lens[at] = this_len as u32;
                    } else if blob.created {
                        // A blob this write made: its chunks follow one
                        // another from the key copy on.
                        debug_assert_eq!(chunks.len(), at, "new chunks are written in order");
                        let (version, key, chunk_offset) =
                            append_chunk(&mut blob, keys, &file_id, chunk_index, &buf)?;
                        chunks.push(version, key, chunk_offset);
                        plain_lens.push(this_len as u32);
                    } else {
                        debug_assert_eq!(chunks.len(), at, "new chunks are written in order");
                        let cursor = appends.get_or_insert_with(|| {
                            let mut occupied = occupied_spans(&chunks.offsets, &plain_lens, slot);
                            occupied.extend(abandoned.iter().copied());
                            protect_unsealed(index, &file_id, &mut occupied);
                            blob.protect_record(&mut occupied);
                            SlotCursor::new(occupied, slot)
                        });
                        let free = cursor.take();
                        let (version, key, chunk_offset) =
                            place_chunk(&mut blob, keys, &file_id, chunk_index, &buf, free)?;
                        filler_at = filler_after(filler_at, chunk_offset);
                        chunks.push(version, key, chunk_offset);
                        plain_lens.push(this_len as u32);
                    }
                }
                Ok(())
            })();
            mutation = blob.mutation();
            appended?;
            if !abandoned.is_empty() {
                index.note_rewritten(&file_id);
            }
            for (offset, len) in abandoned {
                index.dead_until_seal.push(DeadBlobSpan {
                    file_id: file_id.clone(),
                    offset,
                    len,
                });
            }
        }
        Ok(())
    })();
    if let Err(error) = written {
        mutation.discard_created();
        return Err(error);
    }

    // A write at or past the end extends the running digest with the bytes in
    // hand; close binds it to the file. Any other change drops it, and the
    // file counts by its storage.
    let changed = !(data.is_empty() && offset <= old_size);
    let digest = if changed && offset >= old_size && index.writes.track_digests {
        let hasher = if old_size == 0 {
            Some(Sha256::new())
        } else {
            index.writes.take_stream(&file_id, old_size)
        };
        hasher.map(|mut hasher| {
            hash_zeros(&mut hasher, offset - old_size);
            hasher.update(data);
            hasher
        })
    } else {
        None
    };
    if changed && digest.is_none() {
        index.writes.forget_stream(&file_id);
    }
    let stream_id = file_id.clone();
    if let Some(node) = index.find_mut(logical_path) {
        node.modified_at = crate::time::unix_millis();
        node.created_at = created_at;
        node.kind = crate::store::index::VaultNodeKind::File {
            file_id,
            size: new_size,
            chunk_versions: chunks.versions,
            chunk_keys: chunks.keys,
            chunk_offsets: chunks.offsets,
        };
        node.filler_at = filler_at;
        if changed {
            node.content_digest = None;
        }
    }
    if let Some(hasher) = digest {
        index.put_digest_stream(&stream_id, logical_path, hasher, new_size);
    }
    Ok(mutation)
}

/// Most open files holding an in-RAM partial-chunk buffer and cached blob
/// descriptor at once (at most 8 × 256 KiB = 2 MiB of buffered plaintext).
const MAX_PENDING_WRITE_FILES: usize = 8;

/// Coalesces sequential sub-chunk writes (such as 64 KiB OS file-manager
/// copies) into full [`CHUNK_SIZE`] (256 KiB) chunks in RAM and keeps each
/// active `.blob` descriptor open across consecutive chunks.
///
/// Every buffered plaintext slice lives inside [`Zeroizing`] and is wiped as
/// soon as its chunk is sealed, discarded, or dropped.
#[derive(Default)]
pub(crate) struct PendingChunkWrites {
    /// Active files, most recently touched at the back.
    files: Vec<PendingFileWrite>,
}

struct PendingFileWrite {
    file_id: Zeroizing<String>,
    logical_path: Zeroizing<String>,
    /// Index of the chunk currently being filled in `buf`.
    chunk_index: u32,
    /// Contiguous plaintext bytes starting at `chunk_index * CHUNK_SIZE`.
    /// Always strictly shorter than `CHUNK_SIZE`.
    buf: Zeroizing<Vec<u8>>,
    modified_at: u64,
    /// Cached open `.blob` descriptor for sequential chunk writes.
    blob: Option<OpenBlob>,
    /// True while `blob` is a newly created blob with strictly sequential
    /// appends (no pre-existing spans or recovery records).
    pure_append: bool,
    /// True once `blob`'s mutation has been reported to `StagedBlobs`.
    blob_staged: bool,
}

impl PendingFileWrite {
    fn buffered_end(&self) -> Option<u64> {
        if self.buf.is_empty() {
            return None;
        }
        Some(u64::from(self.chunk_index) * u64::from(CHUNK_SIZE) + self.buf.len() as u64)
    }
}

impl PendingChunkWrites {
    pub(crate) fn is_empty(&self) -> bool {
        self.files.is_empty()
    }

    pub(crate) fn has_file(&self, file_id: &str) -> bool {
        self.files
            .iter()
            .any(|entry| entry.file_id.as_str() == file_id)
    }

    /// Logical size and modification time of `node`, accounting for any
    /// buffered tail bytes not yet flushed to its `.blob`.
    #[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
    pub(crate) fn file_size_and_mtime(&self, node: &VaultNode) -> (u64, u64) {
        let Some((file_id, size, _)) = node.as_file() else {
            return (0, node.modified_at);
        };
        if let Some(entry) = self.files.iter().find(|e| e.file_id.as_str() == file_id) {
            let effective_size = entry.buffered_end().map_or(size, |end| size.max(end));
            return (effective_size, node.modified_at.max(entry.modified_at));
        }
        (size, node.modified_at)
    }

    /// Drop and zeroize buffered writes and close any cached blob handle for
    /// `file_id` without writing to disk.
    pub(crate) fn discard_file(&mut self, file_id: &str) {
        if let Some(pos) = self
            .files
            .iter()
            .position(|entry| entry.file_id.as_str() == file_id)
        {
            let _ = self.files.remove(pos);
        }
    }

    /// Buffer and/or commit a sequential range write to an existing file.
    ///
    /// Returns `Ok(false)` when the write is not sequential and chunk-aligned
    /// (the caller then flushes any pending entry for this file and falls back
    /// to [`write_logical_range`]).
    ///
    /// Returns `Ok(true)` when handled. Any `ChunkBlobMutation` produced before
    /// an error (for example on `ENOSPC` mid-write) is pushed into
    /// `out_mutations` so the session never loses track of written blobs. If an
    /// LRU-evicted entry's blob became unreadable outside Upriv, it is reported
    /// via `on_unreadable` and dropped so the new write still proceeds.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn write_sequential(
        &mut self,
        store_dir: &Path,
        keys: &Keyring,
        index: &mut VaultIndex,
        logical_path: &str,
        offset: u64,
        data: &[u8],
        out_mutations: &mut Vec<ChunkBlobMutation>,
        mut on_unreadable: impl FnMut(&mut VaultIndex, &str, FileProblem),
    ) -> Result<bool> {
        if data.is_empty() {
            return Ok(false);
        }
        let (file_id, committed_size) = {
            let Some(node) = index.find(logical_path) else {
                return Ok(false);
            };
            let Some((file_id, size, _)) = node.as_file() else {
                return Ok(false);
            };
            (file_id.to_string(), size)
        };
        let chunk_u64 = u64::from(CHUNK_SIZE);
        let existing_pos = self
            .files
            .iter()
            .position(|entry| entry.file_id.as_str() == file_id);

        let entry_pos = match existing_pos {
            Some(pos) => {
                let expected = u64::from(self.files[pos].chunk_index) * chunk_u64
                    + self.files[pos].buf.len() as u64;
                if offset == expected {
                    pos
                } else if self.files[pos].buf.is_empty()
                    && offset.is_multiple_of(chunk_u64)
                    && offset <= committed_size
                {
                    self.files[pos].chunk_index = (offset / chunk_u64) as u32;
                    pos
                } else {
                    return Ok(false);
                }
            }
            None => {
                // Only start coalescing for page-aligned writes (4 KiB, 64 KiB,
                // 128 KiB, ...), which is how OS file managers stream large
                // files. Small unaligned writes go straight to the blob.
                if !offset.is_multiple_of(chunk_u64)
                    || offset > committed_size
                    || data.len() < 4096
                    || !data.len().is_multiple_of(4096)
                {
                    return Ok(false);
                }
                while self.files.len() >= MAX_PENDING_WRITE_FILES {
                    match flush_pending_entry(&mut self.files[0], store_dir, keys, index) {
                        Ok(Some(mutation)) => {
                            out_mutations.push(mutation);
                            self.files.remove(0);
                        }
                        Ok(None) => {
                            self.files.remove(0);
                        }
                        Err(UprivError::VaultFileUnreadable { path, problem }) => {
                            on_unreadable(index, &path, problem);
                            self.files.remove(0);
                        }
                        Err(error) => return Err(error),
                    }
                }
                self.files.push(PendingFileWrite {
                    file_id: Zeroizing::new(file_id),
                    logical_path: Zeroizing::new(logical_path.to_string()),
                    chunk_index: (offset / chunk_u64) as u32,
                    buf: Zeroizing::new(Vec::new()),
                    modified_at: crate::time::unix_millis(),
                    blob: None,
                    pure_append: false,
                    blob_staged: false,
                });
                self.files.len() - 1
            }
        };

        // Keep most recently written file at the back for LRU eviction.
        let last = self.files.len() - 1;
        if entry_pos != last {
            let entry = self.files.remove(entry_pos);
            self.files.push(entry);
        }
        let entry = self.files.last_mut().expect("non-empty");
        if entry.logical_path.as_str() != logical_path {
            entry.logical_path.zeroize();
            entry.logical_path.push_str(logical_path);
        }
        entry.modified_at = crate::time::unix_millis();

        let chunk_len = CHUNK_SIZE as usize;
        let mut remaining = data;
        while !remaining.is_empty() {
            if entry.buf.is_empty() && remaining.len() >= chunk_len {
                let (chunk_bytes, rest) = remaining.split_at(chunk_len);
                if let Some(mutation) =
                    commit_full_or_eof_chunk(entry, store_dir, keys, index, chunk_bytes)?
                {
                    out_mutations.push(mutation);
                }
                entry.chunk_index = entry.chunk_index.saturating_add(1);
                remaining = rest;
                continue;
            }
            let prev_len = entry.buf.len();
            let space = chunk_len - prev_len;
            let take = remaining.len().min(space);
            if entry.buf.capacity() < chunk_len && prev_len + take >= 4096 {
                let need = chunk_len - prev_len;
                entry.buf.reserve(need);
            }
            entry.buf.extend_from_slice(&remaining[..take]);
            remaining = &remaining[take..];
            if entry.buf.len() == chunk_len {
                if let Err(error) = commit_buffered_chunk(entry, store_dir, keys, index) {
                    entry.buf[prev_len..].zeroize();
                    entry.buf.truncate(prev_len);
                    return Err(error);
                }
                if let Some(mutation) = take_entry_mutation_if_ready(entry) {
                    out_mutations.push(mutation);
                }
                entry.chunk_index = entry.chunk_index.saturating_add(1);
            }
        }
        Ok(true)
    }

    /// Flush buffered bytes and close the cached blob handle for `file_id`.
    pub(crate) fn flush_file(
        &mut self,
        file_id: &str,
        store_dir: &Path,
        keys: &Keyring,
        index: &mut VaultIndex,
    ) -> Result<Option<ChunkBlobMutation>> {
        let Some(pos) = self
            .files
            .iter()
            .position(|entry| entry.file_id.as_str() == file_id)
        else {
            return Ok(None);
        };
        let mutation = flush_pending_entry(&mut self.files[pos], store_dir, keys, index)?;
        self.files.remove(pos);
        Ok(mutation)
    }

    /// Flush all buffered files and close all cached blob handles.
    ///
    /// If a buffered file's blob became unreadable on disk (for example removed
    /// outside Upriv before the seal), it is reported via `on_unreadable` and
    /// skipped so the rest of the vault still seals cleanly.
    pub(crate) fn flush_all(
        &mut self,
        store_dir: &Path,
        keys: &Keyring,
        index: &mut VaultIndex,
        out_mutations: &mut Vec<ChunkBlobMutation>,
        mut on_unreadable: impl FnMut(&mut VaultIndex, &str, FileProblem),
    ) -> Result<()> {
        while !self.files.is_empty() {
            match flush_pending_entry(&mut self.files[0], store_dir, keys, index) {
                Ok(Some(mutation)) => {
                    out_mutations.push(mutation);
                    self.files.remove(0);
                }
                Ok(None) => {
                    self.files.remove(0);
                }
                Err(UprivError::VaultFileUnreadable { path, problem }) => {
                    on_unreadable(index, &path, problem);
                    self.files.remove(0);
                }
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }
}

fn resolve_entry_path(index: &VaultIndex, entry: &PendingFileWrite) -> Option<String> {
    if let Some(node) = index.find(entry.logical_path.as_str()) {
        if node
            .as_file()
            .is_some_and(|(id, _, _)| id == entry.file_id.as_str())
        {
            return Some(entry.logical_path.to_string());
        }
    }
    index
        .nodes()
        .iter()
        .find(|node| {
            node.as_file()
                .is_some_and(|(id, _, _)| id == entry.file_id.as_str())
        })
        .map(|node| node.path.clone())
}

fn take_entry_mutation_if_ready(entry: &mut PendingFileWrite) -> Option<ChunkBlobMutation> {
    if entry.blob_staged {
        return None;
    }
    let blob = entry.blob.as_ref()?;
    entry.blob_staged = true;
    Some(blob.mutation())
}

fn commit_buffered_chunk(
    entry: &mut PendingFileWrite,
    store_dir: &Path,
    keys: &Keyring,
    index: &mut VaultIndex,
) -> Result<()> {
    let mut bytes = Zeroizing::new(std::mem::take(&mut *entry.buf));
    let outcome = commit_chunk_inner(entry, store_dir, keys, index, &bytes);
    if outcome.is_ok() {
        bytes.as_mut_slice().zeroize();
        bytes.clear();
    }
    *entry.buf = std::mem::take(&mut *bytes);
    outcome
}

fn commit_full_or_eof_chunk(
    entry: &mut PendingFileWrite,
    store_dir: &Path,
    keys: &Keyring,
    index: &mut VaultIndex,
    chunk_bytes: &[u8],
) -> Result<Option<ChunkBlobMutation>> {
    commit_chunk_inner(entry, store_dir, keys, index, chunk_bytes)?;
    Ok(take_entry_mutation_if_ready(entry))
}

fn commit_chunk_inner(
    entry: &mut PendingFileWrite,
    store_dir: &Path,
    keys: &Keyring,
    index: &mut VaultIndex,
    chunk_bytes: &[u8],
) -> Result<()> {
    let Some(logical_path) = resolve_entry_path(index, entry) else {
        return Err(UprivError::VaultPathNotFound(
            entry.logical_path.to_string(),
        ));
    };
    let chunk_size = CHUNK_SIZE;
    let chunk_index = entry.chunk_index;
    let chunk_start = u64::from(chunk_index) * u64::from(chunk_size);
    let chunk_end = chunk_start.saturating_add(chunk_bytes.len() as u64);

    let (old_size, mut chunks, created_at, mut filler_at) = {
        let node = index.find(&logical_path).expect("checked");
        let (Some((_, size, _)), Some(chunks)) = (node.as_file(), node.chunks()) else {
            return Err(UprivError::VaultStoreInvalid {
                path: PathBuf::from(&logical_path),
                detail: "logical path is a directory".into(),
            });
        };
        (size, chunks, node.created_at, node.filler_at)
    };
    let old_count = chunk_count(old_size, chunk_size);
    require_chunk_lists(&logical_path, old_count, &chunks)?;
    let new_size = old_size.max(chunk_end);

    let opened_here = entry.blob.is_none();
    if opened_here {
        let blob = open_blob(
            store_dir,
            entry.file_id.as_str(),
            old_count == 0,
            &logical_path,
            &mut index.writes,
            keys,
        )?;
        entry.pure_append = blob.created;
        if blob.created {
            filler_at = None;
        }
        entry.blob = Some(blob);
    }

    let file_id = entry.file_id.as_str();
    let existing = chunk_index < old_count;
    let write_res = (|| -> Result<Option<(u64, u64)>> {
        let blob = entry.blob.as_mut().expect("opened");
        if entry.pure_append && !existing {
            debug_assert_eq!(chunks.len(), chunk_index as usize);
            let (version, key, chunk_offset) =
                append_chunk(blob, keys, file_id, chunk_index, chunk_bytes)?;
            chunks.push(version, key, chunk_offset);
            Ok(None)
        } else {
            entry.pure_append = false;
            let slot = cipher_len(chunk_size) as u64;
            let plain_lens: Vec<u32> = (0..old_count)
                .map(|idx| chunk_plain_len(old_size, idx, chunk_size))
                .collect();
            let mut occupied = occupied_spans(&chunks.offsets, &plain_lens, slot);
            let abandoned = if existing {
                let old_off = chunks.offsets[chunk_index as usize];
                occupied.push((old_off, slot));
                Some((old_off, slot))
            } else {
                None
            };
            protect_unsealed(index, file_id, &mut occupied);
            blob.protect_record(&mut occupied);
            let free = SlotCursor::new(occupied, slot).take();
            let (version, key, chunk_offset) =
                place_chunk(blob, keys, file_id, chunk_index, chunk_bytes, free)?;
            filler_at = filler_after(filler_at, chunk_offset);
            if existing {
                let at = chunk_index as usize;
                chunks.versions[at] = version;
                chunks.keys[at] = key;
                chunks.offsets[at] = chunk_offset;
            } else {
                debug_assert_eq!(chunks.len(), chunk_index as usize);
                chunks.push(version, key, chunk_offset);
            }
            Ok(abandoned)
        }
    })();

    let abandoned = match write_res {
        Ok(abandoned) => abandoned,
        Err(error) => {
            if let Some(blob) = entry.blob.take() {
                if opened_here && !entry.blob_staged && entry.pure_append {
                    blob.mutation().discard_created();
                }
            }
            return Err(error);
        }
    };

    if let Some((old_off, len)) = abandoned {
        index.note_rewritten(file_id);
        index.dead_until_seal.push(DeadBlobSpan {
            file_id: file_id.to_string(),
            offset: old_off,
            len,
        });
    }

    let digest = if chunk_start == old_size && index.writes.track_digests {
        let hasher = if old_size == 0 {
            Some(Sha256::new())
        } else {
            index.writes.take_stream(file_id, old_size)
        };
        hasher.map(|mut hasher| {
            hasher.update(chunk_bytes);
            hasher
        })
    } else {
        None
    };
    if digest.is_none() {
        index.writes.forget_stream(file_id);
    }

    let file_id_owned = file_id.to_string();
    if let Some(node) = index.find_mut(&logical_path) {
        node.modified_at = entry.modified_at;
        node.created_at = created_at;
        node.kind = crate::store::index::VaultNodeKind::File {
            file_id: file_id_owned.clone(),
            size: new_size,
            chunk_versions: chunks.versions,
            chunk_keys: chunks.keys,
            chunk_offsets: chunks.offsets,
        };
        node.filler_at = filler_at;
        node.content_digest = None;
    }
    if let Some(hasher) = digest {
        index.put_digest_stream(&file_id_owned, &logical_path, hasher, new_size);
    }
    Ok(())
}

fn flush_pending_entry(
    entry: &mut PendingFileWrite,
    store_dir: &Path,
    keys: &Keyring,
    index: &mut VaultIndex,
) -> Result<Option<ChunkBlobMutation>> {
    if entry.buf.is_empty() {
        let mutation = take_entry_mutation_if_ready(entry);
        entry.blob = None;
        return Ok(mutation);
    }
    let Some(logical_path) = resolve_entry_path(index, entry) else {
        entry.buf.as_mut_slice().zeroize();
        entry.buf.clear();
        entry.blob = None;
        return Ok(None);
    };
    let chunk_start = u64::from(entry.chunk_index) * u64::from(CHUNK_SIZE);
    let chunk_end = chunk_start.saturating_add(entry.buf.len() as u64);
    let old_size = index
        .find(&logical_path)
        .and_then(|node| node.as_file())
        .map_or(0, |(_, size, _)| size);
    let old_count = chunk_count(old_size, CHUNK_SIZE);
    let partial_overwrite_of_existing = entry.chunk_index < old_count
        && chunk_end
            < chunk_start + u64::from(chunk_plain_len(old_size, entry.chunk_index, CHUNK_SIZE));
    if partial_overwrite_of_existing {
        // Close the cached handle first so `write_logical_range` opens cleanly
        // on Windows too and merges the partial prefix with the existing tail.
        entry.blob = None;
        let mutation = write_logical_range(
            store_dir,
            keys,
            index,
            &logical_path,
            chunk_start,
            &entry.buf,
        )?;
        entry.buf.as_mut_slice().zeroize();
        entry.buf.clear();
        return Ok(Some(mutation));
    }
    commit_buffered_chunk(entry, store_dir, keys, index)?;
    let mutation = take_entry_mutation_if_ready(entry);
    entry.blob = None;
    Ok(mutation)
}

/// Refuse to fill a file with zeros from `old_size` to `new_size` when the
/// drive that holds `store_dir` has no room for them. Every zero is written as
/// ciphertext, so one small request (`truncate -s 1T`, a write far past the
/// end) would otherwise fill the drive before it fails. Counts the chunk that
/// holds the old end, which is written again, through the new end. A drive
/// that does not say how much room it has (a storage-access folder) is not
/// refused; the writes fail there when it fills.
fn require_room_for_zeros(
    store_dir: &Path,
    chunk_size: u32,
    old_size: u64,
    new_size: u64,
) -> Result<()> {
    let chunk = u64::from(chunk_size.max(1));
    let chunks = new_size.div_ceil(chunk).saturating_sub(old_size / chunk);
    let needed = chunks.saturating_mul(cipher_len(chunk_size) as u64);
    match crate::host_fs::free_bytes(store_dir) {
        Some(available) if available < needed => Err(std::io::Error::new(
            std::io::ErrorKind::StorageFull,
            "no room on the drive for the zeros",
        )
        .into()),
        _ => Ok(()),
    }
}

/// Shrink or grow the file at `logical_path`; a missing path is
/// [`UprivError::VaultPathNotFound`], so a resize never makes a file. Growth
/// is zero-filled. Only the file's own node changes, so a failure puts that
/// node back as it was.
pub fn truncate_logical_file(
    store_dir: impl AsRef<Path>,
    keys: &Keyring,
    index: &mut VaultIndex,
    logical_path: &str,
    new_size: u64,
) -> Result<ChunkBlobMutation> {
    let store_dir = store_dir.as_ref();
    validate_logical_path(logical_path)?;
    let Some(before) = index.find(logical_path).cloned() else {
        return Err(UprivError::VaultPathNotFound(logical_path.into()));
    };
    let old_size = before.as_file().map_or(0, |(_, size, _)| size);
    if new_size == old_size {
        return Ok(ChunkBlobMutation::default());
    }
    if new_size > old_size {
        // A write at the new end fills the gap with zero chunks, one at a
        // time, and changes the node only once all of them are written.
        return write_logical_range(store_dir, keys, index, logical_path, new_size, &[]);
    }
    let mut mutation = write_logical_range(store_dir, keys, index, logical_path, new_size, b"")?;
    // Range write does not shrink; trim the node and extra chunks explicitly.
    let chunk_size = CHUNK_SIZE;
    let slot = cipher_len(chunk_size) as u64;
    let (file_id, chunks, created_at, mut filler_at) = {
        let node = index.find(logical_path).expect("exists");
        let (file_id, _, _) = node.as_file().expect("file");
        (
            file_id.to_string(),
            node.chunks().expect("file"),
            node.created_at,
            node.filler_at,
        )
    };
    let new_count = chunk_count(new_size, chunk_size);
    let mut chunks = chunks;
    let trimmed = (|| {
        if new_size > 0 && new_count > 0 {
            let last = new_count - 1;
            let last_len = chunk_plain_len(new_size, last, chunk_size);
            let old_last_len = chunk_plain_len(old_size, last, chunk_size);
            if last_len < old_last_len {
                let at = last as usize;
                let previous_offset = chunks.offsets[at];
                let mut blob = open_blob(
                    store_dir,
                    &file_id,
                    false,
                    logical_path,
                    &mut index.writes,
                    keys,
                )?;
                let appended = (|| -> Result<()> {
                    let mut buf = decrypt_from_open(
                        &mut blob,
                        keys,
                        SealedChunk {
                            logical_path,
                            file_id: &file_id,
                            index: last,
                            plain_len: old_last_len,
                            version: chunks.versions[at],
                            key: chunks.keys[at],
                            offset: previous_offset,
                        },
                    )?;
                    buf.truncate(last_len as usize);
                    let plain_lens: Vec<u32> = (0..chunks.len() as u32)
                        .map(|index| {
                            if index == last {
                                old_last_len
                            } else {
                                chunk_plain_len(old_size, index, chunk_size)
                            }
                        })
                        .collect();
                    let mut occupied = occupied_spans(&chunks.offsets, &plain_lens, slot);
                    protect_unsealed(index, &file_id, &mut occupied);
                    blob.protect_record(&mut occupied);
                    let free = SlotCursor::new(occupied, slot).take();
                    let (version, key, chunk_offset) =
                        place_chunk(&mut blob, keys, &file_id, last, &buf, free)?;
                    filler_at = filler_after(filler_at, chunk_offset);
                    chunks.versions[at] = version;
                    chunks.keys[at] = key;
                    chunks.offsets[at] = chunk_offset;
                    Ok(())
                })();
                mutation.merge(blob.mutation());
                appended?;
                index.dead_until_seal.push(DeadBlobSpan {
                    file_id: file_id.clone(),
                    offset: previous_offset,
                    len: slot,
                });
            }
        } else if new_count == 0 {
            let layout = chunk_layout(&before);
            if let (Ok(path), Some(layout)) = (blob_path(store_dir, &file_id), layout) {
                if let Ok(meta) = crate::host_fs::symlink_metadata(&path) {
                    if meta.host_is_file() || meta.file_type().is_symlink() {
                        mutation.superseded.push((path, layout));
                    }
                }
            }
        }
        Ok(())
    })();
    if let Err(error) = trimmed {
        mutation.discard_created();
        index.put(before);
        return Err(error);
    }
    // The sealed index may still name the dropped chunks: no write before the
    // next seal lands on them.
    for &offset in &chunks.offsets[new_count as usize..] {
        index.dead_until_seal.push(DeadBlobSpan {
            file_id: file_id.clone(),
            offset,
            len: slot,
        });
    }
    chunks.versions.truncate(new_count as usize);
    chunks.keys.truncate(new_count as usize);
    chunks.offsets.truncate(new_count as usize);
    // The dropped chunks stay in the blob until a pack. Empty, it is superseded.
    if new_count > 0 {
        index.note_rewritten(&file_id);
        if let Ok(path) = blob_path(store_dir, &file_id) {
            mutation.trimmed.push(path);
        }
    }
    // Emptied, the file has a known digest and appends start a new one.
    let empty = (new_size == 0 && index.writes.track_digests).then(Sha256::new);
    if empty.is_none() {
        index.writes.forget_stream(&file_id);
    }
    let stream_id = file_id.clone();
    if let Some(node) = index.find_mut(logical_path) {
        node.modified_at = crate::time::unix_millis();
        node.created_at = created_at;
        node.kind = crate::store::index::VaultNodeKind::File {
            file_id,
            size: new_size,
            chunk_versions: chunks.versions,
            chunk_keys: chunks.keys,
            chunk_offsets: chunks.offsets,
        };
        node.content_digest = None;
        node.filler_at = filler_at;
        if new_size == 0 {
            // No data left to be missing or damaged, and no blob of its own.
            node.problem = None;
            node.filler_at = None;
        }
        if let Some(hasher) = &empty {
            node.bind_digest(sha256_hex(hasher.clone()));
        }
    }
    if let Some(hasher) = empty {
        index.put_digest_stream(&stream_id, logical_path, hasher, 0);
    }
    Ok(mutation)
}

/// Pack a blob during a session only after dead ciphertext reaches this size.
const SESSION_PACK_DEAD_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum BlobPackMode {
    /// After a sealed write: pack when dead ciphertext is at least 8 MiB.
    SessionWaste,
    /// On close: pack large waste, and any waste in a small file.
    Close,
    /// A blob whose flush failed: copy every file in it, waste or not, so the
    /// seal names bytes a flush of their own covers ([`StagedBlobs`]). A
    /// chunk the copy cannot read keeps its key.
    Rewrite,
    /// A password change: copy each file it is given onto the write key. A
    /// chunk the copy cannot read takes no key ([`KeyId::NONE`]): the key it
    /// was written with leaves the vault when the change finishes.
    Convert,
}

impl BlobPackMode {
    /// Copies every file it is given, marked or not, and carries a chunk it
    /// cannot read byte for byte ([`carry_unreadable`]).
    fn copies_all(self) -> bool {
        matches!(self, Self::Rewrite | Self::Convert)
    }
}

fn should_pack(mode: BlobPackMode, dead: u64, live: u64) -> bool {
    match mode {
        BlobPackMode::Rewrite | BlobPackMode::Convert => true,
        _ if dead == 0 => false,
        BlobPackMode::SessionWaste => dead >= SESSION_PACK_DEAD_BYTES,
        BlobPackMode::Close => dead >= SESSION_PACK_DEAD_BYTES || live <= SESSION_PACK_DEAD_BYTES,
    }
}

struct BlobMeasure {
    dead: u64,
    live: u64,
}

/// The live part of `node`'s blob, its key copy and its chunks, and the rest
/// of its bytes. Its newest recovery record is neither: every blob carries
/// one, so it never counts as waste, and the older records do. Nor is the
/// filler before that record ([`NewestRecord::filler`]), which rounds the
/// blob's size and is where its next pieces go: counted as waste, it would
/// have a large padded file packed after every write.
fn measure_blob(
    store_dir: &Path,
    node: &VaultNode,
    writes: &SessionWrites,
) -> Result<Option<BlobMeasure>> {
    let Some((file_id, size, _)) = node.as_file() else {
        return Ok(None);
    };
    if size == 0 {
        return Ok(None);
    }
    let chunks = node.chunks().ok_or_else(|| UprivError::VaultStoreInvalid {
        path: PathBuf::from(&node.path),
        detail: "logical path is a directory".into(),
    })?;
    let count = chunk_count(size, CHUNK_SIZE);
    require_chunk_lists(&node.path, count, &chunks)?;
    let path = blob_path(store_dir, file_id)?;
    let mut file = crate::paths::open_nofollow(&path, crate::paths::NofollowMode::Read)
        .map_err(|error| blob_open_error(&node.path, error))?;
    let len = file.metadata()?.len();
    let kept = match newest_record(&mut file, len) {
        Some(newest) => {
            let filler = newest.filler(node.filler_at);
            newest.len + filler.map_or(0, |(start, end)| end - start)
        }
        None => writes
            .records
            .get(file_id)
            .map_or(0, |(_, record_len)| *record_len),
    };
    let mut live = KEY_COPY_LEN;
    for index in 0..count {
        live = live.saturating_add(cipher_len(chunk_plain_len(size, index, CHUNK_SIZE)) as u64);
    }
    Ok(Some(BlobMeasure {
        dead: len.saturating_sub(live).saturating_sub(kept),
        live,
    }))
}

pub(crate) fn blobs_need_pack(
    store_dir: &Path,
    index: &VaultIndex,
    mode: BlobPackMode,
    only: Option<&[String]>,
) -> bool {
    if matches!(only, Some(ids) if ids.is_empty()) {
        return false;
    }
    let only = only_set(only);
    index.nodes().iter().any(|node| {
        let Some((file_id, _, _)) = node.as_file() else {
            return false;
        };
        if node.problem.is_some() || !wanted(&only, file_id) {
            return false;
        }
        // A blob that cannot be measured cannot be packed either.
        matches!(
            measure_blob(store_dir, node, &index.writes),
            Ok(Some(measure)) if should_pack(mode, measure.dead, measure.live)
        )
    })
}

/// What [`pack_blob_waste`] did.
pub(crate) struct PackedWaste {
    /// The new blobs and the ones they replace.
    pub mutation: ChunkBlobMutation,
    /// A file whose data turned out missing or damaged was marked and left as
    /// it is, so the tree changed.
    pub marked: bool,
}

struct PackedBlob {
    logical_path: String,
    new_file_id: String,
    new_chunks: ChunkList,
    new_path: PathBuf,
    old_path: PathBuf,
    /// Where the file's pieces lie in the old blob.
    old_layout: BlobLayout,
    /// What kept the copy from reading every chunk
    /// ([`BlobPackMode::copies_all`]).
    problem: Option<FileProblem>,
}

/// Re-encrypt live chunks into a new blob and point the in-memory index at it.
///
/// Chunk AAD binds `file_id`, so a raw copy under a new id would not decrypt.
/// The caller syncs `created`, seals the index, then deletes `superseded`.
/// A crash before that seal leaves the previous index and the previous blob.
///
/// Packing for waste leaves a file already marked with a problem as it is, and
/// one whose data turns out missing or damaged here is marked and left too;
/// the other blobs are still packed. [`BlobPackMode::Rewrite`] and
/// [`BlobPackMode::Convert`] copy every file they are given, marked or not: a
/// chunk they cannot read is carried byte for byte and stays unreadable, and
/// the file is marked. A file whose blob does not open at all is marked and
/// left as it is. A disk error reading one ends them, naming the file.
pub(crate) fn pack_blob_waste(
    store_dir: &Path,
    keys: &Keyring,
    index: &mut VaultIndex,
    mode: BlobPackMode,
    only: Option<&[String]>,
) -> Result<PackedWaste> {
    debug_assert!(
        mode != BlobPackMode::Convert,
        "a convert names its new blobs"
    );
    let new_id = |_: &str| Uuid::new_v4().to_string();
    pack_blobs(store_dir, keys, index, mode, only, &new_id, &|_| Ok(()))
}

/// Copy each file of `plan`, `(file id, new file id)`, onto the write key of
/// `keys` into a blob under its new id ([`BlobPackMode::Convert`]): a
/// password change names a batch's new blobs before it makes them, so a crash
/// leaves them released ([`VaultIndex::released`]). `on_chunk` is told the
/// plaintext length of each chunk before it is copied, and its error ends the
/// copy with nothing left of it.
pub(crate) fn convert_files(
    store_dir: &Path,
    keys: &Keyring,
    index: &mut VaultIndex,
    plan: &[(String, String)],
    on_chunk: &dyn Fn(u64) -> Result<()>,
) -> Result<PackedWaste> {
    let only: Vec<String> = plan.iter().map(|(file_id, _)| file_id.clone()).collect();
    let new_id = |file_id: &str| {
        plan.iter()
            .find(|(old, _)| old == file_id)
            .map_or_else(|| Uuid::new_v4().to_string(), |(_, new)| new.clone())
    };
    pack_blobs(
        store_dir,
        keys,
        index,
        BlobPackMode::Convert,
        Some(&only),
        &new_id,
        on_chunk,
    )
}

/// [`pack_blob_waste`], each new blob taking the id `new_id` gives the file
/// id it replaces, and `on_chunk` told of each chunk before it is copied.
fn pack_blobs(
    store_dir: &Path,
    keys: &Keyring,
    index: &mut VaultIndex,
    mode: BlobPackMode,
    only: Option<&[String]>,
    new_id: &dyn Fn(&str) -> String,
    on_chunk: &dyn Fn(u64) -> Result<()>,
) -> Result<PackedWaste> {
    if matches!(only, Some(ids) if ids.is_empty()) {
        return Ok(PackedWaste {
            mutation: ChunkBlobMutation::default(),
            marked: false,
        });
    }
    let only = only_set(only);
    let mut planned: Vec<PackedBlob> = Vec::new();
    let mut found: Vec<(String, FileProblem)> = Vec::new();
    let packed = (|| -> Result<()> {
        for node in index.nodes() {
            let Some((file_id, _, _)) = node.as_file() else {
                continue;
            };
            // One file per blob (the tree rules), so a blob is the file's own.
            if !wanted(&only, file_id) || (node.problem.is_some() && !mode.copies_all()) {
                continue;
            }
            let repacked =
                measure_blob(store_dir, node, &index.writes).and_then(|measure| match measure {
                    Some(measure) if should_pack(mode, measure.dead, measure.live) => {
                        let target = new_id(file_id);
                        let to = blob_path(store_dir, &target)?;
                        let from = blob_path(store_dir, file_id)?;
                        let to = (target.as_str(), to);
                        repack_live_blob(from, to, keys, node, mode, on_chunk).map(Some)
                    }
                    _ => Ok(None),
                });
            match repacked {
                Ok(Some(item)) => {
                    if let Some(problem) = item.problem {
                        found.push((item.logical_path.clone(), problem));
                    }
                    planned.push(item);
                }
                Ok(None) => {}
                // A copy of every file cannot leave this one behind.
                Err(UprivError::VaultFileUnreadable { path, problem })
                    if !(mode.copies_all() && problem == FileProblem::DiskError) =>
                {
                    found.push((path, problem));
                }
                Err(error) => return Err(error),
            }
        }
        Ok(())
    })();
    let mut marked = false;
    for (path, problem) in found {
        marked |= index.mark_problem(&path, Some(problem));
    }
    if let Err(error) = packed {
        for item in &planned {
            let _ = crate::host_fs::remove_file(&item.new_path);
        }
        return Err(error);
    }
    let mut mutation = ChunkBlobMutation::default();
    for item in planned {
        let mut moved = None;
        if let Some(node) = index.find_mut(&item.logical_path) {
            // Same bytes in a new blob: the digest carries over.
            let carried = node.current_digest().map(str::to_owned);
            if let (Some((file_id, _, _)), Some(chunks)) = (node.as_file(), node.chunks()) {
                mutation.pack_rollback.push(PackNodeRollback {
                    logical_path: item.logical_path.clone(),
                    file_id: file_id.to_string(),
                    chunks,
                    content_digest: node.content_digest.clone(),
                    filler_at: node.filler_at,
                });
                moved = Some((file_id.to_string(), item.new_file_id.clone()));
            }
            node.set_storage(item.new_file_id, item.new_chunks);
            if let Some(sha256) = carried {
                node.bind_digest(sha256);
            }
        }
        if let Some((from, to)) = moved {
            index.writes.moved_blob(&from, &to);
        }
        mutation.created.push(item.new_path);
        mutation.superseded.push((item.old_path, item.old_layout));
    }
    Ok(PackedWaste { mutation, marked })
}

fn only_set(only: Option<&[String]>) -> Option<std::collections::HashSet<&str>> {
    only.map(|ids| ids.iter().map(String::as_str).collect())
}

fn wanted(only: &Option<std::collections::HashSet<&str>>, file_id: &str) -> bool {
    only.as_ref().is_none_or(|ids| ids.contains(file_id))
}

/// Copy the live chunks of `node`, from its blob at `from`, into a new blob
/// `to` (its id, its path), each chunk sealed with the write key. Packing for
/// waste fails on a chunk it cannot read. [`BlobPackMode::Rewrite`] and
/// [`BlobPackMode::Convert`] copy the file anyway: such a chunk is carried
/// byte for byte ([`carry_unreadable`]), so the copy keeps every readable part
/// where it was and the problem stays visible. One the disk does not read
/// fails the copy, which takes the blob's place.
fn repack_live_blob(
    from: PathBuf,
    to: (&str, PathBuf),
    keys: &Keyring,
    node: &VaultNode,
    mode: BlobPackMode,
    on_chunk: &dyn Fn(u64) -> Result<()>,
) -> Result<PackedBlob> {
    let old_layout = chunk_layout(node).ok_or_else(|| UprivError::VaultStoreInvalid {
        path: PathBuf::from(&node.path),
        detail: "a folder has no blob to pack".into(),
    })?;
    let size = old_layout.size;
    let count = chunk_count(size, CHUNK_SIZE);
    let reading = if mode.copies_all() {
        Unreadable::Replace
    } else {
        Unreadable::Fail
    };
    let Some(mut src) = ChunkReader::open_at(Ok(from.clone()), keys, node, reading)? else {
        return Err(UprivError::VaultStoreInvalid {
            path: PathBuf::from(&node.path),
            detail: "an empty file has no blob to pack".into(),
        });
    };
    if src.blob.is_none() {
        // Nothing of it opens, so nothing can be copied: the file is marked as
        // it is, and a blob of carried chunks would read as present.
        let problem = src.problem.unwrap_or(FileProblem::Missing);
        return Err(unreadable(&node.path, problem));
    }
    let (new_file_id, new_path) = (to.0.to_string(), to.1);
    let mut dst = OpenBlob::create_at(new_path.clone(), &new_file_id, keys)?;
    let mut new_chunks = ChunkList::with_capacity(count as usize);
    let rewritten = (|| -> Result<()> {
        for index in 0..count {
            on_chunk(u64::from(chunk_plain_len(size, index, CHUNK_SIZE)))?;
            let (version, key, offset) = match src.try_chunk(index)? {
                Some(plain) => append_chunk(&mut dst, keys, &new_file_id, index, &plain)?,
                None => {
                    let key = match mode {
                        BlobPackMode::Convert => KeyId::NONE,
                        _ => src.chunks.keys[index as usize],
                    };
                    let version = src.chunks.versions[index as usize];
                    let offset = carry_unreadable(&mut dst, &src.raw_chunk(index)?)?;
                    (version, key, offset)
                }
            };
            new_chunks.push(version, key, offset);
        }
        Ok(())
    })();
    if let Err(error) = rewritten {
        let _ = crate::host_fs::remove_file(&new_path);
        return Err(error);
    }
    Ok(PackedBlob {
        logical_path: node.path.clone(),
        new_file_id,
        new_chunks,
        new_path,
        old_path: from,
        old_layout,
        problem: src.problem,
    })
}

/// An unclaimed blob's file, copied by [`convert_unclaimed_blob`].
pub(crate) struct UnclaimedCopy {
    /// The new blob, in `unclaimed/`.
    pub path: PathBuf,
    /// The file it holds now: its new id, chunks, and key.
    pub node: VaultNode,
    /// What kept the copy from reading every chunk.
    pub problem: Option<FileProblem>,
}

/// Copy the file `node` of an unclaimed blob, from `from` in `unclaimed/` to `to` beside
/// it, onto the write key of `keys`, as a password change copies a file of
/// the tree ([`BlobPackMode::Convert`]). The file id of `node` is the old
/// blob's; `new_id` is the new one's. The caller flushes the copy before an
/// index names it.
pub(crate) fn convert_unclaimed_blob(
    from: PathBuf,
    to: PathBuf,
    new_id: &str,
    keys: &Keyring,
    node: &VaultNode,
    on_chunk: &dyn Fn(u64) -> Result<()>,
) -> Result<UnclaimedCopy> {
    let packed = repack_live_blob(
        from,
        (new_id, to),
        keys,
        node,
        BlobPackMode::Convert,
        on_chunk,
    )?;
    let mut copied = node.clone();
    copied.set_storage(packed.new_file_id, packed.new_chunks);
    Ok(UnclaimedCopy {
        path: packed.new_path,
        node: copied,
        problem: packed.problem,
    })
}

/// Append the sealed bytes of a chunk a copy could not read, byte for byte,
/// and return where they went. The chunk keeps its version and stays
/// unreadable: its AAD binds the blob it was sealed in, so it opens in no
/// other. A recovery tool can still work on its bytes, and the chunks after
/// it keep their places.
fn carry_unreadable(blob: &mut OpenBlob, sealed: &[u8]) -> Result<u64> {
    blob.append_bytes(sealed)
}

pub(crate) fn mutation_blob_ids(mutation: &ChunkBlobMutation) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for path in mutation
        .created
        .iter()
        .chain(mutation.truncate_to.iter().map(|(path, _)| path))
    {
        let Some(id) = blob_file_id(path) else {
            continue;
        };
        if !ids.iter().any(|seen| seen == id) {
            ids.push(id.to_string());
        }
    }
    ids
}

/// The file id a blob path names (`<file_id>.blob`).
pub(crate) fn blob_file_id(path: &Path) -> Option<&str> {
    let id = path.file_name()?.to_str()?.strip_suffix(BLOB_FILE_SUFFIX)?;
    Uuid::parse_str(id).is_ok().then_some(id)
}

/// True when the first chunk of `node` opens from the blob at `path`: that
/// blob holds this file as `node` records it. Only that chunk is read, and its
/// plaintext is wiped at once.
pub(super) fn first_chunk_opens(path: &Path, keys: &Keyring, node: &VaultNode) -> bool {
    let (Some((file_id, size, _)), Some(chunks)) = (node.as_file(), node.chunks()) else {
        return false;
    };
    let (Some(&version), Some(&key), Some(&offset)) = (
        chunks.versions.first(),
        chunks.keys.first(),
        chunks.offsets.first(),
    ) else {
        return false;
    };
    let Ok(file) = crate::paths::open_nofollow(path, crate::paths::NofollowMode::Read) else {
        return false;
    };
    let mut blob = BlobRead {
        file,
        path: path.to_path_buf(),
    };
    let chunk = SealedChunk {
        logical_path: &node.path,
        file_id,
        index: 0,
        plain_len: chunk_plain_len(size, 0, CHUNK_SIZE),
        version,
        key,
        offset,
    };
    decrypt_one_chunk(&mut blob, keys, chunk).is_ok()
}

#[cfg(test)]
thread_local! {
    /// Writes of a piece still to fail part way on this thread.
    static FAILED_PIECE_WRITES: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

/// Make the next `count` writes of a piece on this thread fail part way, as a
/// drive with no room left stops them.
#[cfg(all(test, unix))]
pub(crate) fn fail_piece_writes(count: u32) {
    FAILED_PIECE_WRITES.with(|left| left.set(count));
}

/// Write part of a piece where `out` stands, then fail, when a test asked for
/// it.
#[cfg(test)]
fn failed_piece_write(out: &mut impl Write) -> std::io::Result<()> {
    let left = FAILED_PIECE_WRITES.with(|left| left.replace(left.get().saturating_sub(1)));
    if left == 0 {
        return Ok(());
    }
    out.write_all(b"part of a piece")?;
    Err(std::io::Error::other("test: no space left on the drive"))
}

#[cfg(test)]
mod tests {
    use super::super::header::chunk_aad;
    use super::*;
    use crate::host_fs::HostFsQuery;
    use crate::store::{create_empty_store, flush_index, open_store, CHUNK_SIZE};
    use crate::test_support::FAST_KDF;

    const PW: &[u8] = b"chunk-round-trip-ok";

    #[test]
    fn blobs_live_in_a_two_hex_digit_bucket() {
        let tmp = std::env::temp_dir().join(format!("upriv-blob-{}", Uuid::new_v4().simple()));
        let id = "1a111111-1111-4111-8111-111111111111";
        assert_eq!(
            blob_path(&tmp, id).unwrap(),
            tmp.join(DATA_DIR_NAME)
                .join("1a")
                .join(format!("{id}{BLOB_FILE_SUFFIX}"))
        );
        assert!(blob_path(&tmp, "not-a-uuid").is_err());
    }

    const IN_AA: &str = "aa000000-0000-4000-8000-000000000001";
    const BESIDE_IN_AA: &str = "aa000000-0000-4000-8000-000000000002";
    const IN_BB: &str = "bb000000-0000-4000-8000-000000000001";

    fn new_blob(store: &Path, id: &str, keys: &Keyring) -> ChunkBlobMutation {
        let shards = KnownShards::default();
        #[cfg(target_os = "linux")]
        shards.bind_data(&store.join(DATA_DIR_NAME));
        let mut blob = ImportBlob::create(store, id, keys, &shards).unwrap();
        blob.append(b"sealed bytes").unwrap();
        blob.mutation()
    }

    #[test]
    fn a_seal_flushes_each_shard_of_a_new_blob_once_then_data() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = crate::store::open_store(&dir, PW).unwrap();
        let data = dir.join(DATA_DIR_NAME);
        let (aa, bb) = (data.join("aa"), data.join("bb"));

        let mut staged = StagedBlobs::default();
        for id in [IN_AA, BESIDE_IN_AA, IN_BB] {
            staged.add(&new_blob(&dir, id, &opened.keys));
        }
        let mut folders = staged.folders();
        folders.sort();
        assert_eq!(folders, vec![data.as_path(), aa.as_path(), bb.as_path()]);
        staged
            .sync(&mut opened.records(), RecordsDue::Made)
            .unwrap();

        // That flush of `data/` named both shard folders on the disk: a
        // later seal flushes the shard folder of its new blob, and `data/`
        // no more.
        #[cfg(unix)]
        {
            staged.clear();
            staged.add(&new_blob(
                &dir,
                "aa000000-0000-4000-8000-000000000003",
                &opened.keys,
            ));
            assert_eq!(staged.folders(), vec![aa.as_path()]);
            staged
                .sync(&mut opened.records(), RecordsDue::Made)
                .unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_known_shard_folder_flushes_no_data_folder_and_a_new_one_does() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let opened = crate::store::open_store(&dir, PW).unwrap();
        let data = dir.join(DATA_DIR_NAME);
        let (aa, bb) = (data.join("aa"), data.join("bb"));
        let shards = KnownShards::default();
        crate::paths::take_name_flushes();

        let flushed = |id: &str| {
            flush_knowing(&shards, &new_blob(&dir, id, &opened.keys)).unwrap();
            crate::paths::take_name_flushes()
        };
        assert_eq!(flushed(IN_AA), vec![aa.clone(), data.clone()]);
        assert_eq!(flushed(BESIDE_IN_AA), vec![aa.clone()]);
        assert_eq!(flushed(IN_BB), vec![bb.clone(), data.clone()]);
        // A set of its own knows nothing: a job on a closed vault.
        const ALONE: &str = "aa000000-0000-4000-8000-000000000003";
        new_blob(&dir, ALONE, &opened.keys);
        flush_made_blob(&blob_path(&dir, ALONE).unwrap()).unwrap();
        assert_eq!(crate::paths::take_name_flushes(), vec![aa, data]);
    }

    /// Flush `mutation`'s new blob with a set that shares `shards`.
    #[cfg(unix)]
    fn flush_knowing(shards: &KnownShards, mutation: &ChunkBlobMutation) -> Result<()> {
        let mut staged = StagedBlobs::knowing(shards);
        staged.add(mutation);
        staged.flush(|_| true)
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_flush_of_data_teaches_nothing_and_the_next_blob_flushes_it_again() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let opened = crate::store::open_store(&dir, PW).unwrap();
        let data = dir.join(DATA_DIR_NAME);
        let aa = data.join("aa");
        let shards = KnownShards::default();
        crate::paths::take_name_flushes();

        crate::paths::fail_next_name_flush_of(&data);
        let failed = new_blob(&dir, IN_AA, &opened.keys);
        assert!(flush_knowing(&shards, &failed).is_err());
        assert_eq!(
            crate::paths::take_name_flushes(),
            vec![aa.clone(), data.clone()]
        );

        flush_knowing(&shards, &new_blob(&dir, BESIDE_IN_AA, &opened.keys)).unwrap();
        assert_eq!(
            crate::paths::take_name_flushes(),
            vec![aa.clone(), data.clone()],
            "the shard folder is not known yet"
        );
        let third = new_blob(&dir, "aa000000-0000-4000-8000-000000000003", &opened.keys);
        flush_knowing(&shards, &third).unwrap();
        assert_eq!(crate::paths::take_name_flushes(), vec![aa]);
    }

    #[test]
    fn only_a_folder_right_under_data_is_a_shard_folder() {
        let store = Path::new("/vault/store");
        assert!(is_shard_folder(&store.join(DATA_DIR_NAME).join("aa")));
        assert!(!is_shard_folder(&store.join(DATA_DIR_NAME)));
        assert!(!is_shard_folder(Path::new("/vault/unclaimed")));
        assert!(!is_shard_folder(Path::new("/vault/erasing")));
    }

    #[test]
    fn a_grown_blob_is_flushed_without_its_folders_and_a_gone_one_is_skipped() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = crate::store::open_store(&dir, PW).unwrap();
        let grown = blob_path(&dir, IN_AA).unwrap();
        new_blob(&dir, IN_AA, &opened.keys);
        let gone = new_blob(&dir, IN_BB, &opened.keys);

        let mut staged = StagedBlobs::default();
        staged.add(&ChunkBlobMutation {
            truncate_to: vec![(grown, 0)],
            ..ChunkBlobMutation::default()
        });
        assert!(staged.folders().is_empty());
        staged.add(&gone);
        crate::host_fs::remove_file(&gone.created[0]).unwrap();
        staged.sync(&mut opened.records(), RecordsDue::All).unwrap();
    }

    fn file_chunk_meta(
        opened: &crate::store::OpenedStore,
        path: &str,
        chunk_index: usize,
    ) -> (String, ChunkVersion, u64) {
        let node = opened.index.find(path).unwrap();
        let (file_id, _, versions) = node.as_file().unwrap();
        let offset = node.chunk_offsets().unwrap()[chunk_index];
        (file_id.to_string(), versions[chunk_index], offset)
    }

    fn read_chunk_bytes(
        dir: &std::path::Path,
        file_id: &str,
        offset: u64,
        plain_len: u32,
    ) -> Vec<u8> {
        use std::io::{Read, Seek, SeekFrom};
        let path = blob_path(dir, file_id).unwrap();
        let mut file = crate::host_fs::File::open(path).unwrap();
        file.seek(SeekFrom::Start(offset)).unwrap();
        let mut buf = vec![0u8; cipher_len(plain_len)];
        file.read_exact(&mut buf).unwrap();
        buf
    }

    fn seeded_two_chunk() -> (tempfile::TempDir, std::path::PathBuf, Vec<u8>, String) {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        let mut data = vec![0u8; CHUNK_SIZE as usize + 13];
        for (i, byte) in data.iter_mut().enumerate() {
            *byte = (i % 251) as u8;
        }
        write_logical_file(&dir, &opened.keys, &mut opened.index, "wide.bin", &data).unwrap();
        flush_index(&dir, &mut opened).unwrap();
        let file_id = opened.index.find("wide.bin").unwrap().as_file().unwrap().0;
        (tmp, dir, data, file_id.to_string())
    }

    #[test]
    fn empty_file_writes_no_blob() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        write_logical_file(&dir, &opened.keys, &mut opened.index, "empty.txt", b"").unwrap();
        flush_index(&dir, &mut opened).unwrap();
        let data = dir.join(DATA_DIR_NAME);
        assert_eq!(crate::host_fs::read_dir(&data).unwrap().count(), 0);
        let got = read_logical_file(&dir, &opened.keys, &opened.index, "empty.txt").unwrap();
        assert!(got.is_empty());
    }

    #[test]
    fn two_chunks_round_trip_and_unique_nonces() {
        let (_tmp, dir, data, _file_id) = seeded_two_chunk();
        let opened = open_store(&dir, PW).unwrap();
        let got = read_logical_file(&dir, &opened.keys, &opened.index, "wide.bin").unwrap();
        assert_eq!(got, data);
        let (file_id, _, off0) = file_chunk_meta(&opened, "wide.bin", 0);
        let (_, _, off1) = file_chunk_meta(&opened, "wide.bin", 1);
        let blobs: Vec<_> = crate::host_fs::read_dir(dir.join(DATA_DIR_NAME))
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(
            blobs.len(),
            1,
            "every chunk of one document shares one file"
        );
        let a = read_chunk_bytes(&dir, &file_id, off0, CHUNK_SIZE);
        let b = read_chunk_bytes(&dir, &file_id, off1, 13);
        assert_ne!(
            &a[..24],
            &b[..24],
            "each chunk must have its own CSPRNG nonce"
        );
        assert!(
            !crate::host_fs::read(dir.join("index/root.idx.enc"))
                .unwrap()
                .windows(b"wide.bin".len())
                .any(|w| w == b"wide.bin"),
            "logical name must not appear in the sealed index blob"
        );
    }

    #[test]
    fn swap_chunks_fails_closed() {
        let (_tmp, dir, _data, _file_id) = seeded_two_chunk();
        let opened = open_store(&dir, PW).unwrap();
        let (file_id, _, off0) = file_chunk_meta(&opened, "wide.bin", 0);
        let (_, _, off1) = file_chunk_meta(&opened, "wide.bin", 1);
        let path = blob_path(&dir, &file_id).unwrap();
        let mut raw = crate::host_fs::read(&path).unwrap();
        let c0 = cipher_len(CHUNK_SIZE);
        let c1 = cipher_len(13);
        let first = raw[off0 as usize..off0 as usize + c0].to_vec();
        let second = raw[off1 as usize..off1 as usize + c1].to_vec();
        raw.splice(off0 as usize..off0 as usize + c0, second);
        raw.splice(off0 as usize + c1..off0 as usize + c1, first);
        crate::host_fs::write(&path, &raw).unwrap();
        let opened = open_store(&dir, PW).expect("vault still opens; one file is torn");
        let err = read_logical_file(&dir, &opened.keys, &opened.index, "wide.bin").unwrap_err();
        assert!(
            matches!(
                err,
                UprivError::VaultFileUnreadable {
                    problem: FileProblem::Damaged,
                    ..
                }
            ),
            "swapped chunk_index AAD must fail: {err:?}"
        );
    }

    #[test]
    fn flip_or_truncate_chunk_fails_closed() {
        let (_tmp, dir, _data, _file_id) = seeded_two_chunk();
        let opened = open_store(&dir, PW).unwrap();
        let (file_id, _, off0) = file_chunk_meta(&opened, "wide.bin", 0);
        let path = blob_path(&dir, &file_id).unwrap();
        let mut raw = crate::host_fs::read(&path).unwrap();
        raw[off0 as usize + 24] ^= 0x01;
        crate::host_fs::write(&path, &raw).unwrap();
        let opened = open_store(&dir, PW).unwrap();
        let read = || read_logical_file(&dir, &opened.keys, &opened.index, "wide.bin");
        assert!(matches!(
            read(),
            Err(UprivError::VaultFileUnreadable { ref path, problem: FileProblem::Damaged })
                if path == "wide.bin"
        ));
        raw[off0 as usize + 24] ^= 0x01;
        raw.truncate(raw.len() - 4);
        crate::host_fs::write(&path, &raw).unwrap();
        assert!(matches!(
            read(),
            Err(UprivError::VaultFileUnreadable {
                problem: FileProblem::Missing,
                ..
            })
        ));
    }

    #[test]
    fn chunk_rejects_wrap_aad() {
        use super::super::aead::decrypt_xchacha;
        use super::super::header::wrap_aad;

        let (_tmp, dir, _data, _file_id) = seeded_two_chunk();
        let opened = open_store(&dir, PW).unwrap();
        let (file_id, v0, off0) = file_chunk_meta(&opened, "wide.bin", 0);
        let blob = read_chunk_bytes(&dir, &file_id, off0, CHUNK_SIZE);
        let identity = opened.header.content_identity;
        let wrap = wrap_aad(identity, &opened.header.top.kdf).unwrap();
        let content = opened.keys.write_content();
        assert!(decrypt_xchacha(content, &blob, &wrap).is_err());
        let aad = chunk_aad(identity, &file_id, 0, CHUNK_SIZE, v0).unwrap();
        decrypt_xchacha(content, &blob, &aad).expect("correct chunk AAD");
    }

    /// A chunk's version is the one its own nonce gives, so with the key a
    /// chunk opens from its own bytes, and its key id is the one it was
    /// sealed with.
    #[test]
    fn a_chunk_opens_with_its_key_and_its_own_bytes() {
        use super::super::aead::decrypt_xchacha;

        let (_tmp, dir, data, _file_id) = seeded_two_chunk();
        let opened = open_store(&dir, PW).unwrap();
        let node = opened.index.find("wide.bin").unwrap();
        assert!(node
            .chunk_keys()
            .unwrap()
            .iter()
            .all(|key| *key == opened.keys.write_id()));
        let (file_id, version, offset) = file_chunk_meta(&opened, "wide.bin", 0);
        let bytes = read_chunk_bytes(&dir, &file_id, offset, CHUNK_SIZE);
        let nonce: [u8; 24] = bytes[..24].try_into().unwrap();
        assert_eq!(ChunkVersion::of_nonce(&nonce), version);
        let aad = chunk_aad(
            opened.keys.identity(),
            &file_id,
            0,
            CHUNK_SIZE,
            ChunkVersion::of_nonce(&nonce),
        )
        .unwrap();
        let plain = decrypt_xchacha(opened.keys.write_content(), &bytes, &aad).unwrap();
        assert_eq!(plain.as_slice(), &data[..CHUNK_SIZE as usize]);
    }

    /// Every blob starts with the key copy of the header it was written
    /// under, 4096 bytes, and its first chunk starts right after it.
    #[test]
    fn a_blob_starts_with_the_headers_key_copy_and_chunks_at_4096() {
        let (_tmp, dir, _data, file_id) = seeded_two_chunk();
        let opened = open_store(&dir, PW).unwrap();
        let (_, _, first) = file_chunk_meta(&opened, "wide.bin", 0);
        assert_eq!(first, KEY_COPY_LEN);
        let blob = blob_path(&dir, &file_id).unwrap();
        let prefix = super::super::key_copy::read_prefix(&blob).unwrap().unwrap();
        assert_eq!(prefix.generation, opened.header.top.generation);
        assert_eq!(prefix.identity, opened.header.content_identity);
        assert_eq!(prefix.file_id.to_string(), file_id);
        let copy = super::super::key_copy::read_key_copy(&blob)
            .unwrap()
            .unwrap();
        let kek = opened.header.top.kdf.derive_kek(PW).unwrap();
        let alone = copy.open(&kek).unwrap();
        assert_eq!(alone.write_content(), opened.keys.write_content());
    }

    /// The replay guard: a chunk blob that was valid under its old version id
    /// must not decrypt once the index records a new one.
    #[test]
    fn stale_chunk_blob_fails_after_rewrite() {
        let (_tmp, dir, _data, _file_id) = seeded_two_chunk();
        let opened = open_store(&dir, PW).unwrap();
        let (file_id, _, off0) = file_chunk_meta(&opened, "wide.bin", 0);
        let stale = read_chunk_bytes(&dir, &file_id, off0, CHUNK_SIZE);

        let mut opened = open_store(&dir, PW).unwrap();
        write_logical_file(
            &dir,
            &opened.keys,
            &mut opened.index,
            "wide.bin",
            b"rewritten",
        )
        .unwrap();
        flush_index(&dir, &mut opened).unwrap();

        // Put the old ciphertext back under the new file's chunk 0 path.
        let reopened = open_store(&dir, PW).unwrap();
        let (new_id, _, new_off) = file_chunk_meta(&reopened, "wide.bin", 0);
        let path = blob_path(&dir, &new_id).unwrap();
        let mut raw = crate::host_fs::read(&path).unwrap();
        let end = new_off as usize + stale.len();
        if raw.len() < end {
            raw.resize(end, 0);
        }
        raw[new_off as usize..end].copy_from_slice(&stale);
        crate::host_fs::write(&path, &raw).unwrap();

        let err = read_logical_file(&dir, &reopened.keys, &reopened.index, "wide.bin").unwrap_err();
        assert!(
            matches!(
                err,
                UprivError::VaultFileUnreadable {
                    problem: FileProblem::Damaged,
                    ..
                }
            ),
            "replayed chunk must fail closed: {err:?}"
        );
    }

    /// Appending must not disturb chunks that were already written — this is the
    /// property that dropping `file_size` from chunk AAD buys, and the reason
    /// mount range-writes are viable.
    #[test]
    fn growing_a_file_leaves_earlier_chunk_blobs_readable() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();

        let first = vec![7u8; CHUNK_SIZE as usize];
        write_logical_file(&dir, &opened.keys, &mut opened.index, "grow.bin", &first).unwrap();
        let (_, _, versions) = opened.index.find("grow.bin").unwrap().as_file().unwrap();
        let version_before = versions[0];
        let aad_before = chunk_aad(
            opened.header.content_identity,
            "00000000-0000-4000-8000-000000000001",
            0,
            CHUNK_SIZE,
            version_before,
        )
        .unwrap();

        let mut grown = first.clone();
        grown.extend_from_slice(b"tail");
        write_logical_file(&dir, &opened.keys, &mut opened.index, "grow.bin", &grown).unwrap();
        flush_index(&dir, &mut opened).unwrap();

        let aad_after = chunk_aad(
            opened.header.content_identity,
            "00000000-0000-4000-8000-000000000001",
            0,
            CHUNK_SIZE,
            version_before,
        )
        .unwrap();
        assert_eq!(
            aad_before, aad_after,
            "chunk 0 AAD must not depend on the file's total size"
        );

        let reopened = open_store(&dir, PW).unwrap();
        let got = read_logical_file(&dir, &reopened.keys, &reopened.index, "grow.bin").unwrap();
        assert_eq!(got, grown);
    }

    #[test]
    fn overwrite_keeps_old_chunks_until_index_flush() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        write_logical_file(
            &dir,
            &opened.keys,
            &mut opened.index,
            "notes.txt",
            b"generation-one",
        )
        .unwrap();
        flush_index(&dir, &mut opened).unwrap();
        let old_id = opened.index.find("notes.txt").unwrap().as_file().unwrap().0;
        let old_blob = blob_path(&dir, old_id).unwrap();
        assert!(old_blob.host_is_file());

        write_logical_file(
            &dir,
            &opened.keys,
            &mut opened.index,
            "notes.txt",
            b"generation-two",
        )
        .unwrap();
        assert!(
            old_blob.host_is_file(),
            "previous ciphertext must survive until the sealed index is flushed"
        );

        let reopened = open_store(&dir, PW).unwrap();
        let got = read_logical_file(&dir, &reopened.keys, &reopened.index, "notes.txt").unwrap();
        assert_eq!(got, b"generation-one");
    }

    #[test]
    fn range_write_keeps_old_blob_until_index_flush() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        write_logical_file(
            &dir,
            &opened.keys,
            &mut opened.index,
            "notes.txt",
            b"generation-one",
        )
        .unwrap();
        flush_index(&dir, &mut opened).unwrap();
        let old_id = opened.index.find("notes.txt").unwrap().as_file().unwrap().0;
        let old_blob = blob_path(&dir, old_id).unwrap();
        assert!(old_blob.host_is_file());

        write_logical_range(
            &dir,
            &opened.keys,
            &mut opened.index,
            "notes.txt",
            0,
            b"generation-two",
        )
        .unwrap();
        assert!(
            old_blob.host_is_file(),
            "previous ciphertext must survive until the sealed index is flushed"
        );

        let reopened = open_store(&dir, PW).unwrap();
        let got = read_logical_file(&dir, &reopened.keys, &reopened.index, "notes.txt").unwrap();
        assert_eq!(got, b"generation-one");
    }

    #[test]
    fn a_range_write_past_the_end_fills_each_new_chunk_in_order() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        let chunk = CHUNK_SIZE as usize;
        let head = vec![3u8; chunk + 10];
        write_logical_file(&dir, &opened.keys, &mut opened.index, "grow.bin", &head).unwrap();

        // Starts inside the last chunk and ends three chunks later, past a gap.
        let at = 3 * chunk + 100;
        let tail = vec![9u8; chunk];
        write_logical_range(
            &dir,
            &opened.keys,
            &mut opened.index,
            "grow.bin",
            at as u64,
            &tail,
        )
        .unwrap();
        let mut want = head.clone();
        want.resize(at, 0);
        want.extend_from_slice(&tail);
        let node = opened.index.find("grow.bin").unwrap();
        let (_, size, versions) = node.as_file().unwrap();
        assert_eq!(size, want.len() as u64);
        assert_eq!(versions.len(), want.len().div_ceil(chunk));
        assert_eq!(node.chunk_offsets().unwrap().len(), versions.len());

        flush_index(&dir, &mut opened).unwrap();
        let reopened = open_store(&dir, PW).unwrap();
        let got = read_logical_file(&dir, &reopened.keys, &reopened.index, "grow.bin").unwrap();
        assert_eq!(got, want);
    }

    /// Where the newest record of the blob at `path` sits, and its bytes.
    fn newest_record_of(path: &Path) -> ((u64, u64), Vec<u8>) {
        let mut file = crate::paths::open_nofollow(path, crate::paths::NofollowMode::Read).unwrap();
        let len = file.metadata().unwrap().len();
        let (start, record_len) = newest_record(&mut file, len).expect("a record").span();
        let bytes = crate::host_fs::read(path).unwrap();
        let record = bytes[start as usize..(start + record_len) as usize].to_vec();
        ((start, record_len), record)
    }

    /// `path` written whole and recorded, as the seal that names it does,
    /// then sealed. Returns its blob and id.
    fn write_recorded(
        dir: &Path,
        opened: &mut crate::store::OpenedStore,
        path: &str,
        body: &[u8],
    ) -> (PathBuf, String) {
        let (_, made) =
            write_logical_file(dir, &opened.keys, &mut opened.index, path, body).unwrap();
        made.sync_before_index(&mut opened.records()).unwrap();
        flush_index(dir, opened).unwrap();
        let file_id = opened.index.find(path).unwrap().as_file().unwrap().0;
        (blob_path(dir, file_id).unwrap(), file_id.to_string())
    }

    /// A slot goes in the first gap that holds it whole, from the end of the
    /// key copy on, and never over a span placement keeps off: with the
    /// newest record among them, a record as large as a slot is never
    /// overwritten. Each slot taken starts the next one.
    #[test]
    fn chunk_placement_keeps_off_the_key_copy_and_the_newest_record() {
        let slot = 500;
        let chunk = (KEY_COPY_LEN, 100);
        let record = (KEY_COPY_LEN + 100, 1000);
        let end = KEY_COPY_LEN + 1100;
        let take = |occupied: Vec<(u64, u64)>| SlotCursor::new(occupied, slot).take();
        // The record's bytes are a gap that holds the slot.
        assert_eq!(take(vec![chunk]), KEY_COPY_LEN + 100);
        // Kept off, the slot goes after them, in whatever order they come.
        assert_eq!(take(vec![record, chunk]), end);
        // A gap shorter than a slot is skipped.
        assert_eq!(
            take(vec![chunk, (KEY_COPY_LEN + 400, 10)]),
            KEY_COPY_LEN + 410
        );
        // Nothing before the key copy's end is a gap.
        let mut cursor = SlotCursor::new(Vec::new(), slot);
        assert_eq!(cursor.take(), KEY_COPY_LEN);
        assert_eq!(cursor.take(), KEY_COPY_LEN + slot);
    }

    /// A blob grown after its newest record keeps that record where it is,
    /// and it still reads.
    #[test]
    fn chunks_written_after_a_record_leave_it_readable() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        let body = vec![5u8; CHUNK_SIZE as usize];
        let (blob, file_id) = write_recorded(&dir, &mut opened, "f.bin", &body);
        let (span, before) = newest_record_of(&blob);
        write_logical_range(
            &dir,
            &opened.keys,
            &mut opened.index,
            "f.bin",
            u64::from(CHUNK_SIZE),
            &[7u8; 64],
        )
        .unwrap();
        flush_index(&dir, &mut opened).unwrap();
        write_logical_range(&dir, &opened.keys, &mut opened.index, "f.bin", 0, &body).unwrap();
        let bytes = crate::host_fs::read(&blob).unwrap();
        assert_eq!(&bytes[span.0 as usize..(span.0 + span.1) as usize], before);
        let record =
            super::super::record::read_record(&blob, &file_id, &opened.keys, true).unwrap();
        assert_eq!(record.node.as_file().unwrap().1, u64::from(CHUNK_SIZE));
    }

    #[test]
    fn the_newest_record_is_not_waste_and_an_older_one_is() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        let (blob, _) = write_recorded(&dir, &mut opened, "note.txt", b"a short note");
        let need_pack = |opened: &crate::store::OpenedStore| {
            blobs_need_pack(&dir, &opened.index, BlobPackMode::Close, None)
        };
        assert!(!need_pack(&opened), "a small file with only its record");

        // The record a close writes leaves the first one as waste.
        let node = opened.index.find("note.txt").unwrap().clone();
        super::super::record::append_record(&blob, &opened.keys, &node, 9, None, false).unwrap();
        assert!(need_pack(&opened));

        // Packing copies the chunks to a new blob, which gets one record.
        let packed = pack_blob_waste(
            &dir,
            &opened.keys,
            &mut opened.index,
            BlobPackMode::Close,
            None,
        )
        .unwrap()
        .mutation;
        packed.sync_before_index(&mut opened.records()).unwrap();
        opened.index.list_released(packed.superseded_entries());
        flush_index(&dir, &mut opened).unwrap();
        assert!(!need_pack(&opened));
        let file_id = opened.index.find("note.txt").unwrap().as_file().unwrap().0;
        let (span, _) = newest_record_of(&blob_path(&dir, file_id).unwrap());
        assert_eq!(span.0, KEY_COPY_LEN + cipher_len(12) as u64);
    }

    /// No drive has an exbibyte free, so each way of asking for one is
    /// refused before a byte of it is written.
    #[test]
    fn zeros_the_drive_has_no_room_for_are_refused_before_any_write() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        write_logical_file(&dir, &opened.keys, &mut opened.index, "sparse.bin", b"head").unwrap();
        let before = opened.index.nodes().to_vec();
        let (file_id, _, _) = opened.index.find("sparse.bin").unwrap().as_file().unwrap();
        let blob = blob_path(&dir, file_id).unwrap();
        let blob_len = std::fs::metadata(&blob).unwrap().len();
        let exbibyte = 1u64 << 60;
        let refused = |result: Result<ChunkBlobMutation>| matches!(result, Err(UprivError::Io(error)) if error.kind() == std::io::ErrorKind::StorageFull);

        let keys = &opened.keys;
        let index = &mut opened.index;
        assert!(refused(truncate_logical_file(
            &dir,
            keys,
            index,
            "sparse.bin",
            exbibyte
        )));
        assert!(refused(write_logical_range(
            &dir,
            keys,
            index,
            "sparse.bin",
            exbibyte,
            b"tail"
        )));
        assert_eq!(opened.index.nodes(), before.as_slice());
        assert_eq!(std::fs::metadata(&blob).unwrap().len(), blob_len);
    }

    #[test]
    fn a_resize_of_a_missing_file_is_not_found_and_makes_none() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        let before = opened.index.nodes().to_vec();
        for size in [0, 5, u64::from(CHUNK_SIZE) * 3] {
            let resized =
                truncate_logical_file(&dir, &opened.keys, &mut opened.index, "gone.bin", size);
            assert!(
                matches!(resized, Err(UprivError::VaultPathNotFound(_))),
                "{size}"
            );
        }
        assert_eq!(opened.index.nodes(), before.as_slice());
    }

    #[test]
    fn a_failed_cut_puts_the_file_back_as_it_was() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        let chunk = CHUNK_SIZE as usize;
        let data: Vec<u8> = (0..chunk * 2 + 100).map(|n| n as u8).collect();
        write_logical_file(&dir, &opened.keys, &mut opened.index, "cut.bin", &data).unwrap();
        let before = opened.index.find("cut.bin").unwrap().clone();
        // The cut rewrites the last chunk it keeps, which no longer opens.
        let (file_id, _, _) = before.as_file().unwrap();
        let blob = blob_path(&dir, file_id).unwrap();
        let offset = before.chunks().unwrap().offsets[1];
        let mut bytes = std::fs::read(&blob).unwrap();
        bytes[offset as usize + 40] ^= 0xFF;
        std::fs::write(&blob, &bytes).unwrap();

        let cut = truncate_logical_file(
            &dir,
            &opened.keys,
            &mut opened.index,
            "cut.bin",
            (chunk + 10) as u64,
        );
        assert!(cut.is_err());
        assert_eq!(opened.index.find("cut.bin"), Some(&before));
        assert!(opened.index.dead_until_seal.is_empty());
    }

    #[test]
    fn range_rewrite_reuses_a_free_span() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        let payload = vec![7u8; CHUNK_SIZE as usize];
        let next = vec![8u8; CHUNK_SIZE as usize];
        let third = vec![9u8; CHUNK_SIZE as usize];
        write_logical_file(&dir, &opened.keys, &mut opened.index, "wide.bin", &payload).unwrap();
        flush_index(&dir, &mut opened).unwrap();
        write_logical_range(&dir, &opened.keys, &mut opened.index, "wide.bin", 0, &next).unwrap();
        flush_index(&dir, &mut opened).unwrap();
        let file_id = opened
            .index
            .find("wide.bin")
            .unwrap()
            .as_file()
            .unwrap()
            .0
            .to_string();
        let len_after_seal = crate::host_fs::metadata(blob_path(&dir, &file_id).unwrap())
            .unwrap()
            .len();
        write_logical_range(&dir, &opened.keys, &mut opened.index, "wide.bin", 0, &third).unwrap();
        let len_after_reuse = crate::host_fs::metadata(blob_path(&dir, &file_id).unwrap())
            .unwrap()
            .len();
        assert_eq!(
            len_after_reuse, len_after_seal,
            "a same-size rewrite must reuse the abandoned span"
        );

        let sealed = open_store(&dir, PW).unwrap();
        let got = read_logical_file(&dir, &sealed.keys, &sealed.index, "wide.bin").unwrap();
        assert_eq!(
            got, next,
            "the sealed generation must survive the next rewrite"
        );
    }

    #[test]
    fn a_second_unsealed_range_write_leaves_the_sealed_span() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        let mut payload = vec![1u8; CHUNK_SIZE as usize];
        payload.extend(std::iter::repeat_n(2u8, CHUNK_SIZE as usize));
        write_logical_file(&dir, &opened.keys, &mut opened.index, "wide.bin", &payload).unwrap();
        flush_index(&dir, &mut opened).unwrap();
        let (file_id, _, offset) = file_chunk_meta(&opened, "wide.bin", 0);
        assert_eq!(offset, KEY_COPY_LEN);
        let sealed_bytes = read_chunk_bytes(&dir, &file_id, offset, CHUNK_SIZE);

        let replacement = vec![3u8; CHUNK_SIZE as usize];
        write_logical_range(
            &dir,
            &opened.keys,
            &mut opened.index,
            "wide.bin",
            0,
            &replacement,
        )
        .unwrap();
        let other = vec![4u8; CHUNK_SIZE as usize];
        write_logical_range(
            &dir,
            &opened.keys,
            &mut opened.index,
            "wide.bin",
            u64::from(CHUNK_SIZE),
            &other,
        )
        .unwrap();

        assert!(
            read_chunk_bytes(&dir, &file_id, offset, CHUNK_SIZE) == sealed_bytes,
            "the second rewrite must not overwrite the sealed span"
        );
        let reopened = open_store(&dir, PW).unwrap();
        let got = read_logical_file(&dir, &reopened.keys, &reopened.index, "wide.bin").unwrap();
        assert_eq!(got, payload);
    }

    #[test]
    fn a_nonce_lies_in_one_block_or_two_when_it_crosses_a_block_end() {
        assert_eq!(nonce_blocks(4096), Some((4096, 4096)));
        assert_eq!(nonce_blocks(4096 + 4072), Some((4096, 4096)));
        assert_eq!(nonce_blocks(4096 + 4073), Some((4096, 8192)));
        assert_eq!(nonce_blocks(u64::MAX - 10), None);
    }

    /// A strip of a sealed layout: the key copy, the block of each piece's
    /// nonce, every gap between pieces, and the tail, merged and cut to the
    /// blob.
    #[test]
    fn a_layout_strip_covers_the_key_copy_each_nonce_every_gap_and_the_tail() {
        let spacing = cipher_len(CHUNK_SIZE) as u64;
        let second = KEY_COPY_LEN + spacing;
        let third = 600_000;
        let layout = BlobLayout {
            size: 3 * u64::from(CHUNK_SIZE),
            runs: vec![(KEY_COPY_LEN, 2), (third, 1)],
            filler_at: None,
        };
        let block = |offset: u64| offset / 4096 * 4096;
        let gap = second + spacing;
        assert_eq!(
            layout_ranges(&layout, 900_000, None),
            Some(vec![
                // The key copy and the first nonce's block join.
                (0, 2 * KEY_COPY_LEN),
                (block(second), 4096),
                // The gap before the third piece joins its nonce's block.
                (gap, block(third) + 4096 - gap),
                (third + spacing, 900_000 - third - spacing),
            ])
        );
        // A blob shorter than its layout is cut where it ends.
        assert_eq!(
            layout_ranges(&layout, 500_000, None),
            Some(vec![(0, 2 * KEY_COPY_LEN), (block(second), 4096)])
        );
    }

    #[test]
    fn a_layout_whose_pieces_do_not_fit_its_chunks_gives_no_strip() {
        let size = 3 * u64::from(CHUNK_SIZE);
        let bad = [
            // Two pieces over each other.
            vec![(KEY_COPY_LEN, 1), (KEY_COPY_LEN + 10, 2)],
            // One piece too few, one too many.
            vec![(KEY_COPY_LEN, 2)],
            vec![(KEY_COPY_LEN, 4)],
            // A piece inside the key copy.
            vec![(100, 3)],
            // A run of no pieces.
            vec![(KEY_COPY_LEN, 0), (KEY_COPY_LEN, 3)],
        ];
        for runs in bad {
            let layout = BlobLayout {
                size,
                runs: runs.clone(),
                filler_at: None,
            };
            assert_eq!(layout_ranges(&layout, 1 << 20, None), None, "{runs:?}");
        }
    }

    /// A blob no sealed layout describes loses its key copy and the block of
    /// every slot of its grid, besides what its record's layout gives.
    #[test]
    fn a_blob_with_no_sealed_layout_loses_the_block_of_every_grid_slot() {
        let spacing = cipher_len(CHUNK_SIZE) as u64;
        let len = KEY_COPY_LEN + 2 * spacing + 10;
        let block = |offset: u64| offset / 4096 * 4096;
        let last = KEY_COPY_LEN + 2 * spacing;
        assert_eq!(
            recorded_ranges(None, len, None),
            vec![
                (0, 2 * KEY_COPY_LEN),
                (block(KEY_COPY_LEN + spacing), 4096),
                (block(last), len - block(last)),
            ]
        );
        // A record's layout adds its gaps and its tail.
        let record = BlobLayout {
            size: 100,
            runs: vec![(KEY_COPY_LEN + spacing, 1)],
            filler_at: None,
        };
        assert_eq!(
            recorded_ranges(Some(&record), len, None),
            vec![(0, len)],
            "no live piece of that record covers the first slot"
        );
    }

    /// A file of `size` bytes whose chunks lie at `offsets`, in chunk order.
    fn file_at(size: u64, offsets: &[u64]) -> VaultNode {
        let mut chunks = ChunkList::default();
        for &offset in offsets {
            chunks.push(ChunkVersion::from_bytes([0; 8]), KeyId::new(1), offset);
        }
        VaultNode::file("a.bin", Uuid::new_v4().to_string(), size, chunks)
    }

    /// The runs of a blob are where its live pieces start a grid of their
    /// own: one for a blob written in one go, one more for each piece an edit
    /// placed off the grid of the run before it, whatever the chunk order.
    #[test]
    fn a_run_starts_at_the_first_piece_and_at_each_piece_off_the_grid_before_it() {
        let spacing = cipher_len(CHUNK_SIZE) as u64;
        let size = 3 * u64::from(CHUNK_SIZE);
        let slot = |at: u64| KEY_COPY_LEN + at * spacing;
        let one_go = file_at(size, &[slot(0), slot(1), slot(2)]);
        assert_eq!(slot_runs(&one_go), Some(vec![KEY_COPY_LEN]));
        // The first piece rewritten after a record that ends off the grid.
        let off_grid = slot(3) + 500;
        let edited = file_at(size, &[off_grid, slot(1), slot(2)]);
        assert_eq!(slot_runs(&edited), Some(vec![slot(1), off_grid]));
        // Rewritten on the grid, in a later slot: still one run.
        let on_grid = file_at(size, &[slot(4), slot(1), slot(2)]);
        assert_eq!(slot_runs(&on_grid), Some(vec![slot(1)]));
        assert_eq!(slot_runs(&VaultNode::dir("folder")), None);
    }

    /// The slot rule overwrites the key copy, every byte before the first
    /// run, the block at the start of every slot of each run up to the next
    /// run's start, and of the last run up to the newest record's start, and
    /// every record: the bodies of the pieces stay.
    #[test]
    fn the_slot_rule_covers_the_key_copy_each_slot_start_and_every_record() {
        let spacing = cipher_len(CHUNK_SIZE) as u64;
        let first = KEY_COPY_LEN + spacing;
        let older = (KEY_COPY_LEN + 3 * spacing, 500);
        let second = older.0 + older.1;
        let newest = (second + spacing, 300);
        let len = newest.0 + newest.1;
        let mut expected = vec![(0, first), older, newest];
        for slot in [first, first + spacing, first + 2 * spacing, second] {
            expected.push(nonce_blocks(slot).unwrap());
        }
        let ranges = slot_ranges(&[first, second], &[newest, older], len).unwrap();
        assert_eq!(ranges, merge_ranges(expected, len));
        let covered = |at: u64| {
            ranges
                .iter()
                .any(|&(start, range)| start <= at && at < start + range)
        };
        for body in [first + 8192, first + spacing + 8192, second + 8192] {
            assert!(!covered(body), "{body}");
        }
    }

    /// Runs that do not fit the blob give no ranges: only the whole
    /// overwrite is sure.
    #[test]
    fn runs_that_do_not_fit_the_blob_give_no_slot_ranges() {
        let records = [(10_000, 200)];
        for starts in [vec![], vec![8192, 4096], vec![100], vec![4096, 10_000]] {
            assert_eq!(slot_ranges(&starts, &records, 10_200), None, "{starts:?}");
        }
        assert_eq!(slot_ranges(&[4096], &[], 10_200), None);
    }

    /// One full piece at the key copy's end, then a filler from 528,400 on,
    /// past the piece's first slot, to the newest record, 100 sealed bytes
    /// and their footer at `RECORD_AT`. The filler holds four slots of the
    /// piece's grid: at 528,464 (in the block its start shares), 790,648,
    /// 1,052,832, and 1,315,016 (in the block the record starts in).
    const FILLER_AT: u64 = 528_400;
    const RECORD_AT: u64 = FILLER_AT + 3 * (CHUNK_SIZE as u64 + 40) + 1_000;

    /// The bytes of that blob, its record linked to one ending at
    /// `prev_end`, and its newest record as its footer gives it.
    fn padded_blob(prev_end: u64) -> (Vec<u8>, NewestRecord) {
        let mut bytes = vec![0u8; RECORD_AT as usize];
        bytes.extend(super::super::record::fake_record(1, 100, prev_end));
        let len = bytes.len() as u64;
        let newest = newest_record(&mut std::io::Cursor::new(&bytes), len).unwrap();
        (bytes, newest)
    }

    /// Its layout: the one piece, and the filler's start.
    fn padded_layout() -> BlobLayout {
        BlobLayout {
            size: u64::from(CHUNK_SIZE),
            runs: vec![(KEY_COPY_LEN, 1)],
            filler_at: Some(FILLER_AT),
        }
    }

    /// The 4096-byte block or blocks that hold the nonce of the slot at
    /// `slot`.
    fn slot_block(slot: u64) -> (u64, u64) {
        nonce_blocks(slot).unwrap()
    }

    /// A strip leaves the filler before the newest record out, but for the
    /// whole block at each of its slots, and the slot rule counts its slots
    /// with the last run's. A footer that links past the filler's start, or
    /// none at all, leaves nothing out.
    #[test]
    fn a_strip_leaves_the_filler_out_but_the_block_of_each_of_its_slots() {
        let spacing = cipher_len(CHUNK_SIZE) as u64;
        let piece_end = KEY_COPY_LEN + spacing;
        let (bytes, newest) = padded_blob(0);
        let len = bytes.len() as u64;
        let slots = [528_464, 790_648, 1_052_832, 1_315_016];
        let mut expected = vec![
            (0, KEY_COPY_LEN),
            slot_block(KEY_COPY_LEN),
            (piece_end, FILLER_AT - piece_end),
            (RECORD_AT, len - RECORD_AT),
        ];
        expected.extend(slots.map(slot_block));
        let ranges = layout_ranges(&padded_layout(), len, Some(newest)).unwrap();
        assert_eq!(ranges, merge_ranges(expected, len));
        let covered = |ranges: &[(u64, u64)], at: u64| {
            ranges
                .iter()
                .any(|&(start, range)| start <= at && at < start + range)
        };
        for filler in [600_000, 900_000, 1_200_000] {
            assert!(!covered(&ranges, filler), "{filler}");
        }

        let whole_tail = merge_ranges(
            vec![
                (0, KEY_COPY_LEN),
                slot_block(KEY_COPY_LEN),
                (piece_end, len - piece_end),
            ],
            len,
        );
        let (_, stale) = padded_blob(600_000);
        assert_eq!(
            layout_ranges(&padded_layout(), len, Some(stale)),
            Some(whole_tail.clone())
        );
        assert_eq!(layout_ranges(&padded_layout(), len, None), Some(whole_tail));

        let records = [newest.span()];
        let by_slots = slot_ranges(&[KEY_COPY_LEN], &records, len).unwrap();
        for slot in slots {
            assert!(covered(&by_slots, slot), "the slot rule counts {slot}");
        }
    }

    /// The dead spans of a padded blob leave its filler out but for the block
    /// at each of its slots, cut to the filler, so the live piece before it
    /// and the newest record after it stay whole.
    #[test]
    fn the_dead_spans_of_a_padded_blob_keep_to_its_filler() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        let spacing = cipher_len(CHUNK_SIZE) as u64;
        let piece_end = KEY_COPY_LEN + spacing;
        let mut node = file_at(u64::from(CHUNK_SIZE), &[KEY_COPY_LEN]);
        node.filler_at = Some(FILLER_AT);
        let file_id = node.as_file().unwrap().0.to_string();
        let blob = blob_path(&dir, &file_id).unwrap();
        crate::host_fs::create_dir_all(blob.parent().unwrap()).unwrap();
        let mut index = VaultIndex::empty();
        index.push(node);
        index.rewritten.insert(file_id);
        let spans_of = |bytes: &[u8]| {
            crate::host_fs::write(&blob, bytes).unwrap();
            let spans = dead_spans(&dir, &index, &[]);
            assert!(spans.complete);
            spans
                .blobs
                .into_iter()
                .map(|(_, ranges)| ranges)
                .collect::<Vec<_>>()
        };
        let (padded, _) = padded_blob(0);
        assert_eq!(
            spans_of(&padded),
            [vec![
                (piece_end, 532_480 - piece_end),
                (790_528, 4096),
                (1_052_672, 4096),
                (1_314_816, RECORD_AT - 1_314_816),
            ]]
        );
        let (stale, _) = padded_blob(600_000);
        assert_eq!(spans_of(&stale), [vec![(piece_end, RECORD_AT - piece_end)]]);
    }

    /// A one-piece file, sealed with its record, then given a filler of
    /// `slots` slots and a record after it, as a padded blob is: `filler_at`
    /// is where the first record ended.
    fn with_filler(dir: &Path, opened: &mut crate::store::OpenedStore, slots: u64) -> PathBuf {
        let (blob, _) = write_recorded(dir, opened, "a.bin", &vec![5u8; CHUNK_SIZE as usize]);
        let start = crate::host_fs::metadata(&blob).unwrap().len();
        let mut bytes = crate::host_fs::read(&blob).unwrap();
        bytes.resize((start + slots * cipher_len(CHUNK_SIZE) as u64) as usize, 0);
        crate::host_fs::write(&blob, &bytes).unwrap();
        let node = opened.index.find_mut("a.bin").unwrap();
        node.filler_at = Some(start);
        let node = node.clone();
        super::super::record::append_record(&blob, &opened.keys, &node, 2, None, false).unwrap();
        blob
    }

    /// The filler before a blob's newest record is neither live nor waste,
    /// so a large one never has its file packed; taken for waste, it would.
    #[test]
    fn a_padded_blobs_filler_is_not_waste() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        with_filler(&dir, &mut opened, 40);
        let need_pack =
            |index: &VaultIndex| blobs_need_pack(&dir, index, BlobPackMode::SessionWaste, None);
        assert!(!need_pack(&opened.index));
        opened.index.find_mut("a.bin").unwrap().filler_at = None;
        assert!(need_pack(&opened.index));
    }

    /// A piece placed where the filler starts moves that start past the
    /// piece's slot, so the filler never holds a piece, and the blob does not
    /// grow while the filler has room for the piece.
    #[test]
    fn a_piece_placed_in_the_filler_moves_its_start_and_the_blob_keeps_its_length() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        let blob = with_filler(&dir, &mut opened, 3);
        let len = crate::host_fs::metadata(&blob).unwrap().len();
        let spacing = cipher_len(CHUNK_SIZE) as u64;
        let slot = KEY_COPY_LEN + spacing;
        for (at, edit) in [(slot, b"first"), (slot + spacing, b"again")] {
            write_logical_range(&dir, &opened.keys, &mut opened.index, "a.bin", 0, edit).unwrap();
            let node = opened.index.find("a.bin").unwrap();
            assert_eq!(node.chunk_offsets().unwrap(), [at]);
            assert_eq!(node.filler_at, Some(at + spacing));
            assert_eq!(crate::host_fs::metadata(&blob).unwrap().len(), len);
            let got = read_logical_range(&dir, &opened.keys, &opened.index, "a.bin", 0, 5).unwrap();
            assert_eq!(got, edit);
        }
    }

    /// A truncate before a seal leaves the pieces it dropped to the index on
    /// disk, which still names them: a write before the next seal places its
    /// pieces elsewhere, and that index still reads its file.
    #[test]
    fn a_write_after_a_truncate_keeps_off_the_pieces_the_sealed_index_names() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        let chunk = u64::from(CHUNK_SIZE);
        let slot = cipher_len(CHUNK_SIZE) as u64;
        let body: Vec<u8> = (0..3 * chunk).map(|at| (at % 241) as u8).collect();
        write_logical_file(&dir, &opened.keys, &mut opened.index, "a.bin", &body).unwrap();
        flush_index(&dir, &mut opened).unwrap();
        let sealed = opened.index.find("a.bin").unwrap().clone();
        let sealed_offsets = sealed.chunk_offsets().unwrap().to_vec();

        truncate_logical_file(&dir, &opened.keys, &mut opened.index, "a.bin", chunk + 5).unwrap();
        write_logical_range(
            &dir,
            &opened.keys,
            &mut opened.index,
            "a.bin",
            chunk + 5,
            &vec![7u8; 2 * chunk as usize],
        )
        .unwrap();
        let now = opened.index.find("a.bin").unwrap().clone();
        for &offset in &now.chunk_offsets().unwrap()[1..] {
            for &old in &sealed_offsets {
                assert!(
                    offset + slot <= old || offset >= old + slot,
                    "a piece at {offset} lands on the sealed one at {old}"
                );
            }
        }
        let on_disk = crate::store::open_index_under(&dir, &opened.keys).unwrap();
        assert_eq!(
            read_logical_file(&dir, &opened.keys, &on_disk, "a.bin").unwrap(),
            body
        );
        let mut expected = body[..(chunk + 5) as usize].to_vec();
        expected.extend(vec![7u8; 2 * chunk as usize]);
        assert_eq!(
            read_logical_file(&dir, &opened.keys, &opened.index, "a.bin").unwrap(),
            expected
        );
    }

    /// Every piece starts on its blob's grid: the key copy's end or the end
    /// of one of its records, plus a whole number of full pieces, and no
    /// piece lies in a padded blob's filler. Whatever range writes, appends,
    /// truncates, whole rewrites, records, and seals come, in whatever order,
    /// with sizes shown or hidden, each file reads as written, and the index
    /// on disk still reads each file as its last seal left it.
    #[test]
    fn every_piece_starts_on_its_grid_whatever_writes_and_seals_come() {
        for hide_sizes in [false, true] {
            pieces_stay_on_their_grid(hide_sizes);
        }
    }

    fn pieces_stay_on_their_grid(hide_sizes: bool) {
        use rand::rngs::StdRng;
        use rand::{Rng, SeedableRng};
        use std::collections::HashMap;

        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        opened.index.hide_sizes = hide_sizes;
        let chunk = u64::from(CHUNK_SIZE);
        let spacing = cipher_len(CHUNK_SIZE) as u64;
        let paths = ["a.bin", "b.bin"];
        let mut rng = StdRng::seed_from_u64(0x6e1d);
        let mut files: HashMap<&str, Vec<u8>> = HashMap::new();
        let mut sealed: HashMap<&str, Vec<u8>> = HashMap::new();
        // Where each blob's records end, by file id.
        let mut record_ends: HashMap<String, Vec<u64>> = HashMap::new();
        let blob_of = |opened: &crate::store::OpenedStore, path: &str| {
            let (file_id, _, _) = opened.index.find(path).unwrap().as_file().unwrap();
            (file_id.to_string(), blob_path(&dir, file_id).unwrap())
        };
        let note_record = |opened: &crate::store::OpenedStore,
                           path: &str,
                           ends: &mut HashMap<String, Vec<u64>>| {
            let (file_id, blob) = blob_of(opened, path);
            let len = crate::host_fs::symlink_metadata(&blob).unwrap().len();
            ends.entry(file_id).or_default().push(len);
        };
        for path in paths {
            let bytes = vec![1u8; (chunk + 77) as usize];
            let (_, made) =
                write_logical_file(&dir, &opened.keys, &mut opened.index, path, &bytes).unwrap();
            made.sync_before_index(&mut opened.records()).unwrap();
            note_record(&opened, path, &mut record_ends);
            files.insert(path, bytes);
        }
        flush_index(&dir, &mut opened).unwrap();
        sealed.clone_from(&files);

        for step in 0..200u32 {
            let path = paths[rng.gen_range(0..paths.len())];
            let size = files[path].len() as u64;
            let fill = (step % 250) as u8 + 2;
            match rng.gen_range(0..8) {
                0 => {
                    let bytes = vec![fill; rng.gen_range(1..3 * chunk) as usize];
                    let (_, made) =
                        write_logical_file(&dir, &opened.keys, &mut opened.index, path, &bytes)
                            .unwrap();
                    made.sync_before_index(&mut opened.records()).unwrap();
                    note_record(&opened, path, &mut record_ends);
                    files.insert(path, bytes);
                }
                1..=3 => {
                    let offset = rng.gen_range(0..=size);
                    let len = rng.gen_range(1..chunk + chunk / 2);
                    let bytes = vec![fill; len as usize];
                    write_logical_range(
                        &dir,
                        &opened.keys,
                        &mut opened.index,
                        path,
                        offset,
                        &bytes,
                    )
                    .unwrap();
                    let model = files.get_mut(path).unwrap();
                    let end = (offset + len) as usize;
                    if model.len() < end {
                        model.resize(end, 0);
                    }
                    model[offset as usize..end].copy_from_slice(&bytes);
                }
                4 => {
                    let to = rng.gen_range(0..=size);
                    truncate_logical_file(&dir, &opened.keys, &mut opened.index, path, to).unwrap();
                    files.get_mut(path).unwrap().truncate(to as usize);
                }
                5 if size > 0 => {
                    // A record, as a close writes one.
                    let (_, blob) = blob_of(&opened, path);
                    let appended = super::super::record::append_records(
                        &mut opened.records(),
                        std::slice::from_ref(&blob),
                    );
                    assert_eq!(appended.recorded, [blob]);
                    note_record(&opened, path, &mut record_ends);
                }
                _ => {
                    flush_index(&dir, &mut opened).unwrap();
                    sealed.clone_from(&files);
                }
            }
            for path in paths {
                let node = opened.index.find(path).unwrap();
                let (file_id, _, _) = node.as_file().unwrap();
                let origins: Vec<u64> = std::iter::once(KEY_COPY_LEN)
                    .chain(record_ends.get(file_id).into_iter().flatten().copied())
                    .collect();
                let (_, size, _) = node.as_file().unwrap();
                for (at, &offset) in node.chunk_offsets().unwrap().iter().enumerate() {
                    assert!(
                        origins
                            .iter()
                            .any(|&origin| offset >= origin && (offset - origin) % spacing == 0),
                        "step {step}: {path} has a piece at {offset}, off its grid {origins:?}"
                    );
                    let piece = cipher_len(chunk_plain_len(size, at as u32, CHUNK_SIZE)) as u64;
                    assert!(
                        node.filler_at
                            .is_none_or(|filler_at| offset + piece <= filler_at),
                        "step {step}: {path} has a piece at {offset} in its filler"
                    );
                }
                assert!(hide_sizes || node.filler_at.is_none(), "step {step}");
            }
            if step % 20 == 19 {
                let on_disk = crate::store::open_index_under(&dir, &opened.keys).unwrap();
                for path in paths {
                    let read = |index: &VaultIndex| {
                        read_logical_file(&dir, &opened.keys, index, path).unwrap()
                    };
                    assert_eq!(read(&opened.index), files[path], "step {step}: {path}");
                    assert_eq!(read(&on_disk), sealed[path], "step {step}: sealed {path}");
                }
            }
        }
    }

    #[test]
    fn pack_drops_dead_ciphertext() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        write_logical_file(
            &dir,
            &opened.keys,
            &mut opened.index,
            "notes.txt",
            b"generation-one",
        )
        .unwrap();
        flush_index(&dir, &mut opened).unwrap();
        write_logical_range(
            &dir,
            &opened.keys,
            &mut opened.index,
            "notes.txt",
            0,
            b"generation-two",
        )
        .unwrap();
        let old = opened.index.find("notes.txt").unwrap().clone();
        let packed = pack_blob_waste(
            &dir,
            &opened.keys,
            &mut opened.index,
            BlobPackMode::Close,
            None,
        )
        .unwrap()
        .mutation;
        assert!(!packed.created.is_empty(), "dead ciphertext must be packed");
        packed.sync_before_index(&mut opened.records()).unwrap();
        let released = packed.superseded_entries();
        assert_eq!(
            released,
            [ReleasedBlob {
                name: old.as_file().unwrap().0.to_string(),
                layout: chunk_layout(&old),
            }],
            "the old blob, with where its pieces were"
        );
        opened.index.list_released(released);
        flush_index(&dir, &mut opened).unwrap();
        let file_id = opened.index.find("notes.txt").unwrap().as_file().unwrap().0;
        let path = blob_path(&dir, file_id).unwrap();
        let mut blob =
            crate::paths::open_nofollow(&path, crate::paths::NofollowMode::Read).unwrap();
        let len = blob.metadata().unwrap().len();
        let (record_start, record_len) = newest_record(&mut blob, len).expect("its record").span();
        // The key copy, the live chunk, then its record: no dead ciphertext.
        assert_eq!(
            record_start,
            KEY_COPY_LEN + cipher_len(b"generation-two".len() as u32) as u64
        );
        assert_eq!(record_start + record_len, len);
        let reopened = open_store(&dir, PW).unwrap();
        let got = read_logical_file(&dir, &reopened.keys, &reopened.index, "notes.txt").unwrap();
        assert_eq!(got, b"generation-two");
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_blob_is_refused_and_the_target_stays() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        write_logical_file(
            &dir,
            &opened.keys,
            &mut opened.index,
            "notes.txt",
            b"generation-one",
        )
        .unwrap();
        flush_index(&dir, &mut opened).unwrap();
        let file_id = opened.index.find("notes.txt").unwrap().as_file().unwrap().0;
        let blob = blob_path(&dir, file_id).unwrap();
        crate::host_fs::remove_file(&blob).unwrap();
        let target = tmp.path().join("outside.txt");
        crate::host_fs::write(&target, b"do-not-touch").unwrap();
        std::os::unix::fs::symlink(&target, &blob).unwrap();
        let err = write_logical_range(
            &dir,
            &opened.keys,
            &mut opened.index,
            "notes.txt",
            0,
            b"generation-two",
        )
        .unwrap_err();
        assert!(
            matches!(
                err,
                UprivError::VaultFileUnreadable {
                    problem: FileProblem::Damaged,
                    ..
                }
            ),
            "{err}"
        );
        assert_eq!(crate::host_fs::read(&target).unwrap(), b"do-not-touch");
    }
}
