//! Logical `.7z` **import**: decode members in process, never a plaintext
//! tree on ordinary disk. Export packing lives in `seven_zip_pack` (same crate).
//!
//! The header is read and every member classified and named before a vault
//! exists: a member outside its package, or sizes whose total passes 2^64
//! bytes, refuse the archive with nothing made, and every name takes the one
//! the vault gives it, portable and free ([`ImportNames`]). An anti-item, a
//! "delete this" mark with no data, is passed over. Each member is held to the
//! size its entry declares, so the import asks and checks the room before
//! anything is made ([`ready_to_unpack`]). The password test checks the room
//! too, and asks nothing.
//!
//! Workers decode the blocks that hold a file to keep, each taking the next
//! block with a streaming decoder and a source of its own (the file opened
//! again), and write its members straight into `store/`. The files go into the
//! vault in groups, as the folder import's do ([`confirm_in_groups`]). The
//! index is sealed in waves, and the tail after the last block. Free RAM sets
//! how many workers run, up to [`import_slots`]: each holds the
//! archive's largest decoder and [`WORKER_SLACK`]. The calling thread is always
//! a worker, and the import goes on with fewer, down to that one, when another
//! thread does not start or the file does not open again as the same file. A
//! block with nothing to keep is not decoded. Empty files are made once every
//! block is in. Each thread that reads the archive wipes the AES key it derived
//! once its work ends.
//!
//! A block that fails costs its files from the one being read on, since the
//! members of a block unpack one after the other ([`Decode::leave_out`]): they
//! are named at the end, and the other blocks go in. The import ends early
//! only for a wrong password, too little RAM, a failure of the archive's own
//! file or of a write into the vault, and a stop.
//!
//! An encrypted header that decodes and reads proves the password: under a
//! wrong one its bytes fail their checksum or their reading. With the header
//! in the clear, an encrypted member read whole to its checksum proves it, and
//! a member in the clear proves nothing: the password test reads the one that
//! costs least to reach, and an import whose data fails reads it again. When
//! it passes the data is damaged, and when it fails the password is wrong.
//! An archive with no encrypted member opens with any password, as in 7-Zip,
//! and with none, so its data that fails is damage. How many workers ran
//! changes neither answer.
//!
//! An export holds a two-folder package (`<outer>/<vault>/…`, with optional
//! `<outer>/.upriv-meta/` as the first block, so a password test reads
//! settings without decoding a vault file). Import also accepts a re-packed
//! single-folder package (`<vault>/…` with optional `.upriv-meta/`) or an
//! ordinary `.7z` of loose files and folders.

use std::collections::HashSet;
use std::io::{self, BufReader, ErrorKind, Read, Seek, SeekFrom};
use std::ops::Range;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};

use sevenz_rust2::{Archive, ArchiveEntry, Block, BlockDecoder, EncoderMethod, Password};
use zeroize::Zeroizing;

use crate::error::{ImportBlockReason, Result, UprivError};
use crate::host_fs::{File, Metadata};
use crate::paths::DataFolder;
use crate::session::{Job, JobKind, ProgressReader};
use crate::settings::VaultSettings;
use crate::store::{is_skipped_on_import, KdfCost, META_DIR};
use crate::sys_memory::mem_available_bytes;

use super::archive_import::{
    archive_invalid, open_error, ready_to_unpack, ArchiveAnswers, SizedEntry, Unpacked,
};
use super::found_vault::{find, Found};
use super::fs::{fs_ensure_folder_path_staged, fs_seal_staged_imports, fs_seal_staged_wave};
use super::import_job::{fill_new_vault, ImportedVault};
use super::import_line::{confirm_in_groups, ImportLine};
use super::import_names::ImportNames;
use super::import_probe::{ImportNote, ImportProbe, ImportProbeKind};
use super::import_slots::import_slots;
use super::meta_folder::{
    meta_member, read_carried_effort, read_carried_layout, read_carried_settings, CarriedSettings,
    ImportExtras, MetaMember,
};
use super::os_import::{
    ensure_import_room, largest_importable, log_count, report_unreadable, Blocked, ListedPath,
};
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
/// The most a password test decodes to reach the carried `vault_settings.toml`:
/// settings that end past it are not read.
const SETTINGS_PROBE_CAP: u64 = 16 * 1024 * 1024;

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

/// The password an archive is read with. An empty one opens an archive with
/// nothing encrypted.
fn reading_password(password: &[u8]) -> Result<Password> {
    if password.is_empty() {
        return Ok(Password::empty());
    }
    sevenz_password(password)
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
/// in the clear, else with `password`. An empty password is wrong as soon as
/// the header shows anything encrypted, with no key derived. Free RAM must hold
/// one worker's slack; the header may declare the rest.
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
    if password.is_empty() && holds_encrypted(&archive) {
        return Err(UprivError::WrongPassword);
    }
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
    /// An Upriv package: two folders (`<outer>/<vault>/` + optional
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
    /// `vault_settings.toml` of `.upriv-meta/`, beside the vault folder.
    Settings,
    /// `export.json` of `.upriv-meta/`, the unlock effort.
    Effort,
    /// `.upriv-workspace.json` of `.upriv-meta/`.
    Workspace,
    /// What is not vault data: the rest of `.upriv-meta/`, OS junk, a name an
    /// import skips, or an anti-item.
    Skipped,
}

impl ArchiveMember {
    /// Its path from the vault's top, as the archive names it, when it is a
    /// file of the vault.
    fn file(&self) -> Option<&str> {
        match self {
            Self::File(raw) => Some(raw),
            _ => None,
        }
    }
}

/// Every path `archive` lists, and whether it is a folder's. An anti-item says
/// what to delete, so it names nothing the archive holds.
fn listed_members(archive: &Archive) -> Vec<(String, bool)> {
    archive
        .files
        .iter()
        .filter(|entry| !entry.is_anti_item)
        .map(|entry| {
            let is_dir = entry.is_directory();
            (normalize_member_name(entry.name(), is_dir), is_dir)
        })
        .collect()
}

/// Determine how a `.7z`'s members map into the vault from its header listing,
/// before decoding any bytes.
fn resolve_archive_layout(listed: &[(String, bool)]) -> Result<SevenZipLayout> {
    let usable: Vec<&(String, bool)> = listed
        .iter()
        .filter(|(name, _)| !is_os_junk(name))
        .collect();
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

/// Classify `entry` against the archive's resolved `layout`.
fn classify_archive_member(entry: &ArchiveEntry, layout: &SevenZipLayout) -> Result<ArchiveMember> {
    let name = normalize_member_name(&entry.name, entry.is_directory);
    if entry.is_anti_item || is_os_junk(&name) {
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
    /// member that is not vault data, the carried settings, or a file the
    /// drive cannot hold.
    Pass,
    /// A file with data, at its logical path in the new vault.
    File(String),
    /// A file with no data, made once every block is in.
    Empty(String),
    /// The file-manager layout `.upriv-meta/` carries, kept for the new vault.
    Workspace,
}

/// What an import makes of the archive, planned from its header alone.
#[derive(Debug, Default)]
struct ImportPlan {
    /// One for each member, in archive order.
    parts: Vec<Part>,
    /// The folders made before any file: those the archive lists and those
    /// its files sit in, each once, in archive order.
    folders: Vec<String>,
    /// The blocks that hold a member to keep, in archive order.
    blocks: Vec<usize>,
    /// The files the drive cannot hold.
    blocked: Blocked,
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
            .filter(|((part, _), _)| matches!(part, Part::File(_) | Part::Empty(_)))
            .filter_map(|((_, member), entry)| Some((member.file()?, entry.size)))
    }
}

/// Plan the import of `archive`, whose members `members` classifies. Every
/// name takes the one the vault gives it ([`ImportNames`]), in archive order:
/// a file whose path is taken, by a file or a folder, takes a number. A file
/// larger than `largest` ([`largest_importable`]) is blocked and takes no
/// name. Sizes whose total passes 2^64 bytes refuse the archive. The reader
/// takes the size of each block's last member from the block's own, so a block
/// declares no more than its members.
fn plan_import(
    archive: &Archive,
    members: &[ArchiveMember],
    keep_workspace: bool,
    largest: Option<u64>,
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
    let workspace = members
        .iter()
        .rposition(|member| matches!(member, ArchiveMember::Workspace))
        .filter(|&index| keep_workspace && archive.files[index].size > 0);
    let mut plan = ImportPlan::default();
    let mut names = ImportNames::new(true);
    let mut listed = HashSet::new();
    let mut planned = vec![false; archive.blocks.len()];
    for (index, (member, entry)) in members.iter().zip(&archive.files).enumerate() {
        let (part, folder) = match member {
            ArchiveMember::Directory(Some(raw)) => (Part::Pass, Some(names.folder(raw))),
            ArchiveMember::File(raw) if largest.is_some_and(|largest| entry.size > largest) => {
                plan.blocked.add(raw.clone(), ImportBlockReason::TooLarge);
                (Part::Pass, None)
            }
            ArchiveMember::File(raw) => {
                let path = names.file(raw);
                let parent = path.rsplit_once('/').map(|(parent, _)| parent.to_string());
                let part = match entry.size {
                    0 => Part::Empty(path),
                    _ => Part::File(path),
                };
                (part, parent)
            }
            ArchiveMember::Workspace if workspace == Some(index) => (Part::Workspace, None),
            _ => (Part::Pass, None),
        };
        if let Some(folder) = folder.filter(|folder| listed.insert(folder.clone())) {
            plan.folders.push(folder);
        }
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
                plan.blocks.push(block);
            }
        }
        plan.parts.push(part);
    }
    plan.renamed = names.renamed();
    Ok(plan)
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
    /// A member's data failed to read: damage once the password is proved,
    /// and a wrong password until then.
    Data,
    /// A block Upriv cannot decode, which says nothing of the password.
    Block(ImportBlockReason, String),
    /// A member's file the vault did not take: the answer, even over another
    /// worker's stop ([`Job::import_write`]).
    Destination(UprivError),
    /// Anything else, as it is: the archive's file, a stop, RAM.
    Other(UprivError),
}

impl Failure {
    /// A failure to decode that follows a failure of the archive's own file
    /// is that failure.
    fn or_source(self, source: Option<io::Error>) -> Self {
        match (self, source) {
            (Self::Data | Self::Block(..), Some(error)) => Self::Other(UprivError::Io(error)),
            (failure, _) => failure,
        }
    }

    /// What this failure answers while nothing proved the password.
    fn answer(self) -> UprivError {
        match self {
            Self::Data => UprivError::WrongPassword,
            Self::Block(_, detail) => archive_invalid(detail),
            Self::Destination(error) | Self::Other(error) => error,
        }
    }
}

type Decoded<T = ()> = std::result::Result<T, Failure>;

/// What a failed walk through a block means.
fn block_failure(error: sevenz_rust2::Error, available: Option<u64>) -> Failure {
    use sevenz_rust2::Error;
    match error {
        Error::MaxMemLimited { actaul_kb, .. } => Failure::Other(ram_short(actaul_kb, available)),
        Error::PasswordRequired => Failure::Other(UprivError::WrongPassword),
        Error::Io(..) | Error::MaybeBadPassword(_) | Error::ChecksumVerificationFailed => {
            Failure::Data
        }
        Error::UnsupportedCompressionMethod(_)
        | Error::Unsupported(_)
        | Error::ExternalUnsupported => {
            Failure::Block(ImportBlockReason::Unsupported, error.to_string())
        }
        other => Failure::Block(ImportBlockReason::Damaged, other.to_string()),
    }
}

/// `mutex`, as it is after a worker's panic.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What `mutex` holds, as [`lock`] gives it.
fn into_inner<T>(mutex: Mutex<T>) -> T {
    mutex.into_inner().unwrap_or_else(PoisonError::into_inner)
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
        into_inner(self.failure)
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
    /// Takes the files written, for their groups.
    line: &'a ImportLine,
    archive: &'a Archive,
    members: &'a [ArchiveMember],
    password: &'a Password,
    parts: &'a [Part],
    /// The most one decoder may declare, in KiB.
    limit_kb: usize,
    /// Free RAM when the workers were counted.
    available: Option<u64>,
    job: &'a Job,
    /// Whether the password opens the archive. `None` until a failure asks
    /// ([`Self::password_opens`]).
    proved: Mutex<Option<bool>>,
    /// The files left out, by member, with why.
    lost: Mutex<Vec<(usize, ImportBlockReason)>>,
    /// The carried layout, when one is kept.
    workspace: Mutex<Option<Zeroizing<Vec<u8>>>>,
}

impl Decode<'_> {
    /// Handle member `index` as its part says, reading what it keeps to its
    /// end. The decoder reads the rest through, to its checksum.
    fn member(&self, index: usize, entry: &ArchiveEntry, payload: &mut dyn Read) -> Decoded {
        let mut sized = SizedEntry::new(payload, entry.size);
        let done = match &self.parts[index] {
            Part::File(logical) => self.line.write(logical, &mut sized, entry.size),
            Part::Workspace => read_carried_layout(&mut sized)
                .map(|layout| *lock(&self.workspace) = layout)
                .map_err(UprivError::from),
            Part::Pass | Part::Empty(_) => return Ok(()),
        };
        match done {
            Ok(()) => Ok(()),
            Err(_) if sized.failed() => Err(Failure::Data),
            // The line closed, and what closed it is the answer.
            Err(UprivError::JobStopped) => Err(Failure::Other(UprivError::JobStopped)),
            Err(error) => Err(Failure::Destination(error)),
        }
    }

    /// Note the files `cut` cost, by member, and why, so the import goes on.
    /// The error is what ends it.
    fn leave_out<S: Read + Seek>(&self, cut: Cut, source: &mut WorkerSource<'_, S>) -> Decoded {
        if matches!(cut.failure, Failure::Destination(_) | Failure::Other(_)) {
            return Err(cut.failure);
        }
        // Once the import halts, or the person stops it, every read fails.
        if source.ensure_going().is_err() {
            return Ok(());
        }
        self.job.ensure_running().map_err(Failure::Other)?;
        let reason = match cut.failure {
            Failure::Block(reason, _) => reason,
            _ if self.password_opens(source)? => ImportBlockReason::Damaged,
            wrong_password => return Err(wrong_password),
        };
        let files = cut
            .unfinished
            .filter(|&index| matches!(self.parts[index], Part::File(_)));
        lock(&self.lost).extend(files.map(|index| (index, reason)));
        Ok(())
    }

    /// Whether the password opens the archive, once its data failed: the
    /// member that tells it reads whole through `source`, to its checksum.
    /// `false` when that member's data fails too, or when no encrypted member
    /// has a checksum to tell. The first worker to ask finds out for the rest.
    fn password_opens<S: Read + Seek>(&self, source: &mut WorkerSource<'_, S>) -> Decoded<bool> {
        let mut proved = lock(&self.proved);
        if let Some(proved) = *proved {
            return Ok(proved);
        }
        let read = probe_plan(self.archive, self.members, false)
            .proof
            .map(|target| {
                probe_member(
                    self.archive,
                    self.members,
                    self.password,
                    source,
                    target,
                    false,
                )
            });
        let opens = match read {
            Some(Ok(_)) => true,
            None | Some(Err(Failure::Data)) => false,
            Some(Err(failure)) => return Err(failure),
        };
        *proved = Some(opens);
        Ok(opens)
    }
}

/// A block that did not decode to its end.
struct Cut {
    failure: Failure,
    /// Its members from the one being read on: from the next one when the
    /// decoder fails between two, and all of them when it does not start.
    unfinished: Range<usize>,
}

/// Decode `block` from its start, handling each member it holds. Ends at the
/// first member that fails, or once the import halts.
fn decode_block<S: Read + Seek>(
    decode: &Decode<'_>,
    queue: &BlockQueue<'_>,
    source: &mut WorkerSource<'_, S>,
    block: usize,
) -> std::result::Result<(), Cut> {
    let mut index = decode.archive.stream_map.block_first_file_index[block];
    let mut failed = None;
    // One thread: the decoder streams, holding its window and no more.
    let decoder = BlockDecoder::new_with_memory_limit(
        1,
        decode.limit_kb,
        block,
        decode.archive,
        decode.password,
        source,
    );
    let end = index + decoder.entry_count();
    let walked = decoder.for_each_entries(&mut |entry: &ArchiveEntry, payload: &mut dyn Read| {
        if queue.is_halted() {
            return Ok(false);
        }
        match decode.member(index, entry, payload) {
            Ok(()) => {
                index += 1;
                Ok(true)
            }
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
    Err(Cut {
        failure: failure.or_source(source.failed.take()),
        unfinished: index..end,
    })
}

/// One worker: decode the next block until none is left or the import halts.
/// A block that fails leaves out its files ([`Decode::leave_out`]) or halts
/// the import.
fn decode_blocks<S: Read + Seek>(
    decode: &Decode<'_>,
    queue: &BlockQueue<'_>,
    source: &mut WorkerSource<'_, S>,
) {
    let _wipe = AesKeyWipe;
    let _halt = HaltOnPanic(queue.halted);
    while let Some(block) = queue.take() {
        let decoded = match decode.job.ensure_running() {
            Ok(()) => decode_block(decode, queue, source, block)
                .or_else(|cut| decode.leave_out(cut, source)),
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

/// Write the plan's empty files. They come after every block, so an import
/// whose data fails first holds no file, and goes.
fn write_empty_files(line: &ImportLine, parts: &[Part], job: &Job) -> Result<()> {
    for part in parts {
        if let Part::Empty(logical) = part {
            job.ensure_running()?;
            job.import_write(line.write(logical, &mut io::empty(), 0))?;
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
    /// The archive's own size.
    len: u64,
    password: &'p [u8],
    /// The most workers the import runs.
    slots: usize,
}

/// Create a new vault and fill it from the `.7z` `input` describes. The
/// whole plan is made, its questions asked, its room checked, and the workers
/// counted, before the vault exists. An archive none of whose data reads is
/// refused, and its vault goes.
#[allow(clippy::too_many_arguments)]
fn import_archive<S, M>(
    root: &DataFolder,
    settings: VaultSettings,
    new_password: &[u8],
    cost: KdfCost,
    input: SevenZipInput<'_, S, M>,
    extras: ImportExtras<'_>,
    answers: ArchiveAnswers,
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
    job.set_total(input.len);
    let password = reading_password(input.password)?;
    let halted = AtomicBool::new(false);
    let mut first = WorkerSource::new(input.first, &halted);
    let header = read_header(&mut first, &password)?;
    let archive = &header.archive;
    let layout = resolve_archive_layout(&listed_members(archive))?;
    let members = classify_all(archive, &layout)?;
    let largest = Some(largest_importable(root));
    let mut plan = plan_import(archive, &members, extras.keep_workspace, largest)?;
    let sizes = plan.kept_files(archive, &members).map(|(_, size)| size);
    let unpacked = Unpacked::of(input.len, sizes);
    ready_to_unpack(root, &mut plan.blocked, unpacked, answers)?;
    let decoders = plan
        .blocks
        .iter()
        .map(|&block| block_decoder_bytes(&archive.blocks[block]))
        .max()
        .unwrap_or(0);
    let available = mem_available_bytes();
    let workers = import_workers(input.slots.min(plan.blocks.len()), available, decoders)?;
    let mut more = input.more;
    let proved = header.proves_password || !holds_encrypted(archive);
    let data_files = plan
        .parts
        .iter()
        .filter(|part| matches!(part, Part::File(_)))
        .count();
    let mut lost = Vec::new();
    let filled = fill_new_vault(root, settings, new_password, cost, job, |id| {
        make_folders(root, id, &plan.folders, job)?;
        job.advance(skipped_bytes(archive, &plan.blocks));
        let mut layout = None;
        let copied = confirm_in_groups(root, id, job, |line| {
            let decode = Decode {
                line,
                archive,
                members: &members,
                password: &password,
                parts: &plan.parts,
                limit_kb: workers.limit_kb,
                available,
                job,
                proved: Mutex::new(proved.then_some(true)),
                lost: Mutex::new(Vec::new()),
                workspace: Mutex::new(None),
            };
            let queue = BlockQueue::new(&plan.blocks, &halted);
            run_workers(&decode, &queue, &mut first, &mut more, workers.count);
            layout = into_inner(decode.workspace);
            // In archive order, however the workers met them.
            lost = into_inner(decode.lost);
            lost.sort_unstable_by_key(|&(index, _)| index);
            match queue.into_failure() {
                Some(Failure::Destination(error)) => return job.import_write(Err(error)),
                Some(failure) => return Err(failure.answer()),
                None => {}
            }
            if !lost.is_empty() && lost.len() == data_files {
                return Err(archive_invalid("no file of this .7z could be read"));
            }
            write_empty_files(line, &plan.parts, job)
        })?;
        copied.end?;
        job.import_write(fs_seal_staged_imports(root, id))?;
        extras.seal(root, id, layout)
    })?;
    plan.blocked.log_left_out();
    log_count("import_renamed", plan.renamed);
    let files = plan
        .kept_files(archive, &members)
        .map(|(raw, _)| ListedPath::from_top(raw));
    let lost: Vec<(ListedPath<'_>, ImportBlockReason)> = lost
        .into_iter()
        .filter_map(|(index, reason)| Some((ListedPath::from_top(members[index].file()?), reason)))
        .collect();
    Ok(ImportedVault {
        left_out: plan.blocked.count(),
        renamed: plan.renamed,
        unreadable: report_unreadable(files, &lost),
        ..filled
    })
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
    /// The carried `vault_settings.toml`, read for its settings while it costs no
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
/// its settings when `settings`, as the carried `vault_settings.toml`, with the
/// unlock effort of a `export.json` the walk passes on its way there
/// (an export writes it just before the settings).
fn probe_member<S: Read + Seek>(
    archive: &Archive,
    members: &[ArchiveMember],
    password: &Password,
    source: &mut WorkerSource<'_, S>,
    target: ProbeTarget,
    settings: bool,
) -> Decoded<CarriedSettings> {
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
                effort = read_carried_effort(&mut SizedEntry::new(payload, entry.size))?;
            }
            return Ok(true);
        }
        let mut sized = SizedEntry::new(payload, entry.size);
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

/// Password check, the settings the archive carries, and its vault's name.
/// Every member is checked as an import checks it, and the room its files
/// take on the data folder's drive; nothing is made. The member that proves
/// the password is read first, then the settings.
fn probe_archive<S: Read + Seek>(
    root: &DataFolder,
    source: S,
    archive_password: &[u8],
) -> Result<ImportProbe> {
    let _wipe = AesKeyWipe;
    let password = reading_password(archive_password)?;
    let halted = AtomicBool::new(false);
    let mut source = WorkerSource::new(source, &halted);
    let header = read_header(&mut source, &password)?;
    let archive = &header.archive;
    let listed = listed_members(archive);
    let layout = resolve_archive_layout(&listed)?;
    let members = classify_all(archive, &layout)?;
    let largest = Some(largest_importable(root));
    let plan = plan_import(archive, &members, false, largest)?;
    let unpacked = Unpacked::of(0, plan.kept_files(archive, &members).map(|(_, size)| size));
    ensure_import_room(root, unpacked.bytes, unpacked.files)?;
    let probe = probe_plan(archive, &members, header.proves_password);
    let mut read = |target: ProbeTarget, settings: bool| {
        probe_member(archive, &members, &password, &mut source, target, settings)
    };
    let mut proved = header.proves_password;
    if let Some(proof) = probe.proof.filter(|&proof| Some(proof) != probe.settings) {
        read(proof, false).map_err(Failure::answer)?;
        proved = true;
    }
    let settings = match probe.settings {
        None => CarriedSettings::None,
        Some(target) => match read(target, true) {
            // Settings no wrong password can fail are damaged, and count as
            // none.
            Err(Failure::Data | Failure::Block(..))
                if proved || !archive.is_file_encrypted(target.index) =>
            {
                CarriedSettings::None
            }
            read => read.map_err(Failure::answer)?,
        },
    };
    let vault_name = match &layout {
        SevenZipLayout::Package(package) => {
            imported_vault_name(settings.vault_name(), Some(&package.vault))
        }
        SevenZipLayout::LooseFiles => None,
    };
    let names = listed.iter().map(|(name, is_dir)| (name.as_str(), *is_dir));
    let note = match find(names) {
        Found::Vault(_) => Some(ImportNote::VaultIn7z),
        found => ImportNote::of(&found),
    };
    Ok(ImportProbe {
        settings,
        vault_name,
        note,
        ..ImportProbe::of(ImportProbeKind::SevenZip)
    })
}

/// The archive file at `path`, and its metadata.
fn open_archive_file(path: &Path) -> Result<(File, Metadata)> {
    if !path.is_absolute() {
        return Err(UprivError::ImportArchiveNotFound(path.to_path_buf()));
    }
    let file = crate::paths::open_nofollow(path, crate::paths::NofollowMode::Read)
        .map_err(|error| open_error(path, error))?;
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

/// [`probe_logical_seven_zip_path`] of a `.7z` in memory.
#[cfg(test)]
pub(super) fn probe_logical_seven_zip(
    root: &DataFolder,
    archive_bytes: &[u8],
    archive_password: &[u8],
    job_id: &str,
) -> Result<ImportProbe> {
    Job::run(job_id, JobKind::ImportProbe, None, |job| {
        job.set_total(archive_bytes.len() as u64);
        probe_archive(
            root,
            job.progress_reader(io::Cursor::new(archive_bytes)),
            archive_password,
        )
    })
}

/// Password check of a `.7z` file, the settings it carries, and its vault's
/// name, as the job `job_id`. An empty password opens one with nothing
/// encrypted. Its files must fit in the data folder `root`. The compressed
/// bytes stay on disk.
pub fn probe_logical_seven_zip_path(
    root: &DataFolder,
    path: &Path,
    archive_password: &[u8],
    job_id: &str,
) -> Result<ImportProbe> {
    Job::run(job_id, JobKind::ImportProbe, None, |job| {
        let (file, metadata) = open_archive_file(path)?;
        job.set_total(metadata.len());
        probe_archive(root, buffered(file, job), archive_password)
    })
}

/// [`import_logical_seven_zip_path`] of a `.7z` in memory, with nothing
/// answered. Each worker reads the bytes on its own.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) fn import_logical_seven_zip(
    root: &DataFolder,
    settings: VaultSettings,
    new_password: &[u8],
    cost: KdfCost,
    archive_bytes: &[u8],
    archive_password: &[u8],
    extras: ImportExtras<'_>,
    job_id: &str,
) -> Result<ImportedVault> {
    let vault_id = settings.vault.id.clone();
    Job::run(job_id, JobKind::VaultImport, Some(&vault_id), |job| {
        let source = || job.progress_reader(io::Cursor::new(archive_bytes));
        let input = SevenZipInput {
            first: source(),
            more: || Some(source()),
            len: archive_bytes.len() as u64,
            password: archive_password,
            slots: import_slots(),
        };
        let answers = ArchiveAnswers::default();
        import_archive(
            root,
            settings,
            new_password,
            cost,
            input,
            extras,
            answers,
            job,
        )
    })
}

/// Create a new vault and stream logical files into it from the `.7z` at
/// `archive_path`, an absolute path, as the job `job_id`. The archive is not
/// loaded into a `Vec`: each worker opens the file on its own. An empty
/// `archive_password` opens one with nothing encrypted. `answers` is what the
/// person already said about it (`super::archive_import`).
#[allow(clippy::too_many_arguments)]
pub fn import_logical_seven_zip_path(
    root: &DataFolder,
    settings: VaultSettings,
    new_password: &[u8],
    cost: KdfCost,
    archive_path: &Path,
    archive_password: &[u8],
    extras: ImportExtras<'_>,
    answers: ArchiveAnswers,
    job_id: &str,
) -> Result<ImportedVault> {
    let vault_id = settings.vault.id.clone();
    Job::run(job_id, JobKind::VaultImport, Some(&vault_id), |job| {
        let (file, metadata) = open_archive_file(archive_path)?;
        let input = SevenZipInput {
            first: buffered(file, job),
            more: || reopen_archive(archive_path, &metadata).map(|file| buffered(file, job)),
            len: metadata.len(),
            password: archive_password,
            slots: import_slots(),
        };
        import_archive(
            root,
            settings,
            new_password,
            cost,
            input,
            extras,
            answers,
            job,
        )
    })
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::super::os_import::{with_file_limit, with_free_bytes, BlockedItems};
    use super::*;
    use crate::error::ImportBlockedItem;
    use crate::test_support::{
        data_folder_with, patterned, test_job_id, vault_files, wait_for_files, FAST_KDF,
    };
    use crate::{close_vault, create_vault, open_vault};

    const MIB: u64 = 1024 * 1024;

    fn member(name: &str, is_directory: bool) -> ArchiveEntry {
        let mut entry = ArchiveEntry::new();
        entry.name = name.into();
        entry.is_directory = is_directory;
        entry
    }

    /// The layout of an archive that lists `entries` (name, folder).
    fn layout_of(entries: &[(&str, bool)]) -> Result<SevenZipLayout> {
        let mut archive = Archive::default();
        archive.files = entries
            .iter()
            .map(|&(name, is_directory)| member(name, is_directory))
            .collect();
        resolve_archive_layout(&listed_members(&archive))
    }

    #[test]
    fn a_destination_failure_wins_over_a_concurrent_stop() {
        let halted = AtomicBool::new(false);
        let queue = BlockQueue::new(&[], &halted);
        queue.fail(Failure::Other(UprivError::JobStopped));
        queue.fail(Failure::Destination(UprivError::VaultBusy));
        queue.fail(Failure::Data);
        assert!(matches!(
            queue.into_failure(),
            Some(Failure::Destination(UprivError::VaultBusy))
        ));
    }

    #[test]
    fn classifies_the_two_folder_export_package_layout() {
        let layout = layout_of(&[
            ("Notes-sevenzip", true),
            ("Notes-sevenzip/notes", true),
            ("Notes-sevenzip/notes/vault_settings.toml", false),
            ("Notes-sevenzip/notes/docs/hi.txt", false),
            ("Notes-sevenzip/.upriv-meta/vault_settings.toml", false),
            ("Notes-sevenzip/.upriv-meta/.upriv-workspace.json", false),
            ("Notes-sevenzip/.upriv-meta/README.md", false),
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
        match classify_archive_member(
            &member("Notes-sevenzip/notes/vault_settings.toml", false),
            &layout,
        )
        .unwrap()
        {
            ArchiveMember::File(logical) => assert_eq!(logical, "vault_settings.toml"),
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
                &member("Notes-sevenzip/.upriv-meta/vault_settings.toml", false),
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
            "Notes-sevenzip/notes/.upriv-meta/vault_settings.toml",
            "Notes-sevenzip/notes/docs/.upriv-meta/vault_settings.toml",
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
        let repacked = layout_of(&[
            ("notes", true),
            ("notes/docs/hi.txt", false),
            (".upriv-meta/vault_settings.toml", false),
        ])
        .unwrap();
        assert_eq!(
            repacked,
            SevenZipLayout::Package(Package::single_folder("notes"))
        );
        assert!(matches!(
            classify_archive_member(&member(".upriv-meta/vault_settings.toml", false), &repacked)
                .unwrap(),
            ArchiveMember::Settings
        ));
        match classify_archive_member(&member("notes/docs/hi.txt", false), &repacked).unwrap() {
            ArchiveMember::File(logical) => assert_eq!(logical, "docs/hi.txt"),
            other => panic!("expected a file, got {other:?}"),
        }

        let single_dir =
            layout_of(&[("photos/a.jpg", false), ("photos/sub/b.jpg", false)]).unwrap();
        assert_eq!(
            single_dir,
            SevenZipLayout::Package(Package::single_folder("photos"))
        );

        let loose = layout_of(&[
            ("readme.txt", false),
            ("docs/hi.txt", false),
            ("photos/a.jpg", false),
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
        let trailing = layout_of(&[
            ("Notes-sevenzip/", true),
            ("Notes-sevenzip/notes/", true),
            ("Notes-sevenzip/notes/docs/", true),
            ("Notes-sevenzip/notes/docs/hi.txt", false),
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

        // An archive with settings alone, or an empty one, has no vault content.
        assert!(layout_of(&[]).is_err());
        assert!(layout_of(&[(".upriv-meta/vault_settings.toml", false)]).is_err());
        assert!(layout_of(&[("Outer/.upriv-meta/vault_settings.toml", false)]).is_err());
    }

    #[test]
    fn file_node_is_not_treated_as_a_parent_directory() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(&root, settings("notes"), b"pass-word-ok", FAST_KDF).unwrap();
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

    const ARCHIVE_PW: &str = "archive-pw";
    const NEW_PW: &[u8] = b"new-pass-word";
    /// The settings an archive carries, for a vault named Notes.
    const CARRIED_SETTINGS: &[u8] =
        b"[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\norder = 1\n";
    const LEAVE_OUT: ArchiveAnswers = ArchiveAnswers {
        blocked_items: BlockedItems::LeaveOut,
        allow_large: false,
    };

    fn settings(id: &str) -> VaultSettings {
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
        .expect("settings")
    }

    /// A name and what its file holds.
    type TestFile<'a> = (&'a str, &'a [u8]);

    /// A `.7z` under [`ARCHIVE_PW`] with a block for each of `blocks`: AES
    /// over LZMA2, or AES alone when not `compress`. An empty file has no
    /// stream, as 7-Zip writes it.
    fn archive_with(blocks: &[&[TestFile]], encrypt_header: bool, compress: bool) -> Vec<u8> {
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
            for files in blocks {
                if let [(name, data)] = files {
                    let source = (!data.is_empty()).then(|| Cursor::new(*data));
                    writer
                        .push_archive_entry(ArchiveEntry::new_file(name), source)
                        .unwrap();
                    continue;
                }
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
            }
            writer.finish().unwrap();
        }
        out.into_inner()
    }

    /// [`archive_with`] each file in a block of its own, or all of them in
    /// one solid block.
    fn archive_of(
        files: &[TestFile],
        solid: bool,
        encrypt_header: bool,
        compress: bool,
    ) -> Vec<u8> {
        if solid {
            return archive_with(&[files], encrypt_header, compress);
        }
        let blocks: Vec<&[TestFile]> = files.iter().map(std::slice::from_ref).collect();
        archive_with(&blocks, encrypt_header, compress)
    }

    /// [`archive_of`] with LZMA2.
    fn seven_zip(files: &[TestFile], solid: bool, encrypt_header: bool) -> Vec<u8> {
        archive_of(files, solid, encrypt_header, true)
    }

    /// Where the packed bytes of block `index` of `archive` lie.
    fn block_bytes(archive: &[u8], index: usize) -> std::ops::Range<u64> {
        let header = Archive::read(&mut Cursor::new(archive), &Password::new(ARCHIVE_PW)).unwrap();
        let sizes = header.pack_sizes();
        let start = 32 + header.pack_pos() + sizes[..index].iter().sum::<u64>();
        start..start + sizes[index]
    }

    /// The archive, failing every read that reaches `fence`, once `at_fence`
    /// ran.
    struct FencedArchive {
        inner: Cursor<Vec<u8>>,
        fence: std::ops::Range<u64>,
        at_fence: Option<Box<dyn FnMut() + Send>>,
    }

    impl Read for FencedArchive {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let at = self.inner.position();
            if self.fence.contains(&at) {
                if let Some(act) = &mut self.at_fence {
                    act();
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
            at_fence: None,
        }
    }

    /// The archive, stopping the job `job_id`, which imports it into the
    /// vault `stopped`, at the first read of its block `index`, once that
    /// vault holds one file.
    fn stopping_at(root: &DataFolder, archive: &[u8], index: usize, job_id: &str) -> FencedArchive {
        let (root, job_id) = (root.clone(), job_id.to_string());
        let stop = move || {
            wait_for_files(&root, "stopped", 1);
            crate::session::stop_job(&job_id).unwrap();
        };
        FencedArchive {
            at_fence: Some(Box::new(stop)),
            ..fenced(archive, block_bytes(archive, index))
        }
    }

    /// Run [`import_archive`] on `input` into a new vault `id` as the job
    /// `job_id`.
    fn import_input<S, M>(
        root: &DataFolder,
        id: &str,
        job_id: &str,
        input: SevenZipInput<'_, S, M>,
        answers: ArchiveAnswers,
    ) -> Result<ImportedVault>
    where
        S: Read + Seek + Send,
        M: FnMut() -> Option<S>,
    {
        Job::run(job_id, JobKind::VaultImport, Some(id), |job| {
            let extras = ImportExtras::default();
            import_archive(
                root,
                settings(id),
                NEW_PW,
                FAST_KDF,
                input,
                extras,
                answers,
                job,
            )
        })
    }

    /// [`import_input`] under [`ARCHIVE_PW`]: the first worker reads `first`,
    /// and each other one a source `more` gives, up to `slots` workers.
    fn import_through<S, M>(
        root: &DataFolder,
        id: &str,
        job_id: &str,
        slots: usize,
        mut first: S,
        more: M,
    ) -> Result<ImportedVault>
    where
        S: Read + Seek + Send,
        M: FnMut() -> Option<S>,
    {
        let len = first.seek(SeekFrom::End(0)).unwrap();
        first.rewind().unwrap();
        let input = SevenZipInput {
            first,
            more,
            len,
            password: ARCHIVE_PW.as_bytes(),
            slots,
        };
        import_input(root, id, job_id, input, ArchiveAnswers::default())
    }

    /// Import `bytes`, read under `password` by up to `slots` workers, into a
    /// new vault `id`.
    fn import_bytes(
        root: &DataFolder,
        id: &str,
        bytes: &[u8],
        password: &str,
        slots: usize,
        answers: ArchiveAnswers,
    ) -> Result<ImportedVault> {
        let source = || Cursor::new(bytes);
        let input = SevenZipInput {
            first: source(),
            more: || Some(source()),
            len: bytes.len() as u64,
            password: password.as_bytes(),
            slots,
        };
        import_input(root, id, &test_job_id(), input, answers)
    }

    /// The files an import named at its end, with why.
    fn named(imported: &ImportedVault) -> Vec<(&str, ImportBlockReason)> {
        assert_eq!(imported.unreadable.count, imported.unreadable.items.len());
        imported
            .unreadable
            .items
            .iter()
            .map(|item| (item.path.as_str(), item.reason))
            .collect()
    }

    /// The vault `id` holds `files`, and no other.
    fn holds(root: &DataFolder, id: &str, files: &[TestFile]) {
        let expected = files
            .iter()
            .map(|(path, data)| (path.to_string(), Some(data.to_vec())))
            .collect();
        assert_eq!(vault_files(root, id, NEW_PW), expected, "{id}");
    }

    fn no_vault(root: &DataFolder, id: &str) -> bool {
        !root.vault_dir(id).unwrap().exists()
    }

    fn read_back(root: &DataFolder, id: &str, files: &[TestFile]) {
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
                // The same path again takes the next free number.
                ("notes/a.txt", b"alpha again"),
                ("notes/d.bin", &large),
                ("notes/e.txt", b"epsilon"),
            ],
            false,
            true,
        );
        let expected: [TestFile; 7] = [
            ("a.txt", b"alpha"),
            ("docs/b.txt", b"beta beta"),
            ("empty.txt", b""),
            ("docs/deep/c.txt", b"gamma"),
            ("a_2.txt", b"alpha again"),
            ("d.bin", &large),
            ("e.txt", b"epsilon"),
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
            assert_eq!((imported.left_out, named(&imported)), (0, vec![]), "{id}");
            holds(&root, &id, &expected);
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
            settings("from-path"),
            NEW_PW,
            FAST_KDF,
            &path,
            ARCHIVE_PW.as_bytes(),
            ImportExtras::default(),
            ArchiveAnswers::default(),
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
        let stop = stopping_at(&root, &archive, 1, &id);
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
        let files: [TestFile; 3] = [
            (".upriv-meta/vault_settings.toml", CARRIED_SETTINGS),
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
                    assert_eq!(right.settings.vault_name(), Some("Notes"), "{case}");
                    assert!(
                        matches!(probe(b"not-the-password"), Err(UprivError::WrongPassword)),
                        "{case}"
                    );
                    let id = format!("wrong-{compress}-{solid}-{encrypt_header}");
                    assert!(
                        matches!(
                            import_logical_seven_zip(
                                &root,
                                settings(&id),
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

    /// `archive` with byte `at` of the packed bytes of block `index` damaged.
    fn damaged_at(archive: &[u8], index: usize, at: usize) -> Vec<u8> {
        let mut bytes = archive.to_vec();
        bytes[block_bytes(archive, index).start as usize + at] ^= 0x40;
        bytes
    }

    /// `archive` with block `index` damaged at its start.
    fn damaged(archive: &[u8], index: usize) -> Vec<u8> {
        damaged_at(archive, index, 1)
    }

    #[test]
    fn a_damaged_block_costs_its_own_files_with_one_worker_or_several() {
        let (_tmp, root) = data_folder_with(&[]);
        let [a, b, c, d] = FOUR_BLOCKS;
        for encrypt_header in [false, true] {
            let archive = seven_zip(&FOUR_BLOCKS, false, encrypt_header);
            let broken = damaged(&damaged(&archive, 2), 1);
            for slots in [1, 4] {
                let case = format!("encrypted header {encrypt_header}, {slots} workers");
                let import = |id: &str, password: &str| {
                    let answers = ArchiveAnswers::default();
                    import_bytes(&root, id, &broken, password, slots, answers)
                };
                let id = format!("broken-{encrypt_header}-{slots}");
                let imported = import(&id, ARCHIVE_PW).unwrap();
                assert!(!imported.stopped, "{case}");
                assert_eq!(
                    named(&imported),
                    [
                        (b.0, ImportBlockReason::Damaged),
                        (c.0, ImportBlockReason::Damaged)
                    ],
                    "{case}"
                );
                holds(&root, &id, &[a, d]);
                // A wrong password stays a wrong one, with no vault left.
                let id = format!("wrong-{encrypt_header}-{slots}");
                let wrong = import(&id, "not-the-password");
                assert!(
                    matches!(wrong, Err(UprivError::WrongPassword)),
                    "{case}: {wrong:?}"
                );
                assert!(no_vault(&root, &id), "{case}");
            }
        }
    }

    /// Damage in the member that tells the password answers as a wrong one
    /// does, unless the header proved it.
    #[test]
    fn a_damaged_member_that_tells_the_password_answers_as_a_wrong_one() {
        let (_tmp, root) = data_folder_with(&[]);
        let [a, b, c, d] = FOUR_BLOCKS;
        let probe = |archive: &[u8]| {
            probe_logical_seven_zip(&root, archive, ARCHIVE_PW.as_bytes(), &test_job_id())
        };
        let import = |id: &str, archive: &[u8]| {
            import_bytes(&root, id, archive, ARCHIVE_PW, 1, ArchiveAnswers::default())
        };
        let told = damaged(&seven_zip(&FOUR_BLOCKS, false, false), 0);
        assert!(matches!(probe(&told), Err(UprivError::WrongPassword)));
        assert!(matches!(
            import("told", &told),
            Err(UprivError::WrongPassword)
        ));
        assert!(no_vault(&root, "told"));

        let proved = damaged(&seven_zip(&FOUR_BLOCKS, false, true), 0);
        probe(&proved).unwrap();
        let imported = import("proved", &proved).unwrap();
        assert_eq!(named(&imported), [(a.0, ImportBlockReason::Damaged)]);
        holds(&root, "proved", &[b, c, d]);
    }

    /// The members of a block unpack one after the other, so the damaged one
    /// costs those after it there, and no other block. An empty file has
    /// nothing to read, so it goes in.
    #[test]
    fn a_damaged_file_costs_itself_and_what_follows_it_in_its_block() {
        let (_tmp, root) = data_folder_with(&[]);
        let [a, b, c, z] = [1, 2, 3, 4].map(|seed| patterned(100, seed));
        let together: [TestFile; 4] = [("a", &a), ("b", &b), ("empty", b""), ("c", &c)];
        // AES alone, so a damaged byte spoils the member it falls in.
        let archive = damaged_at(
            &archive_with(&[&together, &[("z", &z)]], true, false),
            0,
            150,
        );
        for slots in [1, 4] {
            let id = format!("together-{slots}");
            let answers = ArchiveAnswers::default();
            let imported = import_bytes(&root, &id, &archive, ARCHIVE_PW, slots, answers).unwrap();
            assert_eq!(
                named(&imported),
                [
                    ("b", ImportBlockReason::Damaged),
                    ("c", ImportBlockReason::Damaged)
                ],
                "{slots}"
            );
            holds(&root, &id, &[("a", &a), ("empty", b""), ("z", &z)]);
        }
    }

    #[test]
    fn an_archive_whose_data_all_fails_is_refused_and_leaves_no_vault() {
        let (_tmp, root) = data_folder_with(&[]);
        let files: [TestFile; 3] = [("a.txt", b"alpha"), ("empty.txt", b""), ("b.txt", b"beta")];
        let archive = damaged(&damaged(&seven_zip(&files, false, true), 0), 1);
        for slots in [1, 4] {
            let answers = ArchiveAnswers::default();
            let refused = import_bytes(&root, "lost", &archive, ARCHIVE_PW, slots, answers);
            assert!(
                matches!(refused, Err(UprivError::ImportArchiveInvalid { .. })),
                "{slots}: {refused:?}"
            );
            assert!(no_vault(&root, "lost"), "{slots}");
        }
    }

    #[test]
    fn a_stop_names_the_files_that_had_failed_before_it() {
        let (_tmp, root) = data_folder_with(&[]);
        let [a, b, ..] = FOUR_BLOCKS;
        let archive = damaged(&seven_zip(&FOUR_BLOCKS, false, true), 0);
        let id = test_job_id();
        let stop = stopping_at(&root, &archive, 2, &id);
        let imported = import_through(&root, "stopped", &id, 1, stop, || None).unwrap();
        assert!(imported.stopped);
        assert_eq!(named(&imported), [(a.0, ImportBlockReason::Damaged)]);
        holds(&root, "stopped", &[b]);
    }

    /// Once the password is proved, settings and a layout that do not read
    /// leave the new vault with its own.
    #[test]
    fn damage_in_what_upriv_keeps_beside_the_vault_costs_no_file() {
        let (_tmp, root) = data_folder_with(&[]);
        let files: [TestFile; 3] = [
            (".upriv-meta/vault_settings.toml", CARRIED_SETTINGS),
            (".upriv-meta/.upriv-workspace.json", b"{\"kept\":true}"),
            ("notes/a.txt", b"alpha"),
        ];
        let whole = seven_zip(&files, false, true);
        let archive = damaged(&damaged(&whole, 0), 1);
        let import = |id: &str, archive: &[u8]| {
            let extras = ImportExtras {
                keep_workspace: true,
                ..Default::default()
            };
            let imported = import_logical_seven_zip(
                &root,
                settings(id),
                NEW_PW,
                FAST_KDF,
                archive,
                ARCHIVE_PW.as_bytes(),
                extras,
                &test_job_id(),
            )
            .unwrap();
            assert_eq!(named(&imported), [], "{id}");
            holds(&root, id, &[("a.txt", b"alpha")]);
            // One the vault does not hold reads as empty.
            open_vault(&root, id, NEW_PW).unwrap();
            let layout = crate::vault::fs_read_file(&root, id, "/.upriv-workspace.json").unwrap();
            close_vault(&root, id).unwrap();
            layout
        };
        assert_eq!(import("kept", &whole), b"{\"kept\":true}");
        assert_eq!(import("clean", &archive), b"");

        let probe = probe_logical_seven_zip(&root, &archive, ARCHIVE_PW.as_bytes(), &test_job_id())
            .unwrap();
        assert_eq!(probe.settings, CarriedSettings::None);
        assert_eq!(probe.vault_name.as_deref(), Some("notes"));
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
                    settings(&id),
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

    /// Where a `.7z` keeps its header.
    fn header_at(archive: &[u8]) -> usize {
        32 + u64::from_le_bytes(archive[12..20].try_into().unwrap()) as usize
    }

    /// Give `archive` the checksums of the header it holds.
    fn checksummed(mut archive: Vec<u8>) -> Vec<u8> {
        let header = crc32(&archive[header_at(&archive)..]);
        archive[28..32].copy_from_slice(&header.to_le_bytes());
        let start = crc32(&archive[12..32]);
        archive[8..12].copy_from_slice(&start.to_le_bytes());
        archive
    }

    /// A `.7z` that is `header` alone, stored as it is.
    fn header_alone(header: &[u8]) -> Vec<u8> {
        let mut archive = vec![b'7', b'z', 0xBC, 0xAF, 0x27, 0x1C, 0, 4];
        archive.resize(20, 0);
        archive.extend_from_slice(&(header.len() as u64).to_le_bytes());
        archive.resize(32, 0);
        archive.extend_from_slice(header);
        checksummed(archive)
    }

    /// `value` as a 7z header writes a number, in its longest form.
    fn header_number(value: usize) -> Vec<u8> {
        let mut number = vec![0xFF];
        number.extend_from_slice(&(value as u64).to_le_bytes());
        number
    }

    #[test]
    fn a_header_that_declares_a_huge_file_count_is_refused() {
        // Header, FilesInfo, a count of 2^63 - 1, no properties, end.
        let header = [vec![0x01, 0x05], header_number(usize::MAX >> 1), vec![0, 0]].concat();
        let (_tmp, root) = data_folder_with(&[]);
        let error = probe_logical_seven_zip(
            &root,
            &header_alone(&header),
            ARCHIVE_PW.as_bytes(),
            &test_job_id(),
        )
        .unwrap_err();
        assert!(
            matches!(error, UprivError::ImportArchiveInvalid { .. }),
            "{error:?}"
        );
    }

    #[test]
    fn a_large_archive_is_asked_about_before_a_vault_is_made() {
        let files = 500_001;
        // Header, FilesInfo, and three properties: no file has data
        // (EmptyStream), each is a file (EmptyFile), and their names.
        let every_file = vec![0xFF; usize::div_ceil(files, 8)];
        let mut names = vec![0];
        for at in 0..files {
            let name = format!("{at}\0");
            names.extend(name.encode_utf16().flat_map(u16::to_le_bytes));
        }
        let mut header = [vec![0x01, 0x05], header_number(files)].concat();
        for (id, body) in [(0x0E, &every_file), (0x0F, &every_file), (0x11, &names)] {
            header.push(id);
            header.extend(header_number(body.len()));
            header.extend_from_slice(body);
        }
        header.extend_from_slice(&[0, 0]);
        let archive = header_alone(&header);

        let (_tmp, root) = data_folder_with(&[]);
        // The password test asks nothing.
        probe_logical_seven_zip(&root, &archive, b"", &test_job_id()).unwrap();
        let asked = import_bytes(&root, "large", &archive, "", 1, ArchiveAnswers::default());
        assert!(
            matches!(
                asked,
                Err(UprivError::ImportUnpacksLarge { packed, bytes: 0, files: 500_001 })
                    if packed == archive.len() as u64
            ),
            "{asked:?}"
        );
        assert!(no_vault(&root, "large"));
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

    /// `archive`'s members, by the layout it lists.
    fn members_of(archive: &Archive) -> Result<Vec<ArchiveMember>> {
        classify_all(archive, &resolve_archive_layout(&listed_members(archive))?)
    }

    fn plan_of(archive: &Archive, keep_workspace: bool) -> Result<ImportPlan> {
        plan_import(archive, &members_of(archive)?, keep_workspace, None)
    }

    #[test]
    fn the_plan_decodes_only_the_blocks_of_the_files_it_keeps() {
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
                Part::File("a.txt".into()),
                Part::Pass,
                Part::Pass,
                Part::File("docs/b.txt".into()),
                Part::Empty("empty.txt".into()),
                // The same path again takes the next free number.
                Part::File("a_2.txt".into()),
            ]
        );
        assert_eq!(plan.folders, vec!["kept".to_string(), "docs".to_string()]);
        // The OS junk needs no decoding.
        assert_eq!(plan.blocks, vec![0, 2, 3]);
    }

    /// An anti-item says what to delete, so it is nothing to import, wherever
    /// it points.
    #[test]
    fn an_anti_item_is_passed_over() {
        let mut out = Cursor::new(Vec::new());
        let mut writer = sevenz_rust2::ArchiveWriter::new(&mut out).unwrap();
        for (name, data, is_anti_item) in [
            ("notes/a.txt", &b"alpha"[..], false),
            ("notes/gone.txt", b"", true),
            ("elsewhere.txt", b"", true),
        ] {
            let mut entry = ArchiveEntry::new_file(name);
            entry.is_anti_item = is_anti_item;
            let source = (!data.is_empty()).then(|| Cursor::new(data));
            writer.push_archive_entry(entry, source).unwrap();
        }
        writer.finish().unwrap();
        let archive = out.into_inner();
        let read = Archive::read(&mut Cursor::new(&archive), &Password::empty()).unwrap();
        let anti: Vec<bool> = read.files.iter().map(|entry| entry.is_anti_item).collect();
        assert_eq!(anti, [false, true, true]);

        let (_tmp, root) = data_folder_with(&[]);
        let probe = probe_logical_seven_zip(&root, &archive, b"", &test_job_id()).unwrap();
        assert_eq!(probe.vault_name.as_deref(), Some("notes"));
        let imported =
            import_bytes(&root, "anti", &archive, "", 1, ArchiveAnswers::default()).unwrap();
        assert_eq!((imported.left_out, named(&imported)), (0, vec![]));
        holds(&root, "anti", &[("a.txt", b"alpha")]);

        // An archive of anti-items alone holds nothing.
        let mut alone = listing(&[("gone.txt", 0, None)]);
        alone.files[0].is_anti_item = true;
        assert!(members_of(&alone).is_err());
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
        let members = members_of(&archive).unwrap();
        // Its files by the names the archive gives them, with their sizes.
        let files = [("a.txt", 6), ("b.txt", 5), ("empty.txt", 0), ("a.txt", 3)];
        let every = plan_import(&archive, &members, false, None).unwrap();
        assert!(every.kept_files(&archive, &members).eq(files));
        assert_eq!((every.blocks, every.blocked.count()), (vec![0, 2, 3], 0));
        // A file larger than the drive holds is not decoded, nor is its name
        // taken.
        let fit = plan_import(&archive, &members, false, Some(5)).unwrap();
        assert!(fit
            .kept_files(&archive, &members)
            .eq(files[1..].iter().copied()));
        assert_eq!((fit.blocks, fit.blocked.count()), (vec![2, 3], 1));
        assert_eq!(fit.parts[4], Part::File("a.txt".into()));
        let overflowing = listing(&[("notes/a", u64::MAX, Some(0)), ("notes/b", 1, Some(1))]);
        assert!(matches!(
            plan_of(&overflowing, false),
            Err(UprivError::ImportArchiveInvalid { .. })
        ));
    }

    #[test]
    fn a_file_the_drive_cannot_hold_is_asked_about_before_a_vault_is_made() {
        let (_tmp, root) = data_folder_with(&[]);
        let big = patterned(200_000, 1);
        let files: [TestFile; 2] = [("notes/a.txt", b"alpha"), ("notes/docs/big.bin", &big)];
        let archive = seven_zip(&files, false, true);
        let limit = 100_000;
        // The password test asks nothing.
        with_file_limit(limit, || {
            probe_logical_seven_zip(&root, &archive, ARCHIVE_PW.as_bytes(), &test_job_id())
        })
        .unwrap();
        let import = |answers| {
            with_file_limit(limit, || {
                import_bytes(&root, "limited", &archive, ARCHIVE_PW, 1, answers)
            })
        };
        let line = ImportBlockedItem {
            path: "docs/big.bin".into(),
            reason: ImportBlockReason::TooLarge,
            files: None,
        };
        let asked = import(ArchiveAnswers::default());
        assert!(
            matches!(&asked, Err(UprivError::ImportBlocked { count: 1, items, whole: false })
                if *items == [line]),
            "{asked:?}"
        );
        assert!(no_vault(&root, "limited"));
        let imported = import(LEAVE_OUT).unwrap();
        assert_eq!((imported.left_out, named(&imported)), (1, vec![]));
        holds(&root, "limited", &[("a.txt", b"alpha")]);
    }

    #[test]
    fn files_that_do_not_fit_together_are_refused_before_a_vault_is_made() {
        let (_tmp, root) = data_folder_with(&[]);
        let files: [TestFile; 2] = [("notes/a.txt", b"alpha"), ("notes/b.txt", b"beta")];
        let archive = seven_zip(&files, false, true);
        let bytes = archive.as_slice();
        let needed = crate::store::stored_bytes(9, 2);
        let short = with_free_bytes(needed - 1, || {
            probe_logical_seven_zip(&root, bytes, ARCHIVE_PW.as_bytes(), &test_job_id())
        });
        assert!(
            matches!(short, Err(UprivError::ImportSpaceShort { needed: asked, available })
                if asked == needed && available == needed - 1),
            "{short:?}"
        );
        let import =
            |id: &str| import_bytes(&root, id, bytes, ARCHIVE_PW, 1, ArchiveAnswers::default());
        let refused = with_free_bytes(needed - 1, || import("short"));
        assert!(
            matches!(refused, Err(UprivError::ImportSpaceShort { .. })),
            "{refused:?}"
        );
        assert!(no_vault(&root, "short"));
        // Room for what the files take is enough.
        with_free_bytes(needed, || import("room")).unwrap();
        holds(&root, "room", &[("a.txt", b"alpha"), ("b.txt", b"beta")]);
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
            probe_plan(archive, &members_of(archive).unwrap(), proved)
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
            (".upriv-meta/vault_settings.toml", 100, Some(0)),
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
                (".upriv-meta/vault_settings.toml", 1, Some(0)),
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
        // The settings and `a.txt` in the clear, `b.txt` under the password.
        let archive = mixed_archive(&[
            (".upriv-meta/vault_settings.toml", CARRIED_SETTINGS, false),
            ("notes/a.txt", b"al", false),
            ("notes/b.txt", b"beta beta", true),
        ]);
        let header = Archive::read(&mut Cursor::new(&archive), &Password::empty()).unwrap();
        let encrypted: Vec<bool> = (0..3)
            .map(|index| header.is_file_encrypted(index))
            .collect();
        assert_eq!(encrypted, [false, false, true]);
        let probe = |bytes: &[u8], password: &str| {
            probe_logical_seven_zip(&root, bytes, password.as_bytes(), &test_job_id())
        };
        let right = probe(&archive, ARCHIVE_PW).unwrap();
        assert_eq!(right.settings.vault_name(), Some("Notes"));
        assert!(matches!(
            probe(&archive, "not-the-password"),
            Err(UprivError::WrongPassword)
        ));
        // Settings in the clear that do not read are damaged, whatever the
        // password.
        let unread = probe(&damaged(&archive, 0), ARCHIVE_PW).unwrap();
        assert_eq!(unread.settings, CarriedSettings::None);
        // An import whose data fails is told by the encrypted member.
        let import = |id: &str, bytes: &[u8], password: &str| {
            import_bytes(&root, id, bytes, password, 1, ArchiveAnswers::default())
        };
        let broken = damaged(&archive, 1);
        for (id, bytes) in [("wrong", &archive), ("wrong-broken", &broken)] {
            let wrong = import(id, bytes, "not-the-password");
            assert!(matches!(wrong, Err(UprivError::WrongPassword)), "{wrong:?}");
        }
        // `a.txt` got in with no password, so its vault stays for the person
        // to decide; with it damaged, nothing did.
        assert!(!no_vault(&root, "wrong"));
        assert!(no_vault(&root, "wrong-broken"));
        let imported = import("broken", &broken, ARCHIVE_PW).unwrap();
        assert_eq!(named(&imported), [("a.txt", ImportBlockReason::Damaged)]);
        holds(&root, "broken", &[("b.txt", b"beta beta")]);
        import("whole", &archive, ARCHIVE_PW).unwrap();
        holds(&root, "whole", &[("a.txt", b"al"), ("b.txt", b"beta beta")]);
    }

    #[test]
    fn an_archive_with_nothing_encrypted_opens_with_any_password_or_none() {
        let (_tmp, root) = data_folder_with(&[]);
        let archive = mixed_archive(&[
            ("notes/a.txt", b"al", false),
            ("notes/b.txt", b"beta beta", false),
        ]);
        let broken = damaged(&archive, 0);
        for password in ["", "any-password"] {
            let probe = |bytes: &[u8]| {
                probe_logical_seven_zip(&root, bytes, password.as_bytes(), &test_job_id())
            };
            probe(&archive).unwrap();
            // Its data that fails is damage, whatever the password.
            probe(&broken).unwrap();
            let id = format!("clear-{}", password.len());
            let answers = ArchiveAnswers::default();
            let imported = import_bytes(&root, &id, &broken, password, 1, answers).unwrap();
            assert_eq!(named(&imported), [("a.txt", ImportBlockReason::Damaged)]);
            holds(&root, &id, &[("b.txt", b"beta beta")]);
        }
    }

    #[test]
    fn an_empty_password_is_wrong_once_anything_is_encrypted() {
        let (_tmp, root) = data_folder_with(&[]);
        for (case, archive) in [
            ("header", seven_zip(&FOUR_BLOCKS, false, true)),
            ("every file", seven_zip(&FOUR_BLOCKS, false, false)),
            (
                "one file",
                mixed_archive(&[("a.txt", b"al", false), ("b.txt", b"beta beta", true)]),
            ),
        ] {
            let probe = probe_logical_seven_zip(&root, &archive, b"", &test_job_id());
            assert!(
                matches!(probe, Err(UprivError::WrongPassword)),
                "{case}: {probe:?}"
            );
            let import = import_bytes(&root, "none", &archive, "", 1, ArchiveAnswers::default());
            assert!(
                matches!(import, Err(UprivError::WrongPassword)),
                "{case}: {import:?}"
            );
            assert!(no_vault(&root, "none"), "{case}");
        }
    }

    /// `archive`, whose header is stored in the clear, with its first block
    /// under LZMA2 packed in a way no reader knows.
    fn pack_unsupported(mut archive: Vec<u8>) -> Vec<u8> {
        let header = header_at(&archive);
        assert_eq!(archive[header], 0x01, "a header stored as it is");
        // The coder's record: its flags, its id, and the length of its
        // properties.
        let coder = archive[header..]
            .windows(3)
            .position(|bytes| bytes == [0x21, 0x21, 0x01])
            .unwrap();
        archive[header + coder + 1] = 0x7E;
        checksummed(archive)
    }

    #[test]
    fn a_block_packed_in_a_way_upriv_does_not_know_costs_its_own_files() {
        let (_tmp, root) = data_folder_with(&[]);
        let one = pack_unsupported(mixed_archive(&[
            ("a.txt", b"al", false),
            ("b.txt", b"beta beta", false),
        ]));
        probe_logical_seven_zip(&root, &one, b"", &test_job_id()).unwrap();
        let import = |id: &str, bytes: &[u8]| {
            import_bytes(&root, id, bytes, "", 1, ArchiveAnswers::default())
        };
        let imported = import("one", &one).unwrap();
        assert_eq!(
            named(&imported),
            [("a.txt", ImportBlockReason::Unsupported)]
        );
        holds(&root, "one", &[("b.txt", b"beta beta")]);

        let every = import("every", &pack_unsupported(one));
        assert!(
            matches!(every, Err(UprivError::ImportArchiveInvalid { .. })),
            "{every:?}"
        );
        assert!(no_vault(&root, "every"));

        // One that must prove the password proves nothing.
        let proof = pack_unsupported(mixed_archive(&[("a.txt", b"al", true)]));
        let probe = probe_logical_seven_zip(&root, &proof, ARCHIVE_PW.as_bytes(), &test_job_id());
        assert!(
            matches!(probe, Err(UprivError::ImportArchiveInvalid { .. })),
            "{probe:?}"
        );
    }

    #[test]
    fn a_vault_or_a_data_folder_inside_a_7z_is_noted() {
        let (_tmp, root) = data_folder_with(&[]);
        for (note, files) in [
            (None, vec!["notes/store/hi.txt"]),
            (
                Some(ImportNote::VaultIn7z),
                vec!["notes/store/header/vault.header"],
            ),
            (
                Some(ImportNote::SeveralVaults),
                vec![
                    "notes/store/header/vault.header",
                    "photos/store/header/vault.header",
                ],
            ),
            (
                Some(ImportNote::DataFolder),
                vec![
                    "Upriv/.upriv/app_settings.toml",
                    "Upriv/.upriv/vaults/notes/store/header/vault.header",
                ],
            ),
        ] {
            let files: Vec<TestFile> = files.iter().map(|name| (*name, &b"some"[..])).collect();
            let archive = seven_zip(&files, false, true);
            let probe =
                probe_logical_seven_zip(&root, &archive, ARCHIVE_PW.as_bytes(), &test_job_id())
                    .unwrap();
            assert_eq!((probe.kind, probe.note), (ImportProbeKind::SevenZip, note));
        }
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
