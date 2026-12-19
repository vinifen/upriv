//! Import one OS file, or the contents of one OS folder, into a vault: a new
//! one here, or one that exists ([`super::import_into`]). Every import of
//! files and folders follows one rule, built for reliability and speed: it
//! never pauses to ask, opens no file before its copy, and never redoes work.
//!
//! 1. The walk lists names, kinds, and sizes, and reads no content
//!    ([`plan_os_path`]). What it finds that cannot be imported is one
//!    question, asked before anything is made or unlocked ([`ready_to_copy`]).
//! 2. The data folder's drive must hold the files: a file larger than it can
//!    hold is one of the walk's items, and a total that does not fit refuses
//!    the import (`ImportSpaceShort`) before anything is written.
//! 3. The files stream several at once ([`import_slots`]), each durable as it
//!    lands. A file that cannot be read once its copy began is left out, tried
//!    once more when the rest is in, and then named ([`ImportUnreadable`]).
//!    The person's stop names the files already left out and does not try
//!    them again, and counts the files it kept out, naming none.
//! 4. The chosen item no longer answering ends the copy (`ImportSourceGone`),
//!    and so does a write into the vault that fails. What got in stays. A
//!    quit's stop leaves the vault as it is.
//!
//! No item is refused for its name: every name takes the one the vault gives
//! it ([`ImportNames`]), portable and free, and the answer counts the names
//! that changed. Symlinks are never followed: a chosen link is refused, a
//! link inside the folder is skipped. A phone's folder pick of a new vault
//! has no filesystem path: the app creates the vault, opens an ingest session
//! (no mount), makes each folder (`fs_ensure_folder`), and streams each
//! content URI through [`ingest_import_reader`], which name them by the same
//! rule. A phone's import into a vault walks its picked folder here, at the
//! tree's root the storage-access bridge mounts, under the name its picker
//! gave ([`ChosenName::Kept`]). No path copies the source tree onto disk.

use crate::host_fs::HostFsQuery;
use crate::host_fs::{self as fs, File};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use crate::config::VaultConfig;
use crate::error::{ImportBlockReason, ImportBlockedItem, Result, UprivError};
use crate::folder_probe::file_size_limit;
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::session::{is_quitting, Job, JobKind};
use crate::store::{
    is_skipped_on_import, largest_storable, portable_name, portable_os_name, stored_bytes, KdfCost,
};

use super::fs::{
    fs_ensure_folder_path_staged, fs_import_reader, fs_seal_staged_imports, fs_seal_staged_wave,
    fs_write_staged,
};
use super::import_job::{close_filled_vault, fill_new_vault, ImportEnd, ImportedVault};
use super::import_names::ImportNames;
use super::import_slots::import_slots;
use super::open_close::{delete_failed_import, open_vault_for_ingest, CloseVaultOutcome};
use super::welcome::{seal_welcome_if_absent, VaultWelcome};

/// How many lines an import's list names: the walk's question, or the files a
/// copy left out. Every item is counted, so a folder that fails throughout
/// still answers with a list a screen can hold.
pub const IMPORT_BLOCKED_LIST_MAX: usize = 1000;

/// One file of a plan: where it goes in the vault, where it is read from, and
/// its size when the walk listed it.
struct PlannedFile {
    /// Its path in the vault, from the chosen item ([`PlannedOs::target`]).
    logical: String,
    /// Its path from the chosen item as its names read, which the lists show.
    raw: String,
    source: PathBuf,
    size: u64,
    /// The rule changed its own name.
    renamed: bool,
}

/// What a chosen file or folder holds, by name and source path, and what of
/// it cannot be imported. Its paths are from the chosen item; where they land
/// in the vault is [`PlannedOs::target`].
pub(super) struct PlannedOs {
    /// The chosen item itself, which a file that fails asks after
    /// ([`source_gone`]).
    source: PathBuf,
    /// The chosen item's name as it reads, which starts every listed path.
    name: String,
    /// The chosen item's name made portable, which an import into a vault
    /// lands it under, or a free name near it.
    landing: String,
    /// The chosen item is a file, not a folder.
    is_file: bool,
    /// The name it lands under in the vault's top folder ([`Self::land_as`]);
    /// `None` spreads a chosen folder's children over the top folder.
    top: Option<String>,
    /// The folders to make, each after its parent.
    folders: Vec<String>,
    /// The files to stream, in the order the walk found them.
    files: Vec<PlannedFile>,
    /// The folders whose own name the rule changed, the chosen one included
    /// when it lands under its name.
    renamed_folders: usize,
    blocked: Blocked,
}

impl PlannedOs {
    /// `raw` as the person finds it: from the chosen item, its name first.
    /// A chosen file is its own name.
    fn shown(&self, raw: &str) -> String {
        if raw.is_empty() || self.is_file {
            self.name.clone()
        } else {
            format!("{}/{raw}", self.name.trim_end_matches('/'))
        }
    }

    fn block(&mut self, raw: &str, reason: ImportBlockReason) {
        let path = self.shown(raw);
        self.blocked.add(path, reason);
        if raw.is_empty() {
            self.blocked.whole = true;
        }
    }

    /// Land the chosen item under `name` in the vault's top folder: a folder
    /// with its tree under it, or the file itself.
    pub(super) fn land_as(&mut self, name: String) {
        self.top = Some(name);
    }

    /// The chosen item is a file, so it lands under a file's name.
    pub(super) fn is_file(&self) -> bool {
        self.is_file
    }

    /// The chosen item's name made portable.
    pub(super) fn landing_name(&self) -> &str {
        &self.landing
    }

    /// The folders and files the plan holds whose own name the rule changed.
    pub(super) fn renamed(&self) -> usize {
        self.renamed_folders + self.files.iter().filter(|file| file.renamed).count()
    }

    /// Where `logical`, a path from the chosen item, lands in the vault.
    fn target(&self, logical: &str) -> String {
        match &self.top {
            None => logical.to_string(),
            Some(top) if self.is_file || logical.is_empty() => top.clone(),
            Some(top) => format!("{top}/{logical}"),
        }
    }
}

/// What happens to the name of the chosen item.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ChosenName<'a> {
    /// A new vault: a chosen folder's children become its top folder, so the
    /// folder's own name goes nowhere. A chosen file keeps its name.
    Dropped,
    /// An import into a vault: the chosen item lands under its own name, or
    /// under the one given (`Some`) when its path does not end in it, as a
    /// phone's picked folder, reached at `/upriv-saf-tree/<key>`, does not.
    /// That name is made portable as any name of the import, and starts every
    /// listed path as it reads.
    Kept(Option<&'a str>),
}

impl<'a> ChosenName<'a> {
    /// The name given for the chosen item, when its path does not end in it.
    fn given(self) -> Option<&'a str> {
        match self {
            Self::Kept(given) => given,
            Self::Dropped => None,
        }
    }

    /// The name the chosen item `source` reads as, and that name made
    /// portable, with whether the rule changed it.
    fn of(self, source: &Path) -> (String, String, bool) {
        if let Some(given) = self.given() {
            let landing = portable_name(given);
            let changed = landing != given;
            return (given.to_string(), landing, changed);
        }
        match source.file_name() {
            Some(name) => {
                let (landing, changed) = portable_os_name(name);
                (name.to_string_lossy().into_owned(), landing, changed)
            }
            // A drive or the root has no name of its own: its path stands in.
            None => {
                let shown = source.to_string_lossy().into_owned();
                let landing = portable_name(&shown);
                let changed = landing != shown;
                (shown, landing, changed)
            }
        }
    }
}

/// The files a copy left out, as the end window lists them
/// ([`unreadable_lines`]): every file counted, a folder none of whose files
/// got in one line, and the first [`IMPORT_BLOCKED_LIST_MAX`] lines in path
/// order. A stop names the files whose copy had already failed; the files it
/// kept out are counted beside the list, never named.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ImportUnreadable {
    pub count: usize,
    pub items: Vec<ImportBlockedItem>,
}

/// Every item the walk found that cannot be imported, counted; the first
/// [`IMPORT_BLOCKED_LIST_MAX`] are named.
#[derive(Default)]
struct Blocked {
    count: usize,
    items: Vec<ImportBlockedItem>,
    /// The chosen item itself cannot be imported, so nothing of it can.
    whole: bool,
}

impl Blocked {
    fn add(&mut self, path: String, reason: ImportBlockReason) {
        self.count += 1;
        if self.items.len() < IMPORT_BLOCKED_LIST_MAX {
            self.items.push(ImportBlockedItem {
                path,
                reason,
                files: None,
            });
        }
    }

    fn is_empty(&self) -> bool {
        self.count == 0
    }

    /// The error naming what blocks, in path order.
    fn into_error(mut self) -> UprivError {
        self.items.sort_by(|a, b| a.path.cmp(&b.path));
        UprivError::ImportBlocked {
            count: self.count,
            items: self.items,
            whole: self.whole,
        }
    }
}

/// What to do with items that cannot be imported.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlockedItems {
    /// Import nothing and name them all (`ImportBlocked`).
    Refuse,
    /// The person chose to import without them: the rest goes in, and the
    /// answer counts what was left out.
    LeaveOut,
}

/// Why `error`, from reading an item, keeps it out.
pub(crate) fn read_reason(error: &std::io::Error) -> ImportBlockReason {
    match error.kind() {
        std::io::ErrorKind::PermissionDenied => ImportBlockReason::Permission,
        std::io::ErrorKind::NotFound => ImportBlockReason::Missing,
        _ => ImportBlockReason::Unreadable,
    }
}

fn join_logical(prefix: &str, name: &str) -> String {
    if prefix.is_empty() {
        name.to_string()
    } else {
        format!("{prefix}/{name}")
    }
}

fn layout_error(path: &Path, detail: impl Into<String>) -> UprivError {
    UprivError::VaultStoreInvalid {
        path: path.to_path_buf(),
        detail: detail.into(),
    }
}

/// What the walk knows of one item, read without opening it.
enum Listed {
    File {
        size: u64,
    },
    Dir,
    Link,
    /// A socket, pipe, or device.
    Special,
}

/// `path` as the walk sees it. A storage-access provider answers kind and
/// size from its own listing (a size it does not give counts as 0), where
/// `symlink_metadata` would open the document, which may download it.
fn listed(path: &Path) -> std::io::Result<Listed> {
    if let Some(stat) = fs::bridge_stat(path) {
        return match stat? {
            None => Err(std::io::ErrorKind::NotFound.into()),
            Some(stat) if stat.dir => Ok(Listed::Dir),
            Some(stat) => Ok(Listed::File {
                size: stat.len.unwrap_or(0),
            }),
        };
    }
    let meta = fs::symlink_metadata(path)?;
    let kind = meta.file_type();
    Ok(if kind.is_symlink() {
        Listed::Link
    } else if kind.is_dir() {
        Listed::Dir
    } else if kind.is_file() {
        Listed::File { size: meta.len() }
    } else {
        Listed::Special
    })
}

/// Names, kinds, sizes, and source paths only: no file is opened, and file
/// bytes stay on the user's disk until the copy. Links inside a folder are
/// skipped, never followed. The chosen path itself must not be a link.
/// Plaintext-folder names and the settings folder of an unpacked export are
/// skipped in every mode. An item that cannot be imported is noted and the
/// walk goes on, so the list is whole; a folder that cannot be listed is one
/// item, and is not planned as an empty folder. Every name planned is the
/// one the vault gives it ([`ImportNames`]), in the walk's order, which is
/// each folder's names sorted.
pub(super) fn plan_os_path(source: &Path, chosen_name: ChosenName<'_>) -> Result<PlannedOs> {
    if !source.is_absolute() {
        return Err(layout_error(source, "choose an absolute file or folder"));
    }
    let (name, landing, renamed) = chosen_name.of(source);
    let mut planned = PlannedOs {
        source: source.to_path_buf(),
        name,
        landing,
        is_file: false,
        top: None,
        folders: Vec::new(),
        files: Vec::new(),
        renamed_folders: 0,
        blocked: Blocked::default(),
    };
    // A new vault's items land in its top folder, where the seed's name is
    // Upriv's.
    let mut names = ImportNames::new(chosen_name == ChosenName::Dropped);
    let size = match listed(source) {
        Ok(Listed::File { size }) => size,
        Ok(Listed::Dir) => {
            // A new vault takes the chosen folder's children, not its name.
            if chosen_name != ChosenName::Dropped && renamed {
                planned.renamed_folders += 1;
            }
            plan_folder(&mut planned, &mut names);
            return Ok(planned);
        }
        Ok(Listed::Link) => {
            planned.block("", ImportBlockReason::Link);
            return Ok(planned);
        }
        Ok(Listed::Special) => {
            planned.block("", ImportBlockReason::Special);
            return Ok(planned);
        }
        Err(error) => {
            planned.block("", read_reason(&error));
            return Ok(planned);
        }
    };
    planned.is_file = true;
    // An import into a vault names the file when it lands ([`PlannedOs::land_as`]).
    let logical = match chosen_name {
        ChosenName::Dropped => names.file_in("", &planned.landing),
        ChosenName::Kept(_) => planned.landing.clone(),
    };
    planned.files.push(PlannedFile {
        logical,
        raw: planned.name.clone(),
        source: source.to_path_buf(),
        size,
        renamed,
    });
    Ok(planned)
}

/// One folder the walk of a chosen folder has yet to list.
struct WalkFolder {
    path: PathBuf,
    /// Its path from the chosen item as its names read.
    raw: String,
    /// Its path in the vault, from the chosen item.
    logical: String,
}

/// The walk of a chosen folder, `planned.source`.
fn plan_folder(planned: &mut PlannedOs, names: &mut ImportNames) {
    let mut links = 0usize;
    // Two folders whose names become one are one folder of the vault.
    let mut made = HashSet::new();
    let mut stack = vec![WalkFolder {
        path: planned.source.clone(),
        raw: String::new(),
        logical: String::new(),
    }];
    while let Some(folder) = stack.pop() {
        let children = match list_folder(&folder.path) {
            Ok(children) => children,
            Err(reason) => {
                planned.block(&folder.raw, reason);
                continue;
            }
        };
        if !folder.logical.is_empty() && made.insert(folder.logical.clone()) {
            planned.folders.push(folder.logical.clone());
        }
        for entry in children {
            let path = entry.path();
            let os_name = entry.file_name();
            let raw = join_logical(&folder.raw, &os_name.to_string_lossy());
            let kind = match listed(&path) {
                Ok(Listed::Link) => {
                    links += 1;
                    continue;
                }
                Ok(kind) => kind,
                Err(error) => {
                    planned.block(&raw, read_reason(&error));
                    continue;
                }
            };
            if is_skipped_on_import(&raw) {
                continue;
            }
            if matches!(kind, Listed::Special) {
                planned.block(&raw, ImportBlockReason::Special);
                continue;
            }
            let (name, renamed) = portable_os_name(&os_name);
            match kind {
                Listed::File { size } => {
                    let logical = names.file_in(&folder.logical, &name);
                    planned.files.push(PlannedFile {
                        logical,
                        raw,
                        source: path,
                        size,
                        renamed,
                    });
                }
                _ => {
                    let logical = names.folder_in(&folder.logical, &name);
                    if renamed {
                        planned.renamed_folders += 1;
                    }
                    stack.push(WalkFolder { path, raw, logical });
                }
            }
        }
    }
    if links > 0 {
        log_event(
            LogLevel::Info,
            "import_symlinks_skipped",
            &[("count", links.to_string().as_str())],
        );
    }
}

/// A folder's entries, sorted by name, or why it cannot be listed. A folder
/// swapped for a link after its parent was listed is refused.
fn list_folder(dir: &Path) -> std::result::Result<Vec<fs::DirEntry>, ImportBlockReason> {
    match listed(dir).map_err(|error| read_reason(&error))? {
        Listed::Dir => {}
        Listed::Link => return Err(ImportBlockReason::Link),
        Listed::File { .. } | Listed::Special => return Err(ImportBlockReason::Missing),
    }
    let mut children = fs::read_dir(dir)
        .and_then(|listing| listing.collect::<std::io::Result<Vec<_>>>())
        .map_err(|error| read_reason(&error))?;
    children.sort_by_cached_key(fs::DirEntry::file_name);
    Ok(children)
}

/// Open a regular file without following a symlink that replaced it after
/// planning, or say why it cannot be.
pub(crate) fn open_source(path: &Path) -> std::result::Result<File, ImportBlockReason> {
    crate::paths::open_nofollow(path, crate::paths::NofollowMode::Read).map_err(|error| {
        match crate::paths::nofollow_reject(&error) {
            Some(crate::paths::NofollowReject::NonFile) => ImportBlockReason::Special,
            Some(crate::paths::NofollowReject::Symlink) => ImportBlockReason::Link,
            None => read_reason(&error),
        }
    })
}

/// A chosen file's reader that keeps why a read failed, so a failure of the
/// file is told from one of the vault it is written into.
struct SourceReader<R> {
    inner: R,
    failed: Option<ImportBlockReason>,
}

impl<R: Read> Read for SourceReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.inner.read(buf).inspect_err(|error| {
            if error.kind() != std::io::ErrorKind::Interrupted {
                self.failed = Some(read_reason(error));
            }
        })
    }
}

/// The question and the room, before anything is made or unlocked, with no
/// file opened. Files larger than the data folder's drive can hold join the
/// walk's items (`TooLarge`). The walk's items answer `ImportBlocked` when
/// the chosen item itself is one, or when `blocked_items` refuses them. The
/// rest must then fit on that drive (`ImportSpaceShort`). A drive that does
/// not report its file limit or its free space is not checked for it.
pub(super) fn ready_to_copy(
    root: &DataFolder,
    planned: &mut PlannedOs,
    blocked_items: BlockedItems,
) -> Result<()> {
    if let Some(limit) = drive_file_limit(&root.vaults_dir()) {
        leave_out_too_large(planned, largest_storable(limit));
    }
    let blocked = &planned.blocked;
    if blocked.whole || (blocked_items == BlockedItems::Refuse && !blocked.is_empty()) {
        return Err(std::mem::take(&mut planned.blocked).into_error());
    }
    let bytes = planned
        .files
        .iter()
        .map(|file| file.size)
        .fold(0u64, u64::saturating_add);
    ensure_import_room(root, bytes, planned.files.len() as u64)
}

/// Move the planned files above `largest` bytes to the walk's items.
fn leave_out_too_large(planned: &mut PlannedOs, largest: u64) {
    let (kept, too_large): (Vec<_>, Vec<_>) = std::mem::take(&mut planned.files)
        .into_iter()
        .partition(|file| file.size <= largest);
    planned.files = kept;
    for file in too_large {
        // A chosen file is the whole item.
        let raw = if planned.is_file { "" } else { &file.raw };
        planned.block(raw, ImportBlockReason::TooLarge);
    }
}

/// The room for the files an archive import keeps, each named by its path in
/// the new vault with the size its entry declares, checked before anything
/// is made, as a walk's room is. An archive imports whole, so a file larger
/// than the data folder's drive can hold as one file refuses it
/// (`ImportBlocked`, `whole`, naming each such file); then the files must fit
/// together (`ImportSpaceShort`). A drive that does not report its file
/// limit or its free space is not checked for it.
pub(super) fn ensure_archive_fits<'a>(
    root: &DataFolder,
    files: impl IntoIterator<Item = (&'a str, u64)>,
) -> Result<()> {
    let largest = drive_file_limit(&root.vaults_dir()).map(largest_storable);
    let mut blocked = Blocked {
        whole: true,
        ..Blocked::default()
    };
    let (mut bytes, mut count) = (0u64, 0u64);
    for (logical, size) in files {
        if largest.is_some_and(|largest| size > largest) {
            blocked.add(logical.to_string(), ImportBlockReason::TooLarge);
        }
        bytes = bytes.saturating_add(size);
        count += 1;
    }
    if !blocked.is_empty() {
        return Err(blocked.into_error());
    }
    ensure_import_room(root, bytes, count)
}

/// `ImportSpaceShort` when `files` files holding `bytes` bytes in all do not
/// fit on the data folder's drive now, once in a vault. A drive that does not
/// report its free space is not checked.
fn ensure_import_room(root: &DataFolder, bytes: u64, files: u64) -> Result<()> {
    let needed = stored_bytes(bytes, files);
    match drive_free_bytes(&root.vaults_dir()) {
        Some(available) if available < needed => {
            Err(UprivError::ImportSpaceShort { needed, available })
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
thread_local! {
    static FREE_BYTES: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
    static FILE_LIMIT: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
}

/// Run `work` while this thread's imports find `free` bytes free on the data
/// folder's drive.
#[cfg(test)]
pub(super) fn with_free_bytes<T>(free: u64, work: impl FnOnce() -> T) -> T {
    FREE_BYTES.with(|cell| cell.set(Some(free)));
    let done = work();
    FREE_BYTES.with(|cell| cell.set(None));
    done
}

/// Run `work` while this thread's imports find a data folder's drive that
/// holds no file of more than `limit` bytes.
#[cfg(test)]
pub(super) fn with_file_limit<T>(limit: u64, work: impl FnOnce() -> T) -> T {
    FILE_LIMIT.with(|cell| cell.set(Some(limit)));
    let done = work();
    FILE_LIMIT.with(|cell| cell.set(None));
    done
}

/// The bytes free on `drive`, or what a test set for this thread.
fn drive_free_bytes(drive: &Path) -> Option<u64> {
    #[cfg(test)]
    if let Some(free) = FREE_BYTES.with(std::cell::Cell::get) {
        return Some(free);
    }
    fs::free_bytes(drive)
}

/// The largest file `drive` holds, or what a test set for this thread.
fn drive_file_limit(drive: &Path) -> Option<u64> {
    #[cfg(test)]
    if let Some(limit) = FILE_LIMIT.with(std::cell::Cell::get) {
        return Some(limit);
    }
    file_size_limit(drive)
}

/// The room for an import whose walk ran outside core (the file manager's
/// batch, a phone's picked folder): `files` files of `bytes` bytes in all,
/// the largest of `largest` bytes, against the data folder's drive.
/// `Ok(Some(limit))` when that largest file is more than the drive can hold
/// as one file: the files above `limit` bytes join the walk's items, and the
/// caller asks again for the rest. `ImportSpaceShort` when the files do not
/// fit, and `Ok(None)` when they do.
pub fn import_room(root: &DataFolder, bytes: u64, files: u64, largest: u64) -> Result<Option<u64>> {
    if let Some(limit) = drive_file_limit(&root.vaults_dir()).map(largest_storable) {
        if largest > limit {
            return Ok(Some(limit));
        }
    }
    ensure_import_room(root, bytes, files).map(|()| None)
}

/// The items of `planned` the walk found blocked, which an import that leaves
/// them out counts.
pub(super) fn blocked_count(planned: &PlannedOs) -> usize {
    planned.blocked.count
}

/// What [`ingest_planned`] put in. `stopped` is the person's stop: `unreadable`
/// names the files a worker had already failed to read, and none of them is
/// tried again; `not_reached` counts the planned files the stop kept out,
/// neither in nor named (not started, or cut short), and names none.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Ingested {
    pub unreadable: ImportUnreadable,
    pub stopped: bool,
    pub not_reached: usize,
}

/// One worker's files that went in, those that could not be read, and why
/// that worker ended.
#[derive(Debug)]
struct Streamed {
    imported: usize,
    failed: Vec<(usize, ImportBlockReason)>,
    end: Result<()>,
}

/// The second pass: files that failed again, or every file not successfully
/// retried when the person stopped during it.
#[derive(Debug)]
struct Retried {
    imported: usize,
    lost: Vec<(usize, ImportBlockReason)>,
    stopped: bool,
}

#[cfg(test)]
thread_local! {
    static STOP_AFTER_LEFT_OUTS: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
    static LEFT_OUTS_SEEN: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

/// Stop this thread's job after `count` files are left out, so a test can
/// stop between files. `0` is off. The worker that leaves the file out is the
/// one that sees it, so the test runs with one worker.
#[cfg(test)]
pub(super) fn stop_after_left_outs(count: u32) {
    STOP_AFTER_LEFT_OUTS.with(|flag| flag.set(count));
    LEFT_OUTS_SEEN.with(|seen| seen.set(0));
}

#[cfg(test)]
pub(super) fn clear_stop_after_left_outs() {
    STOP_AFTER_LEFT_OUTS.with(|flag| flag.set(0));
    LEFT_OUTS_SEEN.with(|seen| seen.set(0));
}

/// The next file this thread leaves out may stop `job`, when a test asked.
#[cfg(test)]
fn note_left_out(job: &Job) {
    let stop_at = STOP_AFTER_LEFT_OUTS.with(|flag| flag.get());
    if stop_at == 0 {
        return;
    }
    let seen = LEFT_OUTS_SEEN.with(|seen| {
        let next = seen.get().saturating_add(1);
        seen.set(next);
        next
    });
    if seen >= stop_at {
        job.stop_flag().store(true, Ordering::Relaxed);
    }
}

/// Stage everything `planned` holds, under where it lands
/// ([`PlannedOs::target`]), and answer the files it left out.
///
/// One thread makes the folders first, in the planned order. Then `workers`
/// threads (an import passes [`import_slots`]) each take the next planned
/// file and stream it; each file is durable before the index can name it
/// ([`fs_write_staged`]). A full wave seals the index under the vault's lock,
/// and the tail is sealed once at the end when the copy finishes. A file that
/// cannot be opened or read once a worker took it is left out, and the copy
/// goes on. Once the rest is in, each such file is tried once more, one at a
/// time, and the ones that fail again are the answer ([`unreadable_lines`]).
/// The person's stop ends the copy: no worker takes another file, files
/// already left out are named and not tried again, and the files it kept out
/// otherwise are counted, not named. The chosen item no longer answering
/// (`ImportSourceGone`), or a vault error, ends the copy and is the error. A
/// quit's stop is `JobStopped`, so the caller leaves the vault as it is.
pub(super) fn ingest_planned(
    root: &DataFolder,
    vault_id: &str,
    planned: &PlannedOs,
    workers: usize,
    job: &Job,
) -> Result<Ingested> {
    let total_bytes = planned
        .files
        .iter()
        .fold(0u64, |sum, file| sum.saturating_add(file.size));
    job.set_total(total_bytes);
    make_folders(root, vault_id, planned, job)?;
    let queue = FileQueue::new(&planned.files);
    let work = || stream_files(root, vault_id, planned, &queue, job);
    let workers = workers.clamp(1, planned.files.len().max(1));
    let ended = std::thread::scope(|scope| {
        // A worker that cannot start leaves its files to the others; this
        // thread is always one of them.
        let others: Vec<_> = (1..workers)
            .map_while(|_| {
                std::thread::Builder::new()
                    .name("upriv-ingest".into())
                    .spawn_scoped(scope, work)
                    .ok()
            })
            .collect();
        let mut ended = vec![work()];
        ended.extend(others.into_iter().map(|worker| {
            worker
                .join()
                .unwrap_or_else(|panic| std::panic::resume_unwind(panic))
        }));
        ended
    });
    let mut failed = Vec::new();
    let mut imported = 0usize;
    let mut cancelled = false;
    let mut real = None;
    for streamed in ended {
        imported += streamed.imported;
        failed.extend(streamed.failed);
        if let Err(error) = streamed.end {
            if matches!(error, UprivError::JobStopped) {
                cancelled = true;
            } else if !matches!(error, UprivError::ImportSourceGone) {
                return job.import_write(Err(error));
            } else if real.is_none() {
                real = Some(error);
            }
        }
    }
    // A quit leaves the vault as it is. The person's stop keeps the files
    // already left out; a vault or source error is what the person hears.
    // A copy that finished is not a quit's stop: the caller seals it.
    if is_quitting() && (cancelled || job.is_stopped()) {
        return Err(UprivError::JobStopped);
    }
    // The planned files neither in nor named.
    let not_reached = |in_after: usize, named: usize| {
        planned
            .files
            .len()
            .saturating_sub(imported + in_after + named)
    };
    if cancelled || (real.is_some() && job.is_stopped()) {
        return Ok(Ingested {
            not_reached: not_reached(0, failed.len()),
            unreadable: unreadable_lines(planned, &failed),
            stopped: true,
        });
    }
    if let Some(error) = real {
        return Err(error);
    }
    let retried = try_again(root, vault_id, planned, failed, job)?;
    if retried.stopped {
        return Ok(Ingested {
            not_reached: not_reached(retried.imported, retried.lost.len()),
            unreadable: unreadable_lines(planned, &retried.lost),
            stopped: true,
        });
    }
    job.import_write(fs_seal_staged_imports(root, vault_id))?;
    Ok(Ingested {
        unreadable: unreadable_lines(planned, &retried.lost),
        stopped: false,
        not_reached: 0,
    })
}

/// Stream each of the files that `failed` once more, one at a time and in the
/// walk's order, so the answer is the same however the workers ran. This
/// catches a file another program held for a moment. The ones that fail again
/// are `lost`. The person's stop names every file not successfully retried,
/// the one it cut with the reason it failed the first time, and tries none
/// of the rest.
fn try_again(
    root: &DataFolder,
    vault_id: &str,
    planned: &PlannedOs,
    mut failed: Vec<(usize, ImportBlockReason)>,
    job: &Job,
) -> Result<Retried> {
    failed.sort_unstable_by_key(|&(index, _)| index);
    let mut imported = 0usize;
    let mut lost = Vec::new();
    for at in 0..failed.len() {
        let (index, first) = failed[at];
        if job.ensure_running().is_err() {
            if is_quitting() {
                return Err(UprivError::JobStopped);
            }
            lost.extend(failed[at..].iter().copied());
            return Ok(Retried {
                imported,
                lost,
                stopped: true,
            });
        }
        match ingest_file(root, vault_id, planned, &planned.files[index], job) {
            Ok(None) => {
                imported += 1;
                job.import_write(fs_seal_staged_wave(root, vault_id))?;
            }
            Ok(Some(reason)) => {
                lost.push((index, reason));
                #[cfg(test)]
                note_left_out(job);
            }
            Err(error) => {
                if !matches!(error, UprivError::JobStopped | UprivError::ImportSourceGone) {
                    return job.import_write(Err(error));
                }
                if is_quitting() {
                    return Err(UprivError::JobStopped);
                }
                if job.is_stopped() || matches!(error, UprivError::JobStopped) {
                    lost.push((index, first));
                    lost.extend(failed[at + 1..].iter().copied());
                    return Ok(Retried {
                        imported,
                        lost,
                        stopped: true,
                    });
                }
                return Err(error);
            }
        }
    }
    Ok(Retried {
        imported,
        lost,
        stopped: false,
    })
}

/// Make every planned folder, each after its parent, sealing each wave that
/// comes due. A chosen folder that lands under its own name is made first,
/// even when it holds nothing.
fn make_folders(root: &DataFolder, vault_id: &str, planned: &PlannedOs, job: &Job) -> Result<()> {
    let mut made = HashSet::new();
    let top = (planned.top.is_some() && !planned.is_file).then_some(String::new());
    for folder in top.iter().chain(&planned.folders) {
        job.ensure_running()?;
        fs_ensure_folder_path_staged(root, vault_id, &planned.target(folder), &mut made)?;
        job.import_write(fs_seal_staged_wave(root, vault_id))?;
    }
    Ok(())
}

/// The planned files, which an import's workers take one at a time, in order.
struct FileQueue<'a> {
    files: &'a [PlannedFile],
    next: AtomicUsize,
    halted: AtomicBool,
}

impl<'a> FileQueue<'a> {
    fn new(files: &'a [PlannedFile]) -> Self {
        Self {
            files,
            next: AtomicUsize::new(0),
            halted: AtomicBool::new(false),
        }
    }

    /// The next file no worker took, with its place in the plan, or `None`
    /// once every file is taken or the queue is halted.
    fn take(&self) -> Option<(usize, &'a PlannedFile)> {
        if self.halted.load(Ordering::Relaxed) {
            return None;
        }
        let index = self.next.fetch_add(1, Ordering::Relaxed);
        self.files.get(index).map(|file| (index, file))
    }

    /// No worker takes another file; the ones in flight finish.
    fn halt(&self) {
        self.halted.store(true, Ordering::Relaxed);
    }
}

/// Halts its queue when dropped. A worker ends because the queue is empty,
/// or because its copy ended (the chosen item gone, a vault error, a stop, a
/// panic), which ends the others' too.
struct HaltOnEnd<'q, 'a>(&'q FileQueue<'a>);

impl Drop for HaltOnEnd<'_, '_> {
    fn drop(&mut self) {
        self.0.halt();
    }
}

/// One worker of [`ingest_planned`]: stream files from `queue` until none is
/// left. `failed` names the ones it could not read, by their place in the
/// plan. `end` is the stop, the vault's error, or the chosen item gone; the
/// files already in `failed` stay with it.
fn stream_files(
    root: &DataFolder,
    vault_id: &str,
    planned: &PlannedOs,
    queue: &FileQueue<'_>,
    job: &Job,
) -> Streamed {
    let _halt = HaltOnEnd(queue);
    let mut imported = 0usize;
    let mut failed = Vec::new();
    let mut end = Ok(());
    while let Some((index, file)) = queue.take() {
        if let Err(error) = job.ensure_running() {
            end = Err(error);
            break;
        }
        match ingest_file(root, vault_id, planned, file, job) {
            Ok(None) => {
                // Staged and durable: the seal of a stop's end names it too.
                imported += 1;
                if let Err(error) = fs_seal_staged_wave(root, vault_id) {
                    end = Err(error);
                    break;
                }
            }
            Ok(Some(reason)) => {
                failed.push((index, reason));
                #[cfg(test)]
                note_left_out(job);
            }
            Err(error) => {
                end = Err(error);
                break;
            }
        }
    }
    Streamed {
        imported,
        failed,
        end,
    }
}

/// Stream one file into the vault, where `planned` lands it; its folder is
/// already made. `Some` says why the file itself could not be opened or
/// read. An error is the vault's, a stop, or the chosen item gone.
fn ingest_file(
    root: &DataFolder,
    vault_id: &str,
    planned: &PlannedOs,
    file: &PlannedFile,
    job: &Job,
) -> Result<Option<ImportBlockReason>> {
    let reason = match open_source(&file.source) {
        Ok(source) => {
            let mut reader = SourceReader {
                inner: job.progress_reader(source),
                failed: None,
            };
            let written = fs_write_staged(
                root,
                vault_id,
                &format!("/{}", planned.target(&file.logical)),
                &mut reader,
                file.size,
            );
            match reader.failed {
                Some(_) if job.is_stopped() => return Err(UprivError::JobStopped),
                Some(reason) => reason,
                None => return job.import_write(written).map(|_| None),
            }
        }
        Err(reason) => reason,
    };
    if source_gone(&planned.source, reason) {
        return Err(UprivError::ImportSourceGone);
    }
    Ok(Some(reason))
}

/// Whether a file that failed for `reason` failed because the chosen item
/// itself stopped answering: its drive was removed, or its network share or
/// storage-access tree went away. Only a file gone or unreadable asks, with
/// one look at `chosen` that opens nothing.
pub(crate) fn source_gone(chosen: &Path, reason: ImportBlockReason) -> bool {
    matches!(
        reason,
        ImportBlockReason::Missing | ImportBlockReason::Unreadable
    ) && listed(chosen).is_err()
}

/// The end window's lines for the files a copy left out, `failed` by their
/// place in the plan, in that order. The highest folder none of whose files
/// got in is one line, with how many files it held and the reason most of
/// them failed with; every other file left out is a line of its own. Every
/// file is counted, and the lines are sorted by path and cut to
/// [`IMPORT_BLOCKED_LIST_MAX`].
fn unreadable_lines(
    planned: &PlannedOs,
    failed: &[(usize, ImportBlockReason)],
) -> ImportUnreadable {
    if failed.is_empty() {
        return ImportUnreadable::default();
    }
    // How many planned files each folder holds, and how many of them failed.
    let mut held: HashMap<&str, usize> = HashMap::new();
    for file in &planned.files {
        for folder in folders_above(planned, &file.raw) {
            *held.entry(folder).or_default() += 1;
        }
    }
    let mut lost: HashMap<&str, usize> = HashMap::new();
    for &(index, _) in failed {
        for folder in folders_above(planned, &planned.files[index].raw) {
            *lost.entry(folder).or_default() += 1;
        }
    }
    let mut empty_folders: HashMap<&str, Vec<ImportBlockReason>> = HashMap::new();
    let mut items = Vec::new();
    for &(index, reason) in failed {
        let raw = planned.files[index].raw.as_str();
        match folders_above(planned, raw).find(|folder| lost.get(folder) == held.get(folder)) {
            Some(folder) => empty_folders.entry(folder).or_default().push(reason),
            None => items.push(ImportBlockedItem {
                path: planned.shown(raw),
                reason,
                files: None,
            }),
        }
    }
    items.extend(
        empty_folders
            .into_iter()
            .map(|(folder, reasons)| ImportBlockedItem {
                path: planned.shown(folder),
                reason: most_common(&reasons),
                files: Some(reasons.len()),
            }),
    );
    items.sort_by(|a, b| a.path.cmp(&b.path));
    items.truncate(IMPORT_BLOCKED_LIST_MAX);
    ImportUnreadable {
        count: failed.len(),
        items,
    }
}

/// The folders above `raw`, a path of the plan as its names read, from the
/// top down: a chosen folder itself is `""`, and a chosen file has none.
fn folders_above<'a>(planned: &PlannedOs, raw: &'a str) -> impl Iterator<Item = &'a str> {
    let chosen = (!planned.is_file).then_some("");
    chosen
        .into_iter()
        .chain(raw.match_indices('/').map(|(at, _)| &raw[..at]))
}

/// The reason most of `reasons` share; the earliest of them on a tie.
fn most_common(reasons: &[ImportBlockReason]) -> ImportBlockReason {
    let mut counts: Vec<(ImportBlockReason, usize)> = Vec::new();
    for &reason in reasons {
        match counts.iter_mut().find(|(seen, _)| *seen == reason) {
            Some((_, count)) => *count += 1,
            None => counts.push((reason, 1)),
        }
    }
    counts
        .into_iter()
        .reduce(|best, next| if next.1 > best.1 { next } else { best })
        .map_or(ImportBlockReason::Unreadable, |(reason, _)| reason)
}

/// Create a vault and stream `source` into it, as the job `job_id`.
///
/// A file becomes that one document. A folder's children land in the vault's
/// top folder, including subfolders. The folder's own name is not added as a
/// prefix.
/// Before the vault is made ([`ready_to_copy`]), the walk's items refuse the
/// import, or are left out and counted when `blocked_items` says so (the
/// chosen item itself always refuses it, since nothing would be left), and
/// the data folder's drive must hold the rest. A file that cannot be read
/// during the copy is left out and named. The person's stop names the files
/// the copy had already failed to read and does not try them again.
#[allow(clippy::too_many_arguments)]
pub fn import_logical_os_path(
    root: &DataFolder,
    config: VaultConfig,
    new_password: &[u8],
    cost: KdfCost,
    source: &Path,
    welcome: Option<VaultWelcome<'_>>,
    blocked_items: BlockedItems,
    job_id: &str,
) -> Result<ImportedVault> {
    if new_password.is_empty() {
        return Err(UprivError::WrongPassword);
    }
    if let Some(welcome) = welcome {
        welcome.files()?;
    }
    let vault_id = config.vault.id.clone();
    Job::run(job_id, JobKind::VaultImport, Some(&vault_id), |job| {
        let mut planned = plan_os_path(source, ChosenName::Dropped)?;
        if planned.is_file() && crate::store::is_plain_internal(planned.landing_name()) {
            return Err(UprivError::VaultStoreInvalid {
                path: PathBuf::from(planned.landing_name()),
                detail: "reserved internal path".into(),
            });
        }
        // A refused import makes no vault.
        ready_to_copy(root, &mut planned, blocked_items)?;
        let left_out = blocked_count(&planned);
        let renamed = planned.renamed();
        let mut unreadable = ImportUnreadable::default();
        let mut not_reached = 0;
        let filled = fill_new_vault(root, config, new_password, cost, job, |id| {
            let ingested = ingest_planned(root, id, &planned, import_slots(), job)?;
            // The stop answers through the unfinished fill, which keeps or
            // removes the vault. The files already left out, and the count
            // of those the stop kept out, ride on the answer.
            unreadable = ingested.unreadable;
            not_reached = ingested.not_reached;
            if ingested.stopped {
                return Err(UprivError::JobStopped);
            }
            if let Some(welcome) = welcome {
                seal_welcome_if_absent(root, id, welcome)?;
            }
            Ok(())
        })?;
        log_import_counts(left_out, renamed, &unreadable);
        Ok(ImportedVault {
            left_out,
            renamed,
            unreadable,
            not_reached,
            ..filled
        })
    })
}

/// Counts only, never a path or a name: the walk's items the person left
/// out, the names the vault made portable, and the files a copy left out.
fn log_import_counts(left_out: usize, renamed: usize, unreadable: &ImportUnreadable) {
    if left_out > 0 {
        log_event(
            LogLevel::Info,
            "import_left_out",
            &[("count", left_out.to_string().as_str())],
        );
    }
    log_renamed(renamed);
    if unreadable.count > 0 {
        log_event(
            LogLevel::Info,
            "import_unreadable",
            &[("count", unreadable.count.to_string().as_str())],
        );
    }
}

/// How many names an import made portable, when any: the count only, never a
/// name.
pub(super) fn log_renamed(renamed: usize) {
    if renamed > 0 {
        log_event(
            LogLevel::Info,
            "import_renamed",
            &[("count", renamed.to_string().as_str())],
        );
    }
}

/// Unlock a vault that was just created so files can be streamed in: its
/// first open from the disk, before any file.
///
/// Does not attach a desktop mount. The creating row stays up until
/// [`crate::close_vault`] or [`abort_import_vault`].
pub fn open_import_session(root: &DataFolder, vault_id: &str, password: &[u8]) -> Result<()> {
    open_vault_for_ingest(root, vault_id, password)
        .map(|_| ())
        .map_err(|error| super::create::new_vault_open_failure(root, vault_id, error))
}

/// Stream one document into the open vault (a phone's import session, or its
/// file manager, which read it by its content URI), staged for the next index
/// seal like every file import, as the job `job_id`. It lands under `name`
/// made portable in the folder `parent_ui`, or under the first free name
/// there, and the answer is the path it took. A stop leaves no file: the
/// document enters the index only once its blob is written, and a stop
/// deletes that blob. A crash leaves it for the next open to move to
/// `unclaimed/`.
///
/// Its folder must already be in the vault: the file manager creates it
/// first, and an import session adds every folder before the files. A folder
/// deleted meanwhile refuses the document (`VaultPathNotFound`) and stays gone.
/// A read of the document that fails is `ImportSourceUnreadable`, with why,
/// so it is told from a failure of the vault.
pub fn ingest_import_reader(
    root: &DataFolder,
    vault_id: &str,
    parent_ui: &str,
    name: &str,
    reader: &mut (impl Read + ?Sized),
    size_hint: u64,
    job_id: &str,
) -> Result<String> {
    Job::run(job_id, JobKind::FileImport, Some(vault_id), |job| {
        fs_import_reader(
            root,
            vault_id,
            parent_ui,
            name,
            size_hint,
            job.progress_reader(reader),
        )
        .map(|(path, _)| path)
        .or_else(|error| match error {
            UprivError::ImportSourceUnreadable { .. } => Err(error),
            _ => job.import_write(Err(error)),
        })
    })
}

/// Drop the import of a new vault that has not finished, without flushing a
/// backup, then delete the vault: a phone's picked folder, when no file got
/// in. Only a vault an import is filling goes: one whose `config.toml` holds
/// `[importing]`, or whose create is recorded as unfinished. Any other vault,
/// open or closed, is refused (`VaultNotImporting`) and left as it is. A
/// vault already gone leaves only its record to drop.
pub fn abort_import_vault(root: &DataFolder, vault_id: &str) -> Result<()> {
    let vault_dir = root.vault_dir(vault_id)?;
    if vault_dir.host_is_dir()
        && !crate::config::load_vault_config(&vault_dir)
            .is_ok_and(|config| config.importing.is_some())
        && !super::unfinished::vault_creating_unfinished(root, vault_id, &vault_dir)
    {
        return Err(UprivError::VaultNotImporting);
    }
    delete_failed_import(root, vault_id)
}

/// Close an import session: every file is in (`Whole`), the person stopped
/// it and the files that got in stay (`Stopped`), or it failed after files
/// got in, which stay with the vault's `[importing]` mark (`Failed`). See
/// [`close_filled_vault`].
pub fn finish_import_session(
    root: &DataFolder,
    vault_id: &str,
    end: ImportEnd,
) -> Result<CloseVaultOutcome> {
    close_filled_vault(root, vault_id, end)
}

#[cfg(test)]
mod tests {
    use crate::host_fs::HostFsQuery;
    use std::fs;
    #[cfg(unix)]
    use std::io::Write;

    use super::*;
    use crate::store::is_reserved_logical;
    use crate::test_support::FAST_KDF;

    fn config() -> VaultConfig {
        toml::from_str(
            r#"
[vault]
id = "notes"
display_name = "Notes"
order = 1
[storage]
mode = "encrypted"
"#,
        )
        .expect("config")
    }

    #[test]
    fn a_file_is_one_document_and_a_folder_keeps_its_children() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let dir = _tmp.path().join("Photos");
        fs::create_dir_all(dir.join("trip")).unwrap();
        fs::write(dir.join("trip/a.txt"), b"alpha").unwrap();
        fs::create_dir(dir.join("empty")).unwrap();
        let single = _tmp.path().join("note.txt");
        fs::write(&single, b"one-file").unwrap();

        import_logical_os_path(
            &root,
            config(),
            b"pass-word-ok",
            FAST_KDF,
            &single,
            None,
            BlockedItems::Refuse,
            &crate::test_support::test_job_id(),
        )
        .unwrap();
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs::fs_read_file(&root, "notes", "/note.txt").unwrap(),
            b"one-file"
        );
        crate::close_vault(&root, "notes").unwrap();
        crate::delete_vault(
            &root,
            "notes",
            Default::default(),
            false,
            &crate::test_support::test_job_id(),
        )
        .unwrap();

        let welcome = crate::vault::VaultWelcome {
            readme: "# Welcome\n",
            workspace: "{\"format_version\":1}\n",
        };
        import_logical_os_path(
            &root,
            config(),
            b"pass-word-ok",
            FAST_KDF,
            &dir,
            Some(welcome),
            BlockedItems::Refuse,
            &crate::test_support::test_job_id(),
        )
        .unwrap();
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs::fs_read_file(&root, "notes", "/trip/a.txt").unwrap(),
            b"alpha"
        );
        assert_eq!(
            crate::vault::fs::fs_read_file(&root, "notes", "/README.md").unwrap(),
            b"# Welcome\n"
        );
        let listed = crate::vault::fs::fs_full_tree(&root, "notes").unwrap();
        let json = serde_json::to_string(&listed).unwrap();
        assert!(json.contains("empty"), "{json}");
        assert!(!json.contains("Photos"), "{json}");
        crate::close_vault(&root, "notes").unwrap();
    }

    fn import_with(
        root: &DataFolder,
        source: &Path,
        blocked_items: BlockedItems,
    ) -> Result<ImportedVault> {
        import_logical_os_path(
            root,
            config(),
            b"pass-word-ok",
            FAST_KDF,
            source,
            None,
            blocked_items,
            &crate::test_support::test_job_id(),
        )
    }

    fn import(root: &DataFolder, source: &Path) -> Result<ImportedVault> {
        import_with(root, source, BlockedItems::Refuse)
    }

    /// The blocked items an import answered with, as `(path, reason)`.
    fn blocked(err: UprivError) -> (usize, Vec<(String, ImportBlockReason)>) {
        let UprivError::ImportBlocked { count, items, .. } = err else {
            panic!("expected ImportBlocked, got {err:?}");
        };
        let items = items
            .into_iter()
            .map(|item| (item.path, item.reason))
            .collect();
        (count, items)
    }

    #[test]
    fn a_missing_file_blocks_the_import_and_leaves_no_vault() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let err = import(&root, &_tmp.path().join("gone.txt")).unwrap_err();
        assert_eq!(
            blocked(err),
            (1, vec![("gone.txt".into(), ImportBlockReason::Missing)])
        );
        assert!(!root.vault_dir("notes").unwrap().host_exists());
    }

    #[test]
    fn a_chosen_item_that_blocks_refuses_even_an_import_without_it() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let err =
            import_with(&root, &_tmp.path().join("gone"), BlockedItems::LeaveOut).unwrap_err();
        assert!(matches!(err, UprivError::ImportBlocked { whole: true, .. }));
        assert!(!root.vault_dir("notes").unwrap().host_exists());
    }

    #[cfg(unix)]
    #[test]
    fn an_import_without_the_walk_s_items_counts_them_and_names_what_it_could_not_read() {
        use std::os::unix::fs::PermissionsExt;
        if crate::test_support::running_as_root() {
            return;
        }
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let dir = _tmp.path().join("Work");
        fs::create_dir_all(dir.join("db")).unwrap();
        fs::create_dir_all(dir.join("notes")).unwrap();
        fs::write(dir.join("notes/a.txt"), b"alpha").unwrap();
        fs::write(dir.join("notes/locked.txt"), b"secret").unwrap();
        fs::write(dir.join("db/data"), b"rows").unwrap();
        let _socket = std::os::unix::net::UnixListener::bind(dir.join("notes/agent.sock")).unwrap();
        let mode = |path: &Path, bits: u32| {
            fs::set_permissions(path, fs::Permissions::from_mode(bits)).unwrap();
        };
        mode(&dir.join("notes/locked.txt"), 0o000);
        mode(&dir.join("db"), 0o000);

        let imported = import_with(&root, &dir, BlockedItems::LeaveOut);
        mode(&dir.join("db"), 0o755);
        let imported = imported.unwrap();
        // The walk found the folder it could not read and the socket; the
        // copy could not read the locked file.
        assert_eq!(imported.left_out, 2);
        assert_eq!(
            imported.unreadable.items,
            [ImportBlockedItem {
                path: "Work/notes/locked.txt".into(),
                reason: ImportBlockReason::Permission,
                files: None,
            }]
        );
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs::fs_read_file(&root, "notes", "/notes/a.txt").unwrap(),
            b"alpha"
        );
        let json = serde_json::to_string(&crate::vault::fs::fs_full_tree(&root, "notes").unwrap())
            .unwrap();
        // A folder that could not be read is not made as an empty one.
        assert!(!json.contains("\"db\""), "{json}");
        assert!(!json.contains("locked.txt"), "{json}");
        assert!(!json.contains("agent.sock"), "{json}");
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn every_item_is_counted_and_the_first_ones_are_named_in_path_order() {
        let mut list = Blocked::default();
        for index in (0..IMPORT_BLOCKED_LIST_MAX + 3).rev() {
            list.add(format!("Docs/{index:04}"), ImportBlockReason::Permission);
        }
        let (count, items) = blocked(list.into_error());
        assert_eq!(count, IMPORT_BLOCKED_LIST_MAX + 3);
        assert_eq!(items.len(), IMPORT_BLOCKED_LIST_MAX);
        assert!(items.windows(2).all(|pair| pair[0].0 < pair[1].0));
    }

    #[cfg(unix)]
    #[test]
    fn every_item_the_walk_finds_is_named_and_no_vault_is_made() {
        use std::os::unix::fs::PermissionsExt;
        if crate::test_support::running_as_root() {
            return;
        }
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let dir = _tmp.path().join("Work");
        fs::create_dir_all(dir.join("db")).unwrap();
        fs::create_dir_all(dir.join("notes")).unwrap();
        fs::write(dir.join("notes/a.txt"), b"alpha").unwrap();
        fs::write(dir.join("notes/locked.txt"), b"secret").unwrap();
        fs::write(dir.join("db/data"), b"rows").unwrap();
        let _socket = std::os::unix::net::UnixListener::bind(dir.join("notes/agent.sock")).unwrap();
        let mode = |path: &Path, bits: u32| {
            fs::set_permissions(path, fs::Permissions::from_mode(bits)).unwrap();
        };
        mode(&dir.join("notes/locked.txt"), 0o000);
        mode(&dir.join("db"), 0o000);

        let err = import(&root, &dir).unwrap_err();
        mode(&dir.join("db"), 0o755);
        // The walk opens no file, so the locked one is not among them: the
        // copy would leave it out and name it.
        assert_eq!(
            blocked(err),
            (
                2,
                vec![
                    ("Work/db".into(), ImportBlockReason::Permission),
                    ("Work/notes/agent.sock".into(), ImportBlockReason::Special),
                ]
            )
        );
        assert!(!root.vault_dir("notes").unwrap().host_exists());
    }

    /// A line naming one file.
    fn line(path: &str, reason: ImportBlockReason) -> ImportBlockedItem {
        ImportBlockedItem {
            path: path.into(),
            reason,
            files: None,
        }
    }

    /// A line naming a folder none of whose `files` files got in.
    fn folder_line(path: &str, reason: ImportBlockReason, files: usize) -> ImportBlockedItem {
        ImportBlockedItem {
            path: path.into(),
            reason,
            files: Some(files),
        }
    }

    /// The files the open vault's index names, sorted.
    fn files_in(root: &DataFolder) -> Vec<String> {
        let vault_dir = root.vault_dir("notes").unwrap();
        let mut files = crate::session::with_open_session(&vault_dir, |session| {
            Ok(session
                .index
                .nodes()
                .iter()
                .filter(|node| node.as_file().is_some() && !is_reserved_logical(&node.path))
                .map(|node| node.path.clone())
                .collect::<Vec<_>>())
        })
        .unwrap();
        files.sort();
        files
    }

    #[test]
    fn a_file_gone_since_the_walk_is_left_out_named_and_the_copy_goes_on() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let dir = _tmp.path().join("Album");
        fs::create_dir_all(&dir).unwrap();
        for name in ["a.txt", "b.txt", "c.txt", "d.txt"] {
            fs::write(dir.join(name), name.as_bytes()).unwrap();
        }
        let planned = plan_os_path(&dir, ChosenName::Dropped).unwrap();
        // The walk opens no file, so these fail once the copy has begun.
        for name in ["b.txt", "d.txt"] {
            fs::remove_file(dir.join(name)).unwrap();
        }
        ingest_session(&root);

        let unreadable = ingest_planned(&root, "notes", &planned, 1, &Job::untracked())
            .unwrap()
            .unreadable;
        assert_eq!(unreadable.count, 2);
        assert_eq!(
            unreadable.items,
            [
                line("Album/b.txt", ImportBlockReason::Missing),
                line("Album/d.txt", ImportBlockReason::Missing),
            ]
        );
        assert_eq!(files_in(&root), ["a.txt", "c.txt"]);
        abort_import_vault(&root, "notes").unwrap();
    }

    /// Clears the stop-after-left-out seam when the test ends, including a panic.
    struct ResetLeftOutStop;

    impl Drop for ResetLeftOutStop {
        fn drop(&mut self) {
            super::clear_stop_after_left_outs();
        }
    }

    #[test]
    fn a_stop_names_a_file_already_left_out_and_counts_the_ones_not_started() {
        let _reset = ResetLeftOutStop;
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let dir = _tmp.path().join("Album");
        fs::create_dir_all(&dir).unwrap();
        for name in ["a.txt", "b.txt", "c.txt", "d.txt"] {
            fs::write(dir.join(name), name.as_bytes()).unwrap();
        }
        let planned = plan_os_path(&dir, ChosenName::Dropped).unwrap();
        // The walk opens no file, so this fails once the copy has begun.
        fs::remove_file(dir.join("a.txt")).unwrap();
        ingest_session(&root);
        super::stop_after_left_outs(1);

        let ingested = ingest_planned(&root, "notes", &planned, 1, &Job::untracked()).unwrap();
        let at = planned
            .files
            .iter()
            .position(|file| file.logical == "a.txt")
            .unwrap();
        let mut before: Vec<String> = planned.files[..at]
            .iter()
            .map(|file| file.logical.clone())
            .collect();
        before.sort();
        assert!(ingested.stopped);
        assert_eq!(ingested.unreadable.count, 1);
        assert_eq!(
            ingested.unreadable.items,
            [line("Album/a.txt", ImportBlockReason::Missing)]
        );
        assert_eq!(
            ingested.not_reached,
            planned.files.len() - at - 1,
            "every file after the one left out"
        );
        assert_eq!(files_in(&root), before);
        abort_import_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_stop_during_the_second_try_names_every_file_not_retried() {
        let _reset = ResetLeftOutStop;
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let dir = _tmp.path().join("Album");
        fs::create_dir_all(&dir).unwrap();
        for name in ["a.txt", "b.txt", "c.txt", "d.txt"] {
            fs::write(dir.join(name), name.as_bytes()).unwrap();
        }
        let planned = plan_os_path(&dir, ChosenName::Dropped).unwrap();
        for name in ["a.txt", "c.txt"] {
            fs::remove_file(dir.join(name)).unwrap();
        }
        ingest_session(&root);
        // Two failures on the first pass, then the first of the second.
        super::stop_after_left_outs(3);

        let ingested = ingest_planned(&root, "notes", &planned, 1, &Job::untracked()).unwrap();
        assert!(ingested.stopped);
        assert_eq!(ingested.unreadable.count, 2);
        assert_eq!(
            ingested.unreadable.items,
            [
                line("Album/a.txt", ImportBlockReason::Missing),
                line("Album/c.txt", ImportBlockReason::Missing),
            ]
        );
        assert_eq!(files_in(&root), ["b.txt", "d.txt"]);
        abort_import_vault(&root, "notes").unwrap();
    }

    /// `Album` under `parent`: `count` files spread over nested folders, each
    /// holding its own path, and an empty folder. Answers the folder and each
    /// file's path in it, by number.
    fn album(parent: &Path, count: usize) -> (PathBuf, Vec<String>) {
        let dir = parent.join("Album");
        fs::create_dir_all(dir.join("empty")).unwrap();
        let files: Vec<String> = (0..count)
            .map(|index| format!("part{}/side{}/f{index:03}.txt", index % 3, index % 2))
            .collect();
        for logical in &files {
            let path = dir.join(logical);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, logical.as_bytes()).unwrap();
        }
        (dir, files)
    }

    /// The files of `album` at `locked`, made unreadable. The walk opens no
    /// file, so they fail once the copy has begun.
    #[cfg(unix)]
    fn lock(dir: &Path, files: &[String], locked: &[usize]) {
        use std::os::unix::fs::PermissionsExt;
        for &index in locked {
            fs::set_permissions(dir.join(&files[index]), fs::Permissions::from_mode(0o000))
                .unwrap();
        }
    }

    /// A new vault open for an import, as [`fill_new_vault`] opens it.
    /// The vault `notes` made for an import, as a phone's picked folder makes
    /// it (marked `[importing]`), with its import session open.
    fn ingest_session(root: &DataFolder) {
        crate::create_vault_as_job(
            root,
            config(),
            b"pass-word-ok",
            FAST_KDF,
            None,
            true,
            &crate::test_support::test_job_id(),
        )
        .unwrap();
        open_import_session(root, "notes", b"pass-word-ok").unwrap();
    }

    /// Stream `source` into the open vault with `workers` at once, as a new
    /// vault's import does.
    fn ingest_with_workers(
        root: &DataFolder,
        source: &Path,
        workers: usize,
    ) -> Result<ImportUnreadable> {
        let planned = plan_os_path(source, ChosenName::Dropped).unwrap();
        Ok(ingest_planned(root, "notes", &planned, workers, &Job::untracked())?.unreadable)
    }

    #[test]
    fn workers_get_every_folder_first_and_seal_the_import_in_waves() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let wave = crate::vault::fs::STAGED_IMPORT_WAVE as usize;
        let (dir, files) = album(_tmp.path(), 3 * wave + 5);
        ingest_session(&root);
        let vault_dir = root.vault_dir("notes").unwrap();
        let first = crate::session::with_open_session(&vault_dir, |session| {
            // Nothing holds the first wave back.
            session.next_paced_seal = None;
            Ok(session.index.saves)
        })
        .unwrap();
        let unreadable = ingest_with_workers(&root, &dir, 4).unwrap();
        assert_eq!(unreadable, ImportUnreadable::default());
        let (last, unsealed) = crate::session::with_open_session(&vault_dir, |session| {
            Ok((session.index.saves, session.unsealed_imports))
        })
        .unwrap();
        assert!(last >= first + 2, "a wave sealed before the tail's seal");
        assert_eq!(unsealed, 0, "the tail is sealed");

        finish_import_session(&root, "notes", ImportEnd::Whole).unwrap();
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        for logical in &files {
            assert_eq!(
                crate::vault::fs::fs_read_file(&root, "notes", &format!("/{logical}")).unwrap(),
                logical.as_bytes()
            );
        }
        let json = serde_json::to_string(&crate::vault::fs::fs_full_tree(&root, "notes").unwrap())
            .unwrap();
        assert!(json.contains("\"empty\""), "{json}");
        crate::close_vault(&root, "notes").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn workers_leave_out_and_name_every_file_that_cannot_be_read() {
        if crate::test_support::running_as_root() {
            return;
        }
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let (dir, files) = album(_tmp.path(), 60);
        // No folder loses all its files, so each is a line of its own.
        let locked = [2, 17, 18, 31, 59];
        lock(&dir, &files, &locked);
        ingest_session(&root);
        let unreadable = ingest_with_workers(&root, &dir, 4).unwrap();
        let mut named: Vec<ImportBlockedItem> = locked
            .iter()
            .map(|&index| {
                line(
                    &format!("Album/{}", files[index]),
                    ImportBlockReason::Permission,
                )
            })
            .collect();
        named.sort_by(|a, b| a.path.cmp(&b.path));
        assert_eq!(
            unreadable,
            ImportUnreadable {
                count: locked.len(),
                items: named,
            }
        );

        finish_import_session(&root, "notes", ImportEnd::Whole).unwrap();
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        for (index, logical) in files.iter().enumerate() {
            let read = crate::vault::fs::fs_read_file(&root, "notes", &format!("/{logical}"));
            if locked.contains(&index) {
                assert!(read.is_err(), "{logical} was left out");
            } else {
                assert_eq!(read.unwrap(), logical.as_bytes());
            }
        }
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_folder_none_of_whose_files_got_in_is_one_line() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let (dir, files) = album(_tmp.path(), 60);
        let planned = plan_os_path(&dir, ChosenName::Dropped).unwrap();
        // Every file of `part0/side0` goes, and one of `part1/side1`.
        let gone: Vec<usize> = (0..files.len())
            .filter(|index| index % 6 == 0 || *index == 1)
            .collect();
        for &index in &gone {
            fs::remove_file(dir.join(&files[index])).unwrap();
        }
        ingest_session(&root);

        let unreadable = ingest_planned(&root, "notes", &planned, 4, &Job::untracked())
            .unwrap()
            .unreadable;
        assert_eq!(unreadable.count, gone.len());
        assert_eq!(
            unreadable.items,
            [
                folder_line("Album/part0/side0", ImportBlockReason::Missing, 10),
                line("Album/part1/side1/f001.txt", ImportBlockReason::Missing),
            ]
        );
        abort_import_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_file_that_failed_goes_in_when_it_reads_the_second_time() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let (dir, _) = album(_tmp.path(), 6);
        let planned = plan_os_path(&dir, ChosenName::Dropped).unwrap();
        let (held, lost) = (&planned.files[1], &planned.files[3]);
        let body = fs::read(&held.source).unwrap();
        fs::remove_file(&held.source).unwrap();
        fs::remove_file(&lost.source).unwrap();
        ingest_session(&root);
        let job = Job::untracked();
        make_folders(&root, "notes", &planned, &job).unwrap();
        let queue = FileQueue::new(&planned.files);
        let streamed = stream_files(&root, "notes", &planned, &queue, &job);
        assert!(streamed.end.is_ok());
        assert_eq!(
            streamed.failed,
            [
                (1, ImportBlockReason::Missing),
                (3, ImportBlockReason::Missing)
            ]
        );

        // Another program let go of one before the second try.
        fs::write(&held.source, &body).unwrap();
        let again = try_again(&root, "notes", &planned, streamed.failed, &job).unwrap();
        assert!(!again.stopped);
        assert_eq!(again.lost, [(3, ImportBlockReason::Missing)]);
        assert!(files_in(&root).contains(&held.logical));
        assert!(!files_in(&root).contains(&lost.logical));
        abort_import_vault(&root, "notes").unwrap();
    }

    #[test]
    fn the_chosen_folder_gone_mid_copy_ends_the_copy_and_halts_the_queue() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let (dir, _) = album(_tmp.path(), 6);
        let planned = plan_os_path(&dir, ChosenName::Dropped).unwrap();
        // The chosen folder goes after the walk, as a removed drive's does.
        fs::remove_dir_all(&dir).unwrap();
        ingest_session(&root);
        let job = Job::untracked();
        make_folders(&root, "notes", &planned, &job).unwrap();

        let queue = FileQueue::new(&planned.files);
        let ended = stream_files(&root, "notes", &planned, &queue, &job);
        assert!(
            matches!(ended.end, Err(UprivError::ImportSourceGone)),
            "{ended:?}"
        );
        assert!(queue.take().is_none(), "the queue is halted for the others");
        abort_import_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_halted_queue_hands_out_no_file() {
        let files: Vec<PlannedFile> = ["a", "b", "c"]
            .into_iter()
            .map(|name| PlannedFile {
                logical: name.into(),
                raw: name.into(),
                source: PathBuf::from(format!("/{name}")),
                size: 0,
                renamed: false,
            })
            .collect();
        let queue = FileQueue::new(&files);
        let taken = |queue: &FileQueue<'_>| queue.take().map(|(index, _)| index);
        assert_eq!(taken(&queue), Some(0));
        {
            // A worker that ends, for any reason, halts the queue.
            let _worker = HaltOnEnd(&queue);
            assert_eq!(taken(&queue), Some(1));
        }
        assert_eq!(taken(&queue), None);
    }

    /// A plan of the chosen folder `Album` holding `files`, as the walk makes
    /// one, with no disk behind it.
    fn plan_of(files: &[&str]) -> PlannedOs {
        PlannedOs {
            source: PathBuf::from("/nowhere/Album"),
            name: "Album".into(),
            landing: "Album".into(),
            is_file: false,
            top: None,
            folders: Vec::new(),
            files: files
                .iter()
                .map(|logical| PlannedFile {
                    logical: (*logical).into(),
                    raw: (*logical).into(),
                    source: PathBuf::from(format!("/nowhere/Album/{logical}")),
                    size: 1,
                    renamed: false,
                })
                .collect(),
            renamed_folders: 0,
            blocked: Blocked::default(),
        }
    }

    #[test]
    fn the_highest_folder_with_nothing_in_is_the_line() {
        use ImportBlockReason::{Missing, Permission};
        let planned = plan_of(&["p/x/1", "p/x/2", "p/y/1", "q/1", "q/2", "r"]);
        // Everything under `p` failed, and one file of `q`.
        let failed = [(0, Permission), (1, Permission), (2, Missing), (3, Missing)];
        let lines = unreadable_lines(&planned, &failed);
        assert_eq!(lines.count, 4);
        assert_eq!(
            lines.items,
            [
                folder_line("Album/p", Permission, 3),
                line("Album/q/1", Missing)
            ]
        );

        // Nothing of the chosen folder got in: it is the one line.
        let all: Vec<_> = (0..6).map(|index| (index, Missing)).collect();
        assert_eq!(
            unreadable_lines(&planned, &all).items,
            [folder_line("Album", Missing, 6)]
        );
    }

    #[test]
    fn a_folder_line_takes_the_reason_most_of_its_files_failed_with() {
        use ImportBlockReason::{Missing, Permission};
        let planned = plan_of(&["d/1", "d/2", "d/3", "e"]);
        let failed = [(0, Missing), (1, Permission), (2, Permission)];
        assert_eq!(
            unreadable_lines(&planned, &failed).items,
            [folder_line("Album/d", Permission, 3)]
        );
    }

    #[test]
    fn the_line_limit_is_the_one_the_apps_use() {
        let contract: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../apps/shared/src/domain/vault-create/import-list.json"
        ))
        .expect("import-list.json");
        assert_eq!(
            contract["lineLimit"].as_u64(),
            Some(IMPORT_BLOCKED_LIST_MAX as u64)
        );
    }

    #[test]
    fn every_file_is_counted_and_the_first_lines_are_kept() {
        let many = IMPORT_BLOCKED_LIST_MAX + 5;
        // Each folder keeps one file, so every file that failed is a line.
        let names: Vec<String> = (0..many)
            .flat_map(|index| [format!("d{index:04}/lost"), format!("d{index:04}/kept")])
            .collect();
        let planned = plan_of(&names.iter().map(String::as_str).collect::<Vec<_>>());
        let failed: Vec<_> = (0..many)
            .map(|index| (2 * index, ImportBlockReason::Missing))
            .collect();
        let lines = unreadable_lines(&planned, &failed);
        assert_eq!(lines.count, many);
        assert_eq!(lines.items.len(), IMPORT_BLOCKED_LIST_MAX);
        assert_eq!(lines.items[0].path, "Album/d0000/lost");
        assert!(lines
            .items
            .windows(2)
            .all(|pair| pair[0].path < pair[1].path));
    }

    #[test]
    fn a_chosen_file_is_named_by_its_own_name() {
        let mut planned = plan_of(&["photo.jpg"]);
        planned.is_file = true;
        planned.name = "photo.jpg".into();
        let lines = unreadable_lines(&planned, &[(0, ImportBlockReason::Permission)]);
        assert_eq!(
            lines.items,
            [line("photo.jpg", ImportBlockReason::Permission)]
        );
    }

    #[test]
    fn the_walk_lists_each_file_with_its_size() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("Album");
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("a.txt"), b"12345").unwrap();
        fs::write(dir.join("sub/b.txt"), b"").unwrap();
        let planned = plan_os_path(&dir, ChosenName::Dropped).unwrap();
        let mut sizes: Vec<(&str, u64)> = planned
            .files
            .iter()
            .map(|file| (file.logical.as_str(), file.size))
            .collect();
        sizes.sort();
        assert_eq!(sizes, [("a.txt", 5), ("sub/b.txt", 0)]);
    }

    #[test]
    fn a_file_the_drive_cannot_hold_joins_the_walk_s_items() {
        let largest = crate::store::largest_storable(u32::MAX.into());
        let mut planned = plan_of(&["small", "big"]);
        planned.files[1].size = 5 << 30;
        leave_out_too_large(&mut planned, largest);
        assert_eq!(planned.files.len(), 1);
        assert_eq!(
            blocked(std::mem::take(&mut planned.blocked).into_error()),
            (1, vec![("Album/big".into(), ImportBlockReason::TooLarge)])
        );

        // A chosen file is the whole item.
        let mut chosen = plan_of(&["movie.mkv"]);
        chosen.is_file = true;
        chosen.name = "movie.mkv".into();
        chosen.files[0].size = 5 << 30;
        leave_out_too_large(&mut chosen, largest);
        assert!(chosen.blocked.whole);
    }

    #[test]
    fn a_total_the_drive_cannot_hold_refuses_the_import() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let refused = import_room(&root, u64::MAX / 2, 1, 1);
        assert!(
            matches!(refused, Err(UprivError::ImportSpaceShort { .. })),
            "{refused:?}"
        );
        assert_eq!(import_room(&root, 1, 1, 1).unwrap(), None);
        // What the files take in a vault, against what the drive has free.
        let needed = stored_bytes(1000, 2);
        let short = with_free_bytes(needed - 1, || import_room(&root, 1000, 2, 600));
        assert!(
            matches!(short, Err(UprivError::ImportSpaceShort { needed: asked, available })
                if asked == needed && available == needed - 1),
            "{short:?}"
        );
        let room = with_free_bytes(needed, || import_room(&root, 1000, 2, 600));
        assert_eq!(room.unwrap(), None);
    }

    #[test]
    fn an_archive_with_a_file_the_drive_cannot_hold_is_refused_whole() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let limit = 1 << 20;
        let largest = crate::store::largest_storable(limit);
        let files = [
            ("Videos/b.mkv", largest + 1),
            ("notes.txt", 5),
            ("Videos/a.mkv", largest + 7),
            ("fits.bin", largest),
        ];
        let err = with_file_limit(limit, || ensure_archive_fits(&root, files)).unwrap_err();
        assert!(
            matches!(err, UprivError::ImportBlocked { whole: true, .. }),
            "{err:?}"
        );
        assert_eq!(
            blocked(err),
            (
                2,
                vec![
                    ("Videos/a.mkv".into(), ImportBlockReason::TooLarge),
                    ("Videos/b.mkv".into(), ImportBlockReason::TooLarge),
                ]
            )
        );
        // Every file fits as one file: then all of them must fit together.
        let kept = [("fits.bin", largest), ("notes.txt", 5)];
        with_file_limit(limit, || ensure_archive_fits(&root, kept)).unwrap();
        let needed = stored_bytes(largest + 5, 2);
        let short = with_file_limit(limit, || {
            with_free_bytes(needed - 1, || ensure_archive_fits(&root, kept))
        });
        assert!(
            matches!(short, Err(UprivError::ImportSpaceShort { needed: asked, .. }) if asked == needed),
            "{short:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_inside_the_folder_is_skipped_not_followed() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let dir = _tmp.path().join("Album");
        fs::create_dir_all(dir.join("bin")).unwrap();
        fs::write(dir.join("photo.txt"), b"kept").unwrap();
        let real = _tmp.path().join("secret.txt");
        let mut file = fs::File::create(&real).unwrap();
        file.write_all(b"outside-the-folder").unwrap();
        std::os::unix::fs::symlink(&real, dir.join("link.txt")).unwrap();
        std::os::unix::fs::symlink(_tmp.path(), dir.join("bin/up")).unwrap();

        import(&root, &dir).unwrap();
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs::fs_read_file(&root, "notes", "/photo.txt").unwrap(),
            b"kept"
        );
        let json = serde_json::to_string(&crate::vault::fs::fs_full_tree(&root, "notes").unwrap())
            .unwrap();
        assert!(json.contains("bin"), "{json}");
        assert!(!json.contains("link.txt"), "{json}");
        assert!(!json.contains("\"up\""), "{json}");
        crate::close_vault(&root, "notes").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_chosen_symlink_is_refused_and_leaves_no_vault() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let real = _tmp.path().join("Album");
        fs::create_dir(&real).unwrap();
        let link = _tmp.path().join("Shortcut");
        std::os::unix::fs::symlink(&real, &link).unwrap();

        let err = import(&root, &link).unwrap_err();
        assert_eq!(
            blocked(err),
            (1, vec![("Shortcut".into(), ImportBlockReason::Link)])
        );
        assert!(!root.vault_dir("notes").unwrap().host_exists());
    }

    /// The phone makes the vault, then opens it to stream the files: a key
    /// that does not come out the same at that open says so, not "wrong
    /// password", and the vault goes with the session's abort.
    #[test]
    fn an_import_session_whose_new_vault_does_not_open_says_why() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        crate::store::flip_derived_keks(1);
        crate::create_vault_as_job(
            &root,
            config(),
            b"pass-word-ok",
            FAST_KDF,
            None,
            true,
            &crate::test_support::test_job_id(),
        )
        .unwrap();
        assert!(matches!(
            open_import_session(&root, "notes", b"pass-word-ok"),
            Err(UprivError::KeyNotReproducible)
        ));
        abort_import_vault(&root, "notes").unwrap();
        assert!(!root.vault_dir("notes").unwrap().host_exists());
    }

    #[test]
    fn a_streamed_tree_is_stored_then_closed() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        crate::create_vault(&root, config(), b"pass-word-ok", FAST_KDF).unwrap();
        open_import_session(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_ensure_folder(&root, "notes", "/", "empty").unwrap();
        crate::vault::fs_ensure_folder(&root, "notes", "/", "trip").unwrap();
        ingest_import_reader(
            &root,
            "notes",
            "/trip",
            "a.txt",
            &mut &b"alpha"[..],
            5,
            &job(),
        )
        .unwrap();
        finish_import_session(&root, "notes", ImportEnd::Whole).unwrap();
        let backups = root.backups_dir("notes").unwrap();
        let zip_count = backups.read_dir().map_or(0, |entries| {
            entries
                .flatten()
                .filter(|entry| {
                    entry.path().extension().and_then(|ext| ext.to_str()) == Some("zip")
                })
                .count()
        });
        assert_eq!(zip_count, 0, "creating a vault must not snapshot it");

        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs::fs_read_file(&root, "notes", "/trip/a.txt").unwrap(),
            b"alpha"
        );
        let listed = crate::vault::fs::fs_full_tree(&root, "notes").unwrap();
        let json = serde_json::to_string(&listed).unwrap();
        assert!(json.contains("empty"), "{json}");
        crate::close_vault(&root, "notes").unwrap();
    }

    /// The discard of an import refuses a vault no import is filling, closed
    /// or open, and leaves it as it is, its session and what it wrote with
    /// it. A vault made for an import goes.
    #[test]
    fn the_discard_of_an_import_refuses_a_vault_no_import_fills() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        crate::create_vault(&root, config(), b"pass-word-ok", FAST_KDF).unwrap();
        let dir = root.vault_dir("notes").unwrap();
        assert!(matches!(
            abort_import_vault(&root, "notes"),
            Err(UprivError::VaultNotImporting)
        ));
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/kept.txt", b"kept").unwrap();
        assert!(matches!(
            abort_import_vault(&root, "notes"),
            Err(UprivError::VaultNotImporting)
        ));
        assert!(crate::session::is_vault_open_at(&dir));
        crate::close_vault(&root, "notes").unwrap();
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(files_in(&root), ["kept.txt"]);
        crate::close_vault(&root, "notes").unwrap();

        let (_other, fresh) = crate::test_support::data_folder_with(&[]);
        ingest_session(&fresh);
        abort_import_vault(&fresh, "notes").unwrap();
        assert!(!fresh.vault_dir("notes").unwrap().host_exists());
    }

    #[test]
    fn a_streamed_document_and_a_made_folder_take_portable_free_names() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        ingest_session(&root);
        let stream = |parent: &str, name: &str| {
            ingest_import_reader(&root, "notes", parent, name, &mut &b"x"[..], 1, &job()).unwrap()
        };
        let folder = |name: &str| {
            crate::vault::fs_ensure_folder(&root, "notes", "/", name)
                .unwrap()
                .0
        };
        assert_eq!(stream("/", "a:b.txt"), "/a_b.txt");
        assert_eq!(stream("/", "a:b.txt"), "/a_b_2.txt");
        assert_eq!(stream("/", "upriv-seed.txt"), "/upriv-seed_2.txt");
        assert_eq!(
            stream("/", ".upriv-workspace.json"),
            "/.upriv-workspace_2.json"
        );
        // A folder joins the folder of its name; a file holding it numbers it.
        assert_eq!(folder("x:y"), "/x_y");
        assert_eq!(folder("x_y"), "/x_y");
        assert_eq!(folder("a_b.txt"), "/a_b.txt_2");
        assert_eq!(stream("/x_y", "aux.txt"), "/x_y/aux_.txt");
        abort_import_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_document_whose_read_fails_says_why_and_leaves_no_file() {
        struct Refused;
        impl Read for Refused {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                Err(std::io::ErrorKind::PermissionDenied.into())
            }
        }
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        crate::create_vault(&root, config(), b"pass-word-ok", FAST_KDF).unwrap();
        open_import_session(&root, "notes", b"pass-word-ok").unwrap();
        let err = ingest_import_reader(&root, "notes", "/", "db.bin", &mut Refused, 0, &job())
            .unwrap_err();
        assert!(matches!(
            err,
            UprivError::ImportSourceUnreadable {
                reason: ImportBlockReason::Permission,
                ..
            }
        ));
        ingest_import_reader(&root, "notes", "/", "ok.txt", &mut &b"keep"[..], 4, &job()).unwrap();
        finish_import_session(&root, "notes", ImportEnd::Whole).unwrap();
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(crate::vault::fs::fs_read_file(&root, "notes", "/db.bin").is_err());
        assert!(crate::vault::fs::fs_read_file(&root, "notes", "/ok.txt").is_ok());
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_stopped_file_import_leaves_no_file() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        crate::create_vault(&root, config(), b"pass-word-ok", FAST_KDF).unwrap();
        open_import_session(&root, "notes", b"pass-word-ok").unwrap();
        let id = job();
        crate::session::stop_job(&id).unwrap();
        let err = ingest_import_reader(&root, "notes", "/", "big.bin", &mut &b"bytes"[..], 5, &id)
            .unwrap_err();
        assert!(matches!(err, UprivError::JobStopped));
        finish_import_session(&root, "notes", ImportEnd::Whole).unwrap();
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(crate::vault::fs::fs_read_file(&root, "notes", "/big.bin").is_err());
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_phone_import_keeps_its_mark_until_it_finishes() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        crate::create_vault_as_job(
            &root,
            config(),
            b"pass-word-ok",
            FAST_KDF,
            None,
            true,
            &job(),
        )
        .unwrap();
        let marked = || {
            crate::config::load_vault_config(root.vault_dir("notes").unwrap())
                .unwrap()
                .importing
                .is_some()
        };
        assert!(marked());
        // The create left no record: what fills the vault is the mark's.
        assert!(crate::runtime_state::load_runtime_state(&root)
            .unwrap()
            .unfinished_creates
            .is_empty());
        open_import_session(&root, "notes", b"pass-word-ok").unwrap();
        ingest_import_reader(&root, "notes", "/", "a.txt", &mut &b"alpha"[..], 5, &job()).unwrap();
        finish_import_session(&root, "notes", ImportEnd::Whole).unwrap();
        assert!(!marked());
        let row = crate::vault::list_vaults(&root).unwrap().remove(0);
        assert_eq!(row.session, None);
        assert!(!row.import_unfinished);
    }

    #[cfg(unix)]
    #[test]
    fn a_phone_import_drops_its_mark_only_once_every_file_is_sealed() {
        use std::os::unix::fs::PermissionsExt;

        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        crate::create_vault_as_job(
            &root,
            config(),
            b"pass-word-ok",
            FAST_KDF,
            None,
            true,
            &job(),
        )
        .unwrap();
        open_import_session(&root, "notes", b"pass-word-ok").unwrap();
        ingest_import_reader(&root, "notes", "/", "a.txt", &mut &b"alpha"[..], 5, &job()).unwrap();
        let marked = || {
            crate::config::load_vault_config(root.vault_dir("notes").unwrap())
                .unwrap()
                .importing
                .is_some()
        };
        let index_dir = root
            .vault_store_dir("notes")
            .unwrap()
            .join(crate::store::INDEX_DIR_NAME);
        let restore = crate::host_fs::metadata(&index_dir).unwrap().permissions();
        let mut locked = restore.clone();
        locked.set_mode(0o555);
        crate::host_fs::set_permissions(&index_dir, locked).unwrap();
        let finished = finish_import_session(&root, "notes", ImportEnd::Whole);
        crate::host_fs::set_permissions(&index_dir, restore).unwrap();
        if finished.is_ok() {
            // Running as root: the lock did not apply.
            return;
        }
        assert!(marked(), "the seal failed, so the vault is not whole");
        assert!(crate::session::is_vault_open_at(
            &root.vault_dir("notes").unwrap()
        ));

        finish_import_session(&root, "notes", ImportEnd::Whole).unwrap();
        assert!(!marked());
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs::fs_read_file(&root, "notes", "/a.txt").unwrap(),
            b"alpha"
        );
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_new_vault_never_takes_the_marks_its_settings_carry() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let mut carried = config();
        carried.deleting = Some(crate::config::vault_config::VaultDeletingSection {
            outside_backups: true,
            overwrite: crate::vault::DeleteMode::All,
            identity: None,
        });
        carried.importing = Some(crate::config::vault_config::VaultImportingSection {
            started_at: "2026-11-24T00:20:46.000Z".into(),
        });
        crate::create_vault(&root, carried, b"pass-word-ok", FAST_KDF).unwrap();
        let made = crate::config::load_vault_config(root.vault_dir("notes").unwrap()).unwrap();
        assert_eq!(made.deleting, None);
        assert_eq!(made.importing, None);
    }

    #[test]
    fn a_plain_reserved_chosen_file_refuses_before_creating_a_vault() {
        let (tmp, root) = crate::test_support::data_folder_with(&[]);
        let file = tmp.path().join(".upriv-plain-marker");
        crate::host_fs::write(&file, b"marker").unwrap();
        let err = import_logical_os_path(
            &root,
            config(),
            b"pass-word-ok",
            FAST_KDF,
            &file,
            None,
            BlockedItems::LeaveOut,
            &job(),
        )
        .unwrap_err();
        assert!(
            matches!(err, UprivError::VaultStoreInvalid { .. }),
            "{err:?}"
        );
        assert!(!root.vault_dir("notes").unwrap().host_exists());
    }

    fn job() -> String {
        crate::test_support::test_job_id()
    }
}
