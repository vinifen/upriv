//! Logical `.7z` **import**: decode members in process, never a plaintext
//! tree on ordinary disk. Export packing lives in `seven_zip_pack` (same crate).
//!
//! A path is read from the file; in-memory bytes are only the mobile/RPC
//! payload. The header is read and every member classified and named before a
//! vault exists: an anti-item, a member outside its package, or sizes whose
//! total passes 2^64 bytes refuse the archive with nothing made, and every
//! name takes the one the vault gives it, portable and free
//! ([`ImportNames`]). Each member is held to the size its entry declares, so the
//! files to keep must fit on the data folder's drive before a vault exists,
//! and the password test says so too: each as one file (an archive imports
//! whole, so one the drive cannot hold refuses it, `ImportBlocked`), and all
//! together (`ImportSpaceShort`).
//!
//! Workers decode the blocks that hold a file to keep, each taking the next
//! block with a streaming decoder and a source of its own (the file opened
//! again, or the bytes in memory), and write its members straight into
//! `store/`, as the folder import does. The index is sealed in waves, and the
//! tail after the last block. Free RAM sets how many workers run, up to
//! [`import_slots`]: each holds the archive's largest decoder and
//! [`WORKER_SLACK`]. The calling thread is always a worker, and the import goes
//! on with fewer, down to that one, when another thread does not start or the
//! file does not open again as the same file. A block with nothing to keep is
//! not decoded. Empty files are made once every block is in. Each thread that
//! reads the archive wipes the AES key it derived once its work ends.
//!
//! An encrypted header that decodes and reads proves the password: under a
//! wrong one its bytes fail their checksum or their reading. With the header
//! in the clear, an encrypted member read whole to its checksum proves it, and
//! a member in the clear proves nothing: the password test reads the one that
//! costs least to reach, and an import whose data fails reads it again. When
//! it passes the archive is damaged, and when it fails the password is wrong.
//! An archive with no encrypted member opens with any password, as in 7-Zip,
//! so its data that fails is damage. How many workers ran changes neither
//! answer.
//!
//! An export holds a two-folder package (`<outer>/<vault>/…`, with optional
//! `<outer>/.upriv-meta/` as the first block, so a password test reads
//! settings without decoding a vault file). Import also accepts a re-packed
//! single-folder package (`<vault>/…` with optional `.upriv-meta/`) or an
//! ordinary `.7z` of loose files and folders.

use std::collections::{HashMap, HashSet};
use std::io::{self, BufReader, Cursor, ErrorKind, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};

use sevenz_rust2::{Archive, ArchiveEntry, Block, BlockDecoder, EncoderMethod, Password};
use zeroize::Zeroizing;

use crate::config::VaultConfig;
use crate::error::{Result, UprivError};
use crate::host_fs::{File, Metadata};
use crate::paths::DataFolder;
use crate::session::{Job, JobKind, ProgressReader};
use crate::store::{is_skipped_on_import, KdfCost, META_DIR};
use crate::sys_memory::mem_available_bytes;

use super::fs::{
    fs_ensure_folder_path_staged, fs_seal_staged_imports, fs_seal_staged_wave, fs_write_staged,
};
use super::import_job::{fill_new_vault, ImportedVault};
use super::import_names::ImportNames;
use super::import_slots::import_slots;
use super::meta_folder::{
    meta_member, read_carried_effort, read_carried_layout, read_carried_settings, CarriedSettings,
    ImportExtras, MetaMember,
};
use super::os_import::{ensure_archive_fits, log_renamed};
use super::package::{imported_vault_name, is_os_junk, Package};
use super::seven_zip_pack::{sevenz_password, AesKeyWipe};

/// The AES decoder asks for 512 bytes at a time, and a storage-access file
/// pays for each read.
const ARCHIVE_READ_BUFFER: usize = 1024 * 1024;
/// RAM one worker takes beyond its decoders: its read buffer, the AES coder,
/// and the encryption and write of the member it stores.
const WORKER_SLACK: u64 = 64 * 1024 * 1024;
/// What an LZMA or LZMA2 decoder holds beside its window and probabilities:
/// its input buffer and its own fields.
const DECODER_STATE: u64 = 1024 * 1024;
/// The most a password test decodes to reach the carried `config.toml`:
/// settings that end past it are not read.
const SETTINGS_PROBE_CAP: u64 = 16 * 1024 * 1024;

fn archive_invalid(detail: impl Into<String>) -> UprivError {
    UprivError::ImportArchiveInvalid {
        detail: detail.into(),
    }
}

fn missing_vault_folder() -> UprivError {
    archive_invalid("missing .7z vault folder")
}

/// The refusal of one worker whose decoder, or header, declares `kib`.
fn ram_short(kib: usize, available: Option<u64>) -> UprivError {
    UprivError::InsufficientRamImport {
        needed: u64::try_from(kib)
            .unwrap_or(u64::MAX)
            .saturating_mul(1024)
            .saturating_add(WORKER_SLACK),
        available,
    }
}

/// What a failed read of the header means. A wrong password fails the
/// decoding of an encrypted header; a header whose own checksum fails is
/// damaged.
fn header_error(error: sevenz_rust2::Error, available: Option<u64>) -> UprivError {
    use sevenz_rust2::Error;
    match error {
        Error::PasswordRequired | Error::MaybeBadPassword(_) => UprivError::WrongPassword,
        Error::MaxMemLimited { actaul_kb, .. } => ram_short(actaul_kb, available),
        other => archive_invalid(other.to_string()),
    }
}

/// A member's bytes, held to the size its entry declares. A member that ends
/// sooner or holds more fails the read, so the file it was writing is not
/// kept. Read to its end, it is checked against its checksum: the decoder
/// checks it once the member's data ends.
struct SizedMember<R> {
    inner: R,
    /// Bytes the entry still declares.
    left: u64,
    /// A read failed: the member's data, not where it was going.
    failed: bool,
}

impl<R> SizedMember<R> {
    fn new(inner: R, size: u64) -> Self {
        Self {
            inner,
            left: size,
            failed: false,
        }
    }
}

impl<R: Read> SizedMember<R> {
    fn read_sized(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        if self.left == 0 {
            return match self.inner.read(&mut buf[..1])? {
                0 => Ok(0),
                _ => Err(member_size_error("a .7z member holds more than its size")),
            };
        }
        let max = buf
            .len()
            .min(usize::try_from(self.left).unwrap_or(usize::MAX));
        let n = self.inner.read(&mut buf[..max])?;
        if n == 0 {
            return Err(member_size_error("a .7z member ends before its size"));
        }
        self.left -= n as u64;
        Ok(n)
    }
}

impl<R: Read> Read for SizedMember<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let read = self.read_sized(buf);
        if read
            .as_ref()
            .is_err_and(|error| error.kind() != ErrorKind::Interrupted)
        {
            self.failed = true;
        }
        read
    }
}

fn member_size_error(detail: &'static str) -> io::Error {
    io::Error::new(ErrorKind::InvalidData, detail)
}

/// The archive as one worker reads it. Once the import halts every read and
/// seek fails, so a worker in the middle of a block ends there. The first
/// error of the source itself is kept: a decoder's failure after it is the
/// archive's file, not its data.
struct WorkerSource<'h, S> {
    inner: S,
    halted: &'h AtomicBool,
    failed: Option<io::Error>,
}

impl<'h, S> WorkerSource<'h, S> {
    fn new(inner: S, halted: &'h AtomicBool) -> Self {
        Self {
            inner,
            halted,
            failed: None,
        }
    }

    fn ensure_going(&self) -> io::Result<()> {
        if self.halted.load(Ordering::Relaxed) {
            return Err(io::Error::other("the import halted"));
        }
        Ok(())
    }

    fn keep_failure<T>(&mut self, result: io::Result<T>) -> io::Result<T> {
        if let Err(error) = &result {
            if self.failed.is_none() && error.kind() != ErrorKind::Interrupted {
                self.failed = Some(io::Error::new(error.kind(), error.to_string()));
            }
        }
        result
    }
}

impl<S: Read> Read for WorkerSource<'_, S> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.ensure_going()?;
        let read = self.inner.read(buf);
        self.keep_failure(read)
    }
}

impl<S: Seek> Seek for WorkerSource<'_, S> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        self.ensure_going()?;
        let sought = self.inner.seek(pos);
        self.keep_failure(sought)
    }
}

/// An archive's header, and whether reading it proved the password.
struct ArchiveHeader {
    archive: Archive,
    /// The header is encrypted, and it decoded and read under the password.
    proves_password: bool,
}

/// Read the archive's header through `source`: with no password while it is
/// in the clear, else with `password`. Free RAM must hold one worker's slack;
/// the header may declare the rest.
fn read_header<S: Read + Seek>(
    source: &mut WorkerSource<'_, S>,
    password: &Password,
) -> Result<ArchiveHeader> {
    let available = mem_available_bytes();
    let free = match available {
        Some(free) if free >= WORKER_SLACK => free,
        _ => {
            return Err(UprivError::InsufficientRamImport {
                needed: WORKER_SLACK,
                available,
            })
        }
    };
    let limit_kb = usize::try_from((free - WORKER_SLACK) / 1024).unwrap_or(usize::MAX);
    let mut read_with =
        |password: &Password| Archive::read_with_memory_limit(&mut *source, password, limit_kb);
    // An encrypted header asks for the password before it reads its data.
    let (read, proves_password) = match read_with(&Password::empty()) {
        Err(sevenz_rust2::Error::PasswordRequired) => (read_with(password), true),
        clear => (clear, false),
    };
    let archive = read.map_err(|error| match source.failed.take() {
        Some(failed) => UprivError::Io(failed),
        None => header_error(error, available),
    })?;
    Ok(ArchiveHeader {
        archive,
        proves_password,
    })
}

fn normalize_member_name(name: &str, is_dir: bool) -> String {
    let normalized = name.replace('\\', "/");
    let normalized = normalized.trim_start_matches('/');
    let normalized = if is_dir {
        normalized.strip_suffix('/').unwrap_or(normalized)
    } else {
        normalized
    };
    normalized.to_string()
}

/// How the archive's paths map into the new vault.
#[derive(Debug, Clone, PartialEq, Eq)]
enum SevenZipLayout {
    /// A Upriv package: two folders (`<outer>/<vault>/` + optional
    /// `<outer>/.upriv-meta/`) or one folder (`<vault>/` + optional
    /// `.upriv-meta/`).
    Package(Package),
    /// Ordinary documents packed directly in a `.7z` (loose files or multiple
    /// top-level folders with no Upriv package wrapper).
    LooseFiles,
}

#[derive(Debug)]
enum ArchiveMember {
    /// `None` is one of the package's folders (or a skipped folder). `Some` is
    /// a vault folder.
    Directory(Option<String>),
    /// Logical path in the new vault.
    File(String),
    /// `config.toml` of `.upriv-meta/`, beside the vault folder.
    Settings,
    /// `export.json` of `.upriv-meta/`, the unlock effort.
    Effort,
    /// `.upriv-workspace.json` of `.upriv-meta/`.
    Workspace,
    /// A file that is not vault data: the rest of `.upriv-meta/`, OS junk,
    /// or a name an import skips.
    Skipped,
}

/// Determine how a `.7z`'s members map into the vault from its header listing,
/// before decoding any bytes.
fn resolve_archive_layout(entries: &[(&str, bool, bool)]) -> Result<SevenZipLayout> {
    let mut usable: Vec<(String, bool)> = Vec::with_capacity(entries.len());
    for &(raw_name, is_dir, is_anti_item) in entries {
        if is_anti_item {
            return Err(archive_invalid("refusing a .7z anti-item"));
        }
        let name = normalize_member_name(raw_name, is_dir);
        if is_os_junk(&name) {
            continue;
        }
        usable.push((name, is_dir));
    }
    if usable.is_empty() {
        return Err(missing_vault_folder());
    }
    let members = || usable.iter().map(|(name, is_dir)| (name.as_str(), *is_dir));
    if let Some(package) = Package::find_two_folder(members()) {
        return Ok(SevenZipLayout::Package(package));
    }
    // An archive holding only `.upriv-meta/` (with or without its outer
    // directory entry) has no vault content at all.
    let has_vault_entry = usable.iter().any(|(name, is_dir)| {
        if is_skipped_on_import(name) {
            return false;
        }
        if *is_dir {
            let prefix = format!("{name}/{META_DIR}");
            let sub = format!("{prefix}/");
            return !usable
                .iter()
                .any(|(other, _)| other == &prefix || other.starts_with(&sub));
        }
        true
    });
    if !has_vault_entry {
        return Err(missing_vault_folder());
    }
    if let Some(package) = Package::find_one_folder(members()) {
        return Ok(SevenZipLayout::Package(package));
    }
    Ok(SevenZipLayout::LooseFiles)
}

fn archive_layout(archive: &Archive) -> Result<SevenZipLayout> {
    let entries: Vec<(&str, bool, bool)> = archive
        .files
        .iter()
        .map(|entry| (entry.name(), entry.is_directory(), entry.is_anti_item))
        .collect();
    resolve_archive_layout(&entries)
}

/// Classify `entry` against the archive's resolved `layout`.
fn classify_archive_member(entry: &ArchiveEntry, layout: &SevenZipLayout) -> Result<ArchiveMember> {
    if entry.is_anti_item {
        return Err(archive_invalid("refusing a .7z anti-item"));
    }
    let name = normalize_member_name(&entry.name, entry.is_directory);
    if is_os_junk(&name) {
        return Ok(ArchiveMember::Skipped);
    }
    let logical = match layout {
        SevenZipLayout::Package(package) => {
            if package.is_package_folder(&name) {
                if !entry.is_directory {
                    return Err(archive_invalid(
                        "a file sits where a package folder belongs",
                    ));
                }
                return Ok(ArchiveMember::Directory(None));
            }
            if let Some(file) = package.meta(&name) {
                if entry.is_directory {
                    return Ok(ArchiveMember::Directory(None));
                }
                return Ok(match meta_member(file) {
                    MetaMember::Settings => ArchiveMember::Settings,
                    MetaMember::Effort => ArchiveMember::Effort,
                    MetaMember::Workspace => ArchiveMember::Workspace,
                    MetaMember::Other => ArchiveMember::Skipped,
                });
            }
            let Some(logical) = package.inside(&name) else {
                return Err(archive_invalid(
                    "an archive member sits outside the vault folder",
                ));
            };
            logical.to_string()
        }
        SevenZipLayout::LooseFiles => name.trim_end_matches('/').to_string(),
    };
    if entry.is_directory {
        if is_skipped_on_import(&logical) {
            return Ok(ArchiveMember::Directory(None));
        }
        return Ok(ArchiveMember::Directory(Some(logical)));
    }
    if is_skipped_on_import(&logical) {
        return Ok(ArchiveMember::Skipped);
    }
    Ok(ArchiveMember::File(logical))
}

/// Every member of `archive`, classified against `layout`, in archive order.
fn classify_all(archive: &Archive, layout: &SevenZipLayout) -> Result<Vec<ArchiveMember>> {
    archive
        .files
        .iter()
        .map(|entry| classify_archive_member(entry, layout))
        .collect()
}

/// What the import does with one member of the archive.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Part {
    /// Decoded with its block, when that block is, and not kept: a folder, a
    /// member that is not vault data, the carried settings, or a file that a
    /// later member of the same path replaces.
    Pass,
    /// A file with data, at its logical path in the new vault.
    File(String),
    /// A file with no data, made once every block is in.
    Empty(String),
    /// The file-manager layout `.upriv-meta/` carries, kept for the new vault.
    Workspace,
}

/// What an import makes of the archive, planned from its header alone.
#[derive(Debug)]
struct ImportPlan {
    /// One for each member, in archive order.
    parts: Vec<Part>,
    /// The folders made before any file: those the archive lists and those
    /// its files sit in, each once, in archive order.
    folders: Vec<String>,
    /// The blocks that hold a member to keep, in archive order.
    blocks: Vec<usize>,
    /// Folders and files whose own name the vault made portable.
    renamed: usize,
}

impl ImportPlan {
    /// The files to keep, with data or without, of `archive`, whose members
    /// `members` classifies: each one's path from the vault's top as the
    /// archive names it, and the size its entry declares.
    fn kept_files<'p>(
        &'p self,
        archive: &'p Archive,
        members: &'p [ArchiveMember],
    ) -> impl Iterator<Item = (&'p str, u64)> {
        self.parts
            .iter()
            .zip(members)
            .zip(&archive.files)
            .filter_map(|((part, member), entry)| match (part, member) {
                (Part::File(_) | Part::Empty(_), ArchiveMember::File(raw)) => {
                    Some((raw.as_str(), entry.size))
                }
                _ => None,
            })
    }
}

/// Plan the import of `archive`, whose members `members` classifies. Of two
/// files with one path the later is kept, as a later write would replace the
/// earlier. Every name takes the one the vault gives it ([`ImportNames`]), in
/// archive order, so a file and a folder of one name take a number apart.
/// Sizes whose total passes 2^64 bytes refuse the archive. The reader takes
/// the size of each block's last member from the block's own, so a block
/// declares no more than its members.
fn plan_import(
    archive: &Archive,
    members: &[ArchiveMember],
    keep_workspace: bool,
) -> Result<ImportPlan> {
    let declared = archive
        .files
        .iter()
        .try_fold(0u64, |total, entry| total.checked_add(entry.size));
    if declared.is_none() {
        return Err(archive_invalid(
            "the .7z members declare more than 2^64 bytes",
        ));
    }
    let mut last_file = HashMap::new();
    for (index, member) in members.iter().enumerate() {
        if let ArchiveMember::File(logical) = member {
            last_file.insert(logical.as_str(), index);
        }
    }
    let kept = |index: usize, logical: &str| last_file.get(logical) == Some(&index);
    let workspace = members
        .iter()
        .rposition(|member| matches!(member, ArchiveMember::Workspace))
        .filter(|&index| keep_workspace && archive.files[index].size > 0);
    let mut names = ImportNames::new(true);
    let mut folders = Vec::new();
    let mut listed = HashSet::new();
    // Each kept file's path in the new vault, by member.
    let mut files = Vec::with_capacity(members.len());
    for (index, member) in members.iter().enumerate() {
        let (file, folder) = match member {
            ArchiveMember::Directory(Some(raw)) => (None, Some(names.folder(raw))),
            ArchiveMember::File(raw) if kept(index, raw) => {
                let path = names.file(raw);
                let parent = path.rsplit_once('/').map(|(parent, _)| parent.to_string());
                (Some(path), parent)
            }
            _ => (None, None),
        };
        if let Some(folder) = folder.filter(|folder| listed.insert(folder.clone())) {
            folders.push(folder);
        }
        files.push(file);
    }
    let mut parts = Vec::with_capacity(members.len());
    let mut blocks = Vec::new();
    let mut planned = vec![false; archive.blocks.len()];
    for (index, (member, file)) in members.iter().zip(files).enumerate() {
        let part = match (member, file) {
            (ArchiveMember::File(_), Some(path)) => {
                if archive.files[index].size == 0 {
                    Part::Empty(path)
                } else {
                    Part::File(path)
                }
            }
            (ArchiveMember::Workspace, _) if workspace == Some(index) => Part::Workspace,
            _ => Part::Pass,
        };
        if matches!(part, Part::File(_) | Part::Workspace) {
            let block = archive
                .stream_map
                .file_block_index
                .get(index)
                .copied()
                .flatten();
            let Some((block, seen)) =
                block.and_then(|block| Some((block, planned.get_mut(block)?)))
            else {
                return Err(archive_invalid(
                    "a .7z member declares data it does not hold",
                ));
            };
            if !*seen {
                *seen = true;
                blocks.push(block);
            }
        }
        parts.push(part);
    }
    Ok(ImportPlan {
        parts,
        folders,
        blocks,
        renamed: names.renamed(),
    })
}

/// RAM one decoder of `method` takes with these `properties`, beyond a
/// worker's slack: an LZMA or LZMA2 window, its probabilities, and its state.
/// The other coders this build reads (copy, AES, BCJ, BCJ2, Delta) keep a few
/// small buffers. Properties the decoder refuses count nothing: their block
/// fails as it starts.
fn decoder_bytes(method: &[u8], properties: &[u8]) -> u64 {
    if method == EncoderMethod::ID_LZMA2 {
        let window = match properties.first() {
            Some(&bits @ 0..=39) => (2 | u64::from(bits & 1)) << (bits / 2 + 11),
            Some(40) => u64::from(u32::MAX),
            _ => return 0,
        };
        return window + DECODER_STATE;
    }
    if method == EncoderMethod::ID_LZMA {
        let [props, d0, d1, d2, d3, ..] = properties else {
            return 0;
        };
        let window = u64::from(u32::from_le_bytes([*d0, *d1, *d2, *d3])).max(4096);
        let props = props % 45;
        let lp = props / 9;
        let lc = props - lp * 9;
        return window + (1536u64 << (lc + lp)) + DECODER_STATE;
    }
    0
}

/// RAM the decoders of `block` take together.
fn block_decoder_bytes(block: &Block) -> u64 {
    block
        .coders
        .iter()
        .map(|coder| decoder_bytes(coder.encoder_method_id(), coder.properties()))
        .fold(0, u64::saturating_add)
}

/// The workers an import runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Workers {
    count: usize,
    /// The most one decoder may declare, in KiB: each worker's share of free
    /// RAM beyond its slack.
    limit_kb: usize,
}

/// As many workers as `available` RAM holds, up to `slots`, each with
/// `decoders` (the largest of the blocks it may take) and [`WORKER_SLACK`].
/// Refused when not even one fits, or the system does not say how much RAM
/// is free.
fn import_workers(slots: usize, available: Option<u64>, decoders: u64) -> Result<Workers> {
    let needed = WORKER_SLACK.saturating_add(decoders);
    let free = match available {
        Some(free) if free >= needed => free,
        _ => return Err(UprivError::InsufficientRamImport { needed, available }),
    };
    let count = usize::try_from(free / needed)
        .unwrap_or(usize::MAX)
        .clamp(1, slots.max(1));
    // `count` workers of `needed` each fit in `free`, so each share holds one.
    let share = free / count as u64;
    Ok(Workers {
        count,
        limit_kb: usize::try_from((share - WORKER_SLACK) / 1024).unwrap_or(usize::MAX),
    })
}

/// The packed bytes of every block the import does not decode, which its job
/// counts as done.
fn skipped_bytes(archive: &Archive, decoded: &[usize]) -> u64 {
    let firsts = archive.stream_map.block_first_pack_stream_index();
    let sizes = archive.pack_sizes();
    let mut skipped = vec![true; archive.blocks.len()];
    for &block in decoded {
        skipped[block] = false;
    }
    (0..archive.blocks.len())
        .filter(|&block| skipped[block])
        .filter_map(|block| {
            let start = *firsts.get(block)?;
            let end = firsts.get(block + 1).copied().unwrap_or(sizes.len());
            sizes.get(start..end)
        })
        .flatten()
        .fold(0, |total, &size| total.saturating_add(size))
}

/// Why a read of the archive's data stopped.
enum Failure {
    /// A member's data failed to read: a damaged archive once the password
    /// is proved, and a wrong password until then.
    Data(String),
    /// A member's file the vault did not take: the answer, even over another
    /// worker's stop ([`Job::import_write`]).
    Destination(UprivError),
    /// Anything else, as it is: the archive's file, a stop, RAM.
    Other(UprivError),
}

impl Failure {
    /// A data failure that follows a failure of the archive's own file is
    /// that failure.
    fn or_source(self, source: Option<io::Error>) -> Self {
        match (self, source) {
            (Self::Data(_), Some(error)) => Self::Other(UprivError::Io(error)),
            (failure, _) => failure,
        }
    }

    /// What this failure answers, `password_proved` or not.
    fn answer(self, password_proved: bool) -> UprivError {
        match self {
            Self::Data(detail) if password_proved => archive_invalid(detail),
            Self::Data(_) => UprivError::WrongPassword,
            Self::Destination(error) | Self::Other(error) => error,
        }
    }
}

type Decoded = std::result::Result<(), Failure>;

/// What a failed walk through a block means.
fn block_failure(error: sevenz_rust2::Error, available: Option<u64>) -> Failure {
    use sevenz_rust2::Error;
    match error {
        Error::MaxMemLimited { actaul_kb, .. } => Failure::Other(ram_short(actaul_kb, available)),
        Error::PasswordRequired => Failure::Other(UprivError::WrongPassword),
        Error::Io(..) | Error::MaybeBadPassword(_) | Error::ChecksumVerificationFailed => {
            Failure::Data(error.to_string())
        }
        other => Failure::Other(archive_invalid(other.to_string())),
    }
}

/// `mutex`, as it is after a worker's panic.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The blocks an import's workers take in turn, and the first failure among
/// them, with priority for a destination failure.
struct BlockQueue<'h> {
    blocks: &'h [usize],
    next: AtomicUsize,
    halted: &'h AtomicBool,
    failure: Mutex<Option<Failure>>,
}

impl<'h> BlockQueue<'h> {
    fn new(blocks: &'h [usize], halted: &'h AtomicBool) -> Self {
        Self {
            blocks,
            next: AtomicUsize::new(0),
            halted,
            failure: Mutex::new(None),
        }
    }

    fn is_halted(&self) -> bool {
        self.halted.load(Ordering::Relaxed)
    }

    /// The next block nobody took, while the import goes on.
    fn take(&self) -> Option<usize> {
        if self.is_halted() {
            return None;
        }
        self.blocks
            .get(self.next.fetch_add(1, Ordering::Relaxed))
            .copied()
    }

    /// Keep `failure` when it is the first, or the first destination failure,
    /// which wins over any other; then halt every worker.
    fn fail(&self, failure: Failure) {
        let mut first = lock(&self.failure);
        if first.is_none()
            || matches!(failure, Failure::Destination(_))
                && !matches!(*first, Some(Failure::Destination(_)))
        {
            *first = Some(failure);
        }
        drop(first);
        self.halted.store(true, Ordering::Relaxed);
    }

    fn into_failure(self) -> Option<Failure> {
        self.failure
            .into_inner()
            .unwrap_or_else(PoisonError::into_inner)
    }
}

/// Halts the import when the worker holding it panics, so the others end
/// before the panic reaches the caller.
struct HaltOnPanic<'h>(&'h AtomicBool);

impl Drop for HaltOnPanic<'_> {
    fn drop(&mut self) {
        if std::thread::panicking() {
            self.0.store(true, Ordering::Relaxed);
        }
    }
}

/// One import's decoding, shared by its workers.
struct Decode<'a> {
    root: &'a DataFolder,
    vault_id: &'a str,
    archive: &'a Archive,
    password: &'a Password,
    parts: &'a [Part],
    /// The most one decoder may declare, in KiB.
    limit_kb: usize,
    /// Free RAM when the workers were counted.
    available: Option<u64>,
    job: &'a Job,
    /// The carried layout, when one is kept.
    workspace: Mutex<Option<Zeroizing<Vec<u8>>>>,
}

impl Decode<'_> {
    /// Handle member `index` as its part says, reading what it keeps to its
    /// end. The decoder reads the rest through, to its checksum.
    fn member(&self, index: usize, entry: &ArchiveEntry, payload: &mut dyn Read) -> Decoded {
        let mut sized = SizedMember::new(payload, entry.size);
        let done = match &self.parts[index] {
            Part::File(logical) => fs_write_staged(
                self.root,
                self.vault_id,
                &format!("/{logical}"),
                &mut sized,
                entry.size,
            )
            .and_then(|_| fs_seal_staged_wave(self.root, self.vault_id)),
            Part::Workspace => read_carried_layout(&mut sized)
                .map(|layout| *lock(&self.workspace) = layout)
                .map_err(UprivError::from),
            Part::Pass | Part::Empty(_) => return Ok(()),
        };
        match done {
            Ok(()) => Ok(()),
            Err(error) if sized.failed => Err(Failure::Data(error.to_string())),
            Err(error) if matches!(self.parts[index], Part::File(_)) => {
                Err(Failure::Destination(error))
            }
            Err(error) => Err(Failure::Other(error)),
        }
    }
}

/// Decode `block` from its start, handling each member it holds. Ends at the
/// first member that fails, or once the import halts.
fn decode_block<S: Read + Seek>(
    decode: &Decode<'_>,
    queue: &BlockQueue<'_>,
    source: &mut WorkerSource<'_, S>,
    block: usize,
) -> Decoded {
    let mut index = decode.archive.stream_map.block_first_file_index[block];
    let mut failed = None;
    // One thread: the decoder streams, holding its window and no more.
    let walked = BlockDecoder::new_with_memory_limit(
        1,
        decode.limit_kb,
        block,
        decode.archive,
        decode.password,
        source,
    )
    .for_each_entries(&mut |entry: &ArchiveEntry, payload: &mut dyn Read| {
        let at = index;
        index += 1;
        if queue.is_halted() {
            return Ok(false);
        }
        match decode.member(at, entry, payload) {
            Ok(()) => Ok(true),
            Err(failure) => {
                failed = Some(failure);
                Ok(false)
            }
        }
    });
    let failure = match (failed, walked) {
        (Some(failure), _) => failure,
        (None, Ok(_)) => return Ok(()),
        (None, Err(error)) => block_failure(error, decode.available),
    };
    Err(failure.or_source(source.failed.take()))
}

/// One worker: decode the next block until none is left, the import halts,
/// or a block fails, which halts the others.
fn decode_blocks<S: Read + Seek>(
    decode: &Decode<'_>,
    queue: &BlockQueue<'_>,
    source: &mut WorkerSource<'_, S>,
) {
    let _wipe = AesKeyWipe;
    let _halt = HaltOnPanic(queue.halted);
    while let Some(block) = queue.take() {
        let decoded = match decode.job.ensure_running() {
            Ok(()) => decode_block(decode, queue, source, block),
            Err(stopped) => Err(Failure::Other(stopped)),
        };
        if let Err(failure) = decoded {
            queue.fail(failure);
            return;
        }
    }
}

/// Decode every block in `queue` on up to `count` workers. This thread is
/// always one, reading `first`; each other one reads a source `more` gives
/// it. When `more` gives none, or a thread does not start, the workers that
/// run take its blocks.
fn run_workers<'h, S: Read + Seek + Send>(
    decode: &Decode<'_>,
    queue: &BlockQueue<'h>,
    first: &mut WorkerSource<'h, S>,
    more: &mut impl FnMut() -> Option<S>,
    count: usize,
) {
    std::thread::scope(|scope| {
        let others: Vec<_> = (1..count)
            .map_while(|_| {
                let mut source = WorkerSource::new(more()?, queue.halted);
                std::thread::Builder::new()
                    .name("upriv-7z".into())
                    .spawn_scoped(scope, move || decode_blocks(decode, queue, &mut source))
                    .ok()
            })
            .collect();
        decode_blocks(decode, queue, first);
        for worker in others {
            worker
                .join()
                .unwrap_or_else(|panic| std::panic::resume_unwind(panic));
        }
    });
}

/// Make the plan's folders, before any file.
fn make_folders(root: &DataFolder, vault_id: &str, folders: &[String], job: &Job) -> Result<()> {
    let mut known = HashSet::new();
    for folder in folders {
        job.ensure_running()?;
        fs_ensure_folder_path_staged(root, vault_id, folder, &mut known)?;
        job.import_write(fs_seal_staged_wave(root, vault_id))?;
    }
    Ok(())
}

/// Make the plan's empty files. They come after every block, so an import
/// whose data fails first holds no file, and goes.
fn make_empty_files(root: &DataFolder, vault_id: &str, parts: &[Part], job: &Job) -> Result<()> {
    for part in parts {
        if let Part::Empty(logical) = part {
            job.ensure_running()?;
            job.import_write(fs_write_staged(
                root,
                vault_id,
                &format!("/{logical}"),
                &mut io::empty(),
                0,
            ))?;
            job.import_write(fs_seal_staged_wave(root, vault_id))?;
        }
    }
    Ok(())
}

/// The `.7z` an import reads.
struct SevenZipInput<'p, S, M> {
    /// What the header and the first worker read.
    first: S,
    /// A source of its own for one more worker, or `None` to leave it out.
    more: M,
    password: &'p [u8],
    /// The most workers the import runs.
    slots: usize,
}

/// Create a new vault and fill it from the `.7z` `input` describes. The
/// whole plan is made, its room checked, and the workers counted, before the
/// vault exists. Data that fails, with the header in the clear, is told from
/// a wrong password by the member the password test reads, read again.
fn import_archive<S, M>(
    root: &DataFolder,
    config: VaultConfig,
    new_password: &[u8],
    cost: KdfCost,
    input: SevenZipInput<'_, S, M>,
    extras: ImportExtras<'_>,
    job: &Job,
) -> Result<ImportedVault>
where
    S: Read + Seek + Send,
    M: FnMut() -> Option<S>,
{
    let _wipe = AesKeyWipe;
    if new_password.is_empty() {
        return Err(UprivError::WrongPassword);
    }
    extras.check()?;
    let password = sevenz_password(input.password)?;
    let halted = AtomicBool::new(false);
    let mut first = WorkerSource::new(input.first, &halted);
    let header = read_header(&mut first, &password)?;
    let archive = &header.archive;
    let layout = archive_layout(archive)?;
    let members = classify_all(archive, &layout)?;
    let plan = plan_import(archive, &members, extras.keep_workspace)?;
    ensure_archive_fits(root, plan.kept_files(archive, &members))?;
    let decoders = plan
        .blocks
        .iter()
        .map(|&block| block_decoder_bytes(&archive.blocks[block]))
        .max()
        .unwrap_or(0);
    let available = mem_available_bytes();
    let workers = import_workers(input.slots.min(plan.blocks.len()), available, decoders)?;
    let mut more = input.more;
    let filled = fill_new_vault(root, config, new_password, cost, job, |id| {
        make_folders(root, id, &plan.folders, job)?;
        job.advance(skipped_bytes(archive, &plan.blocks));
        let decode = Decode {
            root,
            vault_id: id,
            archive,
            password: &password,
            parts: &plan.parts,
            limit_kb: workers.limit_kb,
            available,
            job,
            workspace: Mutex::new(None),
        };
        let queue = BlockQueue::new(&plan.blocks, &halted);
        run_workers(&decode, &queue, &mut first, &mut more, workers.count);
        if let Some(failure) = queue.into_failure() {
            if let Failure::Destination(error) = failure {
                return job.import_write(Err(error));
            }
            let proved = match failure {
                Failure::Data(_) if !header.proves_password => {
                    password_opens(archive, &members, &password, first.inner)?
                }
                _ => header.proves_password,
            };
            return Err(failure.answer(proved));
        }
        make_empty_files(root, id, &plan.parts, job)?;
        job.import_write(fs_seal_staged_imports(root, id))?;
        let workspace = decode
            .workspace
            .into_inner()
            .unwrap_or_else(PoisonError::into_inner);
        extras.seal(root, id, workspace)
    })?;
    log_renamed(plan.renamed);
    Ok(ImportedVault {
        renamed: plan.renamed,
        ..filled
    })
}

/// What a `.7z`'s password test learns.
#[derive(Debug, Clone)]
pub struct SevenZipProbe {
    /// The settings its `.upriv-meta/` carries.
    pub settings: CarriedSettings,
    /// The name the new vault takes: the name those settings hold, or else
    /// its package's vault folder (`super::package::imported_vault_name`).
    /// `None` for an ordinary `.7z` of loose files, which its file's name names.
    pub vault_name: Option<String>,
}

/// A member a password test reads to its end.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ProbeTarget {
    block: usize,
    index: usize,
}

/// What a password test reads. A block decodes from its start, so a member
/// costs what its block holds up to its end.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ProbePlan {
    /// The carried `config.toml`, read for its settings while it costs no
    /// more than [`SETTINGS_PROBE_CAP`] to reach.
    settings: Option<ProbeTarget>,
    /// The member read to its checksum to prove the password: the carried
    /// settings when they tell it, or else the member that tells it and costs
    /// least to reach. `None` when the header proved the password, when no
    /// member is encrypted, since any password opens the archive then, and
    /// when no encrypted member has a checksum to tell, as in 7-Zip.
    proof: Option<ProbeTarget>,
}

/// Whether member `index`, read to its end, tells the password: its block is
/// encrypted, and it has a checksum.
fn tells_password(archive: &Archive, index: usize) -> bool {
    archive.is_file_encrypted(index) && archive.files.get(index).is_some_and(|entry| entry.has_crc)
}

/// Whether any member of `archive` is encrypted.
fn holds_encrypted(archive: &Archive) -> bool {
    (0..archive.files.len()).any(|index| archive.is_file_encrypted(index))
}

/// What a password test of `archive` reads, with nothing to prove when its
/// header `password_proved`. A member with no data is passed over.
fn probe_plan(archive: &Archive, members: &[ArchiveMember], password_proved: bool) -> ProbePlan {
    let mut reached = vec![0u64; archive.blocks.len()];
    let mut settings = None;
    let mut least: Option<(u64, ProbeTarget)> = None;
    for (index, entry) in archive.files.iter().enumerate() {
        let Some(block) = archive
            .stream_map
            .file_block_index
            .get(index)
            .copied()
            .flatten()
        else {
            continue;
        };
        let Some(through) = reached.get_mut(block) else {
            continue;
        };
        *through = through.saturating_add(entry.size);
        let cost = *through;
        if entry.size == 0 {
            continue;
        }
        let target = ProbeTarget { block, index };
        if settings.is_none()
            && cost <= SETTINGS_PROBE_CAP
            && matches!(members[index], ArchiveMember::Settings)
        {
            settings = Some(target);
        }
        if !password_proved
            && tells_password(archive, index)
            && least.is_none_or(|(least, _)| cost < least)
        {
            least = Some((cost, target));
        }
    }
    // Settings that tell the password are read once, for both.
    let proof = match settings {
        Some(target) if !password_proved && tells_password(archive, target.index) => Some(target),
        _ => least.map(|(_, target)| target),
    };
    ProbePlan { settings, proof }
}

/// Decode `target`'s block up to it and read it to its end, to its checksum:
/// its settings when `settings`, as the carried `config.toml`, with the
/// unlock effort of a `export.json` the walk passes on its way there
/// (an export writes it just before the settings).
fn probe_member<S: Read + Seek>(
    archive: &Archive,
    members: &[ArchiveMember],
    password: &Password,
    source: &mut WorkerSource<'_, S>,
    target: ProbeTarget,
    settings: bool,
) -> std::result::Result<CarriedSettings, Failure> {
    let available = mem_available_bytes();
    let worker = import_workers(
        1,
        available,
        block_decoder_bytes(&archive.blocks[target.block]),
    )
    .map_err(Failure::Other)?;
    let mut index = archive.stream_map.block_first_file_index[target.block];
    let mut carried = CarriedSettings::None;
    let mut effort = None;
    let walked = BlockDecoder::new_with_memory_limit(
        1,
        worker.limit_kb,
        target.block,
        archive,
        password,
        source,
    )
    .for_each_entries(&mut |entry: &ArchiveEntry, payload: &mut dyn Read| {
        let at = index;
        index += 1;
        // Members before the target are decoded through and checked.
        if at < target.index {
            if settings && matches!(members.get(at), Some(ArchiveMember::Effort)) {
                effort = read_carried_effort(&mut SizedMember::new(payload, entry.size))?;
            }
            return Ok(true);
        }
        let mut sized = SizedMember::new(payload, entry.size);
        if settings {
            carried = read_carried_settings(&mut sized)?;
        } else {
            io::copy(&mut sized, &mut io::sink())?;
        }
        Ok(false)
    });
    match walked {
        Ok(_) => Ok(carried.with_effort(effort)),
        Err(error) => Err(block_failure(error, available).or_source(source.failed.take())),
    }
}

/// Whether `password` opens an archive whose header is in the clear, once
/// its data failed: the member that tells the password, read again through
/// `source` to its checksum. `true` when no member is encrypted, since no
/// password changes its data then; `false` when that member's data fails, or
/// when no encrypted member has a checksum to tell.
fn password_opens<S: Read + Seek>(
    archive: &Archive,
    members: &[ArchiveMember],
    password: &Password,
    source: S,
) -> Result<bool> {
    if !holds_encrypted(archive) {
        return Ok(true);
    }
    let Some(target) = probe_plan(archive, members, false).proof else {
        return Ok(false);
    };
    let halted = AtomicBool::new(false);
    let mut source = WorkerSource::new(source, &halted);
    match probe_member(archive, members, password, &mut source, target, false) {
        Ok(_) => Ok(true),
        Err(Failure::Data(_)) => Ok(false),
        Err(Failure::Other(error) | Failure::Destination(error)) => Err(error),
    }
}

/// Password check, the settings the archive carries, and its vault's name.
/// Every member is checked as an import checks it, and the room its files
/// take on the data folder's drive; nothing is made. The member that proves
/// the password is read first, then the settings.
fn probe_archive<S: Read + Seek>(
    root: &DataFolder,
    source: S,
    archive_password: &[u8],
) -> Result<SevenZipProbe> {
    let _wipe = AesKeyWipe;
    let password = sevenz_password(archive_password)?;
    let halted = AtomicBool::new(false);
    let mut source = WorkerSource::new(source, &halted);
    let header = read_header(&mut source, &password)?;
    let archive = &header.archive;
    let layout = archive_layout(archive)?;
    let members = classify_all(archive, &layout)?;
    let plan = plan_import(archive, &members, false)?;
    ensure_archive_fits(root, plan.kept_files(archive, &members))?;
    let probe = probe_plan(archive, &members, header.proves_password);
    // Data that fails is a wrong password only where one changes it: an
    // encrypted member, before anything proved the password.
    let mut read = |target: ProbeTarget, settings: bool, proved: bool| {
        let password_proved = proved || !archive.is_file_encrypted(target.index);
        probe_member(archive, &members, &password, &mut source, target, settings)
            .map_err(|failure| failure.answer(password_proved))
    };
    let mut proved = header.proves_password;
    if let Some(proof) = probe.proof.filter(|&proof| Some(proof) != probe.settings) {
        read(proof, false, proved)?;
        proved = true;
    }
    let settings = match probe.settings {
        Some(target) => read(target, true, proved)?,
        None => CarriedSettings::None,
    };
    let carried = settings
        .read()
        .map(|settings| settings.config.vault.display_name.as_str());
    let vault_name = match &layout {
        SevenZipLayout::Package(package) => Some(imported_vault_name(carried, package)),
        SevenZipLayout::LooseFiles => None,
    };
    Ok(SevenZipProbe {
        settings,
        vault_name,
    })
}

/// The archive file at `path`, and its metadata.
fn open_archive_file(path: &Path) -> Result<(File, Metadata)> {
    if !path.is_absolute() {
        return Err(UprivError::ImportArchiveNotFound(path.to_path_buf()));
    }
    let file = crate::paths::open_nofollow(path, crate::paths::NofollowMode::Read)
        .map_err(|error| super::import::map_archive_open_error(path, error))?;
    let metadata = file.metadata()?;
    Ok((file, metadata))
}

/// `path` opened again for one more worker, while it is still the file
/// `first` describes. `None` leaves that worker out.
fn reopen_archive(path: &Path, first: &Metadata) -> Option<File> {
    let file = crate::paths::open_nofollow(path, crate::paths::NofollowMode::Read).ok()?;
    let metadata = file.metadata().ok()?;
    same_file(first, &metadata).then_some(file)
}

/// Whether two openings of a path reached one file, unchanged between them.
fn same_file(first: &Metadata, other: &Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (first.dev(), first.ino()) != (other.dev(), other.ino()) {
            return false;
        }
    }
    first.len() == other.len() && first.modified().ok() == other.modified().ok()
}

/// One worker's reading of the archive file, counted as the job's progress.
fn buffered(file: File, job: &Job) -> ProgressReader<'_, BufReader<File>> {
    job.progress_reader(BufReader::with_capacity(ARCHIVE_READ_BUFFER, file))
}

/// Password check of a `.7z` in memory, the settings it carries, and its
/// vault's name, as the job `job_id`. Its files must fit in the data folder
/// `root`.
pub fn probe_logical_seven_zip(
    root: &DataFolder,
    archive_bytes: &[u8],
    archive_password: &[u8],
    job_id: &str,
) -> Result<SevenZipProbe> {
    Job::run(job_id, JobKind::ImportProbe, None, |job| {
        job.set_total(archive_bytes.len() as u64);
        probe_archive(
            root,
            job.progress_reader(Cursor::new(archive_bytes)),
            archive_password,
        )
    })
}

/// Password check of a `.7z` file, the settings it carries, and its vault's
/// name, as the job `job_id`. Its files must fit in the data folder `root`.
/// The compressed bytes stay on disk.
pub fn probe_logical_seven_zip_path(
    root: &DataFolder,
    path: &Path,
    archive_password: &[u8],
    job_id: &str,
) -> Result<SevenZipProbe> {
    Job::run(job_id, JobKind::ImportProbe, None, |job| {
        let (file, metadata) = open_archive_file(path)?;
        job.set_total(metadata.len());
        probe_archive(root, buffered(file, job), archive_password)
    })
}

/// Create a new vault and stream logical files from a `.7z` in memory into
/// `store/`, as the job `job_id`. Each worker reads the bytes on its own.
#[allow(clippy::too_many_arguments)]
pub fn import_logical_seven_zip(
    root: &DataFolder,
    config: VaultConfig,
    new_password: &[u8],
    cost: KdfCost,
    archive_bytes: &[u8],
    archive_password: &[u8],
    extras: ImportExtras<'_>,
    job_id: &str,
) -> Result<ImportedVault> {
    let vault_id = config.vault.id.clone();
    Job::run(job_id, JobKind::VaultImport, Some(&vault_id), |job| {
        job.set_total(archive_bytes.len() as u64);
        let source = || job.progress_reader(Cursor::new(archive_bytes));
        let input = SevenZipInput {
            first: source(),
            more: || Some(source()),
            password: archive_password,
            slots: import_slots(),
        };
        import_archive(root, config, new_password, cost, input, extras, job)
    })
}

/// Create a new vault from a `.7z` path, as the job `job_id`. The archive is
/// not loaded into a `Vec`: each worker opens the file on its own.
#[allow(clippy::too_many_arguments)]
pub fn import_logical_seven_zip_path(
    root: &DataFolder,
    config: VaultConfig,
    new_password: &[u8],
    cost: KdfCost,
    archive_path: &Path,
    archive_password: &[u8],
    extras: ImportExtras<'_>,
    job_id: &str,
) -> Result<ImportedVault> {
    let vault_id = config.vault.id.clone();
    Job::run(job_id, JobKind::VaultImport, Some(&vault_id), |job| {
        let (file, metadata) = open_archive_file(archive_path)?;
        job.set_total(metadata.len());
        let input = SevenZipInput {
            first: buffered(file, job),
            more: || reopen_archive(archive_path, &metadata).map(|file| buffered(file, job)),
            password: archive_password,
            slots: import_slots(),
        };
        import_archive(root, config, new_password, cost, input, extras, job)
    })
}

#[cfg(test)]
mod import_mem_tests {
    use super::*;
    use crate::test_support::{data_folder_with, test_job_id, FAST_KDF};
    use crate::{close_vault, create_vault, open_vault};

    const MIB: u64 = 1024 * 1024;

    fn member(name: &str, is_directory: bool) -> ArchiveEntry {
        let mut entry = ArchiveEntry::new();
        entry.name = name.into();
        entry.is_directory = is_directory;
        entry
    }

    #[test]
    fn a_destination_failure_wins_over_a_concurrent_stop() {
        let halted = AtomicBool::new(false);
        let queue = BlockQueue::new(&[], &halted);
        queue.fail(Failure::Other(UprivError::JobStopped));
        queue.fail(Failure::Destination(UprivError::VaultBusy));
        queue.fail(Failure::Data("interrupted".into()));
        assert!(matches!(
            queue.into_failure(),
            Some(Failure::Destination(UprivError::VaultBusy))
        ));
    }

    #[test]
    fn classifies_the_two_folder_export_package_layout() {
        let layout = resolve_archive_layout(&[
            ("Notes-sevenzip", true, false),
            ("Notes-sevenzip/notes", true, false),
            ("Notes-sevenzip/notes/config.toml", false, false),
            ("Notes-sevenzip/notes/docs/hi.txt", false, false),
            ("Notes-sevenzip/.upriv-meta/config.toml", false, false),
            (
                "Notes-sevenzip/.upriv-meta/.upriv-workspace.json",
                false,
                false,
            ),
            ("Notes-sevenzip/.upriv-meta/README.md", false, false),
        ])
        .unwrap();
        assert_eq!(
            layout,
            SevenZipLayout::Package(Package::new("Notes-sevenzip", "notes"))
        );

        assert!(matches!(
            classify_archive_member(&member("Notes-sevenzip", true), &layout).unwrap(),
            ArchiveMember::Directory(None)
        ));
        assert!(matches!(
            classify_archive_member(&member("Notes-sevenzip/notes", true), &layout).unwrap(),
            ArchiveMember::Directory(None)
        ));
        match classify_archive_member(&member("Notes-sevenzip/notes/config.toml", false), &layout)
            .unwrap()
        {
            ArchiveMember::File(logical) => assert_eq!(logical, "config.toml"),
            other => panic!("expected a file, got {other:?}"),
        }
        match classify_archive_member(&member("Notes-sevenzip/notes/docs/hi.txt", false), &layout)
            .unwrap()
        {
            ArchiveMember::File(logical) => assert_eq!(logical, "docs/hi.txt"),
            other => panic!("expected a file, got {other:?}"),
        }

        // Upriv's own names are files of the vault, which the plan numbers.
        for (upriv, logical) in [
            (
                "Notes-sevenzip/notes/docs/.upriv-workspace.json",
                "docs/.upriv-workspace.json",
            ),
            (
                "Notes-sevenzip/notes/.upriv-workspace.json",
                ".upriv-workspace.json",
            ),
        ] {
            match classify_archive_member(&member(upriv, false), &layout).unwrap() {
                ArchiveMember::File(path) => assert_eq!(path, logical),
                other => panic!("expected a file, got {other:?}"),
            }
        }

        assert!(matches!(
            classify_archive_member(
                &member("Notes-sevenzip/.upriv-meta/config.toml", false),
                &layout
            )
            .unwrap(),
            ArchiveMember::Settings
        ));
        assert!(matches!(
            classify_archive_member(
                &member("Notes-sevenzip/.upriv-meta/.upriv-workspace.json", false),
                &layout
            )
            .unwrap(),
            ArchiveMember::Workspace
        ));
        assert!(matches!(
            classify_archive_member(
                &member("Notes-sevenzip/.upriv-meta/README.md", false),
                &layout
            )
            .unwrap(),
            ArchiveMember::Skipped
        ));
        // A vault never holds `.upriv-meta/`: inside the vault folder it is skipped.
        for inside in [
            "Notes-sevenzip/notes/.upriv-meta/config.toml",
            "Notes-sevenzip/notes/docs/.upriv-meta/config.toml",
        ] {
            assert!(matches!(
                classify_archive_member(&member(inside, false), &layout).unwrap(),
                ArchiveMember::Skipped
            ));
        }
        assert!(matches!(
            classify_archive_member(
                &member("Notes-sevenzip/notes/docs/.upriv-meta", true),
                &layout
            )
            .unwrap(),
            ArchiveMember::Directory(None)
        ));

        // Anything outside the resolved package is refused.
        for stray in [
            ("Other/notes/notes.txt", false),
            ("Notes-sevenzip/Other/notes.txt", false),
            ("Notes-sevenzip/notes.txt", false),
        ] {
            assert!(
                classify_archive_member(&member(stray.0, stray.1), &layout).is_err(),
                "{stray:?}"
            );
        }
    }

    #[test]
    fn resolves_repacked_single_folder_and_loose_files_layouts() {
        let repacked = resolve_archive_layout(&[
            ("notes", true, false),
            ("notes/docs/hi.txt", false, false),
            (".upriv-meta/config.toml", false, false),
        ])
        .unwrap();
        assert_eq!(
            repacked,
            SevenZipLayout::Package(Package::single_folder("notes"))
        );
        assert!(matches!(
            classify_archive_member(&member(".upriv-meta/config.toml", false), &repacked).unwrap(),
            ArchiveMember::Settings
        ));
        match classify_archive_member(&member("notes/docs/hi.txt", false), &repacked).unwrap() {
            ArchiveMember::File(logical) => assert_eq!(logical, "docs/hi.txt"),
            other => panic!("expected a file, got {other:?}"),
        }

        let single_dir = resolve_archive_layout(&[
            ("photos/a.jpg", false, false),
            ("photos/sub/b.jpg", false, false),
        ])
        .unwrap();
        assert_eq!(
            single_dir,
            SevenZipLayout::Package(Package::single_folder("photos"))
        );

        let loose = resolve_archive_layout(&[
            ("readme.txt", false, false),
            ("docs/hi.txt", false, false),
            ("photos/a.jpg", false, false),
        ])
        .unwrap();
        assert_eq!(loose, SevenZipLayout::LooseFiles);
        match classify_archive_member(&member("docs/hi.txt", false), &loose).unwrap() {
            ArchiveMember::File(logical) => assert_eq!(logical, "docs/hi.txt"),
            other => panic!("expected a file, got {other:?}"),
        }
        assert!(matches!(
            classify_archive_member(&member(".upriv-workspace.json", false), &loose).unwrap(),
            ArchiveMember::File(_)
        ));

        // Directory entries with a trailing slash (produced by some 7-Zip tools)
        // normalize cleanly.
        let trailing = resolve_archive_layout(&[
            ("Notes-sevenzip/", true, false),
            ("Notes-sevenzip/notes/", true, false),
            ("Notes-sevenzip/notes/docs/", true, false),
            ("Notes-sevenzip/notes/docs/hi.txt", false, false),
        ])
        .unwrap();
        assert_eq!(
            trailing,
            SevenZipLayout::Package(Package::new("Notes-sevenzip", "notes"))
        );
        assert!(matches!(
            classify_archive_member(&member("Notes-sevenzip/notes/docs/", true), &trailing)
                .unwrap(),
            ArchiveMember::Directory(Some(ref d)) if d == "docs"
        ));

        // Config-only archives or empty archives have no vault content.
        assert!(resolve_archive_layout(&[]).is_err());
        assert!(resolve_archive_layout(&[(".upriv-meta/config.toml", false, false)]).is_err());
        assert!(
            resolve_archive_layout(&[("Outer/.upriv-meta/config.toml", false, false)]).is_err()
        );
        // Anti-items are always refused.
        assert!(resolve_archive_layout(&[("a.txt", false, true)]).is_err());
    }

    #[test]
    fn file_node_is_not_treated_as_a_parent_directory() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(&root, config("notes"), b"pass-word-ok", FAST_KDF).unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs::fs_create_named_file(&root, "notes", "/", "docs").unwrap();
        let err = crate::vault::fs::fs_ensure_folder_path_staged(
            &root,
            "notes",
            "docs",
            &mut HashSet::new(),
        )
        .unwrap_err();
        assert!(matches!(err, UprivError::VaultPathExists(_)));
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn probe_rejects_empty_password() {
        let (_tmp, root) = data_folder_with(&[]);
        let err =
            probe_logical_seven_zip(&root, b"7z\xbc\xaf'\x1c", b"", &test_job_id()).unwrap_err();
        assert!(matches!(err, UprivError::WrongPassword));
    }

    #[test]
    fn a_member_reads_exactly_its_declared_size() {
        let read = |data: &'static [u8], size: u64| {
            let mut sized = SizedMember::new(data, size);
            let mut got = Vec::new();
            let result = sized.read_to_end(&mut got);
            (result, got, sized.failed)
        };
        let (exact, got, failed) = read(b"abc", 3);
        assert_eq!(exact.unwrap(), 3);
        assert_eq!(got, b"abc");
        assert!(!failed);
        let (empty, _, failed) = read(b"", 0);
        assert_eq!(empty.unwrap(), 0);
        assert!(!failed);
        for (data, size) in [(&b"abcd"[..], 3), (&b"ab"[..], 3), (&b"a"[..], 0)] {
            let (result, _, failed) = read(data, size);
            assert_eq!(result.unwrap_err().kind(), ErrorKind::InvalidData, "{size}");
            assert!(failed, "{size}");
        }
    }

    const ARCHIVE_PW: &str = "archive-pw";
    const NEW_PW: &[u8] = b"new-pass-word";

    fn config(id: &str) -> VaultConfig {
        toml::from_str(&format!(
            r#"
[vault]
id = "{id}"
display_name = "{id}"
order = 1
[storage]
mode = "encrypted"
"#
        ))
        .expect("config")
    }

    /// A `.7z` of `files` under [`ARCHIVE_PW`]: AES over LZMA2, or AES alone
    /// when not `compress`; each file in a block of its own, or all of them
    /// in one solid block. An empty file has no stream, as 7-Zip writes it.
    fn archive_of(
        files: &[(&str, &[u8])],
        solid: bool,
        encrypt_header: bool,
        compress: bool,
    ) -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        {
            let mut writer = sevenz_rust2::ArchiveWriter::new(&mut out).unwrap();
            writer.set_encrypt_header(encrypt_header);
            let mut methods: Vec<sevenz_rust2::EncoderConfiguration> = vec![
                sevenz_rust2::encoder_options::AesEncoderOptions::new(Password::new(ARCHIVE_PW))
                    .into(),
            ];
            if compress {
                methods.push(EncoderMethod::LZMA2.into());
            }
            writer.set_content_methods(methods);
            if solid {
                writer
                    .push_archive_entries(
                        files
                            .iter()
                            .map(|(name, data)| {
                                let mut entry = ArchiveEntry::new_file(name);
                                entry.has_stream = !data.is_empty();
                                entry
                            })
                            .collect(),
                        files
                            .iter()
                            .map(|(_, data)| sevenz_rust2::SourceReader::new(Cursor::new(*data)))
                            .collect(),
                    )
                    .unwrap();
            } else {
                for (name, data) in files {
                    let source = (!data.is_empty()).then(|| Cursor::new(*data));
                    writer
                        .push_archive_entry(ArchiveEntry::new_file(name), source)
                        .unwrap();
                }
            }
            writer.finish().unwrap();
        }
        out.into_inner()
    }

    /// [`archive_of`] with LZMA2.
    fn seven_zip(files: &[(&str, &[u8])], solid: bool, encrypt_header: bool) -> Vec<u8> {
        archive_of(files, solid, encrypt_header, true)
    }

    /// Where the packed bytes of block `index` of a non-solid `archive` lie.
    fn block_bytes(archive: &[u8], index: usize) -> std::ops::Range<u64> {
        let header = Archive::read(&mut Cursor::new(archive), &Password::new(ARCHIVE_PW)).unwrap();
        let sizes = header.pack_sizes();
        let start = 32 + header.pack_pos() + sizes[..index].iter().sum::<u64>();
        start..start + sizes[index]
    }

    /// The archive, failing every read that reaches `fence`, and stopping the
    /// job `stops` names when one does.
    struct FencedArchive {
        inner: Cursor<Vec<u8>>,
        fence: std::ops::Range<u64>,
        stops: Option<String>,
    }

    impl Read for FencedArchive {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let at = self.inner.position();
            if self.fence.contains(&at) {
                if let Some(id) = &self.stops {
                    crate::session::stop_job(id).unwrap();
                }
                return Err(io::Error::other("read past the fence"));
            }
            let max = if at < self.fence.start {
                buf.len()
                    .min(usize::try_from(self.fence.start - at).unwrap_or(usize::MAX))
            } else {
                buf.len()
            };
            self.inner.read(&mut buf[..max])
        }
    }

    impl Seek for FencedArchive {
        fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
            self.inner.seek(pos)
        }
    }

    fn fenced(archive: &[u8], fence: std::ops::Range<u64>) -> FencedArchive {
        FencedArchive {
            inner: Cursor::new(archive.to_vec()),
            fence,
            stops: None,
        }
    }

    /// Run [`import_archive`] into a new vault `id` as the job `job_id`: the
    /// first worker reads `first`, and each other one a source `more` gives,
    /// up to `slots` workers.
    fn import_through<S, M>(
        root: &DataFolder,
        id: &str,
        job_id: &str,
        slots: usize,
        first: S,
        more: M,
    ) -> Result<ImportedVault>
    where
        S: Read + Seek + Send,
        M: FnMut() -> Option<S>,
    {
        import_with(root, id, job_id, ARCHIVE_PW, slots, first, more)
    }

    /// [`import_through`] with the archive password `password`.
    fn import_with<S, M>(
        root: &DataFolder,
        id: &str,
        job_id: &str,
        password: &str,
        slots: usize,
        first: S,
        more: M,
    ) -> Result<ImportedVault>
    where
        S: Read + Seek + Send,
        M: FnMut() -> Option<S>,
    {
        Job::run(job_id, JobKind::VaultImport, Some(id), |job| {
            let input = SevenZipInput {
                first,
                more,
                password: password.as_bytes(),
                slots,
            };
            import_archive(
                root,
                config(id),
                NEW_PW,
                FAST_KDF,
                input,
                ImportExtras::default(),
                job,
            )
        })
    }

    fn read_back(root: &DataFolder, id: &str, files: &[(&str, &[u8])]) {
        open_vault(root, id, NEW_PW).unwrap();
        for (path, data) in files {
            assert_eq!(
                crate::vault::fs_read_file(root, id, path).unwrap(),
                *data,
                "{id} {path}"
            );
        }
        close_vault(root, id).unwrap();
    }

    #[test]
    fn one_worker_or_several_import_the_same_vault() {
        let (_tmp, root) = data_folder_with(&[]);
        let large = vec![7u8; 5000];
        let archive = seven_zip(
            &[
                ("notes/a.txt", b"alpha"),
                ("notes/docs/b.txt", b"beta beta"),
                ("notes/empty.txt", b""),
                ("notes/docs/deep/c.txt", b"gamma"),
                // The later member of a path is the one kept.
                ("notes/a.txt", b"alpha again"),
                ("notes/d.bin", &large),
                ("notes/e.txt", b"epsilon"),
            ],
            false,
            true,
        );
        let expected: [(&str, &[u8]); 6] = [
            ("/a.txt", b"alpha again"),
            ("/docs/b.txt", b"beta beta"),
            ("/empty.txt", b""),
            ("/docs/deep/c.txt", b"gamma"),
            ("/d.bin", &large),
            ("/e.txt", b"epsilon"),
        ];
        // Every other worker gets a copy, one of them does, or none can open
        // one: the import goes on with the workers it has.
        let bytes = archive.as_slice();
        for (case, (copies, slots)) in [(0, 1), (usize::MAX, 4), (1, 4), (0, 4)]
            .into_iter()
            .enumerate()
        {
            let id = format!("workers-{case}");
            let mut left: usize = copies;
            let more = move || {
                left = left.checked_sub(1)?;
                Some(Cursor::new(bytes))
            };
            let imported =
                import_through(&root, &id, &test_job_id(), slots, Cursor::new(bytes), more)
                    .unwrap();
            assert!(!imported.stopped, "{id}");
            read_back(&root, &id, &expected);
        }
    }

    #[test]
    fn the_password_test_and_the_import_leave_no_key_behind() {
        let (_tmp, root) = data_folder_with(&[]);
        let archive = seven_zip(
            &[("notes/a.txt", b"alpha"), ("notes/b.txt", b"beta")],
            false,
            true,
        );
        // The crate's own writer keeps the key it derived on this thread.
        assert!(sevenz_rust2::clear_aes_key_cache());
        probe_logical_seven_zip(&root, &archive, ARCHIVE_PW.as_bytes(), &test_job_id()).unwrap();
        assert!(
            !sevenz_rust2::clear_aes_key_cache(),
            "the password test kept its key"
        );
        let bytes = archive.as_slice();
        import_through(&root, "keys", &test_job_id(), 4, Cursor::new(bytes), || {
            Some(Cursor::new(bytes))
        })
        .unwrap();
        assert!(
            !sevenz_rust2::clear_aes_key_cache(),
            "the import kept its key"
        );
        read_back(&root, "keys", &[("/a.txt", b"alpha"), ("/b.txt", b"beta")]);
    }

    #[test]
    fn a_path_import_opens_the_file_again_for_each_worker() {
        let (_tmp, root) = data_folder_with(&[]);
        let files: [(&str, &[u8]); 3] = [
            ("notes/a.txt", b"alpha"),
            ("notes/b.txt", b"beta"),
            ("notes/c.txt", b"gamma"),
        ];
        let away = tempfile::tempdir().unwrap();
        let path = away.path().join("notes.7z");
        std::fs::write(&path, seven_zip(&files, false, false)).unwrap();
        let probe =
            probe_logical_seven_zip_path(&root, &path, ARCHIVE_PW.as_bytes(), &test_job_id())
                .unwrap();
        assert_eq!(probe.vault_name.as_deref(), Some("notes"));
        import_logical_seven_zip_path(
            &root,
            config("from-path"),
            NEW_PW,
            FAST_KDF,
            &path,
            ARCHIVE_PW.as_bytes(),
            ImportExtras::default(),
            &test_job_id(),
        )
        .unwrap();
        read_back(
            &root,
            "from-path",
            &[
                ("/a.txt", b"alpha"),
                ("/b.txt", b"beta"),
                ("/c.txt", b"gamma"),
            ],
        );

        // A file that changed after the first opening gives no other worker.
        let first = std::fs::metadata(&path).unwrap();
        assert!(same_file(&first, &std::fs::metadata(&path).unwrap()));
        assert!(reopen_archive(&path, &first).is_some());
        std::fs::write(&path, b"another file").unwrap();
        assert!(!same_file(&first, &std::fs::metadata(&path).unwrap()));
        assert!(reopen_archive(&path, &first).is_none());
    }

    #[test]
    fn a_stop_between_blocks_keeps_the_files_before_it() {
        let (_tmp, root) = data_folder_with(&[]);
        let archive = seven_zip(&[("a.txt", b"alpha"), ("b.txt", b"beta")], false, true);
        let id = test_job_id();
        let stop = FencedArchive {
            stops: Some(id.clone()),
            ..fenced(&archive, block_bytes(&archive, 1))
        };
        let imported = import_through(&root, "stopped", &id, 1, stop, || None).unwrap();
        assert!(imported.stopped);
        open_vault(&root, "stopped", NEW_PW).unwrap();
        assert_eq!(
            crate::vault::fs_read_file(&root, "stopped", "/a.txt").unwrap(),
            b"alpha"
        );
        assert!(crate::vault::fs_read_file(&root, "stopped", "/b.txt").is_err());
        close_vault(&root, "stopped").unwrap();
    }

    #[test]
    fn a_source_that_fails_ends_the_import_on_every_worker() {
        let (_tmp, root) = data_folder_with(&[]);
        let names: Vec<String> = (0..12).map(|at| format!("f{at}.txt")).collect();
        let files: Vec<(&str, &[u8])> = names
            .iter()
            .map(|name| (name.as_str(), &b"some data"[..]))
            .collect();
        let archive = seven_zip(&files, false, true);
        let fence = block_bytes(&archive, 6);
        let source = || fenced(&archive, fence.clone());
        let error = import_through(&root, "failed", &test_job_id(), 4, source(), || {
            Some(source())
        })
        .unwrap_err();
        // The archive's file failed, not its data: no wrong password.
        assert!(matches!(error, UprivError::Io(_)), "{error:?}");
    }

    #[test]
    fn a_member_with_upriv_s_name_takes_a_number() {
        let (_tmp, root) = data_folder_with(&[]);
        let archive = seven_zip(
            &[(".upriv-workspace.json", b"{}"), ("b.txt", b"beta")],
            false,
            true,
        );
        let imported = import_through(
            &root,
            "numbered",
            &test_job_id(),
            4,
            Cursor::new(archive.clone()),
            || Some(Cursor::new(archive.clone())),
        )
        .unwrap();
        assert_eq!(imported.renamed, 0);
        read_back(
            &root,
            "numbered",
            &[("/.upriv-workspace_2.json", b"{}"), ("/b.txt", b"beta")],
        );
    }

    #[test]
    fn the_password_test_reads_only_the_block_it_checks() {
        let (_tmp, root) = data_folder_with(&[]);
        let files: [(&str, &[u8]); 2] = [("a.txt", b"alpha"), ("b.txt", b"be")];
        // With the header in the clear, `b.txt` costs less to reach.
        let clear = seven_zip(&files, false, false);
        let fence = block_bytes(&clear, 0);
        let probe =
            probe_archive(&root, fenced(&clear, fence.clone()), ARCHIVE_PW.as_bytes()).unwrap();
        assert_eq!(probe.settings, CarriedSettings::None);
        assert_eq!(probe.vault_name, None);
        // An import reads block 0, where the fence fails it as the file.
        let error = import_through(
            &root,
            "fenced",
            &test_job_id(),
            1,
            fenced(&clear, fence),
            || None,
        )
        .unwrap_err();
        assert!(matches!(error, UprivError::Io(_)), "{error:?}");
        assert!(!root.vault_dir("fenced").unwrap().exists());
        // An encrypted header proves the password: with no settings to read,
        // the test reads no block.
        let encrypted = seven_zip(&files, false, true);
        let blocks = block_bytes(&encrypted, 0).start..block_bytes(&encrypted, 1).end;
        probe_archive(&root, fenced(&encrypted, blocks), ARCHIVE_PW.as_bytes()).unwrap();
    }

    #[test]
    fn a_wrong_password_answers_as_one_whatever_the_archive_holds() {
        let (_tmp, root) = data_folder_with(&[]);
        let settings: &[u8] = b"[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\norder = 1\n";
        let files: [(&str, &[u8]); 3] = [
            (".upriv-meta/config.toml", settings),
            ("notes/a.txt", b"alpha"),
            ("notes/b.txt", b"beta"),
        ];
        // AES alone decodes any password to bytes; only a checksum tells.
        for compress in [true, false] {
            for solid in [true, false] {
                for encrypt_header in [false, true] {
                    let archive = archive_of(&files, solid, encrypt_header, compress);
                    let case = format!(
                        "compress {compress}, solid {solid}, encrypted header {encrypt_header}"
                    );
                    let probe = |password: &[u8]| {
                        probe_logical_seven_zip(&root, &archive, password, &test_job_id())
                    };
                    let right = probe(ARCHIVE_PW.as_bytes()).unwrap();
                    assert_eq!(
                        right.settings.read().map(|carried| carried
                            .config
                            .vault
                            .display_name
                            .as_str()),
                        Some("Notes"),
                        "{case}"
                    );
                    assert!(
                        matches!(probe(b"not-the-password"), Err(UprivError::WrongPassword)),
                        "{case}"
                    );
                    let id = format!("wrong-{compress}-{solid}-{encrypt_header}");
                    assert!(
                        matches!(
                            import_logical_seven_zip(
                                &root,
                                config(&id),
                                NEW_PW,
                                FAST_KDF,
                                &archive,
                                b"not-the-password",
                                ImportExtras::default(),
                                &test_job_id(),
                            ),
                            Err(UprivError::WrongPassword)
                        ),
                        "{case}"
                    );
                    assert!(!root.vault_dir(&id).unwrap().exists(), "{case}");
                }
            }
        }
    }

    #[test]
    fn a_member_past_the_settings_cap_still_proves_the_password() {
        // AES alone, the header in the clear, and one member past the cap: a
        // wrong key decodes it to bytes only its checksum refuses.
        let (_tmp, root) = data_folder_with(&[]);
        let big = vec![0x5a_u8; (SETTINGS_PROBE_CAP + 4096) as usize];
        let archive = archive_of(&[("notes/big.bin", &big)], false, false, false);
        let probe =
            |password: &[u8]| probe_logical_seven_zip(&root, &archive, password, &test_job_id());
        assert_eq!(
            probe(ARCHIVE_PW.as_bytes()).unwrap().vault_name.as_deref(),
            Some("notes")
        );
        assert!(matches!(
            probe(b"not-the-password"),
            Err(UprivError::WrongPassword)
        ));
    }

    /// Four files, each in a block of its own. `a.txt` costs least to reach,
    /// so the password test reads block 0.
    const FOUR_BLOCKS: [(&str, &[u8]); 4] = [
        ("a.txt", b"al"),
        ("b.txt", b"beta beta"),
        ("c.txt", b"gamma gamma"),
        ("d.txt", b"delta delta"),
    ];

    /// `archive` with the packed bytes of block `index` damaged.
    fn damaged(archive: &[u8], index: usize) -> Vec<u8> {
        let mut bytes = archive.to_vec();
        bytes[block_bytes(archive, index).start as usize + 1] ^= 0x40;
        bytes
    }

    #[test]
    fn the_member_the_password_test_reads_tells_the_password() {
        let archive = seven_zip(&FOUR_BLOCKS, false, false);
        let header = Archive::read(&mut Cursor::new(&archive), &Password::empty()).unwrap();
        let members = classify_all(&header, &archive_layout(&header).unwrap()).unwrap();
        let opens = |bytes: &[u8], password: &str| {
            password_opens(
                &header,
                &members,
                &Password::new(password),
                Cursor::new(bytes),
            )
            .unwrap()
        };
        assert!(opens(&archive, ARCHIVE_PW));
        assert!(!opens(&archive, "not-the-password"));
        // Damage the test does not read changes nothing; damage it reads
        // fails as a wrong password would.
        assert!(opens(&damaged(&archive, 2), ARCHIVE_PW));
        assert!(!opens(&damaged(&archive, 0), ARCHIVE_PW));
    }

    #[test]
    fn damaged_data_answers_the_same_with_one_worker_or_several() {
        let (_tmp, root) = data_folder_with(&[]);
        for encrypt_header in [false, true] {
            let archive = seven_zip(&FOUR_BLOCKS, false, encrypt_header);
            let late = damaged(&archive, 2);
            for slots in [1, 4] {
                let case = format!("encrypted header {encrypt_header}, {slots} workers");
                let import = |id: &str, password: &str| {
                    let id = format!("{id}-{encrypt_header}-{slots}");
                    let bytes = late.as_slice();
                    let imported = import_with(
                        &root,
                        &id,
                        &test_job_id(),
                        password,
                        slots,
                        Cursor::new(bytes),
                        || Some(Cursor::new(bytes)),
                    );
                    (imported, root.vault_dir(&id).unwrap().exists())
                };
                let (broken, _) = import("broken", ARCHIVE_PW);
                assert!(
                    matches!(broken, Err(UprivError::ImportArchiveInvalid { .. })),
                    "{case}: {broken:?}"
                );
                // A wrong password stays a wrong one, with no vault left.
                let (wrong, kept) = import("wrong", "not-the-password");
                assert!(
                    matches!(wrong, Err(UprivError::WrongPassword)),
                    "{case}: {wrong:?}"
                );
                assert!(!kept, "{case}");
            }
        }
    }

    #[test]
    fn the_password_test_reads_past_empty_members() {
        let (_tmp, root) = data_folder_with(&[]);
        let files: [(&str, &[u8]); 2] = [("empty.txt", b""), ("a.txt", b"alpha")];
        for solid in [true, false] {
            let archive = seven_zip(&files, solid, false);
            let probe = |password: &[u8]| {
                probe_logical_seven_zip(&root, &archive, password, &test_job_id())
            };
            assert!(probe(ARCHIVE_PW.as_bytes()).is_ok(), "solid {solid}");
            assert!(
                matches!(probe(b"not-the-password"), Err(UprivError::WrongPassword)),
                "solid {solid}"
            );
        }
    }

    #[test]
    fn a_cut_short_archive_fails_and_leaves_no_vault() {
        let (_tmp, root) = data_folder_with(&[]);
        let whole = seven_zip(&[("a.txt", b"alpha"), ("b.txt", b"beta")], false, true);
        for len in [whole.len() - 1, whole.len() / 2, 40, 32, 31, 6, 0] {
            let cut = &whole[..len];
            assert!(
                probe_logical_seven_zip(&root, cut, ARCHIVE_PW.as_bytes(), &test_job_id()).is_err(),
                "{len}"
            );
            let id = format!("cut-{len}");
            assert!(
                import_logical_seven_zip(
                    &root,
                    config(&id),
                    NEW_PW,
                    FAST_KDF,
                    cut,
                    ARCHIVE_PW.as_bytes(),
                    ImportExtras::default(),
                    &test_job_id(),
                )
                .is_err(),
                "{len}"
            );
            assert!(!root.vault_dir(&id).unwrap().exists(), "{len}");
        }
    }

    /// CRC-32 (IEEE), as the 7z headers carry it.
    fn crc32(bytes: &[u8]) -> u32 {
        let mut crc = !0u32;
        for &byte in bytes {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                crc = if crc & 1 == 1 {
                    (crc >> 1) ^ 0xEDB8_8320
                } else {
                    crc >> 1
                };
            }
        }
        !crc
    }

    #[test]
    fn a_header_that_declares_a_huge_file_count_is_refused() {
        // Header, FilesInfo, a count of 2^63 - 1, no properties, end.
        let mut header = vec![0x01, 0x05, 0xFF];
        header.extend_from_slice(&(u64::MAX >> 1).to_le_bytes());
        header.extend_from_slice(&[0x00, 0x00]);
        let mut start = Vec::new();
        start.extend_from_slice(&0u64.to_le_bytes());
        start.extend_from_slice(&(header.len() as u64).to_le_bytes());
        start.extend_from_slice(&crc32(&header).to_le_bytes());
        let mut archive = vec![b'7', b'z', 0xBC, 0xAF, 0x27, 0x1C, 0, 4];
        archive.extend_from_slice(&crc32(&start).to_le_bytes());
        archive.extend_from_slice(&start);
        archive.extend_from_slice(&header);
        let (_tmp, root) = data_folder_with(&[]);
        let error = probe_logical_seven_zip(&root, &archive, ARCHIVE_PW.as_bytes(), &test_job_id())
            .unwrap_err();
        assert!(
            matches!(error, UprivError::ImportArchiveInvalid { .. }),
            "{error:?}"
        );
    }

    /// A header listing `entries` (name, size, block); a name ending in `/`
    /// is a folder. Each block number named is a block, and each member in a
    /// block has a checksum, as 7-Zip writes them.
    fn listing(entries: &[(&str, u64, Option<usize>)]) -> Archive {
        let blocks = entries
            .iter()
            .filter_map(|&(_, _, block)| block)
            .max()
            .map_or(0, |last| last + 1);
        let mut archive = Archive::default();
        archive.blocks = vec![Block::default(); blocks];
        archive.files = entries
            .iter()
            .map(|&(name, size, block)| {
                let mut entry = member(name.trim_end_matches('/'), name.ends_with('/'));
                entry.has_stream = block.is_some();
                entry.has_crc = block.is_some();
                entry.size = size;
                entry
            })
            .collect();
        archive.stream_map.file_block_index = entries.iter().map(|&(_, _, block)| block).collect();
        archive.stream_map.block_first_file_index = (0..blocks)
            .map(|block| {
                entries
                    .iter()
                    .position(|&(_, _, of)| of == Some(block))
                    .unwrap()
            })
            .collect();
        archive
    }

    fn plan_of(archive: &Archive, keep_workspace: bool) -> Result<ImportPlan> {
        let members = classify_all(archive, &archive_layout(archive)?)?;
        plan_import(archive, &members, keep_workspace)
    }

    #[test]
    fn the_plan_keeps_the_last_file_of_a_path_and_decodes_only_its_blocks() {
        let archive = listing(&[
            ("notes/", 0, None),
            ("notes/a.txt", 5, Some(0)),
            ("notes/kept/", 0, None),
            ("notes/.DS_Store", 3, Some(1)),
            ("notes/docs/b.txt", 4, Some(2)),
            ("notes/empty.txt", 0, None),
            ("notes/a.txt", 2, Some(3)),
        ]);
        let plan = plan_of(&archive, false).unwrap();
        assert_eq!(
            plan.parts,
            vec![
                Part::Pass,
                Part::Pass,
                Part::Pass,
                Part::Pass,
                Part::File("docs/b.txt".into()),
                Part::Empty("empty.txt".into()),
                Part::File("a.txt".into()),
            ]
        );
        assert_eq!(plan.folders, vec!["kept".to_string(), "docs".to_string()]);
        // The first `a.txt` and the OS junk need no decoding.
        assert_eq!(plan.blocks, vec![2, 3]);
    }

    #[test]
    fn the_plan_keeps_the_carried_layout_only_when_asked() {
        let archive = listing(&[
            (".upriv-meta/.upriv-workspace.json", 9, Some(0)),
            ("notes/a.txt", 1, Some(1)),
        ]);
        let kept = plan_of(&archive, true).unwrap();
        assert_eq!(
            kept.parts,
            vec![Part::Workspace, Part::File("a.txt".into())]
        );
        assert_eq!(kept.blocks, vec![0, 1]);
        let left = plan_of(&archive, false).unwrap();
        assert_eq!(left.parts, vec![Part::Pass, Part::File("a.txt".into())]);
        assert_eq!(left.blocks, vec![1]);
    }

    #[test]
    fn the_plan_names_each_member_as_the_vault_holds_it() {
        let plan = plan_of(
            &listing(&[
                ("notes/a:b.txt", 1, Some(0)),
                ("notes/a_b.txt", 1, Some(1)),
                ("notes/.upriv-workspace.json", 1, Some(2)),
                ("notes/a", 1, Some(3)),
                ("notes/a/b.txt", 1, Some(4)),
            ]),
            false,
        )
        .unwrap();
        assert_eq!(
            plan.parts,
            vec![
                Part::File("a_b.txt".into()),
                Part::File("a_b_2.txt".into()),
                Part::File(".upriv-workspace_2.json".into()),
                Part::File("a".into()),
                Part::File("a_2/b.txt".into()),
            ]
        );
        assert_eq!(plan.folders, vec!["a_2".to_string()]);
        // `a:b.txt`; a number is not a change of name.
        assert_eq!(plan.renamed, 1);

        // A folder listed first keeps its name, and the file takes a number.
        let plan = plan_of(
            &listing(&[("notes/a/", 0, None), ("notes/a", 1, Some(0))]),
            false,
        )
        .unwrap();
        assert_eq!(plan.parts, vec![Part::Pass, Part::File("a_2".into())]);
        assert_eq!(plan.folders, vec!["a".to_string()]);
        // Data a member declares but no block holds.
        assert!(plan_of(&listing(&[("notes/a.txt", 5, None)]), false).is_err());
    }

    #[test]
    fn the_plan_lists_the_files_it_keeps_and_refuses_sizes_past_2_64() {
        let archive = listing(&[
            ("notes/a.txt", 6, Some(0)),
            ("notes/.DS_Store", 7, Some(1)),
            ("notes/b.txt", 5, Some(2)),
            ("notes/empty.txt", 0, None),
            ("notes/a.txt", 3, Some(3)),
        ]);
        let members = classify_all(&archive, &archive_layout(&archive).unwrap()).unwrap();
        let plan = plan_import(&archive, &members, false).unwrap();
        // `b.txt`, the empty file, and the later `a.txt`, with their sizes.
        let kept: Vec<(&str, u64)> = plan.kept_files(&archive, &members).collect();
        assert_eq!(kept, [("b.txt", 5), ("empty.txt", 0), ("a.txt", 3)]);
        let overflowing = listing(&[("notes/a", u64::MAX, Some(0)), ("notes/b", 1, Some(1))]);
        assert!(matches!(
            plan_of(&overflowing, false),
            Err(UprivError::ImportArchiveInvalid { .. })
        ));
    }

    #[test]
    fn files_the_drive_cannot_hold_refuse_the_archive_before_a_vault_is_made() {
        use crate::vault::os_import::{with_file_limit, with_free_bytes};
        let (_tmp, root) = data_folder_with(&[]);
        let files: [(&str, &[u8]); 2] = [("notes/a.txt", b"alpha"), ("notes/b.txt", b"beta")];
        let archive = seven_zip(&files, false, true);
        let bytes = archive.as_slice();
        // A drive whose file system holds no file this large refuses the
        // archive whole, naming each file it cannot hold.
        let limit = 4096;
        assert_eq!(crate::store::largest_storable(limit), 0);
        let too_large = with_file_limit(limit, || {
            probe_logical_seven_zip(&root, bytes, ARCHIVE_PW.as_bytes(), &test_job_id())
        });
        assert!(
            matches!(&too_large, Err(UprivError::ImportBlocked { count: 2, items, whole: true })
            if items.iter().map(|item| (item.path.as_str(), item.reason)).eq([
                ("a.txt", crate::error::ImportBlockReason::TooLarge),
                ("b.txt", crate::error::ImportBlockReason::TooLarge),
            ])),
            "{too_large:?}"
        );
        let refused = with_file_limit(limit, || {
            import_through(
                &root,
                "large",
                &test_job_id(),
                1,
                Cursor::new(bytes),
                || None,
            )
        });
        assert!(
            matches!(refused, Err(UprivError::ImportBlocked { whole: true, .. })),
            "{refused:?}"
        );
        assert!(!root.vault_dir("large").unwrap().exists());
        let needed = crate::store::stored_bytes(9, 2);
        let short = with_free_bytes(needed - 1, || {
            probe_logical_seven_zip(&root, bytes, ARCHIVE_PW.as_bytes(), &test_job_id())
        });
        assert!(
            matches!(short, Err(UprivError::ImportSpaceShort { needed: asked, available })
                if asked == needed && available == needed - 1),
            "{short:?}"
        );
        let refused = with_free_bytes(needed - 1, || {
            import_through(
                &root,
                "short",
                &test_job_id(),
                1,
                Cursor::new(bytes),
                || None,
            )
        });
        assert!(
            matches!(refused, Err(UprivError::ImportSpaceShort { .. })),
            "{refused:?}"
        );
        assert!(!root.vault_dir("short").unwrap().exists());
        // Room for what the files take is enough.
        with_free_bytes(needed, || {
            import_through(&root, "room", &test_job_id(), 1, Cursor::new(bytes), || {
                None
            })
        })
        .unwrap();
        read_back(&root, "room", &[("/a.txt", b"alpha"), ("/b.txt", b"beta")]);
    }

    /// A block whose coders hold AES, from a real archive's header.
    fn aes_block() -> Block {
        let archive = seven_zip(&[("a.txt", b"a")], false, false);
        Archive::read(&mut Cursor::new(archive), &Password::empty())
            .unwrap()
            .blocks
            .swap_remove(0)
    }

    /// [`listing`] with the blocks `encrypted` names under AES.
    fn listing_encrypted(entries: &[(&str, u64, Option<usize>)], encrypted: &[usize]) -> Archive {
        let mut archive = listing(entries);
        for &block in encrypted {
            archive.blocks[block] = aes_block();
        }
        archive
    }

    #[test]
    fn the_password_test_proves_it_with_the_encrypted_member_cheapest_to_reach() {
        let plan = |archive: &Archive, proved: bool| {
            let members = classify_all(archive, &archive_layout(archive).unwrap()).unwrap();
            probe_plan(archive, &members, proved)
        };
        let at = |block, index| Some(ProbeTarget { block, index });
        let nothing = ProbePlan {
            settings: None,
            proof: None,
        };
        // Reaching `small` decodes `big` first.
        let entries = [
            ("notes/big", 9_000, Some(0)),
            ("notes/small", 10, Some(0)),
            ("notes/empty", 0, None),
            ("notes/mid", 500, Some(1)),
        ];
        let mut files = listing_encrypted(&entries, &[0, 1]);
        assert_eq!(plan(&files, false).proof, at(1, 3));
        // A header that proved the password leaves nothing to prove.
        assert_eq!(plan(&files, true), nothing);
        // A member with no checksum proves nothing.
        files.files[3].has_crc = false;
        assert_eq!(plan(&files, false).proof, at(0, 0));
        files.files[0].has_crc = false;
        files.files[1].has_crc = false;
        assert_eq!(plan(&files, false), nothing);
        // Nor does a member in the clear, however cheap.
        assert_eq!(
            plan(&listing_encrypted(&entries, &[0]), false).proof,
            at(0, 0)
        );
        // With no member encrypted, any password opens the archive.
        assert_eq!(plan(&listing(&entries), false), nothing);
        // Carried settings that cost little are read, even past a cheaper
        // file, and prove the password when they can.
        let carried = [
            (".upriv-meta/config.toml", 100, Some(0)),
            ("notes/a", 10, Some(1)),
        ];
        let settings = at(0, 0);
        assert_eq!(
            plan(&listing_encrypted(&carried, &[0, 1]), false),
            ProbePlan {
                settings,
                proof: settings
            }
        );
        assert_eq!(
            plan(&listing_encrypted(&carried, &[0, 1]), true),
            ProbePlan {
                settings,
                proof: None
            }
        );
        // Settings in the clear are read for their fields alone.
        assert_eq!(
            plan(&listing_encrypted(&carried, &[1]), false),
            ProbePlan {
                settings,
                proof: at(1, 1)
            }
        );
        // Settings that cost more than the cap are not read.
        let far = listing_encrypted(
            &[
                (
                    ".upriv-meta/.upriv-workspace.json",
                    SETTINGS_PROBE_CAP,
                    Some(0),
                ),
                (".upriv-meta/config.toml", 1, Some(0)),
                ("notes/a", 10, Some(1)),
            ],
            &[0, 1],
        );
        assert_eq!(
            plan(&far, false),
            ProbePlan {
                settings: None,
                proof: at(1, 2)
            }
        );
        let empty = listing(&[("notes/", 0, None), ("notes/e", 0, None)]);
        assert_eq!(plan(&empty, false), nothing);
    }

    /// A `.7z` with its header in the clear and a block for each file: LZMA2,
    /// under [`ARCHIVE_PW`] for each file marked encrypted.
    fn mixed_archive(files: &[(&str, &[u8], bool)]) -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        {
            let mut writer = sevenz_rust2::ArchiveWriter::new(&mut out).unwrap();
            writer.set_encrypt_header(false);
            for &(name, data, encrypted) in files {
                let mut methods: Vec<sevenz_rust2::EncoderConfiguration> = Vec::new();
                if encrypted {
                    methods.push(
                        sevenz_rust2::encoder_options::AesEncoderOptions::new(Password::new(
                            ARCHIVE_PW,
                        ))
                        .into(),
                    );
                }
                methods.push(EncoderMethod::LZMA2.into());
                writer.set_content_methods(methods);
                writer
                    .push_archive_entry(ArchiveEntry::new_file(name), Some(Cursor::new(data)))
                    .unwrap();
            }
            writer.finish().unwrap();
        }
        out.into_inner()
    }

    #[test]
    fn a_member_in_the_clear_proves_no_password() {
        let (_tmp, root) = data_folder_with(&[]);
        let settings: &[u8] = b"[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\norder = 1\n";
        // The settings and `a.txt` in the clear, `b.txt` under the password.
        let archive = mixed_archive(&[
            (".upriv-meta/config.toml", settings, false),
            ("notes/a.txt", b"al", false),
            ("notes/b.txt", b"beta beta", true),
        ]);
        let header = Archive::read(&mut Cursor::new(&archive), &Password::empty()).unwrap();
        let encrypted: Vec<bool> = (0..3)
            .map(|index| header.is_file_encrypted(index))
            .collect();
        assert_eq!(encrypted, [false, false, true]);
        let probe =
            |password: &[u8]| probe_logical_seven_zip(&root, &archive, password, &test_job_id());
        let right = probe(ARCHIVE_PW.as_bytes()).unwrap();
        assert_eq!(
            right
                .settings
                .read()
                .map(|carried| carried.config.vault.display_name.as_str()),
            Some("Notes")
        );
        assert!(matches!(
            probe(b"not-the-password"),
            Err(UprivError::WrongPassword)
        ));
        // An import whose data fails is told by the encrypted member.
        let import = |id: &str, bytes: Vec<u8>, password: &str| {
            import_with(
                &root,
                id,
                &test_job_id(),
                password,
                1,
                Cursor::new(bytes),
                || None,
            )
        };
        let wrong = import("wrong", archive.clone(), "not-the-password");
        assert!(matches!(wrong, Err(UprivError::WrongPassword)), "{wrong:?}");
        let broken = import("broken", damaged(&archive, 1), ARCHIVE_PW);
        assert!(
            matches!(broken, Err(UprivError::ImportArchiveInvalid { .. })),
            "{broken:?}"
        );
        assert!(!root.vault_dir("broken").unwrap().exists());
        import("whole", archive, ARCHIVE_PW).unwrap();
        read_back(
            &root,
            "whole",
            &[("/a.txt", b"al"), ("/b.txt", b"beta beta")],
        );
    }

    #[test]
    fn an_archive_with_nothing_encrypted_opens_with_any_password() {
        let (_tmp, root) = data_folder_with(&[]);
        let archive = mixed_archive(&[
            ("notes/a.txt", b"al", false),
            ("notes/b.txt", b"beta beta", false),
        ]);
        probe_logical_seven_zip(&root, &archive, b"any-password", &test_job_id()).unwrap();
        // Its data that fails is damage, whatever the password.
        let broken = import_with(
            &root,
            "clear",
            &test_job_id(),
            "any-password",
            1,
            Cursor::new(damaged(&archive, 0)),
            || None,
        );
        assert!(
            matches!(broken, Err(UprivError::ImportArchiveInvalid { .. })),
            "{broken:?}"
        );
        assert!(!root.vault_dir("clear").unwrap().exists());
    }

    #[test]
    fn workers_fit_free_ram_or_the_import_is_refused() {
        let decoder = 9 * MIB;
        let one = WORKER_SLACK + decoder;
        assert_eq!(
            import_workers(4, Some(one * 3), decoder).unwrap(),
            Workers {
                count: 3,
                limit_kb: (decoder / 1024) as usize,
            }
        );
        assert_eq!(import_workers(2, Some(one * 9), decoder).unwrap().count, 2);
        assert_eq!(import_workers(0, Some(one * 9), decoder).unwrap().count, 1);
        // Each worker's share holds the largest decoder.
        let spare = import_workers(4, Some(one * 2 + MIB), decoder).unwrap();
        assert_eq!(spare.count, 2);
        assert!(spare.limit_kb as u64 * 1024 >= decoder);
        for available in [Some(one - 1), None] {
            assert!(
                matches!(
                    import_workers(4, available, decoder),
                    Err(UprivError::InsufficientRamImport { needed, available: free })
                        if needed == one && free == available
                ),
                "{available:?}"
            );
        }
    }

    #[test]
    fn decoder_ram_follows_the_window_each_coder_declares() {
        // LZMA2: two or three times a power of two.
        assert_eq!(
            decoder_bytes(EncoderMethod::ID_LZMA2, &[22]),
            8 * MIB + DECODER_STATE
        );
        assert_eq!(
            decoder_bytes(EncoderMethod::ID_LZMA2, &[23]),
            12 * MIB + DECODER_STATE
        );
        assert_eq!(
            decoder_bytes(EncoderMethod::ID_LZMA2, &[40]),
            u64::from(u32::MAX) + DECODER_STATE
        );
        assert_eq!(decoder_bytes(EncoderMethod::ID_LZMA2, &[41]), 0);
        assert_eq!(decoder_bytes(EncoderMethod::ID_LZMA2, &[]), 0);
        // LZMA: the window its properties hold, and 1536 bytes of
        // probabilities for each literal context (here lc 3, lp 0).
        let mut lzma = vec![93u8];
        lzma.extend_from_slice(&(16 * 1024 * 1024u32).to_le_bytes());
        assert_eq!(
            decoder_bytes(EncoderMethod::ID_LZMA, &lzma),
            16 * MIB + (1536 << 3) + DECODER_STATE
        );
        assert_eq!(decoder_bytes(EncoderMethod::ID_LZMA, &lzma[..3]), 0);
        assert_eq!(decoder_bytes(EncoderMethod::ID_COPY, &[]), 0);
        // What a real block declares is what its decoder is allowed.
        let archive = seven_zip(&[("a.txt", b"alpha")], false, false);
        let header = Archive::read(&mut Cursor::new(&archive), &Password::new(ARCHIVE_PW)).unwrap();
        assert!(block_decoder_bytes(&header.blocks[0]) > DECODER_STATE);
    }
}
