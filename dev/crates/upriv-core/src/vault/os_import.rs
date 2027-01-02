//! Import one OS file, or the contents of one OS folder, into a new vault, or
//! the files and folders the person chose into one that exists
//! ([`super::import_into`]). Every import of files and folders follows one
//! rule, built for reliability and speed: it never pauses to ask, opens no
//! file before its copy, and never redoes work.
//!
//! 1. The walk lists names, kinds, and sizes, and reads no content
//!    ([`plan_os_path`], [`plan_os_items`]). What it finds that cannot be
//!    imported is one question, asked before anything is made or unlocked
//!    ([`ready_to_copy`]).
//! 2. The data folder's drive must hold the files: a file larger than it, or
//!    a vault, can hold is one of the walk's items ([`largest_importable`]),
//!    and a total that does not fit refuses the import (`ImportSpaceShort`)
//!    before anything is written.
//! 3. The files stream several at once ([`import_slots`]) and go into the
//!    vault in groups, each file durable before it is named
//!    ([`confirm_in_groups`]). A file that cannot be read once its copy began
//!    is left out, tried once more when the rest is written, and then named
//!    ([`ImportUnreadable`]). The person's stop names the files already left
//!    out and does not try them again, and counts the files it kept out,
//!    naming none. A file another program wrote to while it was read goes in
//!    as it was read, and the answer counts it ([`SourceStamp`]).
//! 4. A write into the vault that fails ends the copy. What got in stays. A
//!    quit's stop leaves the vault as it is.
//! 5. What a new vault is made from no longer answering ends the copy too
//!    (`ImportSourceGone`). In an import into a vault, that item alone stays
//!    out: its other files join the ones left out, untried, and the copy goes
//!    on with the other items.
//!
//! No item is refused for its name: every name takes the one the vault gives
//! it ([`ImportNames`]), portable and free, and the answer counts the names
//! that changed. Symlinks are never followed: a chosen link is refused, a
//! link inside the folder is skipped. A phone's folder pick of a new vault
//! has no filesystem path: the app creates the vault, opens an ingest session
//! (no mount), makes each folder (`fs_ensure_folder`), and streams each
//! content URI through [`ingest_import_file`], which name them by the same
//! rule. A phone's import into a vault walks its picked folders and files
//! here, each at the root the storage-access bridge mounts for it, under the
//! name its picker gave ([`ChosenItem::name`]). No path copies the source tree
//! onto disk.

use crate::host_fs::HostFsQuery;
use crate::host_fs::{self as fs, File};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::SystemTime;

use crate::error::{ImportBlockReason, ImportBlockedItem, Result, UprivError};
use crate::folder_probe::file_size_limit;
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::session::{is_quitting, Job, JobKind};
use crate::settings::VaultSettings;
use crate::store::{
    first_free, is_plain_internal, is_skipped_on_import, is_upriv_name, largest_storable,
    portable_name, portable_os_name, stored_bytes, KdfCost, VaultIndex, LARGEST_RECORDED_FILE,
};

use super::fs::{
    fs_ensure_folder_path_staged, fs_import_reader, fs_seal_staged_imports, fs_seal_staged_wave,
    ImportedFile,
};
use super::import_job::{close_filled_vault, fill_new_vault, ImportEnd, ImportedVault};
use super::import_line::{confirm_in_groups, import_end, ImportLine};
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
    /// The chosen item it came from, by its place in [`PlannedOs::items`].
    item: usize,
    /// Its path in the vault, from the chosen item ([`PlannedOs::target`]).
    logical: String,
    /// Its path from the chosen item as its names read, which the lists show;
    /// `""` is the chosen file itself.
    raw: String,
    source: PathBuf,
    size: u64,
    /// The rule changed its own name.
    renamed: bool,
}

/// One folder of a plan.
struct PlannedFolder {
    /// The chosen item it came from, by its place in [`PlannedOs::items`].
    item: usize,
    /// Its path in the vault, from the chosen item ([`PlannedOs::target`]);
    /// `""` is the chosen folder itself.
    logical: String,
}

/// One file or folder the person chose, as a plan holds it.
struct PlannedItem {
    /// Where it is read from, which a file of it that fails asks after
    /// ([`source_gone`]).
    source: PathBuf,
    /// What starts every listed path of it: its name as it reads, or the
    /// numbered one it takes when another item has its name, so no two items
    /// of an import read the same.
    name: String,
    /// Its name made portable, which an import into a vault lands it under,
    /// or a free name near it.
    landing: String,
    /// It is a file, not a folder.
    is_file: bool,
    /// It cannot be imported at all.
    blocked: bool,
    /// The name it lands under in the vault's top folder ([`PlannedOs::land`]);
    /// `None` spreads a chosen folder's children over the top folder.
    top: Option<String>,
    /// It stopped answering during the copy, so its other files are not tried.
    gone: AtomicBool,
}

/// What the chosen files and folders hold, by name and source path, and what
/// of it cannot be imported. Each path is from its chosen item; where it lands
/// in the vault is [`PlannedOs::target`].
pub(super) struct PlannedOs {
    /// A new vault is made from the one item chosen: a folder's children
    /// become the vault's top folder, and its own name goes nowhere.
    new_vault: bool,
    items: Vec<PlannedItem>,
    /// The folders to make, each after its parent.
    folders: Vec<PlannedFolder>,
    /// The files to stream, in the order the walk found them.
    files: Vec<PlannedFile>,
    /// The folders whose own name the rule changed, the chosen ones included
    /// when they land under their names.
    renamed_folders: usize,
    pub(super) blocked: Blocked,
}

/// Where a chosen item landed in the vault's top folder.
pub(super) struct LandedItem {
    pub(super) name: String,
    /// The files its copy was to bring in.
    pub(super) files: usize,
}

impl PlannedOs {
    fn new(new_vault: bool) -> Self {
        Self {
            new_vault,
            items: Vec::new(),
            folders: Vec::new(),
            files: Vec::new(),
            renamed_folders: 0,
            blocked: Blocked::default(),
        }
    }

    /// What is at `raw` in the chosen item `item` cannot be imported; `""` is
    /// that item itself.
    fn block(&mut self, item: usize, raw: &str, reason: ImportBlockReason) {
        let path = shown_path(Some(&self.items[item].name), raw);
        self.blocked.add(path, reason);
        if raw.is_empty() {
            self.items[item].blocked = true;
            self.blocked.whole = self.items.iter().all(|item| item.blocked);
        }
    }

    /// `file` as the lists name it.
    fn listed_path<'a>(&'a self, file: &'a PlannedFile) -> ListedPath<'a> {
        let item = &self.items[file.item];
        if item.is_file {
            return ListedPath::from_top(&item.name);
        }
        ListedPath {
            chosen: Some(&item.name),
            raw: &file.raw,
        }
    }

    /// The end window's list of the files that `failed`, by their place in
    /// the plan ([`report_unreadable`]).
    fn unreadable(&self, failed: &[(usize, ImportBlockReason)]) -> ImportUnreadable {
        let failed: Vec<_> = failed
            .iter()
            .map(|&(index, reason)| (self.listed_path(&self.files[index]), reason))
            .collect();
        report_unreadable(
            self.files.iter().map(|file| self.listed_path(file)),
            &failed,
        )
    }

    /// Land each chosen item in the top folder of the vault `index` names: a
    /// folder with its tree under it, or the file itself. Each takes its own
    /// name made portable, or the next free one, so nothing there, and no
    /// other item, is merged into or replaced.
    pub(super) fn land(&mut self, index: &VaultIndex) {
        let mut given = HashSet::new();
        for item in self.items.iter_mut().filter(|item| !item.blocked) {
            let top = first_free(&item.landing, !item.is_file, |name| {
                index.find(name).is_some() || is_upriv_name(name) || given.contains(name)
            });
            if top != item.landing {
                item.name.clone_from(&top);
            }
            given.insert(top.clone());
            item.top = Some(top);
        }
    }

    /// Where the chosen items landed, in the order they were chosen.
    pub(super) fn landed(&self) -> Vec<LandedItem> {
        let mut files = vec![0; self.items.len()];
        for file in &self.files {
            files[file.item] += 1;
        }
        self.items
            .iter()
            .zip(files)
            .filter_map(|(item, files)| {
                let name = item.top.clone()?;
                Some(LandedItem { name, files })
            })
            .collect()
    }

    /// How many files the plan holds.
    pub(super) fn file_count(&self) -> usize {
        self.files.len()
    }

    /// The folders and files the plan holds whose own name the rule changed.
    pub(super) fn renamed(&self) -> usize {
        self.renamed_folders + self.files.iter().filter(|file| file.renamed).count()
    }

    /// Where `logical`, a path from the chosen item `item`, lands in the vault.
    fn target(&self, item: usize, logical: &str) -> String {
        let item = &self.items[item];
        match &item.top {
            None => logical.to_string(),
            Some(top) if item.is_file || logical.is_empty() => top.clone(),
            Some(top) => format!("{top}/{logical}"),
        }
    }
}

/// A file or folder the person chose.
#[derive(Debug, Clone, Copy)]
pub struct ChosenItem<'a> {
    /// Where it is read from.
    pub path: &'a Path,
    /// Its name, when its path does not end in it: a phone's picked folder or
    /// file is reached at `/upriv-saf-tree/<key>`, so its picker's name is
    /// given. `None` takes the path's own name.
    pub name: Option<&'a str>,
}

impl ChosenItem<'_> {
    /// The name this item reads as, and that name made portable, with whether
    /// the rule changed it.
    pub(super) fn names(self) -> (String, String, bool) {
        if let Some(given) = self.name {
            let landing = portable_name(given);
            let changed = landing != given;
            return (given.to_string(), landing, changed);
        }
        match self.path.file_name() {
            Some(name) => {
                let (landing, changed) = portable_os_name(name);
                (name.to_string_lossy().into_owned(), landing, changed)
            }
            // A drive or the root has no name of its own: its path stands in.
            None => {
                let shown = fs::path_text(self.path);
                let landing = portable_name(&shown);
                let changed = landing != shown;
                (shown, landing, changed)
            }
        }
    }
}

/// The files a copy left out, as the end window lists them
/// ([`report_unreadable`]): every file counted, a folder none of whose files
/// got in one line, and the first [`IMPORT_BLOCKED_LIST_MAX`] lines in path
/// order. A stop names the files whose copy had already failed; the files it
/// kept out are counted beside the list, never named.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ImportUnreadable {
    pub count: usize,
    pub items: Vec<ImportBlockedItem>,
}

/// How many items each reason keeps out, in the order the reasons were met.
#[derive(Debug, Default)]
struct ReasonCounts(Vec<(ImportBlockReason, usize)>);

impl ReasonCounts {
    fn add(&mut self, reason: ImportBlockReason) {
        match self.0.iter_mut().find(|(seen, _)| *seen == reason) {
            Some((_, count)) => *count += 1,
            None => self.0.push((reason, 1)),
        }
    }

    fn total(&self) -> usize {
        self.0.iter().map(|(_, count)| count).sum()
    }

    /// The reason most items share; the earliest met on a tie.
    fn most_common(&self) -> Option<ImportBlockReason> {
        self.0
            .iter()
            .reduce(|best, next| if next.1 > best.1 { next } else { best })
            .map(|&(reason, _)| reason)
    }

    /// What the log says of them: how many there are, then how many each
    /// reason keeps out. Counts only, never a path or a name.
    fn fields(&self) -> Vec<(&'static str, String)> {
        let reasons = self
            .0
            .iter()
            .map(|&(reason, count)| (reason.as_str(), count));
        std::iter::once(("count", self.total()))
            .chain(reasons)
            .map(|(name, count)| (name, count.to_string()))
            .collect()
    }

    /// Log `event` with [`Self::fields`]; nothing when there are none.
    fn log(&self, event: &str) {
        if self.0.is_empty() {
            return;
        }
        let fields = self.fields();
        let fields: Vec<(&str, &str)> = fields
            .iter()
            .map(|(name, count)| (*name, count.as_str()))
            .collect();
        log_event(LogLevel::Info, event, &fields);
    }
}

impl FromIterator<ImportBlockReason> for ReasonCounts {
    fn from_iter<I: IntoIterator<Item = ImportBlockReason>>(reasons: I) -> Self {
        let mut counts = Self::default();
        for reason in reasons {
            counts.add(reason);
        }
        counts
    }
}

/// The items of a chosen file, folder, or archive that cannot be imported,
/// found before anything is made. Every one is counted, by its reason; the
/// first [`IMPORT_BLOCKED_LIST_MAX`] are named.
#[derive(Debug, Default)]
pub(super) struct Blocked {
    reasons: ReasonCounts,
    items: Vec<ImportBlockedItem>,
    /// Nothing would be left to import without them.
    pub(super) whole: bool,
}

impl Blocked {
    pub(super) fn add(&mut self, path: String, reason: ImportBlockReason) {
        self.add_unnamed(reason);
        if self.items.len() < IMPORT_BLOCKED_LIST_MAX {
            self.items.push(ImportBlockedItem {
                path,
                reason,
                files: None,
            });
        }
    }

    /// One more item, whose name does not read.
    pub(super) fn add_unnamed(&mut self, reason: ImportBlockReason) {
        self.reasons.add(reason);
    }

    pub(super) fn count(&self) -> usize {
        self.reasons.total()
    }

    /// The question: `ImportBlocked`, naming them in path order, unless there
    /// are none, or the person chose to import without them and something is
    /// left.
    pub(super) fn ask(&mut self, answer: BlockedItems) -> Result<()> {
        if self.count() == 0 || (answer == BlockedItems::LeaveOut && !self.whole) {
            return Ok(());
        }
        let mut items = std::mem::take(&mut self.items);
        items.sort_by(|a, b| a.path.cmp(&b.path));
        Err(UprivError::ImportBlocked {
            count: self.count(),
            items,
            whole: self.whole,
        })
    }

    /// The import went on without them: log their counts.
    pub(super) fn log_left_out(&self) {
        self.reasons.log("import_left_out");
    }
}

/// What to do with items that cannot be imported.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum BlockedItems {
    /// Import nothing and name them all (`ImportBlocked`).
    #[default]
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

pub(super) fn join_logical(prefix: &str, name: &str) -> String {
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

/// Plan a new vault made from the file or folder `source` ([`plan_item`]).
pub(super) fn plan_os_path(source: &Path) -> Result<PlannedOs> {
    let mut planned = PlannedOs::new(true);
    let chosen = ChosenItem {
        path: source,
        name: None,
    };
    plan_item(&mut planned, chosen)?;
    Ok(planned)
}

/// Plan an import of everything the person `chose` into a vault that exists
/// ([`plan_item`]), in the order they chose it.
pub(super) fn plan_os_items(chose: &[ChosenItem<'_>]) -> Result<PlannedOs> {
    let mut planned = PlannedOs::new(false);
    for &chosen in chose {
        plan_item(&mut planned, chosen)?;
    }
    Ok(planned)
}

/// Add `chosen` to the plan.
///
/// Names, kinds, sizes, and source paths only: no file is opened, and file
/// bytes stay on the user's disk until the copy. Every name is read as it is
/// ([`fs::exact_path`]). Links inside a folder are
/// skipped, never followed. The chosen path itself must not be a link.
/// Plaintext-folder names and the settings folder of an unpacked export are
/// skipped in every mode, and a chosen item that would land under one of the
/// former refuses the import. An item that cannot be imported is noted and the
/// walk goes on, so the list is whole; a folder that cannot be listed is one
/// item, and is not planned as an empty folder. Every name planned is the
/// one the vault gives it ([`ImportNames`]), in the walk's order, which is
/// each folder's names sorted.
fn plan_item(planned: &mut PlannedOs, chosen: ChosenItem<'_>) -> Result<()> {
    if !chosen.path.is_absolute() {
        return Err(layout_error(
            chosen.path,
            "choose an absolute file or folder",
        ));
    }
    let source = fs::exact_path(chosen.path);
    let (name, landing, renamed) = ChosenItem {
        path: &source,
        ..chosen
    }
    .names();
    let kind = listed(&source);
    let is_file = matches!(kind, Ok(Listed::File { .. }));
    // A new vault takes a chosen folder's children, not its name.
    let is_named = is_file || !planned.new_vault;
    if is_named && is_plain_internal(&landing) {
        return Err(layout_error(Path::new(&landing), "reserved internal path"));
    }
    let is_folder = matches!(kind, Ok(Listed::Dir));
    let name = first_free(&name, is_folder, |name| {
        planned.items.iter().any(|item| item.name == name)
    });
    let item = planned.items.len();
    planned.items.push(PlannedItem {
        source: source.clone(),
        name,
        landing,
        is_file,
        blocked: false,
        top: None,
        gone: AtomicBool::new(false),
    });
    planned.blocked.whole = false;
    match kind {
        Ok(Listed::File { size }) => {
            let landing = &planned.items[item].landing;
            // An import into a vault names the file when it lands
            // ([`PlannedOs::land`]). A new vault's is in its top folder, where
            // the seed's name is Upriv's.
            let logical = if planned.new_vault {
                ImportNames::new(true).file_in("", landing)
            } else {
                landing.clone()
            };
            planned.files.push(PlannedFile {
                item,
                logical,
                raw: String::new(),
                source,
                size,
                renamed,
            });
        }
        Ok(Listed::Dir) => {
            if is_named && renamed {
                planned.renamed_folders += 1;
            }
            plan_folder(planned, item);
        }
        Ok(Listed::Link) => planned.block(item, "", ImportBlockReason::Link),
        Ok(Listed::Special) => planned.block(item, "", ImportBlockReason::Special),
        Err(error) => planned.block(item, "", read_reason(&error)),
    }
    Ok(())
}

/// One folder the walk of a chosen folder has yet to list.
struct WalkFolder {
    path: PathBuf,
    /// Its path from the chosen item as its names read.
    raw: String,
    /// Its path in the vault, from the chosen item.
    logical: String,
}

/// The walk of the chosen folder `item`.
fn plan_folder(planned: &mut PlannedOs, item: usize) {
    // A new vault's items land in its top folder, where the seed's name is
    // Upriv's.
    let mut names = ImportNames::new(planned.new_vault);
    let mut links = 0usize;
    // Two folders whose names become one are one folder of the vault.
    let mut made = HashSet::new();
    let mut stack = vec![WalkFolder {
        path: planned.items[item].source.clone(),
        raw: String::new(),
        logical: String::new(),
    }];
    while let Some(folder) = stack.pop() {
        let children = match list_folder(&folder.path) {
            Ok(children) => children,
            Err(reason) => {
                planned.block(item, &folder.raw, reason);
                continue;
            }
        };
        // A new vault's top folder is there already.
        let is_top = planned.new_vault && folder.logical.is_empty();
        if !is_top && made.insert(folder.logical.clone()) {
            planned.folders.push(PlannedFolder {
                item,
                logical: folder.logical.clone(),
            });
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
                    planned.block(item, &raw, read_reason(&error));
                    continue;
                }
            };
            if is_skipped_on_import(&raw) {
                continue;
            }
            if matches!(kind, Listed::Special) {
                planned.block(item, &raw, ImportBlockReason::Special);
                continue;
            }
            let (name, renamed) = portable_os_name(&os_name);
            match kind {
                Listed::File { size } => {
                    let logical = names.file_in(&folder.logical, &name);
                    planned.files.push(PlannedFile {
                        item,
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
pub(super) fn list_folder(dir: &Path) -> std::result::Result<Vec<fs::DirEntry>, ImportBlockReason> {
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
/// planning, or say why it cannot be. A storage-access provider has no links,
/// and may hand a document out through a pipe, as one in the cloud.
pub(crate) fn open_source(path: &Path) -> std::result::Result<File, ImportBlockReason> {
    if fs::is_bridge_path(path) {
        return File::open(path).map_err(|error| read_reason(&error));
    }
    crate::paths::open_nofollow(path, crate::paths::NofollowMode::Read).map_err(|error| {
        match crate::paths::nofollow_reject(&error) {
            Some(crate::paths::NofollowReject::NonFile) => ImportBlockReason::Special,
            Some(crate::paths::NofollowReject::Symlink) => ImportBlockReason::Link,
            None => read_reason(&error),
        }
    })
}

/// The size of a file and when it was last written, asked of the handle a
/// copy holds open: another pair after the copy means that a program wrote to
/// the file while it was read, and the copy may hold parts of two versions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct SourceStamp(Option<(u64, SystemTime)>);

impl SourceStamp {
    pub(super) fn of(meta: std::io::Result<fs::Metadata>) -> Self {
        let file = meta.ok().filter(fs::Metadata::is_file);
        Self(file.and_then(|meta| Some((meta.len(), meta.modified().ok()?))))
    }

    /// Whether the file reads `now` other than when this was taken. What tells
    /// no size and date (a phone's pipe, a drive that went away) did not
    /// change.
    pub(super) fn changed(self, now: std::io::Result<fs::Metadata>) -> bool {
        matches!((self.0, Self::of(now).0), (Some(before), Some(now)) if before != now)
    }
}

/// Open a chosen file for its copy ([`open_source`]), with what it reads
/// before that copy.
pub(super) fn open_to_copy(
    path: &Path,
) -> std::result::Result<(File, SourceStamp), ImportBlockReason> {
    let file = open_source(path)?;
    let before = SourceStamp::of(file.metadata());
    #[cfg(test)]
    note_copy_begins();
    Ok((file, before))
}

/// A chosen file's reader that keeps why a read failed, so a failure of the
/// file is told from one of the vault it is written into.
struct SourceReader<R> {
    inner: R,
    /// The bytes a pipe has yet to give, by the size its provider listed: a
    /// pipe that breaks ends like one that is whole. 0 for a file, whose own
    /// end is the truth.
    owed: u64,
    failed: Option<ImportBlockReason>,
}

impl<R: Read> Read for SourceReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let read = match self.inner.read(buf) {
            Ok(0) if self.owed > 0 && !buf.is_empty() => {
                Err(std::io::ErrorKind::UnexpectedEof.into())
            }
            read => read,
        };
        match &read {
            Ok(read) => self.owed = self.owed.saturating_sub(*read as u64),
            Err(error) if error.kind() != std::io::ErrorKind::Interrupted => {
                self.failed = Some(read_reason(error));
            }
            Err(_) => {}
        }
        read
    }
}

/// The question and the room, before anything is made or unlocked, with no
/// file opened. Files too large to go in ([`largest_importable`]) join the
/// walk's items (`TooLarge`). The walk's items answer `ImportBlocked` when
/// every chosen item is itself one, or when `blocked_items` refuses them. The
/// rest must then fit on that drive (`ImportSpaceShort`). A drive that does
/// not report its file limit or its free space is not checked for it.
pub(super) fn ready_to_copy(
    root: &DataFolder,
    planned: &mut PlannedOs,
    blocked_items: BlockedItems,
) -> Result<()> {
    leave_out_too_large(planned, largest_importable(root));
    planned.blocked.ask(blocked_items)?;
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
        planned.block(file.item, &file.raw, ImportBlockReason::TooLarge);
    }
}

/// `ImportSpaceShort` when `files` files holding `bytes` bytes in all do not
/// fit on the data folder's drive now, once in a vault.
pub(super) fn ensure_import_room(root: &DataFolder, bytes: u64, files: u64) -> Result<()> {
    ensure_free_bytes(root, stored_bytes(bytes, files))
}

/// `ImportSpaceShort` when the data folder's drive has fewer than `needed`
/// bytes free now. A drive that does not report its free space is not
/// checked.
pub(super) fn ensure_free_bytes(root: &DataFolder, needed: u64) -> Result<()> {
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
pub(super) fn drive_file_limit(drive: &Path) -> Option<u64> {
    #[cfg(test)]
    if let Some(limit) = FILE_LIMIT.with(std::cell::Cell::get) {
        return Some(limit);
    }
    file_size_limit(drive)
}

/// The largest file an import can put in a vault of this data folder: its
/// record must hold the file's entry ([`LARGEST_RECORDED_FILE`]), and so must
/// the folder's drive as one file, when that drive reports its limit.
pub(super) fn largest_importable(root: &DataFolder) -> u64 {
    let drive = drive_file_limit(&root.vaults_dir()).map_or(u64::MAX, largest_storable);
    drive.min(LARGEST_RECORDED_FILE)
}

/// The room for an import whose walk ran outside core (the file manager's
/// batch, a phone's picked folder): `files` files of `bytes` bytes in all,
/// the largest of `largest` bytes, against the data folder's drive.
/// `Ok(Some(limit))` when that largest file is too large to go in
/// ([`largest_importable`]): the files above `limit` bytes join the walk's
/// items, and the caller asks again for the rest. `ImportSpaceShort` when the
/// files do not fit, and `Ok(None)` when they do.
pub fn import_room(root: &DataFolder, bytes: u64, files: u64, largest: u64) -> Result<Option<u64>> {
    let limit = largest_importable(root);
    if largest > limit {
        return Ok(Some(limit));
    }
    ensure_import_room(root, bytes, files).map(|()| None)
}

/// What [`ingest_planned`] put in. `stopped` is the person's stop: `unreadable`
/// names the files a worker had already failed to read, and none of them is
/// tried again; `not_reached` counts the planned files the stop kept out,
/// neither in nor named (not started, or cut short), and names none.
/// `changed` counts the files that are in and that another program wrote to
/// while they were read ([`SourceStamp`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Ingested {
    pub unreadable: ImportUnreadable,
    pub changed: usize,
    pub stopped: bool,
    pub not_reached: usize,
}

/// The files a copy could not read, by their place in the plan, and why.
type LeftOut = Vec<(usize, ImportBlockReason)>;

/// What a test does with the job each time a file is left out.
#[cfg(test)]
type LeftOutHook = Box<dyn FnMut(&Job)>;

#[cfg(test)]
thread_local! {
    /// Set by a test that stops a copy between files. The worker that leaves
    /// a file out is the one that sees it, so the test runs with one worker.
    static LEFT_OUT_HOOK: std::cell::RefCell<Option<LeftOutHook>> =
        const { std::cell::RefCell::new(None) };
}

/// This thread left a file of `job` out.
#[cfg(test)]
fn note_left_out(job: &Job) {
    LEFT_OUT_HOOK.with_borrow_mut(|hook| {
        if let Some(hook) = hook {
            hook(job);
        }
    });
}

#[cfg(test)]
thread_local! {
    /// Set by a test that writes to a file while its copy reads it.
    static COPY_BEGINS_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

/// Run `change` once this thread opened the next file for its copy, before
/// the copy reads it.
#[cfg(test)]
pub(super) fn when_a_copy_begins(change: impl FnOnce() + 'static) {
    COPY_BEGINS_HOOK.set(Some(Box::new(change)));
}

#[cfg(test)]
fn note_copy_begins() {
    if let Some(change) = COPY_BEGINS_HOOK.take() {
        change();
    }
}

#[cfg(test)]
thread_local! {
    /// Set by a test that changes what was chosen between the walk and the
    /// copy of its first file.
    static FOLDERS_MADE_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

/// Run `change` once this thread's next import made its folders, before it
/// opens any file.
#[cfg(test)]
pub(super) fn when_folders_are_made(change: impl FnOnce() + 'static) {
    FOLDERS_MADE_HOOK.set(Some(Box::new(change)));
}

/// Stage everything `planned` holds, under where it lands
/// ([`PlannedOs::target`]), and answer the files it left out.
///
/// One thread makes the folders first, in the planned order. Then `workers`
/// threads (an import passes [`import_slots`]) each take the next planned
/// file and stream it, while one more puts what they wrote in the vault, in
/// groups: each file is durable before the index can name it
/// ([`confirm_in_groups`]). A full wave seals the index under the vault's
/// lock, and the tail is sealed once at the end when the copy finishes. A
/// file that cannot be opened or read once a worker took it is left out, and
/// the copy goes on. Once the rest is written, each such file is tried once
/// more, one at a time, and the ones that fail again are the answer
/// ([`PlannedOs::unreadable`]). Once a chosen item no longer answers, its
/// other files are left out untried, until that second try finds it there
/// again; for a new vault, which has no other item, it ends the copy and is
/// the error (`ImportSourceGone`).
/// The person's stop ends the copy: no worker takes another file, files
/// already left out are named and not tried again, and the files it kept out
/// otherwise are counted, not named. A vault error ends the copy and is the
/// error. A quit's stop is `JobStopped`, so the caller leaves the vault as it
/// is.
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
    let mut left_out = LeftOut::new();
    let copied = confirm_in_groups(root, vault_id, job, |line| {
        stream_files(planned, workers, &mut left_out, line, job)?;
        try_again(planned, &mut left_out, line, job)
    })?;
    let stopped = match copied.end {
        Ok(()) => false,
        Err(UprivError::JobStopped) => true,
        // The person's stop is what they hear, also when the chosen item went
        // away with it.
        Err(UprivError::ImportSourceGone) if job.is_stopped() => true,
        Err(error) => return Err(error),
    };
    // A quit's stop leaves the vault as it is. A copy that finished has
    // nothing left to stop.
    if stopped && is_quitting() {
        return Err(UprivError::JobStopped);
    }
    if !stopped {
        job.import_write(fs_seal_staged_imports(root, vault_id))?;
    }
    let in_or_named = copied.taken.files + left_out.len();
    Ok(Ingested {
        unreadable: planned.unreadable(&left_out),
        changed: copied.taken.changed,
        stopped,
        not_reached: planned.files.len().saturating_sub(in_or_named),
    })
}

/// Stream every planned file, by `workers` threads that each take the next
/// one. The ones that cannot be read join `left_out`.
fn stream_files(
    planned: &PlannedOs,
    workers: usize,
    left_out: &mut LeftOut,
    line: &ImportLine,
    job: &Job,
) -> Result<()> {
    let queue = FileQueue::new(&planned.files);
    let work = || stream_queue(planned, &queue, line, job);
    let workers = workers.clamp(1, planned.files.len().max(1));
    std::thread::scope(|scope| {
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
        let (failed, ends): (Vec<_>, Vec<_>) = ended.into_iter().unzip();
        left_out.extend(failed.into_iter().flatten());
        import_end(ends)
    })
}

/// Stream each file in `left_out` once more, one at a time and in the walk's
/// order, so the answer is the same however the workers ran. This catches a
/// file another program held for a moment, and a drive that is back. The ones
/// that fail again stay in `left_out`. What ends this pass early leaves the
/// file it cut there too, and the ones after it, for the reason they failed
/// the first time.
fn try_again(
    planned: &PlannedOs,
    left_out: &mut LeftOut,
    line: &ImportLine,
    job: &Job,
) -> Result<()> {
    left_out.sort_unstable_by_key(|&(index, _)| index);
    for item in &planned.items {
        if item.gone.load(Ordering::Relaxed) {
            let is_back = listed(&item.source).is_ok();
            item.gone.store(!is_back, Ordering::Relaxed);
        }
    }
    let mut end = Ok(());
    left_out.retain_mut(|(index, reason)| {
        if end.is_err() {
            return true;
        }
        match ingest_file(planned, &planned.files[*index], line, job) {
            Ok(None) => return false,
            Ok(Some(again)) => {
                *reason = again;
                #[cfg(test)]
                note_left_out(job);
            }
            Err(error) => end = Err(error),
        }
        true
    });
    end
}

/// Make every planned folder, each after its parent, sealing each wave that
/// comes due.
fn make_folders(root: &DataFolder, vault_id: &str, planned: &PlannedOs, job: &Job) -> Result<()> {
    let mut made = HashSet::new();
    for folder in &planned.folders {
        job.ensure_running()?;
        let target = planned.target(folder.item, &folder.logical);
        fs_ensure_folder_path_staged(root, vault_id, &target, &mut made)?;
        job.import_write(fs_seal_staged_wave(root, vault_id))?;
    }
    #[cfg(test)]
    if let Some(change) = FOLDERS_MADE_HOOK.take() {
        change();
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
/// or because its copy ended (a new vault's source gone, a vault error, a
/// stop, a panic), which ends the others' too.
struct HaltOnEnd<'q, 'a>(&'q FileQueue<'a>);

impl Drop for HaltOnEnd<'_, '_> {
    fn drop(&mut self) {
        self.0.halt();
    }
}

/// One worker of [`stream_files`]: stream files from `queue` until none is
/// left. Answers the ones it could not read, and what ended it early: the
/// stop, the vault's error, or a new vault's source gone.
fn stream_queue(
    planned: &PlannedOs,
    queue: &FileQueue<'_>,
    line: &ImportLine,
    job: &Job,
) -> (LeftOut, Result<()>) {
    let _halt = HaltOnEnd(queue);
    let mut failed = Vec::new();
    while let Some((index, file)) = queue.take() {
        match ingest_file(planned, file, line, job) {
            Ok(None) => {}
            Ok(Some(reason)) => {
                failed.push((index, reason));
                #[cfg(test)]
                note_left_out(job);
            }
            Err(error) => return (failed, Err(error)),
        }
    }
    (failed, Ok(()))
}

/// Write one file for the vault, where `planned` lands it, and leave it in
/// `line` for its group; its folder is already made. `Some` says why the file
/// itself could not be opened or read; a file of an item that is gone is not
/// tried. An error is the vault's, a stop, or a new vault's source gone.
fn ingest_file(
    planned: &PlannedOs,
    file: &PlannedFile,
    line: &ImportLine,
    job: &Job,
) -> Result<Option<ImportBlockReason>> {
    job.ensure_running()?;
    let item = &planned.items[file.item];
    if item.gone.load(Ordering::Relaxed) {
        return Ok(Some(ImportBlockReason::Missing));
    }
    let reason = match open_to_copy(&file.source) {
        Ok((mut source, before)) => {
            let is_file = source.metadata().is_ok_and(|meta| meta.is_file());
            let mut reader = SourceReader {
                inner: job.progress_reader(&mut source),
                owed: if is_file { 0 } else { file.size },
                failed: None,
            };
            let target = planned.target(file.item, &file.logical);
            let written = line.write_blob(&target, &mut reader, file.size);
            match reader.failed {
                Some(_) if job.is_stopped() => return Err(UprivError::JobStopped),
                Some(reason) => reason,
                None => {
                    let pushed = written.and_then(|mut written| {
                        written.changed = before.changed(source.metadata());
                        line.push(written)
                    });
                    return job.import_write(pushed).map(|()| None);
                }
            }
        }
        Err(reason) => reason,
    };
    if source_gone(&item.source, reason) {
        if planned.new_vault {
            return Err(UprivError::ImportSourceGone);
        }
        item.gone.store(true, Ordering::Relaxed);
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

/// The end window's list of the files a copy left out, `failed`, among the
/// `files` it was to bring in, and the log line that counts them by reason.
/// The highest folder none of whose files got in is one line, with how many
/// files it held and the reason most of them failed with; every other file
/// left out is a line of its own. Every file is counted, and the lines are
/// sorted by path and cut to [`IMPORT_BLOCKED_LIST_MAX`].
pub(super) fn report_unreadable<'a>(
    files: impl IntoIterator<Item = ListedPath<'a>>,
    failed: &[(ListedPath<'a>, ImportBlockReason)],
) -> ImportUnreadable {
    if failed.is_empty() {
        return ImportUnreadable::default();
    }
    let reasons: ReasonCounts = failed.iter().map(|&(_, reason)| reason).collect();
    reasons.log("import_unreadable");
    // How many files each folder holds, and how many of them failed.
    let mut held: HashMap<ListedPath<'_>, usize> = HashMap::new();
    for folder in files.into_iter().flat_map(ListedPath::folders_above) {
        *held.entry(folder).or_default() += 1;
    }
    let mut lost: HashMap<ListedPath<'_>, usize> = HashMap::new();
    for folder in failed.iter().flat_map(|(file, _)| file.folders_above()) {
        *lost.entry(folder).or_default() += 1;
    }
    let mut empty_folders: HashMap<ListedPath<'_>, ReasonCounts> = HashMap::new();
    let mut items = Vec::new();
    for &(file, reason) in failed {
        let mut above = file.folders_above();
        match above.find(|folder| lost.get(folder) == held.get(folder)) {
            Some(folder) => empty_folders.entry(folder).or_default().add(reason),
            None => items.push(ImportBlockedItem {
                path: file.shown(),
                reason,
                files: None,
            }),
        }
    }
    items.extend(empty_folders.into_iter().filter_map(|(folder, reasons)| {
        Some(ImportBlockedItem {
            path: folder.shown(),
            reason: reasons.most_common()?,
            files: Some(reasons.total()),
        })
    }));
    items.sort_by(|a, b| a.path.cmp(&b.path));
    items.truncate(IMPORT_BLOCKED_LIST_MAX);
    ImportUnreadable {
        count: failed.len(),
        items,
    }
}

/// A file or folder of an import as its names read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(super) struct ListedPath<'a> {
    /// The name of the chosen folder it is in, or is.
    chosen: Option<&'a str>,
    /// Its path from that folder; `""` is the folder itself.
    raw: &'a str,
}

impl<'a> ListedPath<'a> {
    /// What is in no chosen folder: a chosen file, or what an archive holds.
    pub(super) fn from_top(raw: &'a str) -> Self {
        Self { chosen: None, raw }
    }

    /// The folders above it, from the top down; the chosen one is the first.
    fn folders_above(self) -> impl Iterator<Item = Self> {
        let Self { chosen, raw } = self;
        chosen
            .map(|_| "")
            .into_iter()
            .chain(raw.match_indices('/').map(move |(at, _)| &raw[..at]))
            .map(move |raw| Self { chosen, raw })
    }

    fn shown(self) -> String {
        shown_path(self.chosen, self.raw)
    }
}

/// `raw` as the person finds it: under the name of the folder they chose, or
/// as it is when they chose none. `""` is that folder itself.
fn shown_path(chosen: Option<&str>, raw: &str) -> String {
    match chosen {
        Some(name) if raw.is_empty() => name.to_string(),
        Some(name) => format!("{}/{raw}", name.trim_end_matches('/')),
        None => raw.to_string(),
    }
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
    settings: VaultSettings,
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
    let vault_id = settings.vault.id.clone();
    Job::run(job_id, JobKind::VaultImport, Some(&vault_id), |job| {
        let mut planned = plan_os_path(source)?;
        // A refused import makes no vault.
        ready_to_copy(root, &mut planned, blocked_items)?;
        let renamed = planned.renamed();
        let mut unreadable = ImportUnreadable::default();
        let mut changed = 0;
        // A stop before the copy keeps every file out.
        let mut not_reached = planned.file_count();
        let filled = fill_new_vault(root, settings, new_password, cost, job, |id| {
            let ingested = ingest_planned(root, id, &planned, import_slots(), job)?;
            // The stop answers through the unfinished fill, which keeps or
            // removes the vault. The files already left out, and the counts
            // of those that changed and of those the stop kept out, ride on
            // the answer.
            unreadable = ingested.unreadable;
            changed = ingested.changed;
            not_reached = ingested.not_reached;
            if ingested.stopped {
                return Err(UprivError::JobStopped);
            }
            if let Some(welcome) = welcome {
                seal_welcome_if_absent(root, id, welcome)?;
            }
            Ok(())
        })?;
        planned.blocked.log_left_out();
        log_count("import_renamed", renamed);
        log_count("import_changed", changed);
        Ok(ImportedVault {
            left_out: planned.blocked.count(),
            renamed,
            changed,
            unreadable,
            not_reached,
            ..filled
        })
    })
}

/// Log `event` for `count` files of an import, when any: the count only, never
/// a name.
pub(super) fn log_count(event: &str, count: usize) {
    if count > 0 {
        log_event(
            LogLevel::Info,
            event,
            &[("count", count.to_string().as_str())],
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

/// Stream `file`, one document, into the open vault (a phone's import
/// session, or its file manager, which open it by its content URI), staged
/// for the next index seal like every file import, as the job `job_id`. It
/// lands under `name` made portable in the folder `parent_ui`, or under the
/// first free name there, which the answer gives. A stop leaves no file: the
/// document enters the index only once its blob is written, and a stop
/// deletes that blob. A crash leaves it for the next open to move to
/// `unclaimed/`.
///
/// Its folder must already be in the vault: the file manager creates it
/// first, and an import session adds every folder before the files. A folder
/// deleted meanwhile refuses the document (`VaultPathNotFound`) and stays gone.
/// A read of the document that fails is `ImportSourceUnreadable`, with why,
/// so it is told from a failure of the vault.
pub fn ingest_import_file(
    root: &DataFolder,
    vault_id: &str,
    parent_ui: &str,
    name: &str,
    mut file: std::fs::File,
    job_id: &str,
) -> Result<ImportedFile> {
    let size_hint = file.metadata().map_or(0, |meta| meta.len());
    let before = SourceStamp::of(file.metadata());
    #[cfg(test)]
    note_copy_begins();
    ingest_reader(
        root,
        vault_id,
        parent_ui,
        name,
        &mut file,
        size_hint,
        |file| before.changed(file.metadata()),
        job_id,
    )
}

/// [`ingest_import_file`], from what `reader` reads. `changed` tells, once it
/// was read, whether another program wrote to it meanwhile.
#[allow(clippy::too_many_arguments)]
fn ingest_reader<R: Read>(
    root: &DataFolder,
    vault_id: &str,
    parent_ui: &str,
    name: &str,
    reader: &mut R,
    size_hint: u64,
    changed: impl FnOnce(&R) -> bool,
    job_id: &str,
) -> Result<ImportedFile> {
    Job::run(job_id, JobKind::FileImport, Some(vault_id), |job| {
        fs_import_reader(
            root,
            vault_id,
            parent_ui,
            name,
            size_hint,
            reader,
            |reader| changed(reader),
            job,
        )
        .or_else(|error| match error {
            UprivError::ImportSourceUnreadable { .. } => Err(error),
            _ => job.import_write(Err(error)),
        })
    })
}

/// [`ingest_import_file`] with a document in RAM. Answers the path it took.
#[cfg(test)]
pub(crate) fn ingest_import_reader(
    root: &DataFolder,
    vault_id: &str,
    parent_ui: &str,
    name: &str,
    reader: &mut impl Read,
    size_hint: u64,
    job_id: &str,
) -> Result<String> {
    let changed = |_: &_| false;
    ingest_reader(
        root, vault_id, parent_ui, name, reader, size_hint, changed, job_id,
    )
    .map(|file| file.path)
}

/// Drop the import of a new vault that has not finished, without flushing a
/// backup, then delete the vault: a phone's picked folder, when no file got
/// in. Only a vault an import is filling goes: one whose `vault_settings.toml` holds
/// `[importing]`, or whose create is recorded as unfinished. Any other vault,
/// open or closed, is refused (`VaultNotImporting`) and left as it is. A
/// vault already gone leaves only its record to drop.
pub fn abort_import_vault(root: &DataFolder, vault_id: &str) -> Result<()> {
    let vault_dir = root.vault_dir(vault_id)?;
    if vault_dir.host_is_dir()
        && !crate::settings::load_vault_settings(&vault_dir)
            .is_ok_and(|settings| settings.importing.is_some())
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
    use crate::test_support::{open_vault_files, wait_for_files, FAST_KDF};
    use crate::vault::fs::STAGED_IMPORT_WAVE;
    use crate::vault::import_line::LINE_FILES;

    fn settings() -> VaultSettings {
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
        .expect("settings")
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
            settings(),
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
            settings(),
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
            settings(),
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

    /// Windows reads `a.` as `a` in a path that is not exact.
    #[cfg(windows)]
    #[test]
    fn a_file_whose_name_ends_in_a_dot_goes_in_with_what_it_holds() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let album = _tmp.path().join("album");
        std::fs::create_dir(&album).unwrap();
        for name in ["a", "a."] {
            std::fs::write(crate::host_fs::exact_path(&album).join(name), name).unwrap();
        }
        assert_eq!(import(&root, &album).unwrap().renamed, 1);
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        // No name of a vault ends in a dot, so the second one takes a number.
        for (path, held) in [("/a", "a"), ("/a_2", "a.")] {
            let read = crate::vault::fs::fs_read_file(&root, "notes", path).unwrap();
            assert_eq!(read, held.as_bytes(), "{path}");
        }
        crate::close_vault(&root, "notes").unwrap();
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
        assert_eq!(list.count(), IMPORT_BLOCKED_LIST_MAX + 3);
        let (count, items) = blocked(list.ask(BlockedItems::Refuse).unwrap_err());
        assert_eq!(count, IMPORT_BLOCKED_LIST_MAX + 3);
        assert_eq!(items.len(), IMPORT_BLOCKED_LIST_MAX);
        assert!(items.windows(2).all(|pair| pair[0].0 < pair[1].0));
    }

    #[test]
    fn blocked_items_ask_unless_left_out_with_something_left() {
        let mut none = Blocked::default();
        none.ask(BlockedItems::Refuse).unwrap();

        let list = || {
            let mut list = Blocked::default();
            list.add("Docs/a".into(), ImportBlockReason::Locked);
            // One whose name does not read is counted, and named by no line.
            list.add_unnamed(ImportBlockReason::Damaged);
            list
        };
        list().ask(BlockedItems::LeaveOut).unwrap();
        assert_eq!(
            blocked(list().ask(BlockedItems::Refuse).unwrap_err()),
            (2, vec![("Docs/a".into(), ImportBlockReason::Locked)])
        );
        // Nothing would be left without them, so leaving them out asks too.
        let mut whole = list();
        whole.whole = true;
        let error = whole.ask(BlockedItems::LeaveOut).unwrap_err();
        assert!(
            matches!(
                error,
                UprivError::ImportBlocked {
                    count: 2,
                    whole: true,
                    ..
                }
            ),
            "{error:?}"
        );
    }

    #[test]
    fn the_log_counts_items_by_reason_and_names_none() {
        use ImportBlockReason::{Damaged, Locked};
        let counts: ReasonCounts = [Damaged, Locked, Damaged].into_iter().collect();
        assert_eq!(
            counts.fields(),
            [
                ("count", "3".into()),
                ("damaged", "2".into()),
                ("locked", "1".into()),
            ]
        );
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

    #[test]
    fn a_file_gone_since_the_walk_is_left_out_named_and_the_copy_goes_on() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let dir = _tmp.path().join("Album");
        fs::create_dir_all(&dir).unwrap();
        for name in ["a.txt", "b.txt", "c.txt", "d.txt"] {
            fs::write(dir.join(name), name.as_bytes()).unwrap();
        }
        let planned = plan_os_path(&dir).unwrap();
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
        assert_eq!(open_vault_files(&root, "notes"), ["a.txt", "c.txt"]);
        abort_import_vault(&root, "notes").unwrap();
    }

    /// Stop the job of this test's copy at the `count`th file it leaves out,
    /// once the vault holds `files` files.
    fn stop_at_left_out(root: &DataFolder, count: usize, files: usize) {
        let root = root.clone();
        let mut seen = 0;
        LEFT_OUT_HOOK.set(Some(Box::new(move |job| {
            seen += 1;
            if seen == count {
                wait_for_files(&root, "notes", files);
                job.stop_flag().store(true, Ordering::Relaxed);
            }
        })));
    }

    #[test]
    fn a_stop_names_a_file_already_left_out_and_counts_the_ones_not_started() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let dir = _tmp.path().join("Album");
        fs::create_dir_all(&dir).unwrap();
        for name in ["a.txt", "b.txt", "c.txt", "d.txt"] {
            fs::write(dir.join(name), name.as_bytes()).unwrap();
        }
        let planned = plan_os_path(&dir).unwrap();
        // The walk opens no file, so this fails once the copy has begun.
        fs::remove_file(dir.join("a.txt")).unwrap();
        ingest_session(&root);
        stop_at_left_out(&root, 1, 0);

        let ingested = ingest_planned(&root, "notes", &planned, 1, &Job::untracked()).unwrap();
        assert!(ingested.stopped);
        assert_eq!(ingested.unreadable.count, 1);
        assert_eq!(
            ingested.unreadable.items,
            [line("Album/a.txt", ImportBlockReason::Missing)]
        );
        assert_eq!(ingested.not_reached, 3, "every file after the one left out");
        assert!(open_vault_files(&root, "notes").is_empty());
        abort_import_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_stop_during_the_second_try_names_every_file_not_retried() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let dir = _tmp.path().join("Album");
        fs::create_dir_all(&dir).unwrap();
        for name in ["a.txt", "b.txt", "c.txt", "d.txt"] {
            fs::write(dir.join(name), name.as_bytes()).unwrap();
        }
        let planned = plan_os_path(&dir).unwrap();
        for name in ["a.txt", "c.txt"] {
            fs::remove_file(dir.join(name)).unwrap();
        }
        ingest_session(&root);
        // Two failures on the first pass, then the first of the second.
        stop_at_left_out(&root, 3, 2);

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
        assert_eq!(ingested.not_reached, 0);
        assert_eq!(open_vault_files(&root, "notes"), ["b.txt", "d.txt"]);
        abort_import_vault(&root, "notes").unwrap();
    }

    /// Write `body` over the file at `path` as another program would, leaving
    /// it a later date.
    fn write_over(path: &Path, body: &[u8]) {
        let mut file = fs::OpenOptions::new().write(true).open(path).unwrap();
        std::io::Write::write_all(&mut file, body).unwrap();
        let later = SystemTime::now() + std::time::Duration::from_secs(5);
        file.set_modified(later).unwrap();
    }

    /// Each file another program wrote to while it was read is in, and
    /// counted; the ones left alone are not.
    #[test]
    fn a_file_that_changes_while_it_is_read_goes_in_and_is_counted() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let dir = _tmp.path().join("Album");
        fs::create_dir_all(&dir).unwrap();
        for name in ["a.txt", "b.txt"] {
            fs::write(dir.join(name), b"older").unwrap();
        }
        let planned = plan_os_path(&dir).unwrap();
        ingest_session(&root);
        // The same length, so only the date tells.
        let open = dir.join("a.txt");
        when_a_copy_begins(move || write_over(&open, b"newer"));

        let ingested = ingest_planned(&root, "notes", &planned, 1, &Job::untracked()).unwrap();
        assert_eq!(ingested.changed, 1);
        assert_eq!(ingested.unreadable.count, 0);
        assert_eq!(open_vault_files(&root, "notes"), ["a.txt", "b.txt"]);
        abort_import_vault(&root, "notes").unwrap();
    }

    #[test]
    fn the_answer_of_a_new_vault_counts_a_file_that_changed_while_it_was_read() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let single = _tmp.path().join("mail.pst");
        fs::write(&single, b"mail").unwrap();
        let open = single.clone();
        when_a_copy_begins(move || write_over(&open, b"mail, and more"));
        let import = |id: &str| {
            let mut settings = settings();
            settings.vault.id = id.into();
            settings.vault.display_name = id.into();
            import_logical_os_path(
                &root,
                settings,
                b"pass-word-ok",
                FAST_KDF,
                &single,
                None,
                BlockedItems::Refuse,
                &job(),
            )
            .unwrap()
        };
        assert_eq!(import("notes").changed, 1);
        assert_eq!(import("again").changed, 0);
    }

    #[test]
    fn a_document_tells_whether_it_changed_while_it_was_read() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        ingest_session(&root);
        let source = _tmp.path().join("notes.db");
        fs::write(&source, b"rows").unwrap();
        let import = || {
            let file = std::fs::File::open(&source).unwrap();
            ingest_import_file(&root, "notes", "/", "notes.db", file, &job()).unwrap()
        };
        let whole = import();
        assert_eq!((whole.path.as_str(), whole.changed), ("/notes.db", false));
        let open = source.clone();
        when_a_copy_begins(move || write_over(&open, b"more rows"));
        assert!(import().changed);
        abort_import_vault(&root, "notes").unwrap();
    }

    /// What tells no size and date never reads as changed.
    #[test]
    fn a_source_that_tells_no_size_and_date_did_not_change() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("a.txt");
        fs::write(&path, b"a").unwrap();
        let file = || fs::metadata(&path);
        let gone = || Err(std::io::ErrorKind::NotFound.into());
        assert!(!SourceStamp::of(file()).changed(file()));
        assert!(!SourceStamp::of(gone()).changed(file()));
        assert!(!SourceStamp::of(file()).changed(gone()));
        assert!(!SourceStamp::of(fs::metadata(tmp.path())).changed(file()));
        let before = SourceStamp::of(file());
        write_over(&path, b"b");
        assert!(before.changed(file()));
    }

    /// The stop came while the new vault's first unlock ran, so the copy put
    /// no file in: the vault goes, and every file counts as not reached.
    #[test]
    fn a_stop_before_the_first_file_counts_every_file_as_not_reached() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let (dir, files) = album(_tmp.path(), 7);
        let id = job();
        let slow = KdfCost::new(64, 16).unwrap();
        let ended = std::thread::scope(|scope| {
            scope.spawn(|| {
                let importing = |status: crate::session::JobStatus| {
                    status.step == Some(crate::session::JobStep::Importing)
                };
                while !crate::session::job_status(&id).is_some_and(importing) {
                    std::thread::yield_now();
                }
                crate::session::stop_job(&id).unwrap();
            });
            import_logical_os_path(
                &root,
                settings(),
                b"pass-word-ok",
                slow,
                &dir,
                None,
                BlockedItems::Refuse,
                &id,
            )
        })
        .unwrap();
        assert!(ended.stopped);
        assert_eq!(ended.not_reached, files.len());
        assert!(!root.vault_dir("notes").unwrap().host_exists());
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

    /// The vault `notes` made for an import, as a phone's picked folder makes
    /// it (marked `[importing]`), with its import session open.
    fn ingest_session(root: &DataFolder) {
        crate::create_vault_as_job(
            root,
            settings(),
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
        let planned = plan_os_path(source).unwrap();
        Ok(ingest_planned(root, "notes", &planned, workers, &Job::untracked())?.unreadable)
    }

    #[test]
    fn workers_get_every_folder_first_and_seal_the_import_in_waves() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        // More than one seal can name: less than a wave that waits, then a
        // whole group.
        let (dir, files) = album(_tmp.path(), STAGED_IMPORT_WAVE as usize + LINE_FILES);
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
        let planned = plan_os_path(&dir).unwrap();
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
        let planned = plan_os_path(&dir).unwrap();
        let (held, lost) = (&planned.files[1], &planned.files[3]);
        let body = fs::read(&held.source).unwrap();
        fs::remove_file(&held.source).unwrap();
        fs::remove_file(&lost.source).unwrap();
        ingest_session(&root);
        let job = Job::untracked();
        make_folders(&root, "notes", &planned, &job).unwrap();
        let missing = |index| (index, ImportBlockReason::Missing);
        let mut left_out = LeftOut::new();
        let copied = confirm_in_groups(&root, "notes", &job, |line| {
            stream_files(&planned, 1, &mut left_out, line, &job)?;
            assert_eq!(left_out, [missing(1), missing(3)]);
            // Another program let go of one before the second try.
            fs::write(&held.source, &body).unwrap();
            try_again(&planned, &mut left_out, line, &job)
        })
        .unwrap();
        copied.end.unwrap();
        assert_eq!(copied.taken.files, planned.files.len() - 1);
        assert_eq!(left_out, [missing(3)]);
        assert!(open_vault_files(&root, "notes").contains(&held.logical));
        assert!(!open_vault_files(&root, "notes").contains(&lost.logical));
        abort_import_vault(&root, "notes").unwrap();
    }

    #[test]
    fn the_chosen_folder_gone_mid_copy_ends_the_copy_and_halts_the_queue() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let (dir, _) = album(_tmp.path(), 6);
        let planned = plan_os_path(&dir).unwrap();
        // The chosen folder goes after the walk, as a removed drive's does.
        fs::remove_dir_all(&dir).unwrap();
        ingest_session(&root);
        let job = Job::untracked();
        make_folders(&root, "notes", &planned, &job).unwrap();

        let queue = FileQueue::new(&planned.files);
        let copied = confirm_in_groups(&root, "notes", &job, |line| {
            stream_queue(&planned, &queue, line, &job).1
        })
        .unwrap();
        let end = copied.end;
        assert!(matches!(end, Err(UprivError::ImportSourceGone)), "{end:?}");
        assert!(queue.take().is_none(), "the queue is halted for the others");
        abort_import_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_halted_queue_hands_out_no_file() {
        let files: Vec<PlannedFile> = ["a", "b", "c"]
            .into_iter()
            .map(|name| PlannedFile {
                item: 0,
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

    fn planned_item(name: &str, is_file: bool) -> PlannedItem {
        PlannedItem {
            source: Path::new("/nowhere").join(name),
            name: name.into(),
            landing: name.into(),
            is_file,
            blocked: false,
            top: None,
            gone: AtomicBool::new(false),
        }
    }

    /// A plan of the one file `name`, chosen on its own.
    fn plan_of_file(name: &str) -> PlannedOs {
        let mut planned = plan_of(&[""]);
        planned.items[0] = planned_item(name, true);
        planned
    }

    /// A plan of the chosen folder `Album` holding `files`, as the walk makes
    /// one, with no disk behind it.
    fn plan_of(files: &[&str]) -> PlannedOs {
        let mut planned = PlannedOs::new(true);
        planned.items.push(planned_item("Album", false));
        planned.files = files
            .iter()
            .map(|logical| PlannedFile {
                item: 0,
                logical: (*logical).into(),
                raw: (*logical).into(),
                source: PathBuf::from(format!("/nowhere/Album/{logical}")),
                size: 1,
                renamed: false,
            })
            .collect();
        planned
    }

    #[test]
    fn the_highest_folder_with_nothing_in_is_the_line() {
        use ImportBlockReason::{Missing, Permission};
        let planned = plan_of(&["p/x/1", "p/x/2", "p/y/1", "q/1", "q/2", "r"]);
        // Everything under `p` failed, and one file of `q`.
        let failed = [(0, Permission), (1, Permission), (2, Missing), (3, Missing)];
        let lines = planned.unreadable(&failed);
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
            planned.unreadable(&all).items,
            [folder_line("Album", Missing, 6)]
        );
    }

    #[test]
    fn an_archive_s_files_are_named_from_the_top_with_no_folder_above_them() {
        use ImportBlockReason::Damaged;
        let files = ["d/1", "d/2", "e"];
        let files = files.map(ListedPath::from_top);
        let all = files.map(|file| (file, Damaged));
        assert_eq!(
            report_unreadable(files, &all).items,
            [folder_line("d", Damaged, 2), line("e", Damaged)]
        );
    }

    #[test]
    fn a_folder_line_takes_the_reason_most_of_its_files_failed_with() {
        use ImportBlockReason::{Missing, Permission};
        let planned = plan_of(&["d/1", "d/2", "d/3", "e"]);
        let failed = [(0, Missing), (1, Permission), (2, Permission)];
        assert_eq!(
            planned.unreadable(&failed).items,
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
        let lines = planned.unreadable(&failed);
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
        let planned = plan_of_file("photo.jpg");
        let lines = planned.unreadable(&[(0, ImportBlockReason::Permission)]);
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
        let planned = plan_os_path(&dir).unwrap();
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
            blocked(planned.blocked.ask(BlockedItems::Refuse).unwrap_err()),
            (1, vec![("Album/big".into(), ImportBlockReason::TooLarge)])
        );

        // A chosen file is the whole item.
        let mut chosen = plan_of_file("movie.mkv");
        chosen.files[0].size = 5 << 30;
        leave_out_too_large(&mut chosen, largest);
        assert!(chosen.blocked.whole);
    }

    /// A drive with a high limit, or none, still holds no file whose entry its
    /// record cannot.
    #[test]
    fn a_file_whose_record_would_not_hold_its_entry_is_too_large() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        for limit in [u64::MAX, LARGEST_RECORDED_FILE * 2] {
            with_file_limit(limit, || {
                assert_eq!(largest_importable(&root), LARGEST_RECORDED_FILE);
                let past = LARGEST_RECORDED_FILE + 1;
                assert_eq!(
                    import_room(&root, past, 1, past).unwrap(),
                    Some(LARGEST_RECORDED_FILE)
                );
            });
        }
        with_file_limit(u32::MAX.into(), || {
            assert_eq!(largest_importable(&root), largest_storable(u32::MAX.into()));
        });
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
            settings(),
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
        crate::create_vault(&root, settings(), b"pass-word-ok", FAST_KDF).unwrap();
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
        assert!(
            !root.backups_dir("notes").unwrap().host_exists(),
            "creating a vault must not snapshot it"
        );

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
        crate::create_vault(&root, settings(), b"pass-word-ok", FAST_KDF).unwrap();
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
        assert_eq!(open_vault_files(&root, "notes"), ["kept.txt"]);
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
        crate::create_vault(&root, settings(), b"pass-word-ok", FAST_KDF).unwrap();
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
        crate::create_vault(&root, settings(), b"pass-word-ok", FAST_KDF).unwrap();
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
            settings(),
            b"pass-word-ok",
            FAST_KDF,
            None,
            true,
            &job(),
        )
        .unwrap();
        let marked = || {
            crate::settings::load_vault_settings(root.vault_dir("notes").unwrap())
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
            settings(),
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
            crate::settings::load_vault_settings(root.vault_dir("notes").unwrap())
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
        let mut carried = settings();
        carried.deleting = Some(crate::settings::vault_settings::VaultDeletingSection {
            outside_backups: true,
            overwrite: crate::vault::DeleteMode::All,
            identity: None,
        });
        carried.importing = Some(crate::settings::vault_settings::VaultImportingSection {
            started_at: "2026-11-24T00:20:46.000Z".into(),
        });
        crate::create_vault(&root, carried, b"pass-word-ok", FAST_KDF).unwrap();
        let made = crate::settings::load_vault_settings(root.vault_dir("notes").unwrap()).unwrap();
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
            settings(),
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
