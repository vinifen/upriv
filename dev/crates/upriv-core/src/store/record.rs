//! Recovery records: each blob's own copy of its file's entry in the index.
//!
//! The index is the only authority on what a file holds, and nothing here is
//! read by an open, a read, a write, or an export. A record serves only the
//! person who holds the password, when the index cannot: a blob no index
//! names (moved to `unclaimed/`) names itself, and a vault whose two index
//! files are both lost is rebuilt from its blobs (`vault::rebuild`).
//!
//! A record is the file's [`VaultNode`] as the seal that names it is about to
//! seal it, with the vault's identity, that seal's number, and when it was
//! written. It is appended to the blob after the chunks it describes, so each
//! chunk it names lies before it, and it is flushed with the blob before the
//! index that names that entry ([`super::chunk::StagedBlobs`]).
//!
//! A blob gets one at the seal that first names it (a whole-file write, an
//! import, a pack, a copy), and one at the close of each session that wrote to
//! it after that. A record lists every chunk, so writing one at every seal
//! would cost a large file copied through the mounted folder a new full list
//! per batch. Between those two moments the newest record describes the file
//! as its last close left it. Records are never rewritten: a rename or a move
//! writes nothing to the blob, so a record keeps the path its file had when
//! it was written. Packing drops the old records with the old blob.
//!
//! On disk a record is followed by a footer, the only part readable without
//! the key:
//!
//! ```text
//! magic "UPRR" | seq u32 LE | record length u32 LE | end of the previous footer u64 LE
//! ```
//!
//! The newest record ends at the blob's last byte; the previous one ends where
//! its footer says. It is sealed with the record key of the keyring's write
//! key at the time it is written ([`super::keys`]), and a reader tries the
//! keys it holds, newest first. Its AAD binds the vault, the blob's file id,
//! and `seq` ([`super::header::record_aad`]), so a record copied into another
//! vault, blob, or place in the chain does not open. A record is decrypted
//! before any of it is parsed, then checked against the vault and its blob
//! before recovery uses it.
//!
//! Recovery may get older data than the vault last held, since someone with
//! the disk can put back an older blob with its older record. That is why
//! records never serve a normal read, and why a rebuild runs only when the
//! person asks for it.
//!
//! In a vault that hides its file sizes ([`VaultIndex::hide_sizes`]), each
//! record's plaintext is padded so its sealed length is a Padmé value, and
//! random filler goes before it, so the blob ends on a Padmé length
//! ([`append_record`]). The file's entry says where that filler starts
//! ([`VaultNode::filler_at`]). A close puts a padded blob's new record in
//! place of its old one when it fits, so editing the file keeps its size
//! ([`swap_records`]).

use crate::host_fs::HostFsQuery;
use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use rand::RngCore;
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::aead::{decrypt_xchacha, encrypt_xchacha, XCHACHA_NONCE_LEN, XCHACHA_TAG_LEN};
use super::chunk::{
    blob_file_id, blob_path, chunk_count, chunk_plain_len, cipher_len, validate_logical_path,
};
use super::header::{record_aad, CHUNK_SIZE};
use super::index::{VaultIndex, VaultNode};
use super::key_copy::KEY_COPY_LEN;
use super::keys::Keyring;
use super::padme::{padded_len, padme};
use crate::error::{Result, UprivError};
use crate::failure::io_is_disk_read;
use crate::logging::{log_event, LogLevel};

/// Bytes of the footer after each record.
pub(crate) const FOOTER_LEN: u64 = 20;
const FOOTER_MAGIC: [u8; 4] = *b"UPRR";
/// Longest record written or read. Anything longer is not a record.
const MAX_RECORD_LEN: u64 = 64 * 1024 * 1024;
/// Bytes a file's entry takes for each of its chunks, at most: the version,
/// the id of the key, and the offset, in a blob of less than 10 TB.
const RECORD_CHUNK_LEN: u64 = 44;
/// Bytes a file's entry takes beyond its chunks, at most. Its path is the only
/// part with no fixed length.
const RECORD_FILE_LEN: u64 = 64 * 1024;
/// The largest file whose entry fits in a record, about 400 GB. An import
/// writes a file's record before the index names it, so it takes none larger.
pub(crate) const LARGEST_RECORDED_FILE: u64 =
    (MAX_RECORD_LEN - SEALED_RECORD_OVERHEAD - RECORD_FILE_LEN) / RECORD_CHUNK_LEN
        * CHUNK_SIZE as u64;
/// Bytes a scan for a record reads at a time ([`read_record`]).
const SCAN_WINDOW: u64 = 1024 * 1024;
/// Bytes a seal adds to a record's plaintext: its nonce and its tag.
const SEALED_RECORD_OVERHEAD: u64 = (XCHACHA_NONCE_LEN + XCHACHA_TAG_LEN) as u64;
/// Smallest valid sealed JSON record (`nonce + tag + "{}"`).
const MIN_RECORD_LEN: u64 = SEALED_RECORD_OVERHEAD + 2;
/// Maximum chain links walked from the tail of one blob before stopping.
const MAX_CHAIN_HOPS: usize = 256;
/// Maximum failed `UPRR` scan candidates tried on one blob (bounds DoS).
const MAX_SCAN_FAILED_CANDIDATES: usize = 256;
/// Floor for total failed candidate bytes read during one blob scan.
const MIN_SCAN_FAILED_BYTES: u64 = 64 * 1024 * 1024;
/// Most filler written at a time.
const FILLER_PIECE: u64 = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Footer {
    seq: u32,
    /// Bytes of the record before this footer.
    len: u32,
    /// Where the previous record's footer ends; 0 when there is none.
    prev_end: u64,
}

impl Footer {
    fn encode(self) -> [u8; FOOTER_LEN as usize] {
        let mut out = [0u8; FOOTER_LEN as usize];
        out[0..4].copy_from_slice(&FOOTER_MAGIC);
        out[4..8].copy_from_slice(&self.seq.to_le_bytes());
        out[8..12].copy_from_slice(&self.len.to_le_bytes());
        out[12..20].copy_from_slice(&self.prev_end.to_le_bytes());
        out
    }

    /// A footer ending at `end`, when those bytes are one: the magic, a
    /// length that fits before it, and a previous end before its record.
    fn decode(bytes: &[u8; FOOTER_LEN as usize], end: u64) -> Option<Self> {
        if bytes[0..4] != FOOTER_MAGIC {
            return None;
        }
        let seq = u32::from_le_bytes(bytes[4..8].try_into().ok()?);
        let len = u32::from_le_bytes(bytes[8..12].try_into().ok()?);
        let prev_end = u64::from_le_bytes(bytes[12..20].try_into().ok()?);
        let start = end.checked_sub(FOOTER_LEN + u64::from(len))?;
        if seq == 0
            || u64::from(len) < MIN_RECORD_LEN
            || u64::from(len) > MAX_RECORD_LEN
            || prev_end > start
        {
            return None;
        }
        Some(Self { seq, len, prev_end })
    }

    /// Where the record before this footer starts, the footer ending at `end`.
    fn record_start(self, end: u64) -> u64 {
        end - FOOTER_LEN - u64::from(self.len)
    }
}

/// The footer that ends `end` bytes into the blob that starts `base` bytes
/// into `file`, when those bytes are one. A blob is the whole file, at 0, or
/// an entry of a Stored zip.
fn footer_at<R: Read + Seek>(file: &mut R, base: u64, end: u64) -> Option<Footer> {
    if end < FOOTER_LEN {
        return None;
    }
    let mut bytes = [0u8; FOOTER_LEN as usize];
    file.seek(SeekFrom::Start(base.checked_add(end - FOOTER_LEN)?))
        .ok()?;
    file.read_exact(&mut bytes).ok()?;
    Footer::decode(&bytes, end)
}

/// The newest record of a blob, as the footer its last bytes end with tells.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct NewestRecord {
    /// Where it starts.
    pub start: u64,
    /// Its length, footer included.
    pub len: u64,
    seq: u32,
    /// Where the record before it ends; 0 when there is none.
    prev_end: u64,
}

impl NewestRecord {
    /// `(start, len)`, footer included.
    pub(crate) fn span(self) -> (u64, u64) {
        (self.start, self.len)
    }

    /// The filler before this record, `(start, end)`, for a blob whose entry
    /// says it starts at `filler_at`: from there to this record's start. Only
    /// when the record before this one ends at or before `filler_at`;
    /// otherwise something else lies in between (a record a cut-off swap or
    /// resize left, or a filler start an index sealed before this record
    /// was written), and none of it counts as filler. `None` too for a blob
    /// with no filler.
    pub(crate) fn filler(self, filler_at: Option<u64>) -> Option<(u64, u64)> {
        let at = filler_at?;
        (self.prev_end <= at && at <= self.start).then_some((at, self.start))
    }
}

/// The newest record of a blob `len` bytes long. Read from the footer
/// alone, with no key: chunk placement keeps off it, and the waste measure
/// and the overwrites leave it and its filler out. `None` when the blob does
/// not end with a record.
pub(crate) fn newest_record<R: Read + Seek>(file: &mut R, len: u64) -> Option<NewestRecord> {
    let footer = footer_at(file, 0, len)?;
    let start = footer.record_start(len);
    Some(NewestRecord {
        start,
        len: len - start,
        seq: footer.seq,
        prev_end: footer.prev_end,
    })
}

/// Every record of a blob `len` bytes long that starts `base` bytes into
/// `file`, footer included, as `(start, len)` from the blob's start, newest
/// first: the one its last bytes end with, then each one a footer links to,
/// until a footer does not read. Read from the footers alone, with no key,
/// for a delete that overwrites them all (`vault::erase`). `None` when the
/// blob does not end with a record.
pub(crate) fn record_chain<R: Read + Seek>(
    file: &mut R,
    base: u64,
    len: u64,
) -> Option<Vec<(u64, u64)>> {
    let mut spans = Vec::new();
    let mut end = len;
    // Each footer's previous end lies before its record, so the walk only
    // goes back.
    while let Some(footer) = footer_at(file, base, end) {
        let start = footer.record_start(end);
        spans.push((start, end - start));
        if footer.prev_end == 0 {
            break;
        }
        end = footer.prev_end;
    }
    (!spans.is_empty()).then_some(spans)
}

/// What a record says about its blob.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BlobRecord {
    /// The file's entry as its last save sealed it, with the path it had then.
    pub node: VaultNode,
    /// The number of the seal it was written for (`VaultIndex::saves`).
    pub save: u64,
    /// When it was written, UTC milliseconds. Breaks a tie of `save`.
    pub written_at: u64,
}

/// The sealed payload. Field order is free: this is encrypted, not AAD.
#[derive(Serialize, Deserialize)]
struct RecordPayload {
    vault: Uuid,
    save: u64,
    written_at: u64,
    node: VaultNode,
}

/// The tree a seal is about to write, and the keyring its records and key
/// copies come from. Writing a record sets where its blob's filler starts
/// in the same tree ([`VaultNode::filler_at`]), so the two never disagree.
pub(crate) struct Records<'a> {
    pub keys: &'a Keyring,
    pub index: &'a mut VaultIndex,
}

/// What [`append_records`] wrote.
#[derive(Debug, Default)]
pub(crate) struct Appended {
    /// The blobs that got a record.
    pub recorded: Vec<PathBuf>,
    /// The blobs a file with data names whose record could not be written.
    pub failed: Vec<PathBuf>,
}

/// Append a record to each blob at `blobs` that a file of `records.index`
/// names, describing that file as the next seal writes it, padded when the
/// vault hides its sizes; each file's entry then says where its filler
/// starts. A blob no file names gets none. A record that cannot be written
/// is logged and skipped: it only adds a way back, so the seal never fails
/// for one.
pub(crate) fn append_records(records: &mut Records<'_>, blobs: &[PathBuf]) -> Appended {
    let mut appended = Appended::default();
    if blobs.is_empty() {
        return appended;
    }
    let by_id: HashMap<&str, &PathBuf> = blobs
        .iter()
        .filter_map(|path| Some((blob_file_id(path)?, path)))
        .collect();
    let save = records.index.saves.saturating_add(1);
    let hide_sizes = records.index.hide_sizes;
    let mut written: Vec<(String, String, Written)> = Vec::new();
    for node in records.index.nodes() {
        let Some((file_id, size, _)) = node.as_file() else {
            continue;
        };
        let Some(&path) = by_id.get(file_id) else {
            continue;
        };
        if size == 0 {
            continue;
        }
        let known = records.index.writes.records.get(file_id).copied();
        match append_record(path, records.keys, node, save, known, hide_sizes) {
            Ok(record) => {
                #[cfg(all(test, debug_assertions))]
                assert_eq!(
                    read_record(path, file_id, records.keys, false)
                        .map(|read| (read.node.kind, read.node.filler_at)),
                    Some((node.kind.clone(), record.filler_at)),
                    "a record reads back as the entry it was written from"
                );
                appended.recorded.push(path.clone());
                written.push((node.path.clone(), file_id.to_string(), record));
            }
            Err(_) => appended.failed.push(path.clone()),
        }
    }
    for (path, file_id, record) in written {
        if let Some(node) = records.index.find_mut(&path) {
            node.filler_at = record.filler_at;
        }
        if record.unlinked {
            records.index.list_rewritten(&file_id);
        }
    }
    if !appended.failed.is_empty() {
        log_record_failed(&blobs[0], appended.failed.len());
    }
    appended
}

/// Append the first record of a blob an import made ahead of the session
/// lock, before the flush that makes its chunks durable, so that one flush
/// covers both, padded when `hide_sizes`. `node` is the entry the import is
/// about to name and `save` the number the session's next seal had when the
/// import began the file. Returns where the blob's filler starts, for that
/// entry ([`VaultNode::filler_at`]). A failure prevents publication.
pub(super) fn record_made_blob(
    path: &Path,
    file: &mut crate::host_fs::File,
    keys: &Keyring,
    node: &VaultNode,
    save: u64,
    hide_sizes: bool,
) -> Result<Option<u64>> {
    let appended = append_to(file, keys, node, save, None, hide_sizes);
    if appended.is_err() {
        log_record_failed(path, 1);
    }
    appended.map(|written| written.filler_at)
}

/// `count` records of the vault that holds the blob at `blob` were not written.
fn log_record_failed(blob: &Path, count: usize) {
    let id = blob
        .ancestors()
        .nth(4)
        .and_then(Path::file_name)
        .and_then(|name| name.to_str())
        .unwrap_or("");
    let count = count.to_string();
    log_event(
        LogLevel::Warn,
        "vault_blob_record_failed",
        &[("id", id), ("count", count.as_str())],
    );
}

/// Append a record of `node` to its blob at `path`, after everything in it,
/// sealed with the write key's record key. The caller flushes the blob with
/// the seal that names `node`. The file's problem mark is the vault's state,
/// not the file's, and is left out.
///
/// With `hide_sizes`, random filler goes first, so the blob ends on a Padmé
/// length, and the record's plaintext is padded so its sealed length is one
/// too ([`Written`]).
///
/// It links to the blob's newest record: the one its last bytes end with, or,
/// once the session wrote chunks after it, `known` (`(start, length)`, as
/// [`newest_record`] gave it), so a reader can fall back along the chain.
/// The blob's first padded record (`node` has no filler yet) links to none:
/// the records before it were written while the vault showed its sizes, and
/// where one ends tells the size the file had.
pub(crate) fn append_record(
    path: &Path,
    keys: &Keyring,
    node: &VaultNode,
    save: u64,
    known: Option<(u64, u64)>,
    hide_sizes: bool,
) -> Result<Written> {
    let mut file = crate::paths::open_nofollow(path, crate::paths::NofollowMode::ReadWrite)?;
    append_to(&mut file, keys, node, save, known, hide_sizes)
}

fn append_to(
    file: &mut crate::host_fs::File,
    keys: &Keyring,
    node: &VaultNode,
    save: u64,
    known: Option<(u64, u64)>,
    hide_sizes: bool,
) -> Result<Written> {
    let Some((file_id, _, _)) = node.as_file() else {
        return Err(record_error("only a file has a record"));
    };
    #[cfg(test)]
    if take_failed_record_append() {
        return Err(record_error("test: record append failed"));
    }
    let len = file.metadata()?.len();
    let known_end = known
        .and_then(|(start, record_len)| start.checked_add(record_len))
        .filter(|end| *end <= len);
    let previous = footer_at(file, 0, len)
        .map(|footer| (footer, len))
        .or_else(|| known_end.and_then(|end| footer_at(file, 0, end).map(|footer| (footer, end))));
    let unlinked = hide_sizes && node.filler_at.is_none() && previous.is_some();
    let (seq, prev_end) = match previous {
        Some((footer, _)) if unlinked => (footer.seq.saturating_add(1), 0),
        Some((footer, end)) => (footer.seq.saturating_add(1), end),
        None => (1, 0),
    };
    let filler_at = hide_sizes.then_some(len);
    let mut entry = node.clone();
    entry.problem = None;
    entry.filler_at = filler_at;
    let sealed = seal_record(keys, entry, file_id, seq, save, hide_sizes)?;
    let record_len = sealed.len() as u64 + FOOTER_LEN;
    let appended = (|| {
        file.seek(SeekFrom::Start(len))?;
        #[cfg(test)]
        failed_record_write(file)?;
        if hide_sizes {
            let end = padme(len.saturating_add(record_len));
            write_filler(file, end - len - record_len)?;
        }
        file.write_all(&with_footer(sealed, seq, prev_end))
    })();
    if let Err(error) = appended {
        // A drive with no room left stops the write part way: the blob is
        // cut back to its length, so it still ends with its newest record.
        let _ = file.set_len(len);
        return Err(error.into());
    }
    Ok(Written {
        filler_at,
        unlinked,
    })
}

/// What [`append_record`] wrote, for the file's entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Written {
    /// Where the filler before the record starts, the blob's length before
    /// it ([`VaultNode::filler_at`]); `None` without Hide file sizes.
    pub filler_at: Option<u64>,
    /// The blob's first padded record, linked to none of the records before
    /// it. They stay in the blob, so it joins the rewritten list
    /// ([`VaultIndex::list_rewritten`]): a close that overwrites goes over
    /// them as dead spans, and the slot rule never takes them for gone.
    pub unlinked: bool,
}

/// `entry` as the record `seq` of the blob `file_id`, written for the seal
/// numbered `save`, sealed with the write key's record key. With
/// `hide_sizes` its plaintext is padded with spaces, which the parser skips,
/// so the sealed record's length is a Padmé value.
fn seal_record(
    keys: &Keyring,
    entry: VaultNode,
    file_id: &str,
    seq: u32,
    save: u64,
    hide_sizes: bool,
) -> Result<Vec<u8>> {
    let json = Zeroizing::new(
        serde_json::to_vec(&RecordPayload {
            vault: keys.identity(),
            save,
            written_at: crate::time::unix_millis(),
            node: entry,
        })
        .map_err(|error| record_error(&format!("record serialize: {error}")))?,
    );
    let payload = if hide_sizes {
        let len = padded_len(json.len() as u64, SEALED_RECORD_OVERHEAD) as usize;
        // A buffer of its own, sized once, so no copy of the entry is left
        // behind unwiped.
        let mut padded = Zeroizing::new(Vec::with_capacity(len));
        padded.extend_from_slice(&json);
        padded.resize(len, b' ');
        padded
    } else {
        json
    };
    let sealed = encrypt_xchacha(
        keys.write_record(),
        &payload,
        &record_aad(keys.identity(), file_id, seq)?,
    )?;
    if sealed.len() as u64 > MAX_RECORD_LEN {
        return Err(record_error("record too large"));
    }
    Ok(sealed)
}

/// `sealed` with the footer that makes it the record `seq`, the one before
/// it ending at `prev_end`.
fn with_footer(mut sealed: Vec<u8>, seq: u32, prev_end: u64) -> Vec<u8> {
    let footer = Footer {
        seq,
        len: sealed.len() as u32,
        prev_end,
    };
    sealed.extend_from_slice(&footer.encode());
    sealed
}

/// `len` random bytes where `out` stands, a piece at a time: filler that
/// looks like the ciphertext around it.
fn write_filler(out: &mut impl Write, len: u64) -> std::io::Result<()> {
    let mut piece = vec![0u8; len.min(FILLER_PIECE) as usize];
    let mut left = len;
    while left > 0 {
        let n = left.min(FILLER_PIECE) as usize;
        rand::rngs::OsRng.fill_bytes(&mut piece[..n]);
        out.write_all(&piece[..n])?;
        left -= n as u64;
    }
    Ok(())
}

/// What [`swap_records`] did with the blobs it was given.
#[derive(Debug, Default)]
pub(crate) struct Swapped {
    /// Each holds its new record in place of its old one.
    pub swapped: Vec<PathBuf>,
    /// A write or a flush failed: what the blob holds on the disk is not
    /// known, so its files are copied to a new blob before a seal names it.
    pub failed: Vec<PathBuf>,
    /// Each keeps its old record and gets its new one appended
    /// ([`append_records`]).
    pub to_append: Vec<PathBuf>,
    /// The new record could not be sealed, or its first write failed: the
    /// blob is as it was, with its old record.
    pub unrecorded: Vec<PathBuf>,
}

/// Give each padded blob of `blobs` that a file of `records.index` names
/// its new record, for the seal of a close, in place of its old one: the
/// blob keeps its length and its filler, so editing the file never makes
/// its blob grow by a new filler. Three steps, each made durable for every
/// blob of a batch before the next:
///
/// 1. the new record after the old one, linked to it;
/// 2. random bytes over the old record, and the new record again where the
///    blob ends, linked to the record before the old one;
/// 3. the copy past the blob's end cut off.
///
/// After each step the blob ends with a record whose chain reads, and until
/// the cut its newest record links past the filler's start, so nothing
/// takes what lies between for filler ([`NewestRecord::filler`]). A blob
/// joins only when the new record fits between its filler's start and its
/// end, and its last bytes are the record its filler ends with; the others
/// are handed back for [`append_records`].
pub(crate) fn swap_records(records: &Records<'_>, blobs: Vec<PathBuf>) -> Swapped {
    let mut swapped = Swapped::default();
    let save = records.index.saves.saturating_add(1);
    let mut by_id: HashMap<String, PathBuf> = HashMap::with_capacity(blobs.len());
    for path in blobs {
        match blob_file_id(&path).map(str::to_string) {
            Some(file_id) => {
                by_id.insert(file_id, path);
            }
            None => swapped.to_append.push(path),
        }
    }
    let mut named: Vec<(PathBuf, &VaultNode)> = Vec::new();
    for node in records.index.nodes() {
        let Some((file_id, size, _)) = node.as_file() else {
            continue;
        };
        let Some(path) = by_id.remove(file_id) else {
            continue;
        };
        if size == 0 || node.filler_at.is_none() {
            swapped.to_append.push(path);
        } else {
            named.push((path, node));
        }
    }
    swapped.to_append.extend(by_id.into_values());
    let mut named = named.into_iter().peekable();
    while named.peek().is_some() {
        let mut batch = Vec::new();
        for (path, node) in named.by_ref().take(crate::vault::wipe::BATCH_FILES) {
            match plan_swap(path, records.keys, node, save) {
                Plan::Swap(swap) => batch.push(swap),
                Plan::Append(path) => swapped.to_append.push(path),
                Plan::Unsealed(path) => swapped.unrecorded.push(path),
            }
        }
        run_swaps(batch, &mut swapped);
    }
    if let Some(first) = swapped.unrecorded.first() {
        log_record_failed(first, swapped.unrecorded.len());
    }
    #[cfg(all(test, debug_assertions))]
    for path in &swapped.swapped {
        let file_id = blob_file_id(path).expect("a blob of data/");
        let node = records
            .index
            .nodes()
            .iter()
            .find(|node| node.as_file().is_some_and(|(id, _, _)| id == file_id));
        assert_eq!(
            read_record(path, file_id, records.keys, false).map(|record| record.node.kind),
            node.map(|node| node.kind.clone()),
            "a swapped record reads back as the entry it was written from"
        );
    }
    swapped
}

/// What [`swap_records`] does with one blob.
enum Plan {
    Swap(Swap),
    Append(PathBuf),
    Unsealed(PathBuf),
}

/// A new record [`swap_records`] puts in place of the one its blob ends with.
struct Swap {
    path: PathBuf,
    file: crate::host_fs::File,
    /// The blob's length, which it keeps.
    end: u64,
    /// Where the old record starts.
    old_start: u64,
    sealed: Vec<u8>,
    seq: u32,
    /// Where the record before the old one ends.
    prev_end: u64,
}

impl Swap {
    /// The new record's length, footer included.
    fn len(&self) -> u64 {
        self.sealed.len() as u64 + FOOTER_LEN
    }

    /// Write step `step`, 1 to 3, of the swap.
    fn write(&mut self, step: u8) -> std::io::Result<()> {
        match step {
            1 => {
                self.file.seek(SeekFrom::Start(self.end))?;
                #[cfg(test)]
                failed_record_write(&mut self.file)?;
                self.file
                    .write_all(&with_footer(self.sealed.clone(), self.seq, self.end))
            }
            2 => {
                let at = self.end - self.len();
                if at > self.old_start {
                    self.file.seek(SeekFrom::Start(self.old_start))?;
                    write_filler(&mut self.file, at - self.old_start)?;
                }
                self.file.seek(SeekFrom::Start(at))?;
                self.file
                    .write_all(&with_footer(self.sealed.clone(), self.seq, self.prev_end))
            }
            _ => self.file.set_len(self.end),
        }
    }
}

/// The swap of the blob at `path`, the file `node`'s, for the seal numbered
/// `save`, when the new record fits ([`swap_records`]).
fn plan_swap(path: PathBuf, keys: &Keyring, node: &VaultNode, save: u64) -> Plan {
    let (Some((file_id, _, _)), Some(filler_at)) = (node.as_file(), node.filler_at) else {
        return Plan::Append(path);
    };
    let Ok(mut file) = crate::paths::open_nofollow(&path, crate::paths::NofollowMode::ReadWrite)
    else {
        return Plan::Append(path);
    };
    let Ok(end) = file.metadata().map(|meta| meta.len()) else {
        return Plan::Append(path);
    };
    let Some(old) =
        newest_record(&mut file, end).filter(|old| old.filler(Some(filler_at)).is_some())
    else {
        return Plan::Append(path);
    };
    #[cfg(test)]
    if take_failed_record_append() {
        return Plan::Unsealed(path);
    }
    let seq = old.seq.saturating_add(1);
    let mut entry = node.clone();
    entry.problem = None;
    let Ok(sealed) = seal_record(keys, entry, file_id, seq, save, true) else {
        return Plan::Unsealed(path);
    };
    let swap = Swap {
        path,
        file,
        end,
        old_start: old.start,
        sealed,
        seq,
        prev_end: old.prev_end,
    };
    if filler_at.saturating_add(swap.len()) > end {
        return Plan::Append(swap.path);
    }
    Plan::Swap(swap)
}

/// Each step of every swap of `batch`, made durable for all of them before
/// the next. A blob whose write or flush fails stops where it is, except a
/// write of the first step: that step only adds bytes after the blob's end,
/// so the blob, cut back to its length, is as it was, keeps its old record,
/// and is unrecorded, as a blob whose record append failed. A drive with no
/// room left fails that write, and a close goes on.
fn run_swaps(batch: Vec<Swap>, swapped: &mut Swapped) {
    let mut live = batch;
    for step in 1..=swap_steps() {
        let mut wrote = Vec::with_capacity(live.len());
        for mut swap in live {
            match swap.write(step) {
                Ok(()) => wrote.push(swap),
                Err(_) if step == 1 && swap.file.set_len(swap.end).is_ok() => {
                    swapped.unrecorded.push(swap.path);
                }
                Err(_) => swapped.failed.push(swap.path),
            }
        }
        if make_swaps_durable(&wrote).is_err() {
            swapped
                .failed
                .extend(wrote.into_iter().map(|swap| swap.path));
            return;
        }
        live = wrote;
    }
    swapped
        .swapped
        .extend(live.into_iter().map(|swap| swap.path));
}

/// Every blob of `swaps` on the disk: the local ones with one flush of the
/// drive's cache ([`crate::vault::wipe::make_durable`]), one a storage-access
/// folder holds on its own.
fn make_swaps_durable(swaps: &[Swap]) -> std::io::Result<()> {
    #[cfg(test)]
    if !swaps.is_empty() && crate::paths::take_failed_file_flush() {
        return Err(std::io::Error::other("test: file flush failed"));
    }
    let local = crate::vault::wipe::flush_remote(swaps.iter().map(|swap| &swap.file))?;
    crate::vault::wipe::make_durable(&local)
}

/// How many steps of a swap run: all three, unless a test cuts them short
/// ([`cut_swaps_after`]).
fn swap_steps() -> u8 {
    #[cfg(test)]
    {
        SWAP_STEPS.with(std::cell::Cell::get)
    }
    #[cfg(not(test))]
    {
        3
    }
}

/// Take the filler out of the blob at `path`, whose entry says it starts at
/// `filler_at`, for a vault that shows its sizes: its newest record moves to
/// `filler_at`, and the blob is cut right after it. `flush` makes each step
/// durable before the next:
///
/// 1. a copy of the newest record after it, linked to it;
/// 2. the record at `filler_at`, linked to the first record of the chain
///    that ends at or before it;
/// 3. the cut.
///
/// Until the cut the blob ends with a record whose chain reads and that
/// links past `filler_at`, so nothing takes the record there for filler
/// ([`NewestRecord::filler`]). Nothing moves when the newest record starts
/// at `filler_at` already, or before it, or the blob does not end with one:
/// there is no filler to take out.
pub(crate) fn drop_filler(
    path: &Path,
    filler_at: u64,
    flush: &mut dyn FnMut() -> Result<()>,
) -> Result<()> {
    let mut file = crate::paths::open_nofollow(path, crate::paths::NofollowMode::ReadWrite)?;
    let end = file.metadata()?.len();
    let Some(newest) = newest_record(&mut file, end).filter(|newest| newest.start > filler_at)
    else {
        return Ok(());
    };
    let mut sealed = vec![0u8; (newest.len - FOOTER_LEN) as usize];
    file.seek(SeekFrom::Start(newest.start))?;
    file.read_exact(&mut sealed)?;
    let link = link_at_or_before(&mut file, newest, filler_at);
    let copied = (|| {
        file.seek(SeekFrom::Start(end))?;
        #[cfg(test)]
        failed_record_write(&mut file)?;
        file.write_all(&with_footer(sealed.clone(), newest.seq, end))
    })();
    if let Err(error) = copied {
        // A drive with no room left stops the write part way: the blob is
        // cut back, so it still ends with its record.
        let _ = file.set_len(end);
        return Err(error.into());
    }
    flush()?;
    file.seek(SeekFrom::Start(filler_at))?;
    file.write_all(&with_footer(sealed, newest.seq, link))?;
    flush()?;
    file.set_len(filler_at + newest.len)?;
    flush()
}

/// Where the first record behind `newest` that ends at or before `at`
/// ends, walking its chain back; 0 when none does, or a footer on the way
/// does not read.
fn link_at_or_before<R: Read + Seek>(file: &mut R, newest: NewestRecord, at: u64) -> u64 {
    let mut end = newest.prev_end;
    // Each footer's link lies before its record, so the walk only goes back.
    while end > at {
        match footer_at(file, 0, end) {
            Some(footer) => end = footer.prev_end,
            None => return 0,
        }
    }
    end
}

/// The newest record of the blob `file_id` at `path` that opens and checks
/// out, walking back the chain past one that does not. The id is the blob's
/// name in `data/`; a blob in `unclaimed/` may carry a number after it.
/// `scan` also searches the blob from its end when the chain gives none:
/// chunks written after the last record by a session that did not close, or
/// an append a crash cut short. That reads up to the whole blob, so only a
/// rebuild asks for it. `None` when no record of the blob is usable.
pub(crate) fn read_record(
    path: &Path,
    file_id: &str,
    keys: &Keyring,
    scan: bool,
) -> Option<BlobRecord> {
    read_record_cancellable(path, file_id, keys, scan, &mut || Ok(()))
        .ok()
        .flatten()
}

/// [`read_record`] that checks `step` during chain walks and backwards scans so
/// a cancelled rebuild stops promptly even on large or adversarial blobs.
pub(crate) fn read_record_cancellable(
    path: &Path,
    file_id: &str,
    keys: &Keyring,
    scan: bool,
    step: &mut dyn FnMut() -> Result<()>,
) -> Result<Option<BlobRecord>> {
    let Ok(mut file) = crate::paths::open_nofollow(path, crate::paths::NofollowMode::Read) else {
        return Ok(None);
    };
    let Ok(len) = file.metadata().map(|meta| meta.len()) else {
        return Ok(None);
    };
    let mut end = len;
    let mut hops = 0usize;
    while hops < MAX_CHAIN_HOPS {
        step()?;
        let Some(footer) = footer_at(&mut file, 0, end) else {
            break;
        };
        if let Some(record) = open_record(&mut file, end, footer, keys, file_id) {
            return Ok(Some(record));
        }
        if footer.prev_end == 0 || footer.prev_end >= end {
            break;
        }
        end = footer.prev_end;
        hops += 1;
    }
    if !scan {
        return Ok(None);
    }
    scan_back(&mut file, len, keys, file_id, step)
}

/// Search the blob from its end for a footer whose record opens.
/// Caps failed candidate attempts and bytes read so crafted `UPRR` spam cannot
/// trigger quadratic disk I/O or AEAD work.
fn scan_back(
    file: &mut crate::host_fs::File,
    len: u64,
    keys: &Keyring,
    file_id: &str,
    step: &mut dyn FnMut() -> Result<()>,
) -> Result<Option<BlobRecord>> {
    let overlap = FOOTER_MAGIC.len() as u64 - 1;
    let failed_bytes_budget = len.saturating_mul(2).max(MIN_SCAN_FAILED_BYTES);
    let mut failed_candidates = 0usize;
    let mut failed_bytes = 0u64;
    let mut window = Vec::new();
    let mut window_end = len;
    while window_end >= FOOTER_LEN {
        step()?;
        let window_start = window_end.saturating_sub(SCAN_WINDOW);
        window.resize((window_end - window_start) as usize, 0);
        if file.seek(SeekFrom::Start(window_start)).is_err()
            || file.read_exact(&mut window).is_err()
        {
            return Ok(None);
        }
        for at in (0..window.len().saturating_sub(overlap as usize)).rev() {
            if window[at..].starts_with(&FOOTER_MAGIC) {
                let end = window_start + at as u64 + FOOTER_LEN;
                if end > len {
                    continue;
                }
                let footer = if at + FOOTER_LEN as usize <= window.len() {
                    let raw: [u8; FOOTER_LEN as usize] = window[at..at + FOOTER_LEN as usize]
                        .try_into()
                        .expect("footer slice length");
                    Footer::decode(&raw, end)
                } else {
                    footer_at(file, 0, end)
                };
                let Some(footer) = footer else {
                    continue;
                };
                if footer.record_start(end) < KEY_COPY_LEN {
                    continue;
                }
                step()?;
                if failed_candidates >= MAX_SCAN_FAILED_CANDIDATES
                    || failed_bytes.saturating_add(u64::from(footer.len)) > failed_bytes_budget
                {
                    return Ok(None);
                }
                if let Some(record) = open_record(file, end, footer, keys, file_id) {
                    return Ok(Some(record));
                }
                failed_candidates += 1;
                failed_bytes = failed_bytes.saturating_add(u64::from(footer.len));
            }
        }
        if window_start == 0 {
            break;
        }
        window_end = window_start + overlap;
    }
    Ok(None)
}

/// Decrypt the record before the footer ending at `end` with each key of
/// `keys`, newest first, then check it: it belongs to this vault and this
/// blob, its path is a valid store path, its chunk lists match its size,
/// every chunk it names lies between the key copy and the record, and so
/// does the start of its filler.
fn open_record(
    file: &mut crate::host_fs::File,
    end: u64,
    footer: Footer,
    keys: &Keyring,
    file_id: &str,
) -> Option<BlobRecord> {
    let start = footer.record_start(end);
    if start < KEY_COPY_LEN {
        return None;
    }
    let mut sealed = vec![0u8; footer.len as usize];
    file.seek(SeekFrom::Start(start)).ok()?;
    file.read_exact(&mut sealed).ok()?;
    let aad = record_aad(keys.identity(), file_id, footer.seq).ok()?;
    let plain = keys
        .records_newest_first()
        .find_map(|key| decrypt_xchacha(key, &sealed, &aad).ok())?;
    let payload: RecordPayload = serde_json::from_slice(&plain).ok()?;
    if payload.vault != keys.identity() {
        return None;
    }
    let node = payload.node;
    let (named_id, size, _) = node.as_file()?;
    let chunks = node.chunks()?;
    if named_id != file_id || validate_logical_path(&node.path).is_err() {
        return None;
    }
    let count = chunk_count(size, CHUNK_SIZE) as usize;
    if chunks.versions.len() != count || chunks.keys.len() != count || chunks.offsets.len() != count
    {
        return None;
    }
    let chunks_fit = chunks.offsets.iter().enumerate().all(|(index, offset)| {
        let sealed_len = cipher_len(chunk_plain_len(size, index as u32, CHUNK_SIZE)) as u64;
        *offset >= KEY_COPY_LEN
            && offset
                .checked_add(sealed_len)
                .is_some_and(|chunk_end| chunk_end <= start)
    });
    let filler_fits = node.filler_at.is_none_or(|at| at <= start);
    if !chunks_fit || !filler_fits || node.problem.is_some() {
        return None;
    }
    Some(BlobRecord {
        node,
        save: payload.save,
        written_at: payload.written_at,
    })
}

fn record_error(detail: &str) -> UprivError {
    UprivError::VaultStoreInvalid {
        path: std::path::PathBuf::from("data"),
        detail: detail.into(),
    }
}

/// A tree built from what names a store's blobs ([`rebuild_tree`]).
pub(crate) struct RebuiltTree {
    pub index: VaultIndex,
    /// Files placed in the tree.
    pub placed: usize,
    /// Of those, files a backup named because it is newer than the blob's
    /// record, or the blob has none.
    pub from_backups: usize,
    /// Blobs whose name a newer file took, or that cannot sit in the tree.
    pub left: usize,
    /// Blobs nothing names: no record opens, and no backup names them.
    pub unnamed: usize,
    /// Folders and empty files the newest backup gave back: they have no
    /// blob, so nothing else names them.
    pub empties: usize,
}

/// What a rebuild reads to name a store's blobs.
pub(crate) struct RebuildSources<'a> {
    pub keys: &'a Keyring,
    /// This vault's backup zips, newest first.
    pub backup_zips: &'a dyn Fn() -> Vec<PathBuf>,
}

/// One blob's file, as the newest thing that names it gives it.
struct Named {
    node: VaultNode,
    /// The save count of what named it: the record's seal, or the backup's tree.
    save: u64,
    /// Breaks a tie of `save`: when the record was written, or the file changed.
    at: u64,
    from_backup: bool,
}

/// Build the tree of the store at `store_dir` from what names each blob in
/// its `data/`: the newest record it carries, searched whole when its last
/// bytes are no record ([`read_record`]), and the newest backup zip whose
/// tree names it and whose first chunk opens from it. The one with the higher
/// save count wins, the backup on a tie, so a file renamed since its record
/// takes its name from the backup, and a blob with no record still comes
/// back. `step` runs before each blob and may stop the walk.
///
/// Files are placed newest first, by save count, then time. A file takes its
/// path, and each folder above it is made. A path a newer file took, or one
/// under a file, is left: that blob stays in `data/`, as does every blob
/// nothing names, and the next unlock moves them to `unclaimed/`. Nothing is
/// moved, rewritten, or deleted here. Folders and empty files have no blob:
/// those of the newest backup whose index opens come back where their paths
/// are free ([`place_empties`]), so a folder that was emptied or removed
/// after that backup may come back too. The tree's save count goes on from
/// the highest one it read.
pub(crate) fn rebuild_tree(
    store_dir: &Path,
    sources: &RebuildSources<'_>,
    step: &mut dyn FnMut() -> Result<()>,
) -> Result<RebuiltTree> {
    let blobs = one_blob_per_id(store_dir, list_blobs(store_dir)?);
    let mut records = Vec::with_capacity(blobs.len());
    for (path, file_id) in &blobs {
        step()?;
        records.push(read_record_cancellable(
            path,
            file_id,
            sources.keys,
            true,
            step,
        )?);
    }
    step()?;
    let backups = super::unclaimed::name_from_backups(&blobs, sources.keys, sources.backup_zips);
    let mut named: Vec<Named> = Vec::with_capacity(blobs.len());
    let mut unnamed = 0;
    for (record, backup) in records.into_iter().zip(backups.files) {
        let from_record = record.map(|record| Named {
            node: record.node,
            save: record.save,
            at: record.written_at,
            from_backup: false,
        });
        let from_backup = backup.map(|(save, node)| Named {
            at: node.modified_at,
            node,
            save,
            from_backup: true,
        });
        match (from_record, from_backup) {
            (Some(record), Some(backup)) if backup.save >= record.save => named.push(backup),
            (Some(record), _) => named.push(record),
            (None, Some(backup)) => named.push(backup),
            (None, None) => unnamed += 1,
        }
    }
    named.sort_by(|a, b| (b.save, b.at).cmp(&(a.save, a.at)));
    let mut index = VaultIndex::empty();
    index.saves = named.first().map_or(0, |newest| newest.save);
    let (mut placed, mut from_backups, mut left) = (0, 0, 0);
    for file in named {
        if place(&mut index, file.node) {
            placed += 1;
            from_backups += usize::from(file.from_backup);
        } else {
            left += 1;
        }
    }
    let empties = backups
        .newest
        .as_ref()
        .map_or(0, |tree| place_empties(&mut index, tree, &blobs));
    index
        .check_tree()
        .map_err(|problem| record_error(&format!("rebuilt tree: {problem}")))?;
    Ok(RebuiltTree {
        index,
        placed,
        from_backups,
        left,
        unnamed,
        empties,
    })
}

/// `blobs` with each file id once, since an id names one file: the blob in its
/// own place, or the first found. The next unlock looks at any other one.
fn one_blob_per_id(store_dir: &Path, mut blobs: Vec<(PathBuf, String)>) -> Vec<(PathBuf, String)> {
    let away = |path: &Path, id: &str| blob_path(store_dir, id).map_or(true, |own| own != path);
    blobs.sort_by_cached_key(|(path, id)| (id.clone(), away(path, id), path.clone()));
    blobs.dedup_by(|next, kept| next.1 == kept.1);
    blobs
}

/// Put each folder and empty file of `tree` into `index` where its path is
/// free, with the folders above it. An empty file whose id another file or a
/// blob of `blobs` holds stays out: an id names one file. Returns how many
/// came back, the folders made on the way not counted.
fn place_empties(index: &mut VaultIndex, tree: &VaultIndex, blobs: &[(PathBuf, String)]) -> usize {
    let mut taken: HashSet<String> = blobs.iter().map(|(_, id)| id.clone()).collect();
    taken.extend(
        index
            .nodes()
            .iter()
            .filter_map(|node| node.as_file().map(|(id, _, _)| id.to_string())),
    );
    let mut placed = 0;
    for node in tree.nodes() {
        let free = match node.as_file() {
            Some((id, 0, _)) => taken.insert(id.to_string()),
            Some(_) => false,
            None => node.is_dir(),
        };
        if !free {
            continue;
        }
        let mut node = node.clone();
        node.problem = None;
        if place(index, node) {
            placed += 1;
        }
    }
    placed
}

/// Put `node` in `index` with the folders above it, when its path is free and
/// every folder on the way is one. False leaves `index` as it was.
fn place(index: &mut VaultIndex, node: VaultNode) -> bool {
    if index.find(&node.path).is_some() {
        return false;
    }
    let mut made: Vec<String> = Vec::new();
    let mut folder = String::new();
    let parent = super::tree::parent_logical(&node.path).unwrap_or("");
    for part in parent.split('/').filter(|part| !part.is_empty()) {
        if !folder.is_empty() {
            folder.push('/');
        }
        folder.push_str(part);
        let fits = match index.find(&folder) {
            Some(existing) => existing.is_dir(),
            None => {
                let made_now = super::tree::mkdir_logical(index, &folder).is_ok();
                if made_now {
                    made.push(folder.clone());
                }
                made_now
            }
        };
        if !fits {
            for path in made.iter().rev() {
                index.remove(path);
            }
            return false;
        }
    }
    index.push(node);
    true
}

/// Every blob in the `data/` of `store_dir`, with its file id: a file named
/// `<id>.blob` in a shard folder of two hex digits, or right in `data/`, where
/// another program can have put it. Anything else is skipped, and so is what
/// the disk cannot list of a shard folder: its blobs stay where they are, for a
/// later unlock to find.
pub(crate) fn list_blobs(store_dir: &Path) -> Result<Vec<(PathBuf, String)>> {
    let data = store_dir.join(super::index::DATA_DIR_NAME);
    let entries = match crate::host_fs::read_dir(&data) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    let mut blobs = Vec::new();
    let mut add = |path: PathBuf| {
        if let Some(file_id) = blob_file_id(&path) {
            let file_id = file_id.to_string();
            blobs.push((path, file_id));
        }
    };
    for entry in entries {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.host_is_file() {
            add(entry.path());
        }
        let is_shard = entry.file_name().to_str().is_some_and(|name| {
            name.len() == 2 && name.bytes().all(|byte| byte.is_ascii_hexdigit())
        });
        if !is_shard || !kind.host_is_dir() {
            continue;
        }
        let children = match crate::host_fs::read_dir(entry.path()) {
            Ok(children) => children,
            Err(error) if io_is_disk_read(&error) => continue,
            Err(error) => return Err(error.into()),
        };
        for child in children {
            match child {
                Ok(child) => add(child.path()),
                Err(error) if io_is_disk_read(&error) => break,
                Err(error) => return Err(error.into()),
            }
        }
    }
    blobs.sort();
    Ok(blobs)
}

/// `record_len` bytes standing for a sealed record, then its footer, as the
/// `seq`-th record of a blob whose previous footer ends at `prev_end` (0 for
/// none): the footer chain a delete with no key reads, with no key to seal.
#[cfg(test)]
pub(crate) fn fake_record(seq: u32, record_len: u32, prev_end: u64) -> Vec<u8> {
    let mut bytes = vec![b'r'; record_len as usize];
    let footer = Footer {
        seq,
        len: record_len,
        prev_end,
    };
    bytes.extend_from_slice(&footer.encode());
    bytes
}

#[cfg(test)]
thread_local! {
    /// Record appends still to fail on this thread.
    static FAILED_RECORD_APPENDS: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
    /// How many steps of a swap run on this thread ([`swap_records`]).
    static SWAP_STEPS: std::cell::Cell<u8> = const { std::cell::Cell::new(3) };
    /// Record writes still to fail part way on this thread: an append's, or
    /// the first of a swap or of a filler's removal.
    static FAILED_RECORD_WRITES: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

/// Make the next `count` record writes on this thread (an append's, or the
/// first of a swap or of a filler's removal) fail part way, as a drive with no
/// room left stops them. Returns how many were left from the call before.
#[cfg(test)]
pub(crate) fn fail_record_writes(count: u32) -> u32 {
    FAILED_RECORD_WRITES.with(|left| left.replace(count))
}

/// Write part of a record at where `out` stands, then fail, when a test
/// asked for it.
#[cfg(test)]
fn failed_record_write(out: &mut impl Write) -> std::io::Result<()> {
    let fail = FAILED_RECORD_WRITES.with(|left| {
        let count = left.get();
        left.set(count.saturating_sub(1));
        count > 0
    });
    if fail {
        out.write_all(b"part of a record")?;
        return Err(std::io::Error::other("test: no space left on the drive"));
    }
    Ok(())
}

/// Make the swaps on this thread stop after `step` of their three, as a
/// crash right after that step's flush leaves them; 3 runs them whole.
#[cfg(test)]
pub(crate) fn cut_swaps_after(step: u8) {
    SWAP_STEPS.with(|steps| steps.set(step));
}

/// Make the next `count` record appends on this thread fail.
#[cfg(all(test, unix))]
pub(crate) fn fail_record_appends(count: u32) {
    FAILED_RECORD_APPENDS.with(|left| left.set(count));
}

#[cfg(test)]
fn take_failed_record_append() -> bool {
    FAILED_RECORD_APPENDS.with(|left| {
        let count = left.get();
        left.set(count.saturating_sub(1));
        count > 0
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::chunk::{blob_path, write_logical_file};
    use crate::store::index::FileProblem;
    use crate::store::{create_empty_store, open_store, OpenedStore};
    use crate::test_support::FAST_KDF;

    const PW: &[u8] = b"records-ok";

    struct Store {
        _tmp: tempfile::TempDir,
        dir: PathBuf,
        opened: OpenedStore,
    }

    impl Store {
        fn new() -> Self {
            let tmp = tempfile::tempdir().unwrap();
            let dir = tmp.path().join("vault").join(crate::paths::STORE_DIR_NAME);
            create_empty_store(&dir, PW, FAST_KDF).unwrap();
            let opened = open_store(&dir, PW).unwrap();
            Self {
                _tmp: tmp,
                dir,
                opened,
            }
        }

        /// A store whose records are padded, as a vault that hides its
        /// sizes writes them.
        fn padded() -> Self {
            let mut store = Self::new();
            store.opened.index.hide_sizes = true;
            store
        }

        /// Write `path` whole and record it, as the seal that names it does.
        /// Returns its blob and id.
        fn write(&mut self, path: &str, body: &[u8]) -> (PathBuf, String) {
            let opened = &mut self.opened;
            let (_, mutation) =
                write_logical_file(&self.dir, &opened.keys, &mut opened.index, path, body).unwrap();
            mutation.sync_before_index(&mut opened.records()).unwrap();
            let id = self.node(path).as_file().unwrap().0.to_string();
            (blob_path(&self.dir, &id).unwrap(), id)
        }

        fn node(&self, path: &str) -> &VaultNode {
            self.opened.index.find(path).unwrap()
        }

        fn read(&self, blob: &Path, id: &str, scan: bool) -> Option<BlobRecord> {
            read_record(blob, id, &self.opened.keys, scan)
        }

        /// Append `payload` as a record sealed with this vault's write key,
        /// bound to `id` and `seq`, the way [`append_record`] does.
        fn append_sealed(&self, blob: &Path, id: &str, seq: u32, payload: &[u8]) {
            let keys = &self.opened.keys;
            let sealed = encrypt_xchacha(
                keys.write_record(),
                payload,
                &record_aad(keys.identity(), id, seq).unwrap(),
            )
            .unwrap();
            let len = crate::host_fs::metadata(blob).unwrap().len();
            let mut bytes = crate::host_fs::read(blob).unwrap();
            let prev_end = if seq > 1 { len } else { 0 };
            bytes.extend_from_slice(&sealed);
            bytes.extend_from_slice(
                &Footer {
                    seq,
                    len: sealed.len() as u32,
                    prev_end,
                }
                .encode(),
            );
            crate::host_fs::write(blob, bytes).unwrap();
        }

        /// The record of `node` as a payload, with `edit` applied.
        fn payload(&self, node: &VaultNode, edit: impl FnOnce(&mut RecordPayload)) -> Vec<u8> {
            let mut payload = RecordPayload {
                vault: self.opened.header.content_identity,
                save: 9,
                written_at: 1,
                node: node.clone(),
            };
            edit(&mut payload);
            serde_json::to_vec(&payload).unwrap()
        }
    }

    fn tail(blob: &Path) -> u64 {
        let mut file = crate::paths::open_nofollow(blob, crate::paths::NofollowMode::Read).unwrap();
        let len = file.metadata().unwrap().len();
        newest_record(&mut file, len).map_or(len, |newest| newest.start)
    }

    #[test]
    fn a_record_reads_back_as_the_entry_its_seal_writes() {
        let mut store = Store::new();
        let (blob, id) = store.write("a.txt", b"first body");
        let record = store.read(&blob, &id, false).expect("its record");
        assert_eq!(&record.node, store.node("a.txt"));
        assert_eq!(record.save, store.opened.index.saves + 1);
        assert!(record.written_at > 0);
        // The record sits after the key copy and the one chunk it names.
        assert_eq!(
            tail(&blob),
            crate::store::KEY_COPY_LEN + cipher_len(10) as u64
        );
    }

    /// The footers give every record of a blob, newest first, with no key:
    /// in a file of its own, or inside a larger one as an entry of a Stored
    /// zip. A footer that does not read ends the chain, and a blob that does
    /// not end with one has none.
    #[test]
    fn the_record_chain_walks_every_footer_back_from_the_end() {
        let mut blob = vec![7u8; 5000];
        blob.extend(fake_record(1, 80, 0));
        blob.extend(vec![8u8; 3000]);
        blob.extend(fake_record(2, 200, 5100));
        let len = blob.len() as u64;
        let chain = record_chain(&mut std::io::Cursor::new(&blob), 0, len).unwrap();
        assert_eq!(chain, [(len - 220, 220), (5000, 100)]);

        let mut zip = vec![1u8; 333];
        zip.extend(&blob);
        zip.extend([2u8; 50]);
        assert_eq!(
            record_chain(&mut std::io::Cursor::new(&zip), 333, len),
            Some(chain)
        );

        let mut broken = vec![7u8; 5000];
        broken.extend(fake_record(1, 200, 4000));
        let broken_len = broken.len() as u64;
        assert_eq!(
            record_chain(&mut std::io::Cursor::new(&broken), 0, broken_len),
            Some(vec![(5000, 220)])
        );
        assert_eq!(
            record_chain(&mut std::io::Cursor::new(&blob[..5000]), 0, 5000),
            None
        );
    }

    #[test]
    fn a_problem_mark_stays_out_of_the_record() {
        let mut store = Store::new();
        let (blob, id) = store.write("a.txt", b"body");
        let mut node = store.node("a.txt").clone();
        node.problem = Some(FileProblem::Damaged);
        append_record(&blob, &store.opened.keys, &node, 4, None, false).unwrap();
        let record = store.read(&blob, &id, false).unwrap();
        assert_eq!(record.node.problem, None);
        assert_eq!(record.save, 4);
    }

    /// A copy of a blob in another shard folder, whose record gives another
    /// name: an id names one file, so the blob in its own place names it.
    #[test]
    fn a_blob_found_twice_gives_a_rebuild_one_file() {
        let mut store = Store::new();
        let (blob, _) = store.write("a.txt", b"body");
        let own = blob.parent().unwrap();
        let mut renamed = store.node("a.txt").clone();
        renamed.path = "b.txt".into();
        for name in ["00", "ff"] {
            if own.ends_with(name) {
                continue;
            }
            let other = own.with_file_name(name);
            crate::host_fs::create_dir_all(&other).unwrap();
            let copy = other.join(blob.file_name().unwrap());
            crate::host_fs::copy(&blob, &copy).unwrap();
            append_record(&copy, &store.opened.keys, &renamed, 7, None, false).unwrap();
        }

        let sources = RebuildSources {
            keys: &store.opened.keys,
            backup_zips: &Vec::new,
        };
        let rebuilt = rebuild_tree(&store.dir, &sources, &mut || Ok(())).unwrap();
        assert_eq!(rebuilt.placed, 1);
        assert!(rebuilt.index.find("a.txt").is_some());
        assert!(rebuilt.index.find("b.txt").is_none());
    }

    #[test]
    fn the_newest_record_wins_and_a_broken_one_falls_back_along_the_chain() {
        let mut store = Store::new();
        let (blob, id) = store.write("a.txt", b"body");
        let first = store.read(&blob, &id, false).unwrap();
        let mut renamed = store.node("a.txt").clone();
        renamed.path = "b.txt".into();
        append_record(&blob, &store.opened.keys, &renamed, 7, None, false).unwrap();
        let newest = store.read(&blob, &id, false).unwrap();
        assert_eq!((newest.node.path.as_str(), newest.save), ("b.txt", 7));

        // A byte of the newest record's ciphertext: its tag fails, and the
        // one before it is read through the footer's link.
        let mut bytes = crate::host_fs::read(&blob).unwrap();
        let at = bytes.len() - FOOTER_LEN as usize - 1;
        bytes[at] ^= 0x01;
        crate::host_fs::write(&blob, &bytes).unwrap();
        assert_eq!(store.read(&blob, &id, false), Some(first));
    }

    #[test]
    fn a_record_after_later_chunks_still_links_to_the_one_before() {
        let mut store = Store::new();
        let (blob, id) = store.write("a.txt", b"body");
        let first = store.read(&blob, &id, false).unwrap();
        let mut file =
            crate::paths::open_nofollow(&blob, crate::paths::NofollowMode::Read).unwrap();
        let len = file.metadata().unwrap().len();
        let span = newest_record(&mut file, len).map(NewestRecord::span);
        drop(file);
        // Chunks a session wrote after the record: the blob no longer ends with it.
        let mut bytes = crate::host_fs::read(&blob).unwrap();
        bytes.extend_from_slice(&[0x33; 100]);
        crate::host_fs::write(&blob, &bytes).unwrap();
        let node = store.node("a.txt").clone();
        append_record(&blob, &store.opened.keys, &node, 8, span, false).unwrap();
        assert_eq!(store.read(&blob, &id, false).unwrap().save, 8);

        // The newest broken: the chain still reaches the first, with no scan.
        let mut bytes = crate::host_fs::read(&blob).unwrap();
        let at = bytes.len() - FOOTER_LEN as usize - 1;
        bytes[at] ^= 0x01;
        crate::host_fs::write(&blob, &bytes).unwrap();
        assert_eq!(store.read(&blob, &id, false), Some(first));
    }

    #[test]
    fn a_record_moved_to_another_blob_or_place_in_the_chain_does_not_open() {
        let mut store = Store::new();
        let (a_blob, a_id) = store.write("a.txt", b"first");
        let (b_blob, b_id) = store.write("b.txt", b"second");
        let a_bytes = crate::host_fs::read(&a_blob).unwrap();
        let record = &a_bytes[tail(&a_blob) as usize..];

        // Onto another blob: the AAD binds the blob's id.
        let mut b_bytes = crate::host_fs::read(&b_blob).unwrap();
        b_bytes.truncate(tail(&b_blob) as usize);
        b_bytes.extend_from_slice(record);
        crate::host_fs::write(&b_blob, &b_bytes).unwrap();
        assert_eq!(store.read(&b_blob, &b_id, false), None);

        // Another place in the chain: the AAD binds `seq`.
        let mut moved = a_bytes.clone();
        let seq_at = moved.len() - FOOTER_LEN as usize + 4;
        moved[seq_at..seq_at + 4].copy_from_slice(&2u32.to_le_bytes());
        crate::host_fs::write(&a_blob, &moved).unwrap();
        assert_eq!(store.read(&a_blob, &a_id, false), None);
        crate::host_fs::write(&a_blob, &a_bytes).unwrap();
        assert!(store.read(&a_blob, &a_id, false).is_some());
    }

    #[test]
    fn a_record_of_another_vault_does_not_open() {
        let mut store = Store::new();
        let (blob, id) = store.write("a.txt", b"body");
        let mut other = Store::new();
        let (other_blob, other_id) = other.write("a.txt", b"body");
        // The other vault's record, put on a blob of this vault's id.
        let other_bytes = crate::host_fs::read(&other_blob).unwrap();
        let mut bytes = crate::host_fs::read(&blob).unwrap();
        bytes.truncate(tail(&blob) as usize);
        bytes.extend_from_slice(&other_bytes[tail(&other_blob) as usize..]);
        crate::host_fs::write(&blob, &bytes).unwrap();
        assert_eq!(store.read(&blob, &id, false), None);
        assert!(other.read(&other_blob, &other_id, false).is_some());
    }

    /// `node` with its file id, size, and chunk offsets edited.
    fn edit_file(
        node: &VaultNode,
        edit: impl FnOnce(&mut String, &mut u64, &mut [u64]),
    ) -> VaultNode {
        let mut node = node.clone();
        if let super::super::index::VaultNodeKind::File {
            file_id,
            size,
            chunk_offsets,
            ..
        } = &mut node.kind
        {
            edit(file_id, size, chunk_offsets);
        }
        node
    }

    #[test]
    fn a_sealed_record_that_breaks_a_rule_is_ignored() {
        let mut store = Store::new();
        let (blob, id) = store.write("a.txt", b"body");
        let chunks = crate::host_fs::read(&blob).unwrap()[..tail(&blob) as usize].to_vec();
        let node = store.node("a.txt").clone();
        let broken: Vec<(&str, Vec<u8>)> = vec![
            (
                "another vault",
                store.payload(&node, |payload| payload.vault = Uuid::new_v4()),
            ),
            (
                "another file id",
                store.payload(
                    &edit_file(&node, |file_id, _, _| *file_id = Uuid::new_v4().to_string()),
                    |_| {},
                ),
            ),
            (
                "a path outside the vault",
                store.payload(&node, |payload| payload.node.path = "../a.txt".into()),
            ),
            (
                "a chunk list that does not match the size",
                store.payload(&edit_file(&node, |_, size, _| *size = 600 * 1024), |_| {}),
            ),
            (
                "a chunk inside the key copy",
                store.payload(&edit_file(&node, |_, _, offsets| offsets[0] = 40), |_| {}),
            ),
            (
                "a chunk that ends past the record's start",
                store.payload(
                    &edit_file(&node, |_, _, offsets| offsets[0] = KEY_COPY_LEN + 40),
                    |_| {},
                ),
            ),
            (
                "a problem mark",
                store.payload(&node, |payload| {
                    payload.node.problem = Some(FileProblem::Missing)
                }),
            ),
            (
                "a filler that starts past the record",
                store.payload(&node, |payload| {
                    payload.node.filler_at = Some(chunks.len() as u64 + 1)
                }),
            ),
            ("not a record", b"{\"vault\":1}".to_vec()),
        ];
        // Each in place of the real record, so nothing older can answer.
        for (why, payload) in broken {
            crate::host_fs::write(&blob, &chunks).unwrap();
            store.append_sealed(&blob, &id, 1, &payload);
            assert_eq!(store.read(&blob, &id, true), None, "{why}");
        }
        crate::host_fs::write(&blob, &chunks).unwrap();
        store.append_sealed(&blob, &id, 1, &store.payload(&node, |_| {}));
        assert!(store.read(&blob, &id, false).is_some());
    }

    #[test]
    fn a_tail_that_is_no_footer_hides_the_record_until_a_scan() {
        let mut store = Store::new();
        let (blob, id) = store.write("a.txt", b"body");
        let record = store.read(&blob, &id, false).unwrap();
        // Chunks a session wrote after the record, or an append cut short.
        let mut bytes = crate::host_fs::read(&blob).unwrap();
        bytes.extend(std::iter::repeat_n(0x55, 3 * SCAN_WINDOW as usize / 2));
        crate::host_fs::write(&blob, &bytes).unwrap();
        assert_eq!(store.read(&blob, &id, false), None);
        assert_eq!(store.read(&blob, &id, true), Some(record));
    }

    /// The entry of [`LARGEST_RECORDED_FILE`], each number as long as it gets,
    /// seals into a record that is still read, padded or not.
    #[test]
    fn the_entry_of_the_largest_file_an_import_takes_fits_in_a_record() {
        let entry_len = |chunks: usize| {
            let mut list = crate::store::ChunkList::with_capacity(chunks);
            for _ in 0..chunks {
                let version = crate::store::ChunkVersion::from_bytes([0xff; 8]);
                let key = crate::store::KeyId::new(u32::MAX);
                list.push(version, key, 9_999_999_999_999);
            }
            let path = "folder/".repeat(600);
            let mut node = VaultNode::file(&path, Uuid::new_v4().to_string(), u64::MAX, list);
            node.filler_at = Some(u64::MAX);
            let payload = RecordPayload {
                vault: Uuid::new_v4(),
                save: u64::MAX,
                written_at: u64::MAX,
                node,
            };
            serde_json::to_vec(&payload).unwrap().len() as u64
        };
        assert!(entry_len(0) <= RECORD_FILE_LEN);
        assert!(entry_len(1000) - entry_len(0) <= 1000 * RECORD_CHUNK_LEN);
        let chunks = LARGEST_RECORDED_FILE / u64::from(CHUNK_SIZE);
        let longest = RECORD_FILE_LEN + chunks * RECORD_CHUNK_LEN;
        let padded = padded_len(longest, SEALED_RECORD_OVERHEAD);
        assert!(padded + SEALED_RECORD_OVERHEAD <= MAX_RECORD_LEN);
    }

    #[test]
    fn a_footer_reads_only_when_it_fits_before_its_end() {
        let footer = Footer {
            seq: 2,
            len: 100,
            prev_end: 30,
        };
        let bytes = footer.encode();
        assert_eq!(Footer::decode(&bytes, 150), Some(footer));
        // Its record would start before the blob.
        assert_eq!(Footer::decode(&bytes, 119), None);
        // The previous footer would end inside this record.
        assert_eq!(Footer::decode(&bytes, 149), None);
        let with = |edit: &dyn Fn(&mut Footer)| {
            let mut footer = footer;
            edit(&mut footer);
            Footer::decode(&footer.encode(), 1 << 40)
        };
        assert_eq!(with(&|footer| footer.seq = 0), None);
        assert_eq!(with(&|footer| footer.len = 0), None);
        assert_eq!(with(&|footer| footer.len = MAX_RECORD_LEN as u32 + 1), None);
        let mut magic = bytes;
        magic[0] = b'X';
        assert_eq!(Footer::decode(&magic, 150), None);
    }

    #[test]
    fn a_blob_with_no_record_has_no_newest_record() {
        let mut store = Store::new();
        let (blob, _) = store.write("a.txt", b"body");
        let chunk_end = tail(&blob);
        let bytes = crate::host_fs::read(&blob).unwrap();
        crate::host_fs::write(&blob, &bytes[..chunk_end as usize]).unwrap();
        assert_eq!(tail(&blob), chunk_end);
        let mut file =
            crate::paths::open_nofollow(&blob, crate::paths::NofollowMode::Read).unwrap();
        assert_eq!(newest_record(&mut file, chunk_end), None);
    }

    /// The blob's length, its newest record, and its record chain.
    fn ends(blob: &Path) -> (u64, NewestRecord, Vec<(u64, u64)>) {
        let mut file = crate::paths::open_nofollow(blob, crate::paths::NofollowMode::Read).unwrap();
        let len = file.metadata().unwrap().len();
        let newest = newest_record(&mut file, len).expect("a record ends the blob");
        let chain = record_chain(&mut file, 0, len).expect("its chain reads");
        (len, newest, chain)
    }

    /// A padded blob's record written again, as a close writes it, goes in
    /// place of the old one: the blob keeps its length and its filler, and
    /// the old record is gone. Cut short after either of the first two steps,
    /// as a crash leaves it, the blob ends with a record whose chain reads and
    /// that links past the filler's start, so nothing takes the bytes between
    /// for filler.
    #[test]
    fn a_swap_keeps_the_blob_length_and_each_step_leaves_a_chain_that_reads() {
        for steps in 1..=3 {
            let mut store = Store::padded();
            let (blob, id) = store.write("a.txt", b"the first body");
            let filler_at = store.node("a.txt").filler_at;
            let (len, old, _) = ends(&blob);
            assert_eq!(old.filler(filler_at), Some((filler_at.unwrap(), old.start)));
            let old_record = crate::host_fs::read(&blob).unwrap()[old.start as usize..].to_vec();
            // The entry the close's seal writes: the file renamed.
            let now = crate::time::unix_millis();
            store.opened.index.move_tree("a.txt", "b.txt", now);

            cut_swaps_after(steps);
            let swapped = swap_records(&store.opened.records(), vec![blob.clone()]);
            cut_swaps_after(3);
            assert_eq!(swapped.swapped, std::slice::from_ref(&blob), "{steps}");
            let record = store.read(&blob, &id, false).expect("its newest opens");
            assert_eq!(record.node.path, "b.txt", "{steps}");
            assert_eq!(record.node.filler_at, filler_at, "{steps}");
            let (after, newest, chain) = ends(&blob);
            if steps < 3 {
                assert_eq!(after, len + newest.len, "the copy past the end");
                assert_eq!(chain.len(), 2, "{steps}");
                assert_eq!(newest.filler(filler_at), None, "{steps}");
            } else {
                assert_eq!(after, len);
                assert_eq!(chain, [newest.span()], "the old record is gone");
                assert!(newest.filler(filler_at).is_some());
                let bytes = crate::host_fs::read(&blob).unwrap();
                assert!(!bytes
                    .windows(old_record.len())
                    .any(|window| window == old_record.as_slice()));
            }
        }
    }

    /// A swap whose flush fails leaves the blob failed: its files are copied
    /// before a seal names it.
    #[test]
    fn a_swap_that_does_not_reach_the_disk_fails_its_blob() {
        let mut store = Store::padded();
        let (blob, _) = store.write("a.txt", b"body");
        crate::paths::fail_file_flushes(1);
        let swapped = swap_records(&store.opened.records(), vec![blob.clone()]);
        crate::paths::fail_file_flushes(0);
        assert_eq!(swapped.failed, [blob]);
        assert!(swapped.swapped.is_empty());
    }

    /// A record append that fails part way, as a drive with no room left
    /// stops it, cuts the blob back to its length: it still ends with its
    /// newest record, which opens.
    #[test]
    fn a_record_append_that_fails_part_way_leaves_the_blob_as_it_was() {
        let mut store = Store::padded();
        let (blob, id) = store.write("a.txt", b"body");
        let before = crate::host_fs::read(&blob).unwrap();
        let node = store.node("a.txt").clone();
        fail_record_writes(1);
        let appended = append_record(&blob, &store.opened.keys, &node, 2, None, true);
        assert_eq!(fail_record_writes(0), 0, "the append's write failed");
        assert!(appended.is_err());
        assert_eq!(crate::host_fs::read(&blob).unwrap(), before);
        assert!(store.read(&blob, &id, false).is_some());
    }

    /// A swap whose first write fails part way, as a drive with no room left
    /// stops it, leaves the blob byte for byte as it was, with its old
    /// record, and unrecorded: nothing inside it changed, so nothing is
    /// copied.
    #[test]
    fn a_swap_whose_first_write_fails_leaves_the_blob_as_it_was() {
        let mut store = Store::padded();
        let (blob, id) = store.write("a.txt", b"body");
        let before = crate::host_fs::read(&blob).unwrap();
        store
            .opened
            .index
            .move_tree("a.txt", "b.txt", crate::time::unix_millis());
        fail_record_writes(1);
        let swapped = swap_records(&store.opened.records(), vec![blob.clone()]);
        assert_eq!(fail_record_writes(0), 0, "the swap's first write failed");
        assert_eq!(swapped.unrecorded, std::slice::from_ref(&blob));
        assert!(swapped.failed.is_empty());
        assert!(swapped.swapped.is_empty());
        assert_eq!(crate::host_fs::read(&blob).unwrap(), before);
        let record = store.read(&blob, &id, false).expect("the old record opens");
        assert_eq!(record.node.path, "a.txt");
    }

    /// A blob with no filler, or whose last bytes are not the record its
    /// filler ends with, keeps its record and gets the new one appended.
    #[test]
    fn a_blob_a_swap_cannot_take_is_handed_back_to_append() {
        let mut store = Store::new();
        let (plain, _) = store.write("plain.txt", b"no filler");
        store.opened.index.hide_sizes = true;
        let (padded, _) = store.write("padded.txt", b"a filler");
        // Chunks a session wrote after the record: the blob no longer ends with it.
        let mut bytes = crate::host_fs::read(&padded).unwrap();
        bytes.extend_from_slice(&[0x44; 100]);
        crate::host_fs::write(&padded, &bytes).unwrap();
        let swapped = swap_records(&store.opened.records(), vec![plain.clone(), padded.clone()]);
        assert!(swapped.swapped.is_empty());
        let mut handed = swapped.to_append;
        handed.sort();
        let mut both = vec![plain, padded];
        both.sort();
        assert_eq!(handed, both);
    }

    /// The filler taken out, for a vault that shows its sizes again: the
    /// newest record moves to where the filler started, and the blob ends
    /// right after it. A crash after any of its three flushes leaves a blob
    /// whose chain reads and whose newest record opens, and that links past
    /// the filler's start until the cut; the next pass finishes it.
    #[test]
    fn taking_the_filler_out_leaves_a_chain_that_reads_after_each_step() {
        for crash in 1..=3 {
            let mut store = Store::padded();
            let (blob, id) = store.write("a.txt", &vec![3u8; 70_000]);
            let filler_at = store.node("a.txt").filler_at.unwrap();
            let (_, old, _) = ends(&blob);
            let mut flushes = 0;
            let mut crashing = || -> Result<()> {
                flushes += 1;
                if flushes == crash {
                    return Err(std::io::Error::other("test: power cut").into());
                }
                Ok(())
            };
            assert!(drop_filler(&blob, filler_at, &mut crashing).is_err());
            assert!(store.read(&blob, &id, false).is_some(), "{crash}");
            let (len, newest, _) = ends(&blob);
            if crash < 3 {
                assert_eq!(len, old.start + 2 * old.len, "{crash}");
                assert_eq!(newest.filler(Some(filler_at)), None, "{crash}");
            }

            drop_filler(&blob, filler_at, &mut || Ok(())).unwrap();
            let (len, newest, chain) = ends(&blob);
            assert_eq!(newest.start, filler_at, "{crash}");
            assert_eq!(len, filler_at + old.len, "{crash}");
            assert_eq!(chain, [newest.span()], "{crash}");
            let record = store.read(&blob, &id, false).unwrap();
            assert_eq!(&record.node, store.node("a.txt"));
            let body = super::super::read_logical_file(
                &store.dir,
                &store.opened.keys,
                &store.opened.index,
                "a.txt",
            )
            .unwrap();
            assert_eq!(body, vec![3u8; 70_000]);
        }
    }

    #[test]
    fn a_filler_that_cannot_be_taken_out_leaves_the_blob_as_it_was() {
        let mut store = Store::padded();
        let (blob, _) = store.write("a.txt", &vec![3u8; 70_000]);
        let filler_at = store.node("a.txt").filler_at.unwrap();
        let before = crate::host_fs::read(&blob).unwrap();
        fail_record_writes(1);
        assert!(drop_filler(&blob, filler_at, &mut || Ok(())).is_err());
        assert_eq!(fail_record_writes(0), 0, "the first write failed");
        assert!(crate::host_fs::read(&blob).unwrap() == before);
    }

    #[test]
    fn scan_back_is_cancellable_and_caps_fake_footer_spam() {
        let mut store = Store::new();
        let (blob, id) = store.write("a.txt", b"hello");
        // Append 1,000 bogus UPRR footers claiming large records.
        let mut raw = crate::host_fs::read(&blob).unwrap();
        let base_len = raw.len() as u64;
        for seq in 1..=1000u32 {
            let fake = Footer {
                seq,
                len: 4096,
                prev_end: 0,
            };
            raw.extend_from_slice(&fake.encode());
        }
        assert!(raw.len() as u64 > base_len);
        crate::host_fs::write(&blob, &raw).unwrap();

        // Cancellation stops scan_back promptly after a few candidate checks.
        let mut ticks = 0usize;
        let cancelled = read_record_cancellable(&blob, &id, &store.opened.keys, true, &mut || {
            ticks += 1;
            if ticks >= 5 {
                Err(UprivError::JobStopped)
            } else {
                Ok(())
            }
        });
        assert!(matches!(cancelled, Err(UprivError::JobStopped)));
        assert!(ticks <= 10);

        // Without cancellation, the failed-candidate cap stops well before all 1,000 fake footers.
        let mut checks = 0usize;
        let bounded = read_record_cancellable(&blob, &id, &store.opened.keys, true, &mut || {
            checks += 1;
            Ok(())
        })
        .unwrap();
        assert!(bounded.is_none());
        assert!(
            checks <= MAX_SCAN_FAILED_CANDIDATES + 10,
            "checks={checks} exceeded candidate cap"
        );
    }
}
