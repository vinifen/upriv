//! In-RAM portable `.7z` encoder (Plan B export).
//!
//! Logical vault bytes stay in process memory. The destination `.7z` on disk is
//! ciphertext, unless the person chose a `.7z` with no password, which anyone
//! can read. If RAM cannot hold the working set, the op fails closed — never
//! a plaintext staging tree on ordinary disk or tmpfs.
//!
//! A worker thread decrypts the files from `store/` in archive order, one
//! chunk at a time, into a short queue that the encoder reads. A copy-only or
//! one-worker LZMA2 archive therefore holds a few chunks of plaintext at a
//! time; several LZMA2 workers queue up to a block, which the RAM check counts.
//! Files are grouped into 7z blocks that close at [`SEVEN_ZIP_BLOCK_BYTES`].
//! With a password, the archive has one random AES salt, and each
//! block, and the encrypted header, its own random IV, so files that start
//! alike do not encrypt alike. The key takes 2^24 SHA-256 rounds
//! ([`SEVEN_ZIP_AES_CYCLES_POWER`]), derived once per pack and once per thread
//! that reads the archive, since every block shares the salt. Each thread
//! wipes the key it derived when its work ends ([`AesKeyWipe`]).

use std::io::{Cursor, ErrorKind, Read, Seek, Write};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};

use rand::RngCore;
use sevenz_rust2::encoder_options::{AesEncoderOptions, Lzma2Options};
use sevenz_rust2::{ArchiveEntry, ArchiveWriter, EncoderMethod, Password, SourceReader};
use zeroize::Zeroizing;

use crate::error::{Result, UprivError};
use crate::session::Job;
use crate::settings::vault_settings::VaultSevenZipSection;
use crate::store::{read_file_chunks_keeping, VaultIndex, VaultNode, CHUNK_SIZE};
use crate::sys_memory::mem_available_bytes;

use super::meta_folder::MetaFile;
use super::zip_io::{job_zip_file, ZIP_WRITE_BUFFER};

const ARCHIVE_HEADER_SLACK: u64 = 1024 * 1024;
/// Fixed fields of one member: the writer's entry and its rows in the header.
const ARCHIVE_ENTRY_BYTES: u64 = 256;
/// Bytes per byte of a member name while packing: our copy, the writer's
/// entry, and the UTF-16 raw header and its encoded copy.
const ARCHIVE_NAME_COPIES: u64 = 6;
/// Working room for the AES and copy coders, the CRCs, and the LZMA coder that
/// packs the archive header.
const ENCODER_SLACK: u64 = 32 * 1024 * 1024;
/// Decrypted chunks the worker may hold ahead of the encoder.
pub(super) const DECRYPT_QUEUE_CHUNKS: usize = 8;
/// A 7z block closes before the file that would take it past this much
/// plaintext. A larger file gets a block of its own.
const SEVEN_ZIP_BLOCK_BYTES: u64 = 64 * 1024 * 1024;
/// LZMA2 coder state beyond its window and match finder: price tables, the
/// optimum array, and the range coder buffer.
const LZMA_CODER_BYTES: u64 = 1024 * 1024;
/// The archive's AES key takes 2^24 SHA-256 rounds over its salt and
/// password, the most 7-Zip reads and 32 times its own default. Every guess
/// at the password pays them.
const SEVEN_ZIP_AES_CYCLES_POWER: u8 = 24;

pub fn seven_zip_export_available() -> bool {
    true
}

/// Wipes the `.7z` AES key the calling thread derived, with the fingerprint
/// of the password it came from, when it goes out of scope. Each `.7z` job,
/// and each thread that reads an archive, holds one, so no key outlives the
/// work that derived it.
pub(super) struct AesKeyWipe;

impl Drop for AesKeyWipe {
    fn drop(&mut self) {
        sevenz_rust2::clear_aes_key_cache();
    }
}

/// What every block of one archive, and its header, derive the AES key from:
/// the `.7z` password and the archive's one random salt.
struct PackKey {
    password: Password,
    salt: [u8; 16],
}

impl PackKey {
    fn new(archive_password: &[u8]) -> Result<Self> {
        let password = sevenz_password(archive_password)?;
        let mut salt = [0u8; 16];
        rand::rngs::OsRng.fill_bytes(&mut salt);
        Ok(Self { password, salt })
    }

    /// The AES coder of one block, or of the header: the archive's salt and a
    /// fresh random IV.
    fn coder(&self) -> AesEncoderOptions {
        let mut iv = [0u8; 16];
        rand::rngs::OsRng.fill_bytes(&mut iv);
        AesEncoderOptions {
            password: self.password.clone(),
            iv,
            salt: self.salt,
            num_cycles_power: SEVEN_ZIP_AES_CYCLES_POWER,
        }
    }
}

pub(crate) fn sevenz_password(password: &[u8]) -> Result<Password> {
    if password.is_empty() {
        return Err(UprivError::WrongPassword);
    }
    if password
        .iter()
        .any(|b| *b == 0 || *b == b'\n' || *b == b'\r')
    {
        return Err(UprivError::VaultStoreInvalid {
            path: PathBuf::from("7z"),
            detail: ".7z password cannot contain a newline or NUL".into(),
        });
    }
    let text = std::str::from_utf8(password).map_err(|_| UprivError::VaultStoreInvalid {
        path: PathBuf::from("7z"),
        detail: ".7z password must be UTF-8".into(),
    })?;
    Ok(Password::new(text))
}

pub(crate) fn sevenz_member_name_unsafe(name: &str) -> bool {
    if name.is_empty() || name.starts_with('/') || name.contains('\0') {
        return true;
    }
    name.split('/')
        .any(|part| part.is_empty() || part == "." || part == "..")
}

/// Cores LZMA2 may use. Extra threads each keep their own encoder, so the
/// count stays inside what the RAM check can still refuse.
fn seven_zip_cpu_threads() -> u32 {
    let cores = std::thread::available_parallelism()
        .map(|count| u32::try_from(count.get()).unwrap_or(1))
        .unwrap_or(1);
    cores.clamp(1, 8)
}

/// Window of an LZMA2 encoder at `level`, which is also the chunk each
/// worker compresses on its own.
fn lzma_dict_bytes(level: u8) -> u64 {
    // `lzma-rust2` 0.26 `LzmaOptions::PRESET_TO_DICT_SIZE`.
    const PRESETS: [u64; 10] = [
        1 << 18,
        1 << 20,
        1 << 21,
        1 << 22,
        1 << 22,
        1 << 23,
        1 << 23,
        1 << 24,
        1 << 25,
        1 << 26,
    ];
    PRESETS[usize::from(level.min(9))]
}

/// Entries in the encoder's 4-byte hash table for a `dict`-byte window
/// (`Hash234::get_hash4_size` in `lzma-rust2` 0.26).
fn lzma_hash4_entries(dict: u64) -> u64 {
    let mut h = u32::try_from(dict.saturating_sub(1)).unwrap_or(u32::MAX);
    h |= h >> 1;
    h |= h >> 2;
    h |= h >> 4;
    h |= h >> 8;
    h >>= 1;
    h |= 0xFFFF;
    if h > 1 << 24 {
        h >>= 1;
    }
    u64::from(h) + 1
}

/// Bytes one LZMA2 encoder allocates at `level` in `lzma-rust2` 0.26: its
/// window, the match finder (hash tables, plus a chain for presets 0–3 or a
/// binary tree for 4–9), and the coder state.
fn lzma_encoder_bytes(level: u8) -> u64 {
    let dict = lzma_dict_bytes(level);
    // The dictionary, up to 4 KiB of lookahead on each side, the longest
    // match, and the reserve that lets the window move.
    let window = dict + 2 * 4096 + 273 + (dict / 2 + (256 << 10)).min(512 << 20);
    let hash = 4 * ((1 << 10) + (1 << 16) + lzma_hash4_entries(dict));
    let finder_entries = if level <= 3 { dict + 1 } else { 2 * (dict + 1) };
    window + hash + 4 * finder_entries + LZMA_CODER_BYTES
}

/// RAM of the content coder with `threads` LZMA2 workers. One worker streams.
/// Several share a queue that takes a whole block of plaintext ahead of them,
/// and finished chunks wait for the slowest one, so the largest block counts
/// twice.
fn coder_bytes(opts: &VaultSevenZipSection, threads: u32, largest_block: u64) -> u64 {
    let Some(preset) = opts.compression.lzma_preset() else {
        return 0;
    };
    let encoder = lzma_encoder_bytes(preset);
    if threads <= 1 {
        return encoder;
    }
    encoder
        .saturating_mul(u64::from(threads))
        .saturating_add(largest_block.saturating_mul(2))
}

/// Where a block closes. With several LZMA2 workers a block holds at least
/// one chunk per worker, so each has work.
fn block_limit(opts: &VaultSevenZipSection, threads: u32, block_bytes: u64) -> u64 {
    match opts.compression.lzma_preset() {
        Some(preset) if threads > 1 => {
            block_bytes.max(lzma_dict_bytes(preset).saturating_mul(u64::from(threads)))
        }
        _ => block_bytes,
    }
}

/// Plaintext the decrypt stream holds at once: the queue, the chunk the
/// worker is decrypting and its ciphertext, and the chunk the encoder reads.
fn decrypt_stream_bytes() -> u64 {
    (DECRYPT_QUEUE_CHUNKS as u64 + 3) * u64::from(CHUNK_SIZE)
}

/// The archive's record of its members, from the length of each logical path.
fn archive_header_bytes(vault_folder: &str, paths: impl Iterator<Item = usize>) -> u64 {
    let member = |path: usize| {
        let name = (vault_folder.len() + 1 + path) as u64;
        ARCHIVE_ENTRY_BYTES.saturating_add(name.saturating_mul(ARCHIVE_NAME_COPIES))
    };
    paths
        .map(member)
        .fold(ARCHIVE_HEADER_SLACK, u64::saturating_add)
}

pub(super) fn file_size(node: &VaultNode) -> u64 {
    node.as_file().map_or(0, |(_, size, _)| size)
}

/// Split `files` into 7z blocks. A block closes before the file that would
/// take it past `limit`, so only a file larger than `limit` goes beyond it.
fn plan_blocks(files: &[&VaultNode], limit: u64) -> Vec<Range<usize>> {
    let mut blocks = Vec::new();
    let mut start = 0;
    let mut bytes = 0u64;
    for (at, node) in files.iter().enumerate() {
        let size = file_size(node);
        if at > start && bytes.saturating_add(size) > limit {
            blocks.push(start..at);
            start = at;
            bytes = 0;
        }
        bytes = bytes.saturating_add(size);
    }
    if start < files.len() {
        blocks.push(start..files.len());
    }
    blocks
}

fn largest_block(files: &[&VaultNode], blocks: &[Range<usize>]) -> u64 {
    blocks
        .iter()
        .map(|block| {
            files[block.clone()]
                .iter()
                .map(|node| file_size(node))
                .fold(0, u64::saturating_add)
        })
        .max()
        .unwrap_or(0)
}

/// The device a pack is planned for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PackLimits {
    /// Cores LZMA2 may use.
    pub(crate) cores: u32,
    /// Free RAM. `None` when the system does not report it.
    pub(crate) available: Option<u64>,
    /// Where a block closes: [`SEVEN_ZIP_BLOCK_BYTES`].
    pub(crate) block_bytes: u64,
}

impl PackLimits {
    /// This device, now.
    pub(crate) fn current() -> Self {
        Self {
            cores: seven_zip_cpu_threads(),
            available: mem_available_bytes(),
            block_bytes: SEVEN_ZIP_BLOCK_BYTES,
        }
    }
}

/// One export: its members, its 7z blocks, and the LZMA2 workers. Planned
/// from the index before anything is decrypted.
pub(crate) struct SevenZipPackPlan<'a> {
    dirs: Vec<&'a VaultNode>,
    files: Vec<&'a VaultNode>,
    /// Ranges of `files`, one per 7z block, in archive order.
    blocks: Vec<Range<usize>>,
    /// Logical bytes of every file packed: the job's total.
    bytes: u64,
    threads: u32,
}

/// Plan the `.7z` of `index`, leaving out every path `skip` names. LZMA2 gets
/// as many workers as fit in free RAM, and one when no more fit; a copy-only
/// archive uses one. The workers and the RAM check read the same `limits`, so
/// a pack refused here could not have run on fewer workers either. Fails with
/// [`UprivError::InsufficientRamExport`] when even that does not fit, or the
/// system does not report free RAM.
pub(crate) fn plan_seven_zip_pack<'a>(
    index: &'a VaultIndex,
    opts: &VaultSevenZipSection,
    vault_folder: &str,
    skip: impl Fn(&str) -> bool,
    limits: PackLimits,
) -> Result<SevenZipPackPlan<'a>> {
    let (plan, ram) = layout_seven_zip_pack(index, opts, vault_folder, skip, limits);
    ensure_available_ram(limits.available, ram)?;
    Ok(plan)
}

/// The plan of [`plan_seven_zip_pack`], and the RAM it takes, before that
/// RAM is checked.
fn layout_seven_zip_pack<'a>(
    index: &'a VaultIndex,
    opts: &VaultSevenZipSection,
    vault_folder: &str,
    skip: impl Fn(&str) -> bool,
    limits: PackLimits,
) -> (SevenZipPackPlan<'a>, u64) {
    let dirs = export_dir_nodes(index, &skip);
    let files = export_file_nodes(index, &skip);
    let bytes = files
        .iter()
        .map(|node| file_size(node))
        .fold(0, u64::saturating_add);
    let paths = dirs.iter().chain(&files).map(|node| node.path.len());
    let fixed = ENCODER_SLACK
        .saturating_add(ZIP_WRITE_BUFFER as u64)
        .saturating_add(decrypt_stream_bytes())
        .saturating_add(archive_header_bytes(vault_folder, paths));
    let layout = |threads: u32| {
        let blocks = plan_blocks(&files, block_limit(opts, threads, limits.block_bytes));
        let coder = coder_bytes(opts, threads, largest_block(&files, &blocks));
        (blocks, fixed.saturating_add(coder))
    };
    let (mut blocks, mut ram) = layout(1);
    let mut threads = 1;
    if opts.compression.lzma_preset().is_some() {
        for more in 2..=limits.cores.clamp(1, 8) {
            let (wider, needed) = layout(more);
            if limits.available.is_none_or(|free| needed > free) {
                break;
            }
            (blocks, ram, threads) = (wider, needed, more);
        }
    }
    let plan = SevenZipPackPlan {
        dirs,
        files,
        blocks,
        bytes,
        threads,
    };
    (plan, ram)
}

fn ensure_available_ram(available: Option<u64>, needed: u64) -> Result<()> {
    match available {
        Some(available) if available >= needed => Ok(()),
        _ => Err(UprivError::InsufficientRamExport),
    }
}

fn map_io_error(err: std::io::Error) -> UprivError {
    if err.kind() == ErrorKind::OutOfMemory {
        UprivError::InsufficientRamExport
    } else {
        UprivError::from(err)
    }
}

fn map_sevenz_error(err: sevenz_rust2::Error) -> UprivError {
    match err {
        sevenz_rust2::Error::MaxMemLimited { .. } => UprivError::InsufficientRamExport,
        sevenz_rust2::Error::Io(io, _)
        | sevenz_rust2::Error::FileOpen(io, _)
        | sevenz_rust2::Error::MaybeBadPassword(io) => map_io_error(io),
        other => UprivError::VaultStoreInvalid {
            path: PathBuf::from("export.7z"),
            detail: format!("could not create portable .7z: {other}"),
        },
    }
}

pub(super) fn archive_member_name(logical: &str) -> Result<String> {
    if sevenz_member_name_unsafe(logical) {
        return Err(UprivError::VaultStoreInvalid {
            path: PathBuf::from(logical),
            detail: "refusing unsafe .7z member path".into(),
        });
    }
    Ok(logical.to_string())
}

/// The content coder, under AES (the archive's salt, a fresh random IV) when
/// the archive has a key. The archive's header is encrypted only under AES.
fn content_methods(
    opts: &VaultSevenZipSection,
    key: Option<&PackKey>,
    threads: u32,
) -> Vec<sevenz_rust2::EncoderConfiguration> {
    let data = match opts.compression.lzma_preset() {
        None => EncoderMethod::COPY.into(),
        Some(preset) if threads <= 1 => Lzma2Options::from_level(u32::from(preset)).into(),
        Some(preset) => {
            Lzma2Options::from_level_mt(u32::from(preset), threads, lzma_dict_bytes(preset)).into()
        }
    };
    let aes = key.map(|key| key.coder().into());
    aes.into_iter().chain([data]).collect()
}

pub(super) fn export_file_nodes<'a>(
    index: &'a VaultIndex,
    skip: &impl Fn(&str) -> bool,
) -> Vec<&'a VaultNode> {
    index
        .nodes()
        .iter()
        .filter(|node| !skip(&node.path) && !node.is_dir() && node.as_file().is_some())
        .collect()
}

pub(super) fn export_dir_nodes<'a>(
    index: &'a VaultIndex,
    skip: &impl Fn(&str) -> bool,
) -> Vec<&'a VaultNode> {
    let mut dirs: Vec<&VaultNode> = index
        .nodes()
        .iter()
        .filter(|node| !skip(&node.path) && node.is_dir())
        .collect();
    dirs.sort_by(|left, right| left.path.cmp(&right.path));
    dirs
}

/// A vault path as its archive member, under `vault_folder`: the package's
/// vault folder (`Notes-sevenzip/notes`).
pub(super) fn logical_member(vault_folder: &str, logical: &str) -> String {
    let logical = logical.trim_start_matches('/');
    format!("{vault_folder}/{logical}")
}

fn push_directory<W: Write + Seek>(writer: &mut ArchiveWriter<W>, name: &str) -> Result<()> {
    writer
        .push_archive_entry::<std::io::Empty>(ArchiveEntry::new_directory(name), None)
        .map_err(map_sevenz_error)?;
    Ok(())
}

/// Where the logical files are read from: a closed vault's `store/`, unlocked.
#[derive(Clone, Copy)]
pub(crate) struct LogicalSource<'a> {
    pub store_dir: &'a Path,
    pub keys: &'a crate::store::Keyring,
}

/// The shape of a `.7z`: the package folder holding the vault folder with the
/// vault's files and, beside the vault folder inside the package folder, the
/// files of `.upriv-meta/`.
#[derive(Clone, Copy)]
pub(crate) struct ArchiveLayout<'a> {
    pub package_folder: &'a str,
    pub vault_folder: &'a str,
    pub meta_files: &'a [MetaFile],
}

/// One file's plaintext, taken chunk by chunk from the decrypt queue. A
/// chunk counts toward the job's progress when the encoder takes it.
pub(super) struct QueuedFile<'q> {
    queue: &'q Receiver<Zeroizing<Vec<u8>>>,
    job: &'q Job,
    /// Bytes of this file not yet taken from the queue.
    left: u64,
    chunk: Zeroizing<Vec<u8>>,
    read: usize,
}

impl<'q> QueuedFile<'q> {
    pub(super) fn new(queue: &'q Receiver<Zeroizing<Vec<u8>>>, job: &'q Job, size: u64) -> Self {
        Self {
            queue,
            job,
            left: size,
            chunk: Zeroizing::new(Vec::new()),
            read: 0,
        }
    }
}

impl Read for QueuedFile<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.job.is_stopped() {
            return Err(std::io::Error::other("job stopped"));
        }
        if self.read == self.chunk.len() {
            if self.left == 0 {
                return Ok(0);
            }
            let chunk = self
                .queue
                .recv()
                .map_err(|_| std::io::Error::other("vault decrypt stopped"))?;
            if self.job.is_stopped() {
                return Err(std::io::Error::other("job stopped"));
            }
            let len = chunk.len() as u64;
            if len == 0 || len > self.left {
                return Err(std::io::Error::new(
                    ErrorKind::InvalidData,
                    "decrypted chunk does not fit the file",
                ));
            }
            self.left -= len;
            self.job.advance(len);
            self.chunk = chunk;
            self.read = 0;
        }
        let n = buf.len().min(self.chunk.len() - self.read);
        buf[..n].copy_from_slice(&self.chunk[self.read..self.read + n]);
        self.read += n;
        Ok(n)
    }
}

/// What a readable export wrote: its length, and the logical paths of the
/// files it kept with zeros in place of data that was missing or damaged.
pub(crate) struct ReadableExport {
    pub size: u64,
    pub unreadable: Vec<String>,
}

/// Decrypt `files` in order into `queue`. A file whose data is missing or
/// damaged goes in with zeros in those parts, so it keeps its place and size;
/// its path is returned. Returns without an error once the encoder stops
/// reading: the encoder reports why.
pub(super) fn decrypt_in_order(
    source: LogicalSource<'_>,
    files: &[&VaultNode],
    queue: SyncSender<Zeroizing<Vec<u8>>>,
    job: &Job,
) -> Result<Vec<String>> {
    let mut unreadable = Vec::new();
    for node in files {
        job.ensure_running()?;
        let mut encoder_gone = false;
        let read = read_file_chunks_keeping(source.store_dir, source.keys, node, |chunk| {
            if job.is_stopped() {
                return Err(UprivError::JobStopped);
            }
            queue.send(chunk).map_err(|_| {
                encoder_gone = true;
                UprivError::JobStopped
            })
        });
        if encoder_gone {
            return Ok(unreadable);
        }
        if read?.is_some() {
            unreadable.push(node.path.clone());
        }
    }
    Ok(unreadable)
}

fn push_blocks<W: Write + Seek>(
    writer: &mut ArchiveWriter<W>,
    queue: &Receiver<Zeroizing<Vec<u8>>>,
    opts: &VaultSevenZipSection,
    key: Option<&PackKey>,
    vault_folder: &str,
    plan: &SevenZipPackPlan<'_>,
    job: &Job,
) -> Result<()> {
    for block in &plan.blocks {
        job.ensure_running()?;
        let files = &plan.files[block.clone()];
        let mut entries = Vec::with_capacity(files.len());
        let mut readers = Vec::with_capacity(files.len());
        for node in files {
            let name = archive_member_name(&logical_member(vault_folder, &node.path))?;
            entries.push(ArchiveEntry::new_file(&name));
            readers.push(SourceReader::new(QueuedFile::new(
                queue,
                job,
                file_size(node),
            )));
        }
        // Under a key, each block is sealed with its own IV.
        writer.set_content_methods(content_methods(opts, key, plan.threads));
        writer
            .push_archive_entries(entries, readers)
            .map_err(map_sevenz_error)?;
    }
    Ok(())
}

/// `.upriv-meta/` as the archive's first block, with its own IV under a key.
/// A password test reads it without decoding a vault file.
fn push_meta_block<W: Write + Seek>(
    writer: &mut ArchiveWriter<W>,
    opts: &VaultSevenZipSection,
    key: Option<&PackKey>,
    layout: ArchiveLayout<'_>,
) -> Result<()> {
    if layout.meta_files.is_empty() {
        return Ok(());
    }
    let mut entries = Vec::with_capacity(layout.meta_files.len());
    let mut readers = Vec::with_capacity(layout.meta_files.len());
    for file in layout.meta_files {
        let name = archive_member_name(&logical_member(layout.package_folder, &file.path()))?;
        entries.push(ArchiveEntry::new_file(&name));
        readers.push(SourceReader::new(Cursor::new(file.bytes.as_slice())));
    }
    writer.set_content_methods(content_methods(opts, key, 1));
    writer
        .push_archive_entries(entries, readers)
        .map_err(map_sevenz_error)?;
    Ok(())
}

/// Stream the files of `plan` into `writer`, one 7z block at a time, while a
/// worker thread decrypts them. A decrypt failure is the error returned: it
/// is why the encoder ran dry. Returns the files kept with zeros.
fn push_file_blocks<W: Write + Seek>(
    writer: &mut ArchiveWriter<W>,
    source: LogicalSource<'_>,
    opts: &VaultSevenZipSection,
    key: Option<&PackKey>,
    vault_folder: &str,
    plan: &SevenZipPackPlan<'_>,
    job: &Job,
) -> Result<Vec<String>> {
    let (decrypted, queue) = sync_channel(DECRYPT_QUEUE_CHUNKS);
    let files = plan.files.as_slice();
    std::thread::scope(|scope| {
        let worker = std::thread::Builder::new()
            .name("upriv-7z-decrypt".into())
            .spawn_scoped(scope, move || {
                decrypt_in_order(source, files, decrypted, job)
            })?;
        let pushed = push_blocks(writer, &queue, opts, key, vault_folder, plan, job);
        // Without its reader the worker stops at its next chunk.
        drop(queue);
        let read = worker
            .join()
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic));
        job.settle(read.and_then(|unreadable| pushed.map(|()| unreadable)))
    })
}

/// Pack the files of `plan` into `dest`, encrypted with `archive_password`,
/// or readable by anyone with `None`. `job` is checked before each block,
/// every write that reaches `dest` fails once it is asked to stop, and its progress counts
/// the logical bytes packed. Returns `dest` and the files kept with zeros
/// where their data was missing or damaged.
pub(crate) fn pack_logical_seven_zip_to_writer<W: Write + Seek>(
    mut dest: W,
    source: LogicalSource<'_>,
    archive_password: Option<&[u8]>,
    opts: &VaultSevenZipSection,
    layout: ArchiveLayout<'_>,
    plan: &SevenZipPackPlan<'_>,
    job: &Job,
) -> Result<(W, Vec<String>)> {
    let _wipe = AesKeyWipe;
    job.ensure_running()?;
    let key = archive_password.map(PackKey::new).transpose()?;
    let key = key.as_ref();
    // The coder's small writes land in the buffer; the stop is checked as it
    // empties, at most one buffer away. Without a key it holds readable
    // bytes, and it wipes them each time they go out, and when it goes.
    let mut writer = ArchiveWriter::new(job_zip_file(job, &mut dest)).map_err(map_sevenz_error)?;
    writer.set_encrypt_header(opts.encrypt_file_names);
    // A vault with no files and no folders is its package's vault folder.
    // Folders that exist in the vault, including empty ones, are members under it.
    if plan.files.is_empty() && plan.dirs.is_empty() {
        push_directory(&mut writer, layout.vault_folder)?;
    } else {
        for dir in &plan.dirs {
            job.ensure_running()?;
            let name = archive_member_name(&logical_member(layout.vault_folder, &dir.path))?;
            push_directory(&mut writer, &name)?;
        }
    }
    job.set_total(plan.bytes);
    push_meta_block(&mut writer, opts, key, layout)?;
    let unreadable = push_file_blocks(
        &mut writer,
        source,
        opts,
        key,
        layout.vault_folder,
        plan,
        job,
    )?;
    job.ensure_running()?;
    // Under a key, the header is sealed with its own IV.
    writer.set_content_methods(content_methods(opts, key, plan.threads));
    let mut buffered = writer.finish().map_err(map_io_error)?;
    // Dropping the buffer writes nothing out.
    buffered.flush().map_err(map_io_error)?;
    drop(buffered);
    Ok((dest, unreadable))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, SeekFrom};

    use crate::session::{job_status, stop_job};
    use crate::settings::vault_settings::SevenZipCompression;
    use crate::store::{blob_path, is_reserved_logical, open_store};
    use crate::test_support::{data_folder_with, test_job_id, write_with_folders, FAST_KDF};
    use crate::vault::create::create_vault;
    use crate::vault::fs::fs_read_file;
    use crate::vault::meta_folder::ImportExtras;
    use crate::vault::open_close::{close_vault, open_vault};
    use crate::vault::seven_zip::import_logical_seven_zip;

    const MIB: u64 = 1024 * 1024;
    const PASSWORD: &[u8] = b"pass-word-ok";

    fn compressed(compression: SevenZipCompression) -> VaultSevenZipSection {
        VaultSevenZipSection {
            compression,
            ..VaultSevenZipSection::default()
        }
    }

    fn limits(cores: u32, available: Option<u64>) -> PackLimits {
        PackLimits {
            cores,
            available,
            block_bytes: SEVEN_ZIP_BLOCK_BYTES,
        }
    }

    /// A device with `cores` and more free RAM than any plan asks for.
    fn roomy(cores: u32) -> PackLimits {
        limits(cores, Some(u64::MAX))
    }

    /// An index of files with these sizes. The chunk lists stay empty: a plan
    /// reads only paths and sizes.
    fn index_of(sizes: &[u64]) -> VaultIndex {
        let mut index = VaultIndex::empty();
        for (at, size) in sizes.iter().enumerate() {
            index.push(VaultNode::file(
                &format!("docs/file-{at}.bin"),
                uuid::Uuid::new_v4().to_string(),
                *size,
                Default::default(),
            ));
        }
        index
    }

    fn plan<'a>(
        index: &'a VaultIndex,
        opts: &VaultSevenZipSection,
        limits: PackLimits,
    ) -> SevenZipPackPlan<'a> {
        plan_seven_zip_pack(index, opts, "Notes", is_reserved_logical, limits).unwrap()
    }

    /// RAM the plan for `limits` asks the device for.
    fn ram(index: &VaultIndex, opts: &VaultSevenZipSection, limits: PackLimits) -> u64 {
        layout_seven_zip_pack(index, opts, "Notes", is_reserved_logical, limits).1
    }

    fn vault_settings(id: &str) -> crate::settings::VaultSettings {
        toml::from_str(&format!(
            "[vault]\nid = \"{id}\"\ndisplay_name = \"{id}\"\norder = 1\n[storage]\nmode = \"encrypted\"\n"
        ))
        .unwrap()
    }

    /// A closed vault `notes` holding `files`.
    fn closed_vault(files: &[(&str, &[u8])]) -> (tempfile::TempDir, crate::paths::DataFolder) {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(&root, vault_settings("notes"), PASSWORD, FAST_KDF).unwrap();
        open_vault(&root, "notes", PASSWORD).unwrap();
        for (path, bytes) in files {
            write_with_folders(&root, "notes", path, bytes);
        }
        close_vault(&root, "notes").unwrap();
        (tmp, root)
    }

    /// Pack the closed vault `notes` into `dest` with `limits`, encrypted with
    /// [`PASSWORD`]. Also returns the files kept with zeros.
    fn pack_into<W: Write + Seek>(
        root: &crate::paths::DataFolder,
        dest: W,
        opts: &VaultSevenZipSection,
        limits: PackLimits,
        job: &Job,
    ) -> Result<(W, Vec<String>)> {
        pack_as(root, dest, Some(PASSWORD), opts, limits, job)
    }

    fn pack_as<W: Write + Seek>(
        root: &crate::paths::DataFolder,
        dest: W,
        archive_password: Option<&[u8]>,
        opts: &VaultSevenZipSection,
        limits: PackLimits,
        job: &Job,
    ) -> Result<(W, Vec<String>)> {
        let store = root
            .vault_dir("notes")
            .unwrap()
            .join(crate::paths::STORE_DIR_NAME);
        let opened = open_store(&store, PASSWORD).unwrap();
        let plan = plan(&opened.index, opts, limits);
        pack_logical_seven_zip_to_writer(
            dest,
            LogicalSource {
                store_dir: &store,
                keys: &opened.keys,
            },
            archive_password,
            opts,
            ArchiveLayout {
                package_folder: "Notes-sevenzip",
                vault_folder: "Notes-sevenzip/notes",
                meta_files: &[],
            },
            &plan,
            job,
        )
    }

    /// Counts the writes that reach the archive file.
    struct CountingCursor {
        inner: Cursor<Vec<u8>>,
        writes: usize,
    }

    impl Write for CountingCursor {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.writes += 1;
            self.inner.write(buf)
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl Seek for CountingCursor {
        fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
            self.inner.seek(pos)
        }
    }

    #[test]
    fn sevenz_password_rejects_newline_and_empty() {
        assert!(sevenz_password(b"ok-pass").is_ok());
        assert!(matches!(
            sevenz_password(b"").unwrap_err(),
            UprivError::WrongPassword
        ));
        assert!(sevenz_password(b"bad\npass").is_err());
        assert!(sevenz_password(b"bad\0pass").is_err());
    }

    #[test]
    fn copy_only_pack_stays_on_one_thread() {
        let index = index_of(&[1000, 800]);
        let copy = VaultSevenZipSection::default();
        assert_eq!(plan(&index, &copy, roomy(8)).threads, 1);
    }

    #[test]
    fn plaintext_in_ram_does_not_grow_with_the_files() {
        let small = index_of(&[MIB]);
        let large = index_of(&[4096 * MIB, 4096 * MIB]);
        for opts in [
            VaultSevenZipSection::default(),
            compressed(SevenZipCompression::Medium),
        ] {
            let small_ram = ram(&small, &opts, roomy(1));
            let large_ram = ram(&large, &opts, roomy(1));
            // Only the two extra members of the header differ.
            assert!(large_ram - small_ram < MIB, "{opts:?}");
        }
    }

    #[test]
    fn several_lzma_workers_count_the_largest_block_twice() {
        let index = index_of(&[512 * MIB]);
        let lzma = compressed(SevenZipCompression::Medium);
        assert_eq!(plan(&index, &lzma, roomy(4)).threads, 4);
        assert_eq!(
            ram(&index, &lzma, roomy(4)) - ram(&index, &lzma, roomy(1)),
            3 * lzma_encoder_bytes(5) + 2 * 512 * MIB
        );
    }

    #[test]
    fn lzma_workers_grow_only_while_the_ram_fits() {
        let index = index_of(&[16 * MIB]);
        let lzma = compressed(SevenZipCompression::Medium);
        let fits_three = ram(&index, &lzma, roomy(3));
        assert_eq!(plan(&index, &lzma, limits(8, Some(fits_three))).threads, 3);
        assert_eq!(
            plan(&index, &lzma, limits(8, Some(fits_three - 1))).threads,
            2
        );
        assert_eq!(plan(&index, &lzma, roomy(8)).threads, 8);
    }

    #[test]
    fn a_pack_that_does_not_fit_even_one_worker_fails_closed() {
        let index = index_of(&[16 * MIB]);
        for opts in [
            VaultSevenZipSection::default(),
            compressed(SevenZipCompression::Medium),
        ] {
            let one = ram(&index, &opts, roomy(1));
            for limits in [limits(8, Some(one - 1)), limits(8, None)] {
                assert!(matches!(
                    plan_seven_zip_pack(&index, &opts, "Notes", is_reserved_logical, limits),
                    Err(UprivError::InsufficientRamExport)
                ));
            }
        }
    }

    #[test]
    fn a_block_closes_before_the_file_that_would_pass_the_limit() {
        let index = index_of(&[40 * MIB, 20 * MIB, 10 * MIB, 200 * MIB, 0, MIB]);
        let copy = VaultSevenZipSection::default();
        let planned = plan(&index, &copy, roomy(1));
        assert_eq!(planned.blocks, vec![0..2, 2..3, 3..4, 4..6]);
        assert_eq!(planned.bytes, 271 * MIB);
    }

    #[test]
    fn several_lzma_workers_get_a_chunk_each_per_block() {
        let index = index_of(&[64 * MIB; 8]);
        let lzma = compressed(SevenZipCompression::High);
        let planned = plan(&index, &lzma, roomy(8));
        assert_eq!(planned.threads, 8);
        // Eight 64 MiB chunks: one per worker.
        assert_eq!(planned.blocks, vec![0..8]);
    }

    #[test]
    fn lzma_encoder_bytes_follow_the_crate_allocations() {
        assert_eq!(lzma_hash4_entries(1 << 18), 1 << 17);
        assert_eq!(lzma_hash4_entries(1 << 20), 1 << 19);
        assert_eq!(lzma_hash4_entries(1 << 23), 1 << 22);
        assert_eq!(lzma_hash4_entries(1 << 26), 1 << 24);
        // Level 5: 8 MiB window, BT4 tree of 64 MiB, 16 MiB hash table.
        let level5 = lzma_encoder_bytes(5);
        assert!((93 * MIB..95 * MIB).contains(&level5), "{level5}");
        // Level 9: 64 MiB window, BT4 tree of 512 MiB, 64 MiB hash table.
        let level9 = lzma_encoder_bytes(9);
        assert!((673 * MIB..675 * MIB).contains(&level9), "{level9}");
        // Level 1 chains (HC4) instead of a tree.
        let level1 = lzma_encoder_bytes(1);
        assert!((8 * MIB..10 * MIB).contains(&level1), "{level1}");
    }

    #[test]
    fn lzma_dict_follows_the_encoder_presets() {
        assert_eq!(lzma_dict_bytes(0), 1 << 18);
        assert_eq!(lzma_dict_bytes(3), 1 << 22);
        assert_eq!(lzma_dict_bytes(5), 1 << 23);
        assert_eq!(lzma_dict_bytes(9), 1 << 26);
        assert_eq!(lzma_dict_bytes(99), 1 << 26);
    }

    #[test]
    fn cpu_thread_cap_stays_inside_one_and_eight() {
        let cores = seven_zip_cpu_threads();
        assert!((1..=8).contains(&cores));
    }

    #[test]
    fn unknown_ram_fails_closed() {
        assert!(matches!(
            ensure_available_ram(None, 1).unwrap_err(),
            UprivError::InsufficientRamExport
        ));
        assert!(ensure_available_ram(Some(10), 10).is_ok());
        assert!(matches!(
            ensure_available_ram(Some(9), 10).unwrap_err(),
            UprivError::InsufficientRamExport
        ));
    }

    #[test]
    fn archive_member_name_rejects_dotdot() {
        assert!(archive_member_name("docs/hi.txt").is_ok());
        assert!(archive_member_name("../x").is_err());
        assert!(archive_member_name("/abs").is_err());
        assert!(sevenz_member_name_unsafe("docs//hi.txt"));
    }

    #[test]
    fn the_archive_reaches_its_file_in_large_writes() {
        let data = vec![7u8; 3 * 1024 * 1024];
        let (_tmp, root) = closed_vault(&[("/docs/big.bin", &data)]);
        let dest = CountingCursor {
            inner: Cursor::new(Vec::new()),
            writes: 0,
        };
        let copy = VaultSevenZipSection::default();
        let (packed, _) = pack_into(&root, dest, &copy, roomy(1), &Job::untracked()).unwrap();
        assert!(packed.inner.get_ref().len() as u64 > 3 * MIB);
        // The AES coder emits 16 bytes per write; the buffer turns those into a few.
        assert!(packed.writes < 32, "{} writes", packed.writes);
    }

    #[test]
    fn identical_files_in_separate_blocks_encrypt_differently() {
        let same = vec![0x5au8; 4096];
        let (_tmp, root) = closed_vault(&[("/a.bin", &same), ("/b.bin", &same)]);
        let copy = VaultSevenZipSection::default();
        let one_file_per_block = PackLimits {
            block_bytes: 4096,
            ..roomy(1)
        };
        let packed = pack_into(
            &root,
            Cursor::new(Vec::new()),
            &copy,
            one_file_per_block,
            &Job::untracked(),
        )
        .unwrap()
        .0
        .into_inner();
        // Copy-only blocks follow the 32-byte signature header in order, each
        // as long as its file.
        let first = &packed[32..32 + 4096];
        let second = &packed[32 + 4096..32 + 2 * 4096];
        assert_ne!(first, second, "two blocks share a key and IV");

        let imported = import_logical_seven_zip(
            &root,
            vault_settings("copy"),
            PASSWORD,
            FAST_KDF,
            &packed,
            PASSWORD,
            ImportExtras::default(),
            &crate::test_support::test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &imported, PASSWORD).unwrap();
        assert_eq!(fs_read_file(&root, &imported, "/a.bin").unwrap(), same);
        assert_eq!(fs_read_file(&root, &imported, "/b.bin").unwrap(), same);
        close_vault(&root, &imported).unwrap();
    }

    /// The AES properties of each block of `archive`, then of its encrypted
    /// header, whose coder sits in the descriptor the start header points to.
    /// Reading the header leaves its key on this thread.
    fn aes_properties(archive: &[u8]) -> Vec<Vec<u8>> {
        let aes = EncoderMethod::ID_AES256_SHA256;
        let password = sevenz_password(PASSWORD).unwrap();
        let header = sevenz_rust2::Archive::read(&mut Cursor::new(archive), &password).unwrap();
        let mut found: Vec<Vec<u8>> = header
            .blocks
            .iter()
            .flat_map(|block| &block.coders)
            .filter(|coder| coder.encoder_method_id() == aes)
            .map(|coder| coder.properties().to_vec())
            .collect();
        let offset = u64::from_le_bytes(archive[12..20].try_into().unwrap());
        let size = u64::from_le_bytes(archive[20..28].try_into().unwrap());
        let start = usize::try_from(32 + offset).unwrap();
        let descriptor = &archive[start..start + usize::try_from(size).unwrap()];
        let at = descriptor
            .windows(aes.len())
            .position(|window| window == aes)
            .expect("an encrypted header");
        let len = usize::from(descriptor[at + aes.len()]);
        let props = at + aes.len() + 1;
        found.push(descriptor[props..props + len].to_vec());
        found
    }

    #[test]
    fn every_block_and_the_header_share_the_archive_salt_each_with_its_own_iv() {
        let (_tmp, root) = closed_vault(&[("/a.bin", b"alpha"), ("/b.bin", b"beta")]);
        let one_file_per_block = PackLimits {
            block_bytes: 1,
            ..roomy(1)
        };
        let pack = || {
            pack_into(
                &root,
                Cursor::new(Vec::new()),
                &VaultSevenZipSection::default(),
                one_file_per_block,
                &Job::untracked(),
            )
            .unwrap()
            .0
            .into_inner()
        };
        let first = pack();
        assert!(
            !sevenz_rust2::clear_aes_key_cache(),
            "the pack kept its key"
        );
        let coders = aes_properties(&first);
        assert!(sevenz_rust2::clear_aes_key_cache());
        // Two blocks, then the header.
        assert_eq!(coders.len(), 3);
        for props in &coders {
            assert_eq!(props.len(), 34);
            assert_eq!(props[0] & 0x3F, SEVEN_ZIP_AES_CYCLES_POWER);
            assert_eq!(props[2..18], coders[0][2..18], "one salt per archive");
        }
        let ivs: std::collections::HashSet<&[u8]> =
            coders.iter().map(|props| &props[18..34]).collect();
        assert_eq!(ivs.len(), coders.len(), "an IV used twice");
        let again = aes_properties(&pack());
        assert_ne!(
            again[0][2..18],
            coders[0][2..18],
            "two archives share a salt"
        );
    }

    #[test]
    fn a_pack_with_no_password_has_no_aes_coder_and_reads_without_one() {
        let text = b"readable by anyone ".repeat(400);
        let (_tmp, root) = closed_vault(&[("/docs/hi.txt", &text)]);
        // Encrypted file names need a password: without one they stay visible.
        for compression in [SevenZipCompression::None, SevenZipCompression::Medium] {
            let opts = VaultSevenZipSection {
                encrypt_file_names: true,
                compression,
            };
            for cores in [1, 2] {
                let packed = pack_as(
                    &root,
                    Cursor::new(Vec::new()),
                    None,
                    &opts,
                    roomy(cores),
                    &Job::untracked(),
                )
                .unwrap()
                .0
                .into_inner();
                let mut reader =
                    sevenz_rust2::ArchiveReader::new(Cursor::new(&packed), Password::empty())
                        .unwrap();
                assert!(reader
                    .archive()
                    .blocks
                    .iter()
                    .flat_map(|block| &block.coders)
                    .all(|coder| coder.encoder_method_id() != EncoderMethod::ID_AES256_SHA256));
                assert_eq!(
                    reader
                        .read_file("Notes-sevenzip/notes/docs/hi.txt")
                        .unwrap(),
                    text
                );
            }
        }
    }

    #[test]
    fn an_export_packed_a_thousand_times_smaller_imports_whole() {
        let zeros = vec![0u8; 4 * MIB as usize];
        let (_tmp, root) = closed_vault(&[("/zeros.bin", &zeros)]);
        let lzma = compressed(SevenZipCompression::Low);
        let packed = pack_into(
            &root,
            Cursor::new(Vec::new()),
            &lzma,
            roomy(1),
            &Job::untracked(),
        )
        .unwrap()
        .0
        .into_inner();
        assert!(packed.len() * 1000 < zeros.len(), "{} bytes", packed.len());
        let imported = import_logical_seven_zip(
            &root,
            vault_settings("zeros"),
            PASSWORD,
            FAST_KDF,
            &packed,
            PASSWORD,
            ImportExtras::default(),
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &imported, PASSWORD).unwrap();
        assert_eq!(fs_read_file(&root, &imported, "/zeros.bin").unwrap(), zeros);
        close_vault(&root, &imported).unwrap();
    }

    #[test]
    fn compressed_exports_import_whole_with_one_worker_or_several() {
        // Sixteen random letters: about four bits a byte, so the export packs
        // the text to about half its size.
        let mut seed = 0x9e37_79b9_u32;
        let text: Vec<u8> = (0..360_000)
            .map(|_| {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                b'a' + (seed % 16) as u8
            })
            .collect();
        let (_tmp, root) = closed_vault(&[
            ("/one.txt", &text),
            ("/two/three.txt", &text[..1000]),
            ("/empty.txt", b""),
        ]);
        let lzma = compressed(SevenZipCompression::Low);
        // One worker streams, here in two blocks; two workers share one block.
        for (cores, blocks) in [(1, 2), (2, 1)] {
            let small_blocks = PackLimits {
                block_bytes: 1000,
                ..roomy(cores)
            };
            let store = root
                .vault_dir("notes")
                .unwrap()
                .join(crate::paths::STORE_DIR_NAME);
            let opened = open_store(&store, PASSWORD).unwrap();
            assert_eq!(
                plan(&opened.index, &lzma, small_blocks).blocks.len(),
                blocks
            );
            let packed = pack_into(
                &root,
                Cursor::new(Vec::new()),
                &lzma,
                small_blocks,
                &Job::untracked(),
            )
            .unwrap()
            .0
            .into_inner();
            assert!(packed.len() < text.len() * 3 / 4, "{} bytes", packed.len());
            let imported = import_logical_seven_zip(
                &root,
                vault_settings(&format!("lzma-{cores}")),
                PASSWORD,
                FAST_KDF,
                &packed,
                PASSWORD,
                ImportExtras::default(),
                &crate::test_support::test_job_id(),
            )
            .unwrap()
            .id;
            open_vault(&root, &imported, PASSWORD).unwrap();
            assert_eq!(fs_read_file(&root, &imported, "/one.txt").unwrap(), text);
            assert_eq!(
                fs_read_file(&root, &imported, "/two/three.txt").unwrap(),
                &text[..1000]
            );
            assert!(fs_read_file(&root, &imported, "/empty.txt")
                .unwrap()
                .is_empty());
            close_vault(&root, &imported).unwrap();
        }
    }

    #[test]
    fn files_with_damaged_or_missing_data_go_in_with_zeros_and_are_named() {
        let (_tmp, root) = closed_vault(&[
            ("/docs/hi.txt", b"hello-export"),
            ("/gone.txt", b"gone-data"),
            ("/fine.txt", b"still-fine"),
        ]);
        let store = root
            .vault_dir("notes")
            .unwrap()
            .join(crate::paths::STORE_DIR_NAME);
        let opened = open_store(&store, PASSWORD).unwrap();
        let blob_of = |path: &str| {
            let node = opened.index.find(path).unwrap();
            blob_path(&store, node.as_file().unwrap().0).unwrap()
        };
        let damaged = blob_of("docs/hi.txt");
        let mut bytes = crate::host_fs::read(&damaged).unwrap();
        // Past the key copy and the nonce, inside the blob's one chunk.
        bytes[crate::store::KEY_COPY_LEN as usize + 30] ^= 0x01;
        crate::host_fs::write(&damaged, &bytes).unwrap();
        crate::host_fs::remove_file(blob_of("gone.txt")).unwrap();

        let copy = VaultSevenZipSection::default();
        let (packed, mut unreadable) = pack_into(
            &root,
            Cursor::new(Vec::new()),
            &copy,
            roomy(1),
            &Job::untracked(),
        )
        .unwrap();
        unreadable.sort();
        assert_eq!(unreadable, ["docs/hi.txt", "gone.txt"]);

        let imported = import_logical_seven_zip(
            &root,
            vault_settings("kept"),
            PASSWORD,
            FAST_KDF,
            &packed.into_inner(),
            PASSWORD,
            ImportExtras::default(),
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &imported, PASSWORD).unwrap();
        assert_eq!(
            fs_read_file(&root, &imported, "/docs/hi.txt").unwrap(),
            vec![0u8; 12]
        );
        assert_eq!(
            fs_read_file(&root, &imported, "/gone.txt").unwrap(),
            vec![0u8; 9]
        );
        assert_eq!(
            fs_read_file(&root, &imported, "/fine.txt").unwrap(),
            b"still-fine"
        );
        close_vault(&root, &imported).unwrap();
    }

    #[test]
    fn progress_counts_the_logical_bytes_packed() {
        let data = vec![3u8; 600_000];
        let (_tmp, root) = closed_vault(&[("/a.bin", &data), ("/b.bin", b"tail")]);
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        let copy = VaultSevenZipSection::default();
        pack_into(&root, Cursor::new(Vec::new()), &copy, roomy(1), &job).unwrap();
        let status = job_status(&id).unwrap();
        assert_eq!(status.bytes_total, 600_004);
        assert_eq!(status.bytes_done, 600_004);
    }

    #[test]
    fn a_stop_ends_the_pack_and_its_decrypt_worker() {
        let data = vec![9u8; 2 * 1024 * 1024];
        let (_tmp, root) = closed_vault(&[("/a.bin", &data), ("/b.bin", &data)]);
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        stop_job(&id).unwrap();
        let copy = VaultSevenZipSection::default();
        let packed = pack_into(&root, Cursor::new(Vec::new()), &copy, roomy(1), &job);
        assert!(matches!(job.settle(packed), Err(UprivError::JobStopped)));
    }

    /// A file that stops job `id` at its first write after a byte was packed.
    struct StopsUnderWay {
        file: Cursor<Vec<u8>>,
        id: String,
    }

    impl Write for StopsUnderWay {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            if job_status(&self.id).is_some_and(|status| status.bytes_done > 0) {
                let _ = stop_job(&self.id);
            }
            self.file.write(bytes)
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl Seek for StopsUnderWay {
        fn seek(&mut self, to: std::io::SeekFrom) -> std::io::Result<u64> {
            self.file.seek(to)
        }
    }

    #[test]
    fn a_stop_after_packing_starts_ends_the_pack() {
        let data = vec![9u8; 1024 * 1024];
        let (_tmp, root) = closed_vault(&[("/a.bin", &data), ("/b.bin", &data), ("/c.bin", &data)]);
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        let file = StopsUnderWay {
            file: Cursor::new(Vec::new()),
            id: id.clone(),
        };
        let copy = VaultSevenZipSection::default();
        let packed = pack_into(&root, file, &copy, roomy(1), &job);
        assert!(matches!(job.settle(packed), Err(UprivError::JobStopped)));
        let done = job_status(&id).unwrap().bytes_done;
        assert!(0 < done && done < 3 * 1024 * 1024, "{done}");
    }
}
