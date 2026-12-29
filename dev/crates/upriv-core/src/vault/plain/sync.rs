//! One pass between the store and the plaintext folder.
//!
//! The store is the vault; the folder is a working copy other apps edit. A
//! pass compares both sides with what they looked like after the last pass
//! (the snapshot) and carries each change across: a store change is written
//! to the folder, a folder change is saved into the store. When both sides
//! changed one file, the folder copy is saved under a conflict name and the
//! store copy is written back, so neither edit is lost.
//!
//! Only what another app did may change the store, so a copy proves nothing
//! until the drive says it holds it ([`Landing`]), and a copy with zeros in
//! place of data the vault could not read never replaces that file. Nothing
//! is read from a folder whose drive went away meanwhile. Copies that are
//! gone, empty, or shorter wait for the person when they are most of the
//! folder ([`Loss`]).
//!
//! The scan runs without the session lock. Each step checks again, when it
//! runs, that both sides still look the way the plan saw them. Anything that
//! moved in between is left for the next pass instead of being overwritten.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use sha2::{Digest, Sha256};
use zeroize::Zeroize;

use super::disk::{self, DiskStamp, Scan, Seen};
use super::explorer_previews::ExplorerPreviews;
use super::marker;
use super::names::NameRules;
use super::sweep;
use super::{PlainSession, PlainSyncReport};
use crate::error::{ImportBlockReason, Result, UprivError};
use crate::held_folder::HeldFolder;
use crate::logging::{log_event, LogLevel};
use crate::renames::Renames;
use crate::session::{with_open_session, OpenSession};
use crate::store::{
    child_logical_path, is_reserved_logical, parent_logical, ChunkVersion, RetiredFileChunks,
    VaultIndex, LOGICAL_NAME_MAX,
};
use crate::vault::fs::{
    read_store_range, seal_reader, seal_staged_sync, stage_delete, stage_mkdir, stage_move,
    stage_remove_empty_dir, stage_sealed,
};
use crate::vault::new_files::{flush_files, flush_folders, start_writing, ClosedTogether};
#[cfg(unix)]
use crate::vault::wipe::overwrite_contents;
use crate::vault::wipe::{BATCH_BYTES, BATCH_FILES};
use crate::vault::zip_io::PacedFile;

/// Plaintext copied per session-lock hold while a file is written out.
const EXPORT_PIECE: u64 = 4 * 1024 * 1024;
/// Files saved into the store before the index is sealed once for all of them.
const IMPORT_WAVE: usize = 32;
/// A file whose content changed this recently is probably still being
/// written. A scheduled pass waits for the next pass; an explicit sync or
/// close reads it now (and still checks that its stamp stayed put across the
/// read).
const SETTLE_NANOS: i128 = 2_000_000_000;

/// How one pass runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PassMode {
    /// Background watcher or periodic pass: two-way sync, waits for recent
    /// folder writes to settle.
    Scheduled,
    /// User- or foreground-triggered pass: two-way sync, imports recent
    /// folder writes immediately.
    Immediate,
    /// Closing pass: saves folder changes only, imports immediately.
    Closing,
}

impl PassMode {
    fn is_closing(self) -> bool {
        matches!(self, Self::Closing)
    }

    /// A file last written then waits for a later pass.
    fn waits_for(self, stamp: &DiskStamp, now: i128) -> bool {
        matches!(self, Self::Scheduled) && written_recently(stamp, now)
    }
}

/// A burst of changes at least this large, and more than half the vault, is
/// a mass change: files that got shorter wait for the person as the ones that
/// are gone do, and close pins the backup.
const MASS_CHANGE_MIN: usize = 5;

/// True when `changed` files out of `tracked` look like a deleted or
/// unplugged folder, a cleaner, or ransomware rather than normal editing.
pub(super) fn is_mass_change(changed: usize, tracked: usize) -> bool {
    changed >= MASS_CHANGE_MIN && changed * 2 > tracked
}

/// Identity of one store version of a file. Any write gives a new one; a
/// rename keeps it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(super) struct NodeStamp([u8; 32]);

impl NodeStamp {
    fn of(file_id: &str, size: u64, versions: &[ChunkVersion]) -> Self {
        let mut hasher = Sha256::new();
        hasher.update(file_id.as_bytes());
        hasher.update([0]);
        hasher.update(size.to_le_bytes());
        for version in versions {
            hasher.update(version.as_bytes());
        }
        Self(hasher.finalize().into())
    }
}

/// What a path looked like on both sides after the pass that last synced it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Synced {
    File(SyncedFile),
    Dir,
}

/// A file as the last pass left it: the store version, and its copy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct SyncedFile {
    node: NodeStamp,
    pub(super) disk: DiskStamp,
    /// The drive said it holds the copy. Until then nothing about the copy
    /// changes the store's file, and the next pass writes it again.
    landed: bool,
    /// The copy has zeros where the vault could not read its file, so an edit
    /// of it goes under another name.
    holes: bool,
}

impl SyncedFile {
    /// Whatever its copy differs in from `node` is another app's doing.
    fn is_whole_copy_of(&self, node: NodeStamp) -> bool {
        self.node == node && self.landed && !self.holes
    }
}

/// What became of the copy of a file the store still holds. When most of the
/// folder goes that way at once, it reads as a cleaner, or a drive that lost
/// what it was given, more than as the person's work, so it waits for the
/// person.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Loss {
    /// It is gone.
    Removed,
    /// It became empty or shorter, and looks like this.
    Shrunk(DiskStamp),
}

/// A file of the store as a pass sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct StoreFile {
    node: NodeStamp,
    size: u64,
}

/// One store path as a pass sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Side {
    File(StoreFile),
    Dir,
}

/// Every store path the folder mirrors, folders implied by files included.
fn store_view(index: &VaultIndex) -> HashMap<String, Side> {
    let mut view = HashMap::with_capacity(index.nodes().len());
    for node in index.nodes() {
        if is_reserved_logical(&node.path) {
            continue;
        }
        let side = match node.as_file() {
            Some((file_id, size, versions)) => Side::File(StoreFile {
                node: NodeStamp::of(file_id, size, versions),
                size,
            }),
            None => Side::Dir,
        };
        view.insert(node.path.clone(), side);
        let mut parent = parent_logical(&node.path);
        while let Some(dir) = parent {
            view.entry(dir.to_string()).or_insert(Side::Dir);
            parent = parent_logical(dir);
        }
    }
    view
}

fn node_stamp_at(index: &VaultIndex, path: &str) -> Option<NodeStamp> {
    index.find(path).and_then(|node| {
        node.as_file()
            .map(|(file_id, size, versions)| NodeStamp::of(file_id, size, versions))
    })
}

/// True when no folder above `path` is a file in the store.
fn parents_are_dirs(index: &VaultIndex, path: &str) -> bool {
    let mut current = parent_logical(path);
    while let Some(dir) = current {
        if index.find(dir).is_some_and(|node| !node.is_dir()) {
            return false;
        }
        current = parent_logical(dir);
    }
    true
}

/// A path that is a file on both sides.
#[derive(Debug, Clone)]
struct Pair {
    path: String,
    disk: DiskStamp,
    store: StoreFile,
}

#[derive(Debug, Clone)]
struct Import {
    path: String,
    scanned: DiskStamp,
    /// The store version the plan saw. `None`: the store had no file there.
    replaces: Option<StoreFile>,
}

impl Import {
    fn of(pair: Pair) -> Self {
        Self {
            path: pair.path,
            scanned: pair.disk,
            replaces: Some(pair.store),
        }
    }

    /// The store's file would become empty or shorter.
    fn shrinks(&self) -> bool {
        self.replaces
            .is_some_and(|store| self.scanned.len < store.size)
    }
}

#[derive(Debug, Clone)]
struct Export {
    path: String,
    store: StoreFile,
    /// The folder copy this write replaces. `None`: the name must be free.
    replace: Option<DiskStamp>,
}

impl Export {
    /// Write the store's file over its copy.
    fn over(pair: Pair) -> Self {
        Self {
            path: pair.path,
            store: pair.store,
            replace: Some(pair.disk),
        }
    }
}

#[derive(Debug, Clone)]
struct Move {
    from: String,
    to: String,
    node: NodeStamp,
    /// Store moves: the stamp at `to`. Folder moves: the stamp at `from`.
    disk: DiskStamp,
}

#[derive(Debug, Default)]
struct Plan {
    conflicts: Vec<Pair>,
    /// Files whose size is the store's and whose stamp is not the last one,
    /// or, at a close, tells no date: only their bytes say whether they
    /// changed. A date alone, new file numbers after exFAT dropped its cache,
    /// or new permissions change nothing in the store.
    compare: Vec<Pair>,
    store_dirs: Vec<String>,
    store_moves: Vec<Move>,
    imports: Vec<Import>,
    folder_dirs: Vec<String>,
    folder_moves: Vec<Move>,
    exports: Vec<Export>,
    store_deletes: Vec<(String, NodeStamp)>,
    store_dir_deletes: Vec<String>,
    folder_deletes: Vec<(String, DiskStamp)>,
    folder_dir_deletes: Vec<String>,
    adopt: Vec<String>,
    forget: Vec<String>,
    hold: Vec<(String, Loss)>,
    unhold: Vec<String>,
    unwritable: u32,
    retry: u32,
    mismatched: u32,
}

fn depth(path: &str) -> usize {
    path.bytes().filter(|byte| *byte == b'/').count()
}

fn tracked_files(synced: &HashMap<String, Synced>) -> usize {
    synced
        .values()
        .filter(|entry| matches!(entry, Synced::File(_)))
        .count()
}

/// Decide what this pass does. `mode` controls whether store changes are
/// exported and whether recent folder writes wait to settle. `now` is in
/// nanoseconds since the Unix epoch, like [`DiskStamp::modified`].
fn plan(
    view: &HashMap<String, Side>,
    session: &PlainSession,
    scan: &Scan,
    mode: PassMode,
    now: i128,
) -> Plan {
    let closing = mode.is_closing();
    let mut plan = Plan::default();
    let synced = &session.synced;
    let mut paths: BTreeSet<&str> = BTreeSet::new();
    paths.extend(view.keys().map(String::as_str));
    paths.extend(scan.entries.keys().map(String::as_str));
    paths.extend(synced.keys().map(String::as_str));
    // A file sent to the folder keeps its place there when the app renames it.
    let renamed: HashSet<NodeStamp> = synced
        .iter()
        .filter(|(path, _)| !view.contains_key(path.as_str()))
        .filter_map(|(_, entry)| match entry {
            Synced::File(file) => Some(file.node),
            Synced::Dir => None,
        })
        .collect();

    let mut gone_from_folder: Vec<(String, SyncedFile)> = Vec::new();
    let mut gone_from_store: Vec<(String, SyncedFile)> = Vec::new();
    let mut folder_dir_gone: Vec<String> = Vec::new();
    let mut store_dir_gone: Vec<String> = Vec::new();

    for path in paths {
        let store = view.get(path).copied();
        let folder = scan.entries.get(path).copied();
        let last = synced.get(path).copied();
        match (store, folder) {
            (Some(Side::File(store)), Some(Seen::File(disk))) => {
                let pair = Pair {
                    path: path.to_string(),
                    disk,
                    store,
                };
                let last = match last {
                    Some(Synced::File(last)) => Some(last),
                    _ => None,
                };
                let whole = last.is_some_and(|last| last.is_whole_copy_of(store.node));
                match last.filter(|last| last.disk == disk) {
                    Some(last) if last.node != store.node || !last.landed => {
                        if !closing {
                            plan.exports.push(Export::over(pair));
                        }
                    }
                    Some(_) if !closing || !disk.undated() => {}
                    _ if whole && disk.len == store.size => plan.compare.push(pair),
                    _ if whole => plan.imports.push(Import::of(pair)),
                    // An empty copy has nothing of its own to keep, once no
                    // app is about to write it.
                    _ if disk.len == 0 && store.size > 0 => {
                        if closing {
                            plan.hold.push((pair.path, Loss::Shrunk(disk)));
                        } else if written_recently(&disk, now) {
                            plan.retry += 1;
                        } else {
                            plan.exports.push(Export::over(pair));
                        }
                    }
                    _ => plan.conflicts.push(pair),
                }
            }
            (Some(Side::File(store)), None) => {
                if scan.unknown(path) {
                    continue;
                }
                match last {
                    Some(Synced::File(last)) if last.node == store.node && last.landed => {
                        gone_from_folder.push((path.to_string(), last));
                    }
                    _ if !closing
                        && (last.is_some()
                            || session.wants(path)
                            || renamed.contains(&store.node)) =>
                    {
                        plan.exports.push(Export {
                            path: path.to_string(),
                            store,
                            replace: None,
                        });
                    }
                    _ => {}
                }
            }
            (None, Some(Seen::File(disk))) => match last {
                Some(Synced::File(last)) if last.disk == disk => {
                    gone_from_store.push((path.to_string(), last));
                }
                _ => plan.imports.push(Import {
                    path: path.to_string(),
                    scanned: disk,
                    replaces: None,
                }),
            },
            (Some(Side::Dir), Some(Seen::Dir)) => {
                if last != Some(Synced::Dir) {
                    plan.adopt.push(path.to_string());
                }
            }
            (Some(Side::Dir), None) => {
                if scan.unknown(path) {
                    continue;
                }
                if last == Some(Synced::Dir) {
                    folder_dir_gone.push(path.to_string());
                } else if !closing && session.wants(path) {
                    plan.folder_dirs.push(path.to_string());
                }
            }
            (None, Some(Seen::Dir)) => {
                if last == Some(Synced::Dir) {
                    store_dir_gone.push(path.to_string());
                } else {
                    plan.store_dirs.push(path.to_string());
                }
            }
            (None, None) => {
                if last.is_some() {
                    plan.forget.push(path.to_string());
                }
            }
            // A file on one side and a folder on the other is left alone.
            (Some(Side::File(_)), Some(Seen::Dir)) | (Some(Side::Dir), Some(Seen::File(_))) => {
                plan.mismatched += 1;
            }
        }
    }

    match_folder_moves(&mut plan, &mut gone_from_folder, view);
    match_store_moves(&mut plan, &mut gone_from_store, scan);

    settle_losses(&mut plan, gone_from_folder, session, mode, now);
    plan.folder_deletes = gone_from_store
        .into_iter()
        .map(|(path, last)| (path, last.disk))
        .collect();

    resolve_store_dir_deletes(&mut plan, folder_dir_gone, view, session, closing);
    resolve_folder_dir_deletes(&mut plan, store_dir_gone, scan);

    let settled = |stamp: &DiskStamp| !mode.waits_for(stamp, now);
    let read = |plan: &Plan| plan.imports.len() + plan.compare.len() + plan.conflicts.len();
    let before = read(&plan);
    plan.imports.retain(|import| settled(&import.scanned));
    plan.compare.retain(|pair| settled(&pair.disk));
    plan.conflicts.retain(|pair| settled(&pair.disk));
    plan.retry += (before - read(&plan)) as u32;
    drop_unwritable(&mut plan, scan, &session.rules);

    let shallow_first = |a: &String, b: &String| depth(a).cmp(&depth(b)).then_with(|| a.cmp(b));
    plan.store_dirs.sort_by(shallow_first);
    plan.store_dirs.dedup();
    plan.folder_dirs.sort_by(shallow_first);
    plan.folder_dirs.dedup();
    plan.store_dir_deletes.sort_by(|a, b| shallow_first(b, a));
    plan.folder_dir_deletes.sort_by(|a, b| shallow_first(b, a));
    plan
}

/// Take the files whose copies are gone from the store, and the ones that
/// became empty or shorter in, or hold them for the person: when the copies
/// that are gone or empty are more than half of what the folder held, and
/// with the shorter ones in a mass change. A file that arrived with holes is
/// never deleted without asking. One that was held stays so while its copy
/// still looks the same. A close has nobody to ask: a shorter copy is saved
/// under another name, and the store keeps its file whatever else was held.
fn settle_losses(
    plan: &mut Plan,
    gone: Vec<(String, SyncedFile)>,
    session: &PlainSession,
    mode: PassMode,
    now: i128,
) {
    let mut still_held: HashSet<String> = HashSet::new();
    let mut removed = Vec::new();
    for (path, last) in gone {
        if session.held.get(&path) == Some(&Loss::Removed) {
            still_held.insert(path);
        } else if session.accepted.get(&path) == Some(&Loss::Removed) {
            plan.store_deletes.push((path, last.node));
        } else {
            removed.push((path, last));
        }
    }
    let mut shrunk = Vec::new();
    let mut hold = Vec::new();
    for import in std::mem::take(&mut plan.imports) {
        let loss = Some(Loss::Shrunk(import.scanned));
        if !import.shrinks() || session.accepted.get(&import.path).copied() == loss {
            plan.imports.push(import);
        } else if session.held.get(&import.path).copied() == loss {
            hold.push(import);
        } else {
            shrunk.push(import);
        }
    }
    let emptied = shrunk
        .iter()
        .filter(|import| import.scanned.len == 0)
        .count();
    let tracked = tracked_files(&session.synced);
    let mass = is_mass_change(removed.len() + shrunk.len(), tracked);
    let most = mass || (removed.len() + emptied) * 2 > tracked;
    for (path, last) in removed {
        if most || last.holes {
            plan.hold.push((path, Loss::Removed));
        } else {
            plan.store_deletes.push((path, last.node));
        }
    }
    for import in shrunk {
        let lost = mass || (most && import.scanned.len == 0);
        if lost && !mode.waits_for(&import.scanned, now) {
            hold.push(import);
        } else {
            plan.imports.push(import);
        }
    }
    for import in hold {
        let loss = Loss::Shrunk(import.scanned);
        match import.replaces {
            Some(store) if mode.is_closing() && import.scanned.len > 0 => {
                plan.conflicts.push(Pair {
                    path: import.path,
                    disk: import.scanned,
                    store,
                });
            }
            _ if session.held.get(&import.path) == Some(&loss) => {
                still_held.insert(import.path);
            }
            _ => plan.hold.push((import.path, loss)),
        }
    }
    plan.unhold = session
        .held
        .keys()
        .filter(|path| !still_held.contains(*path))
        .cloned()
        .collect();
}

/// The content or the attributes changed within the settle window, by
/// either clock. A time in the future is not "recent": it never settles.
fn written_recently(stamp: &DiskStamp, now: i128) -> bool {
    let last = stamp.modified.max(stamp.changed);
    (now - last).abs() < SETTLE_NANOS
}

fn unix_nanos_now() -> i128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_nanos() as i128)
}

/// Positions of the entries whose key no other entry shares.
fn unique_keys<K: Eq + std::hash::Hash>(
    keys: impl Iterator<Item = Option<K>>,
) -> HashMap<K, usize> {
    let mut seen: HashMap<K, Option<usize>> = HashMap::new();
    for (index, key) in keys.enumerate() {
        if let Some(key) = key {
            seen.entry(key)
                .and_modify(|slot| *slot = None)
                .or_insert(Some(index));
        }
    }
    seen.into_iter()
        .filter_map(|(key, slot)| slot.map(|index| (key, index)))
        .collect()
}

fn move_key(stamp: &DiskStamp) -> Option<((u64, u64), u64, i128)> {
    stamp.inode.map(|inode| (inode, stamp.len, stamp.modified))
}

/// A file that left one folder path and appeared at another with the same
/// file number, length, and write time was moved: the store renames it.
fn match_folder_moves(
    plan: &mut Plan,
    gone: &mut Vec<(String, SyncedFile)>,
    view: &HashMap<String, Side>,
) {
    let sources = unique_keys(gone.iter().map(|(_, last)| move_key(&last.disk)));
    if sources.is_empty() {
        return;
    }
    let candidates = unique_keys(plan.imports.iter().map(|import| {
        (import.replaces.is_none() && !view.contains_key(&import.path))
            .then(|| move_key(&import.scanned))
            .flatten()
    }));
    let mut taken = HashSet::new();
    let mut moved_imports = HashSet::new();
    for (key, target) in candidates {
        let Some(&source) = sources.get(&key) else {
            continue;
        };
        let (from, last) = &gone[source];
        let import = &plan.imports[target];
        plan.store_moves.push(Move {
            from: from.clone(),
            to: import.path.clone(),
            node: last.node,
            disk: import.scanned,
        });
        taken.insert(source);
        moved_imports.insert(target);
    }
    retain_unmarked(&mut plan.imports, &moved_imports);
    retain_unmarked(gone, &taken);
    plan.store_moves.sort_by(|a, b| a.to.cmp(&b.to));
}

/// A store file renamed in the app keeps its blob, so its stamp moves with
/// it: the folder copy is renamed instead of written again.
fn match_store_moves(plan: &mut Plan, gone: &mut Vec<(String, SyncedFile)>, scan: &Scan) {
    let sources = unique_keys(gone.iter().map(|(_, last)| Some(last.node)));
    if sources.is_empty() {
        return;
    }
    let candidates = unique_keys(plan.exports.iter().map(|export| {
        (export.replace.is_none() && !scan.entries.contains_key(&export.path))
            .then_some(export.store.node)
    }));
    let mut taken = HashSet::new();
    let mut moved_exports = HashSet::new();
    for (node, target) in candidates {
        let Some(&source) = sources.get(&node) else {
            continue;
        };
        let (from, last) = &gone[source];
        plan.folder_moves.push(Move {
            from: from.clone(),
            to: plan.exports[target].path.clone(),
            node,
            disk: last.disk,
        });
        taken.insert(source);
        moved_exports.insert(target);
    }
    retain_unmarked(&mut plan.exports, &moved_exports);
    retain_unmarked(gone, &taken);
    plan.folder_moves.sort_by(|a, b| a.to.cmp(&b.to));
}

fn retain_unmarked<T>(items: &mut Vec<T>, marked: &HashSet<usize>) {
    let mut index = 0;
    items.retain(|_| {
        let keep = !marked.contains(&index);
        index += 1;
        keep
    });
}

/// A folder another app removed leaves the store only when nothing under it
/// stays there. Otherwise it is made again in the folder.
fn resolve_store_dir_deletes(
    plan: &mut Plan,
    gone: Vec<String>,
    view: &HashMap<String, Side>,
    session: &PlainSession,
    closing: bool,
) {
    if gone.is_empty() {
        return;
    }
    let leaving: HashSet<&str> = plan
        .store_deletes
        .iter()
        .map(|(path, _)| path.as_str())
        .chain(gone.iter().map(String::as_str))
        .chain(plan.store_moves.iter().map(|moved| moved.from.as_str()))
        .collect();
    let mut kept = Vec::new();
    for dir in &gone {
        let survives = view
            .keys()
            .any(|path| disk::is_under(path, dir) && !leaving.contains(path.as_str()));
        if survives {
            kept.push(dir.clone());
        } else {
            plan.store_dir_deletes.push(dir.clone());
        }
    }
    if !session.whole {
        // Files never sent keep it in the store. It stays out of the folder.
        plan.forget.extend(kept);
    } else if !closing {
        plan.folder_dirs.extend(kept);
    }
}

/// A folder the app removed leaves the disk only when the folder holds
/// nothing else under it. Otherwise the store gets the folder back.
fn resolve_folder_dir_deletes(plan: &mut Plan, gone: Vec<String>, scan: &Scan) {
    if gone.is_empty() {
        return;
    }
    let leaving: HashSet<&str> = plan
        .folder_deletes
        .iter()
        .map(|(path, _)| path.as_str())
        .chain(gone.iter().map(String::as_str))
        .chain(plan.folder_moves.iter().map(|moved| moved.from.as_str()))
        .collect();
    for dir in &gone {
        let survives = scan
            .entries
            .keys()
            .any(|path| disk::is_under(path, dir) && !leaving.contains(path.as_str()));
        if survives {
            plan.store_dirs.push(dir.clone());
        } else {
            plan.folder_dir_deletes.push(dir.clone());
        }
    }
}

/// Names the folder cannot hold, or that it would treat as an entry already
/// there or as another name this pass writes, are not written.
fn drop_unwritable(plan: &mut Plan, scan: &Scan, rules: &NameRules) {
    let mut claimed: HashMap<String, String> = scan
        .entries
        .keys()
        .map(|path| (rules.fold_path(path), path.clone()))
        .collect();
    let mut writable = |path: &str| {
        if !rules.allows_path(path) {
            return false;
        }
        match claimed.entry(rules.fold_path(path)) {
            std::collections::hash_map::Entry::Occupied(owner) => owner.get() == path,
            std::collections::hash_map::Entry::Vacant(slot) => {
                slot.insert(path.to_string());
                true
            }
        }
    };
    let before = plan.exports.len() + plan.folder_dirs.len() + plan.folder_moves.len();
    plan.folder_dirs.retain(|dir| writable(dir));
    plan.folder_moves.retain(|moved| writable(&moved.to));
    plan.exports.retain(|export| writable(&export.path));
    let after = plan.exports.len() + plan.folder_dirs.len() + plan.folder_moves.len();
    plan.unwritable += (before - after) as u32;
}

/// How one write to the folder ended.
enum Step {
    Done,
    /// The file or the store moved on since the plan; the next pass sees it.
    Changed,
    /// The folder refused the write.
    Refused,
}

/// Copies this pass put in the folder that the drive has not said it holds,
/// and the folders that name them.
#[derive(Default)]
struct Landing {
    files: Vec<(String, DiskStamp)>,
    bytes: u64,
    folders: BTreeSet<PathBuf>,
}

/// Everything a pass needs while it runs.
struct Pass<'a> {
    dir: &'a Path,
    folder: &'a Path,
    anchor: &'a HeldFolder,
    bridge: bool,
    cancel: &'a AtomicBool,
    report: PlainSyncReport,
    landing: Landing,
    retired: Vec<RetiredFileChunks>,
    staged: usize,
    /// Paths other apps changed or removed during this pass.
    touched: Vec<String>,
    added: u32,
    changed: u32,
    removed: u32,
}

impl Pass<'_> {
    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }

    fn os(&self, path: &str) -> PathBuf {
        disk::os_path(self.folder, path)
    }

    /// The folder's path still leads to it, and its drive never went away.
    fn in_place(&self) -> bool {
        self.anchor.ensure_same().is_ok()
    }

    /// The folder holds the copy `disk` of `node` at `path`, put there by this
    /// pass. It lands with the others.
    fn put(&mut self, path: &str, node: NodeStamp, disk: DiskStamp, holes: bool) -> Result<()> {
        self.with_plain(|session| {
            let file = SyncedFile {
                node,
                disk,
                landed: false,
                holes,
            };
            plain_mut(session)
                .synced
                .insert(path.to_string(), Synced::File(file));
            Ok(())
        })?;
        self.landing.files.push((path.to_string(), disk));
        self.landing.bytes = self.landing.bytes.saturating_add(disk.len);
        self.named_beside(&self.os(path));
        if self.landing.files.len() >= BATCH_FILES || self.landing.bytes >= BATCH_BYTES {
            self.land()?;
        }
        Ok(())
    }

    /// The folder that holds `os` names it from this pass on.
    fn named_beside(&mut self, os: &Path) {
        if let Some(parent) = os.parent() {
            self.landing.folders.insert(parent.to_path_buf());
        }
    }

    /// Put the copies that wait, and the folders that name them, on the drive.
    /// From here on what happens to them is another app's doing. A stop and a
    /// failure leave them as they are: a later pass writes them again.
    fn land(&mut self) -> Result<()> {
        let Landing { files, folders, .. } = std::mem::take(&mut self.landing);
        if self.cancelled() || (files.is_empty() && folders.is_empty()) {
            return Ok(());
        }
        let mut landed = Vec::with_capacity(files.len());
        let mut open = ClosedTogether(Vec::with_capacity(files.len()));
        for (path, disk) in files {
            match disk::open_to_flush(&self.os(&path)) {
                Ok(file) => {
                    open.0.push(file);
                    landed.push((path, disk));
                }
                Err(error) => {
                    self.anchor.note_error(&error);
                    self.report.retry += 1;
                }
            }
        }
        let cancel = self.cancel;
        let go_on = || {
            if cancel.load(Ordering::Relaxed) {
                return Err(UprivError::JobStopped);
            }
            Ok(())
        };
        let files: Vec<&crate::host_fs::File> = open.0.iter().collect();
        match flush_files(&files, &go_on).and_then(|()| flush_folders(folders)) {
            Ok(()) => {}
            Err(UprivError::JobStopped) => return Ok(()),
            Err(error) => return Err(error),
        }
        self.with_plain(|session| {
            let synced = &mut plain_mut(session).synced;
            for (path, disk) in &landed {
                if let Some(Synced::File(file)) = synced.get_mut(path) {
                    file.landed |= file.disk == *disk;
                }
            }
            Ok(())
        })
    }

    fn with_plain<T>(&self, f: impl FnOnce(&mut OpenSession) -> Result<T>) -> Result<T> {
        with_open_session(self.dir, |session| {
            if session.plain.is_none() {
                return Err(UprivError::VaultNotOpen(session.vault_id.clone()));
            }
            f(session)
        })
    }

    /// Seal what is staged once a wave is full, or everything with `force`,
    /// also what an earlier pass staged and could not seal.
    fn seal(&mut self, force: bool) -> Result<()> {
        if !force && self.staged < IMPORT_WAVE {
            return Ok(());
        }
        let retired = std::mem::take(&mut self.retired);
        self.with_plain(|session| {
            if session.dirty {
                seal_staged_sync(session, &retired)?;
            }
            Ok(())
        })?;
        self.staged = 0;
        Ok(())
    }
}

/// The store's files at `paths` went back to what the last save holds, or lost
/// their data. The folder may still hold what was lost, so the next pass reads
/// its copies against the store again and saves the ones that differ.
pub(crate) fn read_copies_again(session: &mut OpenSession, paths: &[String]) {
    let Some(plain) = session.plain.as_mut() else {
        return;
    };
    for path in paths {
        if let (Some(Synced::File(file)), Some(node)) = (
            plain.synced.get_mut(path),
            node_stamp_at(&session.index, path),
        ) {
            file.node = node;
            file.disk = file.disk.unread();
        }
    }
}

/// The pass of a close, and one more when its own save lost what it had read
/// ([`read_copies_again`]), since no other follows. A copy that one does not
/// save either stays in the folder.
pub(super) fn run_closing(dir: &Path, hurry: &AtomicBool) -> Result<PlainSyncReport> {
    let first = run(dir, PassMode::Closing, hurry)?;
    let is_unread = |entry: &Synced| matches!(entry, Synced::File(file) if file.disk.is_unread());
    let again = with_open_session(dir, |session| {
        let plain = session.plain.as_ref();
        Ok(plain.is_some_and(|plain| plain.synced.values().any(is_unread)))
    })?;
    if !again {
        return Ok(first);
    }
    let mut last = run(dir, PassMode::Closing, hurry)?;
    last.saved = last.saved.max(first.saved);
    last.conflicts += first.conflicts;
    Ok(last)
}

fn plain_mut(session: &mut OpenSession) -> &mut PlainSession {
    session.plain.as_mut().expect("checked by Pass::with_plain")
}

/// Fails its next read once the pass is cancelled, so one large file cannot
/// hold up a close that was told to hurry.
struct CancelReader<'a, R> {
    inner: R,
    cancel: &'a AtomicBool,
}

impl<R: Read> Read for CancelReader<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.cancel.load(Ordering::Relaxed) {
            return Err(io::Error::other("pass cancelled"));
        }
        self.inner.read(buf)
    }
}

/// What the folder holds, read while it is the one this session filled: its
/// path leads to it before and after, its drive never went away meanwhile,
/// and its marker is this session's. `None` when any of that fails.
fn scan_in_place(
    anchor: &HeldFolder,
    folder: &Path,
    helpers: &[String],
    is_ours: impl Fn(&marker::Marker) -> bool,
) -> Option<Scan> {
    let noted = |error: io::Error| anchor.note_error(&error);
    anchor.ensure_same().ok()?;
    let marker = marker::read(folder).map_err(noted).ok()??;
    if !is_ours(&marker) {
        return None;
    }
    let skip: Vec<&str> = helpers.iter().map(String::as_str).collect();
    let scan = disk::scan(folder, &skip).map_err(noted).ok()?;
    anchor.ensure_same().ok()?;
    Some(scan)
}

/// Run one pass according to `mode`.
pub(super) fn run(dir: &Path, mode: PassMode, cancel: &AtomicBool) -> Result<PlainSyncReport> {
    let closing = mode.is_closing();
    let (folder, anchor, helpers, bridge, token) = with_open_session(dir, |session| {
        let plain = session
            .plain
            .as_ref()
            .ok_or_else(|| UprivError::VaultNotOpen(session.vault_id.clone()))?;
        Ok((
            plain.folder.clone(),
            plain.anchor.clone(),
            plain.helpers.clone(),
            plain.bridge,
            plain.token.clone(),
        ))
    })?;
    let mut report = PlainSyncReport::default();
    let scanned = anchor.as_deref().and_then(|anchor| {
        let is_ours = |marker: &marker::Marker| marker.written_by(&token);
        Some((anchor, scan_in_place(anchor, &folder, &helpers, is_ours)?))
    });
    let Some((anchor, scan)) = scanned else {
        report.folder_missing = true;
        return finish(dir, report, Tally::default());
    };
    report.skipped = scan.skipped + scan.unreadable.len() as u32;
    let now = unix_nanos_now();
    let mut previews = ExplorerPreviews::of(&folder);
    previews.note_scan(&scan);
    previews.note_folders(&folder);
    let plan = with_open_session(dir, |session| {
        if let Some(plain) = session.plain.as_mut() {
            plain.previews.add(previews);
        }
        let view = store_view(&session.index);
        let plain = session
            .plain
            .as_ref()
            .ok_or_else(|| UprivError::VaultNotOpen(session.vault_id.clone()))?;
        Ok(plan(&view, plain, &scan, mode, now))
    })?;
    drop(scan);
    report.unwritable = plan.unwritable;
    report.retry = plan.retry;
    report.skipped += plan.mismatched;

    let mut pass = Pass {
        dir,
        folder: &folder,
        anchor,
        bridge,
        cancel,
        report,
        landing: Landing::default(),
        retired: Vec::new(),
        staged: 0,
        touched: Vec::new(),
        added: 0,
        changed: 0,
        removed: 0,
    };
    let outcome = execute(&mut pass, plan, closing);
    let sealed = pass.seal(true);
    let landed = if closing { Ok(()) } else { pass.land() };
    pass.report.folder_missing = !pass.in_place();
    let tally = Tally {
        touched: std::mem::take(&mut pass.touched),
        added: pass.added,
        changed: pass.changed,
        removed: pass.removed,
    };
    let finished = finish(dir, pass.report, tally);
    outcome.and(sealed).and(landed)?;
    finished
}

/// What other apps did, as one pass saw it.
#[derive(Default)]
struct Tally {
    touched: Vec<String>,
    added: u32,
    changed: u32,
    removed: u32,
}

fn finish(dir: &Path, mut report: PlainSyncReport, tally: Tally) -> Result<PlainSyncReport> {
    let lost = with_open_session(dir, |session| {
        let store_files = session
            .index
            .nodes()
            .iter()
            .filter(|node| node.as_file().is_some() && !is_reserved_logical(&node.path))
            .count();
        let index = &session.index;
        let Some(plain) = session.plain.as_mut() else {
            return Ok(None);
        };
        plain.totals.added += tally.added;
        plain.totals.changed += tally.changed;
        plain.totals.removed += tally.removed;
        plain.touched.extend(tally.touched);
        // A few chosen files in the folder say nothing about the vault's size.
        let tracked = if plain.whole {
            tracked_files(&plain.synced)
        } else {
            store_files
        };
        plain.tracked = plain.tracked.max(tracked);
        plain
            .pending
            .retain(|path| !plain.synced.contains_key(path) && index.find(path).is_some());
        report.held = plain.held.len() as u32;
        let was_missing = plain.last.as_ref().is_some_and(|last| last.folder_missing);
        plain.last = Some(report.clone());
        if plain.listing_changed() {
            session.tree_revision = session.tree_revision.saturating_add(1);
        }
        Ok((report.folder_missing && !was_missing).then(|| session.vault_id.clone()))
    })?;
    if let Some(vault_id) = lost {
        log_event(
            LogLevel::Warn,
            "vault_plain_folder_missing",
            &[("id", vault_id.as_str())],
        );
    }
    Ok(report)
}

fn execute(pass: &mut Pass<'_>, mut plan: Plan, closing: bool) -> Result<()> {
    pass.with_plain(|session| {
        let plain = plain_mut(session);
        // The plan took every answer that still held.
        plain.accepted.clear();
        for path in &plan.unhold {
            plain.held.remove(path);
        }
        plain.held.extend(plan.hold.iter().cloned());
        Ok(())
    })?;
    pass.touched
        .extend(plan.hold.iter().map(|(path, _)| path.clone()));

    for conflict in std::mem::take(&mut plan.conflicts) {
        if pass.cancelled() {
            return Ok(());
        }
        settle_conflict(pass, conflict, closing, &mut plan)?;
    }
    for pair in std::mem::take(&mut plan.compare) {
        if pass.cancelled() {
            return Ok(());
        }
        match compare_content(pass, &pair) {
            Ok(Compared::Same { holes }) => pass.with_plain(|session| {
                if let Some(Synced::File(file)) = plain_mut(session).synced.get_mut(&pair.path) {
                    file.disk = pair.disk;
                    file.holes = holes;
                }
                Ok(())
            })?,
            Ok(Compared::Different) => plan.imports.push(Import::of(pair)),
            Err(_) => pass.report.retry += 1,
        }
    }
    for dir in &plan.store_dirs {
        add_store_dir(pass, dir)?;
    }
    for moved in &plan.store_moves {
        move_in_store(pass, moved)?;
    }
    for import in &plan.imports {
        if pass.cancelled() {
            return Ok(());
        }
        if import_file(pass, import)? {
            if import.replaces.is_some() {
                pass.changed += 1;
            } else {
                pass.added += 1;
            }
        }
        pass.seal(false)?;
    }
    for dir in &plan.folder_dirs {
        if ensure_folder_dirs(pass, dir).is_err() {
            pass.report.unwritable += 1;
        }
    }
    for moved in &plan.folder_moves {
        move_in_folder(pass, moved)?;
    }
    for export in &plan.exports {
        if pass.cancelled() {
            return Ok(());
        }
        match export_file(pass, export)? {
            Step::Done => pass.report.written += 1,
            Step::Changed => pass.report.retry += 1,
            Step::Refused => pass.report.unwritable += 1,
        }
    }
    delete_in_store(pass, &plan.store_deletes, &plan.store_dir_deletes)?;
    delete_in_folder(pass, &plan.folder_deletes, &plan.folder_dir_deletes)?;
    pass.with_plain(|session| {
        let plain = plain_mut(session);
        for path in &plan.adopt {
            plain.synced.insert(path.clone(), Synced::Dir);
        }
        for path in &plan.forget {
            plain.synced.remove(path);
        }
        Ok(())
    })
}

/// Both sides changed one file. Equal bytes are not a conflict. Otherwise the
/// folder copy moves to a conflict name and is saved as a new file, and the
/// store copy is written back under the original name.
fn settle_conflict(
    pass: &mut Pass<'_>,
    conflict: Pair,
    closing: bool,
    plan: &mut Plan,
) -> Result<()> {
    if conflict.disk.len == conflict.store.size {
        match compare_content(pass, &conflict) {
            Ok(Compared::Same { holes }) => {
                return pass.put(&conflict.path, conflict.store.node, conflict.disk, holes);
            }
            Ok(Compared::Different) => {}
            Err(_) => {
                pass.report.retry += 1;
                return Ok(());
            }
        }
    }
    let stamp = conflict_stamp();
    let folder = pass.folder;
    let aside = pass.with_plain(|session| {
        Ok(conflict_name(&conflict.path, &stamp, |candidate| {
            session.index.find(candidate).is_some()
                || !matches!(disk::stamp_at(&disk::os_path(folder, candidate)), Ok(None))
        }))
    })?;
    let from = pass.os(&conflict.path);
    let moved = aside.as_ref().and_then(|aside| {
        let to = pass.os(aside);
        let unchanged =
            matches!(disk::stamp_at(&from), Ok(Some(Seen::File(now))) if now == conflict.disk);
        // One try: a file another program has open waits for the next pass.
        if !unchanged || crate::host_fs::rename_unflushed(&from, &to).is_err() {
            return None;
        }
        // The one copy of what the person wrote until the vault has it. A
        // flush that fails leaves it there all the same.
        let mut renames = Renames::default();
        renames.note(&from, &to);
        let _ = renames.flush();
        match disk::stamp_at(&to) {
            Ok(Some(Seen::File(stamp))) => Some(stamp),
            _ => None,
        }
    });
    let (Some(aside), Some(moved)) = (aside, moved) else {
        pass.report.retry += 1;
        return Ok(());
    };
    pass.report.conflicts += 1;
    pass.with_plain(|session| {
        plain_mut(session).synced.remove(&conflict.path);
        Ok(())
    })?;
    let import = Import {
        path: aside,
        scanned: moved,
        replaces: None,
    };
    if import_file(pass, &import)? {
        pass.changed += 1;
    }
    if !closing {
        plan.exports.push(Export {
            path: conflict.path,
            store: conflict.store,
            replace: None,
        });
    }
    Ok(())
}

/// `2026-10-16 142501`, UTC.
fn conflict_stamp() -> String {
    let (y, mo, d, h, mi, s) = crate::time::utc_ymdhms(crate::time::unix_millis() / 1000);
    format!("{y:04}-{mo:02}-{d:02} {h:02}{mi:02}{s:02}")
}

/// `notes (conflict 2026-10-16 142501).txt` next to `notes.txt`, or the
/// first free of `notes (conflict 2026-10-16 142501_2).txt`, `_3`, … when
/// that is taken. `None` when no free name fits.
fn conflict_name(path: &str, stamp: &str, taken: impl Fn(&str) -> bool) -> Option<String> {
    let (parent, name) = match path.rsplit_once('/') {
        Some((parent, name)) => (parent, name),
        None => ("", path),
    };
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => name.split_at(dot),
        _ => (name, ""),
    };
    (1..=99u32).find_map(|attempt| {
        let suffix = if attempt == 1 {
            format!(" (conflict {stamp})")
        } else {
            format!(" (conflict {stamp}_{attempt})")
        };
        let room = LOGICAL_NAME_MAX.saturating_sub(suffix.len() + ext.len());
        let mut cut = stem.len().min(room);
        while !stem.is_char_boundary(cut) {
            cut -= 1;
        }
        let candidate =
            child_logical_path(parent, &format!("{}{suffix}{ext}", &stem[..cut])).ok()?;
        (!taken(&candidate)).then_some(candidate)
    })
}

/// What a byte for byte look at both sides of a pair says.
enum Compared {
    /// The same bytes. `holes`: some of the store's do not read.
    Same {
        holes: bool,
    },
    Different,
}

/// Compare the folder file with the store version, both of one size, piece by
/// piece until one differs. Missing or damaged parts of the store copy read as
/// the zeros the folder got for them.
fn compare_content(pass: &Pass<'_>, pair: &Pair) -> io::Result<Compared> {
    let StoreFile { node, size } = pair.store;
    let mut file = disk::open_for_import(&pass.os(&pair.path))?;
    let mut ours = vec![0u8; EXPORT_PIECE.min(size) as usize];
    let mut compare = || -> io::Result<Compared> {
        let mut offset = 0u64;
        let mut holes = false;
        while offset < size {
            if pass.cancelled() {
                return Err(io::Error::other("pass cancelled"));
            }
            let len = EXPORT_PIECE.min(size - offset);
            let (mut theirs, unread) = pass
                .with_plain(|session| {
                    if node_stamp_at(&session.index, &pair.path) != Some(node) {
                        return Err(UprivError::VaultPathNotFound(pair.path.clone()));
                    }
                    read_store_range(session, &pair.path, offset, len)
                })
                .map_err(|_| io::Error::other("store copy changed"))?;
            holes |= unread;
            let piece = &mut ours[..len as usize];
            let read = file.read_exact(piece);
            let equal = read.is_ok() && piece[..] == theirs[..];
            theirs.zeroize();
            read?;
            if !equal {
                return Ok(Compared::Different);
            }
            offset += len;
        }
        Ok(Compared::Same { holes })
    };
    let result = compare();
    ours.zeroize();
    result
}

/// Make `dir` and the folders above it that the store only implies.
fn ensure_store_dirs(session: &mut OpenSession, dir: &str) -> Result<bool> {
    let mut missing = Vec::new();
    let mut current = Some(dir);
    while let Some(path) = current {
        match session.index.find(path) {
            Some(node) if node.is_dir() => break,
            Some(_) => return Ok(false),
            None => missing.push(path.to_string()),
        }
        current = parent_logical(path);
    }
    for path in missing.iter().rev() {
        stage_mkdir(session, path)?;
    }
    Ok(true)
}

fn add_store_dir(pass: &mut Pass<'_>, dir: &str) -> Result<()> {
    let made = pass.with_plain(|session| {
        let made = ensure_store_dirs(session, dir)?;
        if made {
            plain_mut(session)
                .synced
                .insert(dir.to_string(), Synced::Dir);
        }
        Ok(made)
    })?;
    if made {
        pass.staged += 1;
    } else {
        pass.report.skipped += 1;
    }
    Ok(())
}

fn move_in_store(pass: &mut Pass<'_>, moved: &Move) -> Result<()> {
    let applied = pass.with_plain(|session| {
        if node_stamp_at(&session.index, &moved.from) != Some(moved.node)
            || session.index.find(&moved.to).is_some()
        {
            return Ok(false);
        }
        if let Some(parent) = parent_logical(&moved.to) {
            if !ensure_store_dirs(session, parent)? {
                return Ok(false);
            }
        }
        match stage_move(session, &moved.from, &moved.to) {
            Ok(()) => {}
            Err(UprivError::VaultPathExists(_) | UprivError::VaultPathNotFound(_)) => {
                return Ok(false);
            }
            Err(error) => return Err(error),
        }
        let synced = &mut plain_mut(session).synced;
        if let Some(Synced::File(file)) = synced.remove(&moved.from) {
            let file = SyncedFile {
                disk: moved.disk,
                ..file
            };
            synced.insert(moved.to.clone(), Synced::File(file));
        }
        Ok(true)
    })?;
    if applied {
        pass.staged += 1;
        pass.report.saved += 1;
        pass.touched.push(moved.to.clone());
    } else {
        pass.report.retry += 1;
    }
    Ok(())
}

/// Save one folder file into the store. The bytes are encrypted without the
/// session lock; the index only names them if neither side moved meanwhile.
/// `Ok(true)` when the file was saved.
fn import_file(pass: &mut Pass<'_>, import: &Import) -> Result<bool> {
    let os = pass.os(&import.path);
    let mut file = match disk::open_for_import(&os) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => {
            pass.anchor.note_error(&error);
            pass.report.retry += 1;
            return Ok(false);
        }
    };
    let opened = match settled_stamp(&os, &file, pass.bridge) {
        Ok(opened) if disk::opened_matches(&import.scanned, &opened, pass.bridge) => opened,
        _ => {
            pass.report.retry += 1;
            return Ok(false);
        }
    };
    let mut reader = CancelReader {
        inner: &mut file,
        cancel: pass.cancel,
    };
    let sealed = match seal_reader(pass.dir, &mut reader, opened.len, |_| {
        UprivError::ImportSourceUnreadable {
            path: PathBuf::new(),
            reason: ImportBlockReason::Unreadable,
        }
    }) {
        Ok(sealed) => sealed,
        Err(UprivError::ImportSourceUnreadable { .. }) => {
            pass.report.retry += 1;
            return Ok(false);
        }
        Err(error) => return Err(error),
    };
    let unchanged = matches!(settled_stamp(&os, &file, pass.bridge), Ok(after) if after == opened);
    drop(file);
    // What was read is another app's doing only if the drive stayed.
    if !unchanged || !pass.in_place() {
        pass.report.retry += 1;
        return Ok(false);
    }
    let saved = pass.with_plain(|session| {
        let index = &session.index;
        if node_stamp_at(index, &import.path) != import.replaces.map(|store| store.node)
            || index.find(&import.path).is_some_and(|node| node.is_dir())
            || !parents_are_dirs(index, &import.path)
        {
            return Ok(None);
        }
        let retired = stage_sealed(session, &import.path, sealed)?;
        let node = node_stamp_at(&session.index, &import.path)
            .ok_or_else(|| UprivError::VaultPathNotFound(import.path.clone()))?;
        let plain = plain_mut(session);
        let file = SyncedFile {
            node,
            disk: opened,
            landed: true,
            holes: false,
        };
        plain.synced.insert(import.path.clone(), Synced::File(file));
        if import.shrinks() && opened.len == 0 {
            plain.emptied.insert(import.path.clone());
        } else {
            plain.emptied.remove(&import.path);
        }
        Ok(Some(retired))
    })?;
    let Some(retired) = saved else {
        pass.report.retry += 1;
        return Ok(false);
    };
    pass.retired.extend(retired);
    pass.staged += 1;
    pass.report.saved += 1;
    pass.touched.push(import.path.clone());
    Ok(true)
}

/// The stamp later scans compare with. A storage-access descriptor reports
/// more than the listing does, so the listing row is used there.
fn settled_stamp(os: &Path, file: &crate::host_fs::File, bridge: bool) -> io::Result<DiskStamp> {
    if bridge {
        return match disk::stamp_at(os)? {
            Some(Seen::File(stamp)) => Ok(stamp),
            _ => Err(io::Error::from(io::ErrorKind::NotFound)),
        };
    }
    disk::stamp_of_file(file)
}

/// Make `dir` and its missing parents in the folder, owner-only.
fn ensure_folder_dirs(pass: &mut Pass<'_>, dir: &str) -> Result<()> {
    let mut missing = Vec::new();
    let mut current = Some(dir);
    while let Some(path) = current {
        match disk::stamp_at(&pass.os(path))? {
            Some(Seen::Dir) => break,
            Some(Seen::File(_)) => return Err(UprivError::VaultPathExists(path.to_string())),
            None => missing.push(path.to_string()),
        }
        current = parent_logical(path);
    }
    // Never made where another drive answers at the folder's path.
    if !missing.is_empty() && !pass.in_place() {
        return Err(UprivError::UnlockedFolderUnavailable(
            pass.folder.to_path_buf(),
        ));
    }
    for path in missing.iter().rev() {
        let os = pass.os(path);
        match crate::host_fs::create_dir_private(&os) {
            Ok(()) => pass.named_beside(&os),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    }
    pass.with_plain(|session| {
        let plain = plain_mut(session);
        for path in missing {
            plain.synced.insert(path, Synced::Dir);
        }
        plain.synced.insert(dir.to_string(), Synced::Dir);
        Ok(())
    })
}

fn move_in_folder(pass: &mut Pass<'_>, moved: &Move) -> Result<()> {
    let from = pass.os(&moved.from);
    let to = pass.os(&moved.to);
    if !matches!(disk::stamp_at(&from), Ok(Some(Seen::File(now))) if now == moved.disk) {
        pass.report.retry += 1;
        return Ok(());
    }
    if let Some(parent) = parent_logical(&moved.to) {
        if ensure_folder_dirs(pass, parent).is_err() {
            pass.report.unwritable += 1;
            return Ok(());
        }
    }
    // `pass.put` flushes the file by its new name with the pass's other
    // copies. The name it left may come back with a power cut: the vault holds
    // the file, and its recovery takes the whole folder away.
    if crate::host_fs::rename_unflushed(&from, &to).is_err() {
        pass.report.retry += 1;
        return Ok(());
    }
    let Ok(Some(Seen::File(disk))) = disk::stamp_at(&to) else {
        pass.report.retry += 1;
        return Ok(());
    };
    let last = pass.with_plain(|session| Ok(plain_mut(session).synced.remove(&moved.from)))?;
    let holes = matches!(last, Some(Synced::File(last)) if last.holes);
    pass.put(&moved.to, moved.node, disk, holes)?;
    pass.report.written += 1;
    Ok(())
}

/// Write one store file to the folder through a temporary name, so other
/// apps never see half of it. A replaced copy is overwritten once it is out
/// of the way.
fn export_file(pass: &mut Pass<'_>, export: &Export) -> Result<Step> {
    if !pass.in_place() {
        return Ok(Step::Changed);
    }
    let target = pass.os(&export.path);
    if let Some(parent) = parent_logical(&export.path) {
        if ensure_folder_dirs(pass, parent).is_err() {
            return Ok(Step::Refused);
        }
    }
    let Some(parent_dir) = target.parent() else {
        return Ok(Step::Refused);
    };
    let (temp, file) = match disk::create_temp(parent_dir) {
        Ok(created) => created,
        Err(error) => {
            pass.anchor.note_error(&error);
            return Ok(Step::Refused);
        }
    };
    let mut file = PacedFile::new(file);
    let copied = write_export(pass, export, &mut file).and_then(|copied| {
        start_writing(&file.into_file(), export.store.size)?;
        Ok(copied)
    });
    let copied = match copied {
        Ok(copied) => copied,
        Err(error) => {
            discard_temp(&temp);
            return match error {
                UprivError::Io(_) => Ok(Step::Refused),
                // One store file that cannot be read must not stop the rest.
                UprivError::VaultStoreInvalid { .. } => {
                    log_event(LogLevel::Warn, "vault_plain_export_unreadable", &[]);
                    Ok(Step::Refused)
                }
                other => Err(other),
            };
        }
    };
    let Copied::All { holes } = copied else {
        discard_temp(&temp);
        return Ok(Step::Changed);
    };
    super::residue::exclude_file(&temp);
    // Unflushed here and below: the vault still holds the file, and `pass.put`
    // flushes the copy by its new name with the pass's others.
    let placed = match &export.replace {
        None => crate::host_fs::rename_unflushed(&temp, &target),
        Some(expected) => replace_checked(pass.bridge, &temp, &target, expected),
    };
    if placed.is_err() {
        discard_temp(&temp);
        return Ok(Step::Changed);
    }
    let Ok(Some(Seen::File(disk))) = disk::stamp_at(&target) else {
        return Ok(Step::Changed);
    };
    pass.put(&export.path, export.store.node, disk, holes)?;
    Ok(Step::Done)
}

fn discard_temp(temp: &Path) {
    if crate::vault::wipe::wipe_file_then_unlink(temp).is_err() {
        disk::discard(temp);
    }
}

/// How the copy of a store version into a file ended.
enum Copied {
    /// Every byte is there. `holes`: zeros stand for the ones that do not
    /// read.
    All { holes: bool },
    /// The store moved on meanwhile, or the pass was cancelled.
    Part,
}

/// Copy the store version the plan saw into `file`. Missing or damaged parts
/// are written as zeros, so the copy is there to be found.
fn write_export(pass: &Pass<'_>, export: &Export, file: &mut impl Write) -> Result<Copied> {
    let StoreFile { node, size } = export.store;
    let mut offset = 0u64;
    let mut holes = false;
    while offset < size {
        if pass.cancelled() {
            return Ok(Copied::Part);
        }
        let len = EXPORT_PIECE.min(size - offset);
        let piece = pass.with_plain(|session| {
            if node_stamp_at(&session.index, &export.path) != Some(node) {
                return Ok(None);
            }
            read_store_range(session, &export.path, offset, len).map(Some)
        })?;
        let Some((mut piece, unread)) = piece else {
            return Ok(Copied::Part);
        };
        holes |= unread;
        let written = file.write_all(&piece);
        piece.zeroize();
        written?;
        offset += len;
    }
    Ok(Copied::All { holes })
}

fn folder_copy_changed() -> io::Error {
    io::Error::other("folder copy changed")
}

/// Put `temp` in place of `target` when `target` is still the copy the plan
/// saw, then overwrite that old copy. `bridge` is a storage-access folder.
fn replace_checked(
    bridge: bool,
    temp: &Path,
    target: &Path,
    expected: &DiskStamp,
) -> io::Result<()> {
    // Unix replaces in one step, and the open handle keeps the old bytes
    // reachable for the overwrite after the name points at the new file.
    #[cfg(unix)]
    if !bridge {
        if let Ok(mut old) =
            crate::paths::open_nofollow(target, crate::paths::NofollowMode::ReadWrite)
        {
            if disk::stamp_of_file(&old)? != *expected {
                return Err(folder_copy_changed());
            }
            let single = disk::single_name(&old)?;
            crate::host_fs::replace_unflushed(temp, target)?;
            let never = AtomicBool::new(false);
            if single && overwrite_contents(&mut old, expected.len, &never).is_err() {
                log_event(LogLevel::Warn, "vault_plain_overwrite_failed", &[]);
            }
            return Ok(());
        }
    }
    #[cfg(not(unix))]
    let _ = bridge;
    replace_via_aside(temp, target, expected)
}

/// Move the old copy to a temporary name, put the new one in its place, then
/// wipe the old one. Windows refuses to replace a file that is open, and a
/// storage-access folder has no handle that outlives a replaced name.
fn replace_via_aside(temp: &Path, target: &Path, expected: &DiskStamp) -> io::Result<()> {
    let Some((aside, moved)) = disk::set_aside(target, expected)? else {
        return Err(folder_copy_changed());
    };
    if let Err(error) = crate::host_fs::rename_unflushed(temp, target) {
        let _ = crate::host_fs::rename_unflushed(&aside, target);
        return Err(error);
    }
    sweep::wipe_aside(&aside, &moved);
    Ok(())
}

fn delete_in_store(
    pass: &mut Pass<'_>,
    files: &[(String, NodeStamp)],
    dirs: &[String],
) -> Result<()> {
    if files.is_empty() && dirs.is_empty() {
        return Ok(());
    }
    // A copy is gone only while the folder it left is there.
    if !pass.in_place() {
        pass.report.retry += files.len() as u32;
        return Ok(());
    }
    let (removed, retired) = pass.with_plain(|session| {
        let mut removed = Vec::new();
        let mut retired = Vec::new();
        for (path, node) in files {
            if node_stamp_at(&session.index, path) != Some(*node) {
                continue;
            }
            retired.extend(stage_delete(session, path)?);
            plain_mut(session).synced.remove(path);
            removed.push(path.clone());
        }
        for dir in dirs {
            if session
                .index
                .nodes()
                .iter()
                .any(|node| disk::is_under(&node.path, dir))
            {
                continue;
            }
            if session.index.find(dir).is_some_and(|node| node.is_dir()) {
                stage_remove_empty_dir(session, dir)?;
            }
            plain_mut(session).synced.remove(dir);
        }
        Ok((removed, retired))
    })?;
    pass.report.saved += removed.len() as u32;
    pass.removed += removed.len() as u32;
    pass.touched.extend(removed);
    pass.retired.extend(retired);
    pass.staged += 1;
    pass.seal(true)
}

fn delete_in_folder(
    pass: &mut Pass<'_>,
    files: &[(String, DiskStamp)],
    dirs: &[String],
) -> Result<()> {
    for (path, disk) in files {
        match sweep::wipe_one(pass.folder, path, disk) {
            Ok(true) => {
                pass.with_plain(|session| {
                    plain_mut(session).synced.remove(path);
                    Ok(())
                })?;
                pass.report.written += 1;
            }
            Ok(false) => {}
            Err(_) => pass.report.retry += 1,
        }
    }
    for dir in dirs {
        if crate::host_fs::remove_dir(pass.os(dir)).is_ok() {
            pass.with_plain(|session| {
                plain_mut(session).synced.remove(dir);
                Ok(())
            })?;
        }
    }
    Ok(())
}

/// Take the person's answer about what waits, for the pass that comes right
/// after. With `apply` each loss still there then happens to the store's file
/// too. Without it the store's files are written back, and a copy that only
/// became shorter is saved under another name first. Returns how many files
/// waited.
pub(super) fn answer_held(plain: &mut PlainSession, apply: bool) -> usize {
    let held = std::mem::take(&mut plain.held);
    let count = held.len();
    if apply {
        plain.accepted = held;
        return count;
    }
    for (path, loss) in held {
        match (loss, plain.synced.get_mut(&path)) {
            (Loss::Shrunk(stamp), _) if stamp.len > 0 => {
                plain.synced.remove(&path);
                plain.pending.insert(path);
            }
            (loss, Some(Synced::File(file))) => {
                file.landed = false;
                if let Loss::Shrunk(stamp) = loss {
                    file.disk = stamp;
                }
            }
            _ => {}
        }
    }
    count
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::plain::volume::FsFamily;

    fn stamp(len: u64, modified: i128, inode: u64) -> DiskStamp {
        DiskStamp {
            len,
            modified,
            changed: modified,
            inode: Some((1, inode)),
        }
    }

    fn node(seed: &str) -> NodeStamp {
        NodeStamp::of(seed, 1, &[])
    }

    fn synced_file(seed: &str, disk: DiskStamp) -> Synced {
        Synced::File(SyncedFile {
            node: node(seed),
            disk,
            landed: true,
            holes: false,
        })
    }

    /// `synced_file`, still waiting for the drive.
    fn unlanded(seed: &str, disk: DiskStamp) -> Synced {
        let Synced::File(file) = synced_file(seed, disk) else {
            unreachable!()
        };
        Synced::File(SyncedFile {
            landed: false,
            ..file
        })
    }

    /// `synced_file`, with zeros where the vault could not read its file.
    fn with_holes(seed: &str, disk: DiskStamp) -> Synced {
        let Synced::File(file) = synced_file(seed, disk) else {
            unreachable!()
        };
        Synced::File(SyncedFile {
            holes: true,
            ..file
        })
    }

    fn session(synced: &[(&str, Synced)]) -> PlainSession {
        let mut plain = PlainSession::for_tests(FsFamily::Posix);
        plain.synced = synced
            .iter()
            .map(|(path, entry)| (path.to_string(), *entry))
            .collect();
        plain
    }

    fn view(entries: &[(&str, Side)]) -> HashMap<String, Side> {
        entries
            .iter()
            .map(|(path, side)| (path.to_string(), *side))
            .collect()
    }

    fn scan(entries: &[(&str, Seen)]) -> Scan {
        Scan {
            entries: entries
                .iter()
                .map(|(path, seen)| (path.to_string(), *seen))
                .collect(),
            ..Scan::default()
        }
    }

    fn file(seed: &str) -> Side {
        Side::File(StoreFile {
            node: node(seed),
            size: FILE_SIZE,
        })
    }

    /// The length of every store file of these tests, and of its copy.
    const FILE_SIZE: u64 = 10;
    const LATER: i128 = i128::MAX / 4;

    fn paths<'a>(items: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
        let mut paths: Vec<&str> = items.collect();
        paths.sort_unstable();
        paths
    }

    #[test]
    fn each_side_change_goes_the_other_way() {
        let old = stamp(FILE_SIZE, 10, 1);
        let edited = stamp(FILE_SIZE + 1, 20, 1);
        let plain = session(&[
            ("store-edit.txt", synced_file("a", old)),
            ("folder-edit.txt", synced_file("b", old)),
            ("both.txt", synced_file("c", old)),
            ("same.txt", synced_file("d", old)),
        ]);
        let plan = plan(
            &view(&[
                ("store-edit.txt", file("a2")),
                ("folder-edit.txt", file("b")),
                ("both.txt", file("c2")),
                ("same.txt", file("d")),
                ("new-in-app.txt", file("e")),
            ]),
            &plain,
            &scan(&[
                ("store-edit.txt", Seen::File(old)),
                ("folder-edit.txt", Seen::File(edited)),
                ("both.txt", Seen::File(edited)),
                ("same.txt", Seen::File(old)),
                ("new-elsewhere.txt", Seen::File(stamp(3, 5, 9))),
            ]),
            PassMode::Scheduled,
            LATER,
        );
        assert_eq!(
            paths(plan.exports.iter().map(|e| e.path.as_str())),
            vec!["new-in-app.txt", "store-edit.txt"]
        );
        assert_eq!(
            paths(plan.imports.iter().map(|i| i.path.as_str())),
            vec!["folder-edit.txt", "new-elsewhere.txt"]
        );
        assert_eq!(plan.conflicts.len(), 1);
        assert_eq!(plan.conflicts[0].path, "both.txt");
    }

    #[test]
    fn a_file_on_both_sides_with_no_snapshot_is_a_conflict() {
        let plan = plan(
            &view(&[("a.txt", file("a"))]),
            &session(&[]),
            &scan(&[("a.txt", Seen::File(stamp(1, 1, 1)))]),
            PassMode::Scheduled,
            LATER,
        );
        assert_eq!(plan.conflicts.len(), 1);
    }

    #[test]
    fn a_closing_pass_only_saves_the_folder() {
        let old = stamp(1, 10, 1);
        let plain = session(&[("a.txt", synced_file("a", old))]);
        let plan = plan(
            &view(&[("a.txt", file("a2")), ("b.txt", file("b"))]),
            &plain,
            &scan(&[
                ("a.txt", Seen::File(old)),
                ("c.txt", Seen::File(stamp(2, 3, 4))),
            ]),
            PassMode::Closing,
            LATER,
        );
        assert!(plan.exports.is_empty());
        assert_eq!(plan.imports.len(), 1);
        assert_eq!(plan.imports[0].path, "c.txt");
    }

    #[test]
    fn a_rename_in_the_folder_moves_the_store_file() {
        let disk = stamp(1, 10, 7);
        let plain = session(&[("old.txt", synced_file("a", disk))]);
        let renamed = DiskStamp {
            changed: 99,
            ..disk
        };
        let plan = plan(
            &view(&[("old.txt", file("a"))]),
            &plain,
            &scan(&[("new.txt", Seen::File(renamed))]),
            PassMode::Scheduled,
            LATER,
        );
        assert!(plan.imports.is_empty());
        assert!(plan.store_deletes.is_empty());
        assert_eq!(plan.store_moves.len(), 1);
        assert_eq!(plan.store_moves[0].from, "old.txt");
        assert_eq!(plan.store_moves[0].to, "new.txt");
    }

    #[test]
    fn two_files_with_the_same_move_key_are_not_matched() {
        let disk = stamp(1, 10, 7);
        let plain = session(&[
            ("a.txt", synced_file("a", disk)),
            ("b.txt", synced_file("b", disk)),
        ]);
        let plan = plan(
            &view(&[("a.txt", file("a")), ("b.txt", file("b"))]),
            &plain,
            &scan(&[("c.txt", Seen::File(disk))]),
            PassMode::Scheduled,
            LATER,
        );
        assert!(plan.store_moves.is_empty());
        assert_eq!(plan.imports.len(), 1);
        assert_eq!(
            paths(plan.hold.iter().map(|(path, _)| path.as_str())),
            vec!["a.txt", "b.txt"]
        );
    }

    #[test]
    fn a_rename_in_the_app_moves_the_folder_copy() {
        let disk = stamp(1, 10, 7);
        let plain = session(&[("old.txt", synced_file("a", disk))]);
        let plan = plan(
            &view(&[("new.txt", file("a"))]),
            &plain,
            &scan(&[("old.txt", Seen::File(disk))]),
            PassMode::Scheduled,
            LATER,
        );
        assert!(plan.exports.is_empty());
        assert!(plan.folder_deletes.is_empty());
        assert_eq!(plan.folder_moves.len(), 1);
        assert_eq!(plan.folder_moves[0].to, "new.txt");
    }

    /// A folder of `files` copies, all as the last pass left them, and what a
    /// pass plans once `len` of each that changed is there instead (`None`:
    /// the copy is gone).
    struct Copies {
        names: Vec<String>,
        plain: PlainSession,
    }

    impl Copies {
        const DISK: DiskStamp = DiskStamp {
            len: FILE_SIZE,
            modified: 10,
            changed: 10,
            inode: Some((1, 1)),
        };

        fn new(files: usize) -> Self {
            let names: Vec<String> = (0..files).map(|n| format!("f{n}.txt")).collect();
            let synced: Vec<_> = names
                .iter()
                .map(|name| (name.as_str(), synced_file(name, Self::DISK)))
                .collect();
            let plain = session(&synced);
            Self { names, plain }
        }

        fn plan(&self, changed: usize, len: Option<u64>, mode: PassMode) -> Plan {
            self.plan_at(changed, len, mode, LATER)
        }

        fn plan_at(&self, changed: usize, len: Option<u64>, mode: PassMode, now: i128) -> Plan {
            let store: Vec<_> = self
                .names
                .iter()
                .map(|name| (name.as_str(), file(name)))
                .collect();
            let seen: Vec<_> = self
                .names
                .iter()
                .enumerate()
                .filter_map(|(at, name)| {
                    let disk = if at < changed {
                        stamp(len?, 20, 1)
                    } else {
                        Self::DISK
                    };
                    Some((name.as_str(), Seen::File(disk)))
                })
                .collect();
            plan(&view(&store), &self.plain, &scan(&seen), mode, now)
        }
    }

    #[test]
    fn copies_gone_or_empty_wait_for_the_person_when_they_are_most_of_the_folder() {
        for (files, changed, held) in [(1, 1, true), (2, 1, false), (3, 2, true), (6, 3, false)] {
            let copies = Copies::new(files);
            for len in [None, Some(0)] {
                let plan = copies.plan(changed, len, PassMode::Scheduled);
                let taken = plan.store_deletes.len() + plan.imports.len();
                let expected = if held { (changed, 0) } else { (0, changed) };
                let case = format!("{changed} of {files}, {len:?}");
                assert_eq!((plan.hold.len(), taken), expected, "{case}");
            }
        }
    }

    #[test]
    fn shorter_copies_wait_for_the_person_only_in_a_mass_change() {
        for (files, changed, held) in [(1, 1, false), (4, 4, false), (6, 6, true), (12, 5, false)] {
            let copies = Copies::new(files);
            let plan = copies.plan(changed, Some(FILE_SIZE - 1), PassMode::Scheduled);
            let expected = if held { (changed, 0) } else { (0, changed) };
            let case = format!("{changed} of {files}");
            assert_eq!((plan.hold.len(), plan.imports.len()), expected, "{case}");
            // Longer ones are edits.
            let plan = copies.plan(changed, Some(FILE_SIZE + 1), PassMode::Scheduled);
            assert_eq!((plan.hold.len(), plan.imports.len()), (0, changed));
        }
    }

    #[test]
    fn copies_an_app_may_still_be_writing_are_not_held_yet() {
        let copies = Copies::new(6);
        let now = 20 + SETTLE_NANOS / 2;
        let waiting = copies.plan_at(6, Some(0), PassMode::Scheduled, now);
        assert!(waiting.hold.is_empty() && waiting.imports.is_empty());
        assert_eq!(waiting.retry, 6);
        let asked = copies.plan_at(6, Some(0), PassMode::Immediate, now);
        assert_eq!(asked.hold.len(), 6);
    }

    #[test]
    fn a_close_with_nobody_to_ask_keeps_the_vaults_files() {
        let copies = Copies::new(6);
        let removed = copies.plan(6, None, PassMode::Closing);
        assert_eq!((removed.hold.len(), removed.store_deletes.len()), (6, 0));
        let emptied = copies.plan(6, Some(0), PassMode::Closing);
        assert_eq!((emptied.hold.len(), emptied.imports.len()), (6, 0));
        // What is left of a shorter copy is saved under another name.
        let shorter = copies.plan(6, Some(1), PassMode::Closing);
        assert_eq!((shorter.conflicts.len(), shorter.imports.len()), (6, 0));
    }

    #[test]
    fn an_answer_counts_for_the_very_loss_it_was_about() {
        let mut copies = Copies::new(6);
        let hold = copies.plan(6, Some(0), PassMode::Scheduled).hold;
        copies.plain.held = hold.into_iter().collect();
        let still = copies.plan(6, Some(0), PassMode::Scheduled);
        assert!(still.hold.is_empty() && still.unhold.is_empty() && still.imports.is_empty());

        answer_held(&mut copies.plain, true);
        assert!(copies.plain.held.is_empty());
        let done = copies.plan(6, Some(0), PassMode::Scheduled);
        assert_eq!((done.imports.len(), done.hold.len()), (6, 0));
        let gone_meanwhile = copies.plan(6, None, PassMode::Scheduled);
        assert_eq!(gone_meanwhile.store_deletes.len(), 0);
        assert_eq!(gone_meanwhile.hold.len(), 6);
    }

    #[test]
    fn files_put_back_are_written_over_what_is_left_of_their_copies() {
        let mut copies = Copies::new(6);
        for len in [None, Some(0)] {
            let hold = copies.plan(6, len, PassMode::Scheduled).hold;
            copies.plain.held = hold.into_iter().collect();
            assert_eq!(answer_held(&mut copies.plain, false), 6);
            let back = copies.plan(6, len, PassMode::Scheduled);
            assert_eq!(back.exports.len(), 6, "{len:?}");
            assert!(back.hold.is_empty() && back.store_deletes.is_empty());
            copies = Copies::new(6);
        }
        // A shorter copy may hold an edit, so it is kept beside the file.
        let hold = copies.plan(6, Some(1), PassMode::Scheduled).hold;
        copies.plain.held = hold.into_iter().collect();
        answer_held(&mut copies.plain, false);
        let back = copies.plan(6, Some(1), PassMode::Scheduled);
        assert_eq!((back.conflicts.len(), back.imports.len()), (6, 0));
    }

    #[test]
    fn a_copy_the_drive_does_not_hold_yet_is_written_again() {
        let disk = Copies::DISK;
        let store = view(&[("a.txt", file("a"))]);
        let plain = session(&[("a.txt", unlanded("a", disk))]);
        let planned = |seen: &[(&str, Seen)], mode| plan(&store, &plain, &scan(seen), mode, LATER);

        for seen in [None, Some(disk), Some(stamp(0, 20, 1))] {
            let entries: Vec<_> = seen
                .iter()
                .map(|disk| ("a.txt", Seen::File(*disk)))
                .collect();
            let again = planned(&entries, PassMode::Scheduled);
            assert_eq!(again.exports.len(), 1, "{seen:?}");
            assert_eq!(again.exports[0].replace, seen);
            assert!(again.imports.is_empty() && again.store_deletes.is_empty());
            assert!(again.hold.is_empty() && again.conflicts.is_empty());

            let closing = planned(&entries, PassMode::Closing);
            assert!(closing.exports.is_empty() && closing.imports.is_empty());
            assert!(closing.store_deletes.is_empty() && closing.conflicts.is_empty());
        }
        // Something else is there: it is saved under another name.
        for len in [FILE_SIZE - 1, FILE_SIZE, FILE_SIZE + 1] {
            let other = planned(
                &[("a.txt", Seen::File(stamp(len, 20, 1)))],
                PassMode::Scheduled,
            );
            assert_eq!((other.conflicts.len(), other.imports.len()), (1, 0));
        }
    }

    #[test]
    fn a_copy_with_holes_never_replaces_or_removes_its_file() {
        let disk = Copies::DISK;
        let names = ["broken.txt", "b.txt", "c.txt", "d.txt"];
        let store: Vec<_> = names.iter().map(|name| (*name, file(name))).collect();
        let mut synced: Vec<_> = names
            .iter()
            .map(|name| (*name, synced_file(name, disk)))
            .collect();
        synced[0].1 = with_holes(names[0], disk);
        let plain = session(&synced);
        let planned = |broken: Option<DiskStamp>| {
            let mut seen: Vec<_> = names[1..]
                .iter()
                .map(|name| (*name, Seen::File(disk)))
                .collect();
            seen.extend(broken.map(|disk| (names[0], Seen::File(disk))));
            plan(
                &view(&store),
                &plain,
                &scan(&seen),
                PassMode::Scheduled,
                LATER,
            )
        };
        for len in [FILE_SIZE - 1, FILE_SIZE, FILE_SIZE + 1] {
            let edited = planned(Some(stamp(len, 20, 1)));
            assert_eq!((edited.conflicts.len(), edited.imports.len()), (1, 0));
        }
        assert_eq!(planned(Some(stamp(0, 20, 1))).exports.len(), 1);
        let gone = planned(None);
        assert_eq!(gone.hold, vec![(names[0].to_string(), Loss::Removed)]);
        assert!(gone.store_deletes.is_empty());
    }

    #[test]
    fn a_copy_whose_length_stayed_is_compared_before_it_is_saved() {
        let plan = Copies::new(6).plan(6, Some(FILE_SIZE), PassMode::Scheduled);
        assert_eq!((plan.compare.len(), plan.imports.len()), (6, 0));
        assert!(plan.hold.is_empty());
    }

    #[test]
    fn a_held_deletion_is_released_when_the_file_comes_back() {
        let disk = stamp(1, 10, 1);
        let mut plain = session(&[("a.txt", synced_file("a", disk))]);
        plain.held.insert("a.txt".into(), Loss::Removed);
        let back = plan(
            &view(&[("a.txt", file("a"))]),
            &plain,
            &scan(&[("a.txt", Seen::File(disk))]),
            PassMode::Scheduled,
            LATER,
        );
        assert_eq!(back.unhold, vec!["a.txt".to_string()]);
        let still = plan(
            &view(&[("a.txt", file("a"))]),
            &plain,
            &scan(&[]),
            PassMode::Scheduled,
            LATER,
        );
        assert!(still.unhold.is_empty());
        assert!(still.store_deletes.is_empty());
        assert!(still.hold.is_empty());
    }

    #[test]
    fn nothing_is_deleted_where_the_scan_could_not_look() {
        let disk = stamp(1, 10, 1);
        let plain = session(&[("docs/a.txt", synced_file("a", disk))]);
        let mut seen = scan(&[]);
        seen.unreadable.push("docs".into());
        let plan = plan(
            &view(&[("docs/a.txt", file("a"))]),
            &plain,
            &seen,
            PassMode::Scheduled,
            LATER,
        );
        assert!(plan.store_deletes.is_empty());
        assert!(plan.hold.is_empty());
        assert!(plan.exports.is_empty());

        let mut truncated = scan(&[]);
        truncated.truncated = true;
        let plan = plan_for(&plain, &truncated);
        assert!(plan.store_deletes.is_empty());
    }

    fn plan_for(plain: &PlainSession, seen: &Scan) -> Plan {
        plan(
            &view(&[("docs/a.txt", file("a"))]),
            plain,
            seen,
            PassMode::Scheduled,
            LATER,
        )
    }

    #[test]
    fn a_folder_copy_is_deleted_only_while_unchanged() {
        let disk = stamp(1, 10, 1);
        let plain = session(&[("a.txt", synced_file("a", disk))]);
        let unchanged = plan(
            &view(&[]),
            &plain,
            &scan(&[("a.txt", Seen::File(disk))]),
            PassMode::Scheduled,
            LATER,
        );
        assert_eq!(unchanged.folder_deletes.len(), 1);
        let edited = stamp(2, 20, 1);
        let changed = plan(
            &view(&[]),
            &plain,
            &scan(&[("a.txt", Seen::File(edited))]),
            PassMode::Scheduled,
            LATER,
        );
        assert!(changed.folder_deletes.is_empty());
        assert_eq!(changed.imports.len(), 1);
    }

    #[test]
    fn a_file_still_being_written_waits_only_on_scheduled_passes() {
        let busy = scan(&[("busy.bin", Seen::File(stamp(5, 1_000, 3)))]);
        let now = 1_000 + SETTLE_NANOS / 2;
        let scheduled = plan(
            &view(&[("out.txt", file("o"))]),
            &session(&[]),
            &busy,
            PassMode::Scheduled,
            now,
        );
        assert!(scheduled.imports.is_empty());
        assert_eq!(scheduled.retry, 1);
        assert_eq!(scheduled.exports.len(), 1);

        let immediate = plan(
            &view(&[("out.txt", file("o"))]),
            &session(&[]),
            &busy,
            PassMode::Immediate,
            now,
        );
        assert_eq!(immediate.imports.len(), 1);
        assert_eq!(immediate.retry, 0);
        assert_eq!(immediate.exports.len(), 1);

        let closing = plan(
            &view(&[("out.txt", file("o"))]),
            &session(&[]),
            &busy,
            PassMode::Closing,
            now,
        );
        assert_eq!(closing.imports.len(), 1);
        assert!(closing.exports.is_empty());
    }

    #[test]
    fn names_the_folder_would_merge_or_refuse_are_not_written() {
        let plain = PlainSession::for_tests(FsFamily::Windows);
        let plan = plan(
            &view(&[
                ("Readme.txt", file("a")),
                ("bad:name.txt", file("b")),
                ("x.txt", file("c")),
                ("X.TXT", file("d")),
            ]),
            &plain,
            &scan(&[("README.txt", Seen::File(stamp(1, 1, 1)))]),
            PassMode::Scheduled,
            LATER,
        );
        assert_eq!(plan.exports.len(), 1);
        assert_eq!(plan.unwritable, 3);
    }

    #[test]
    fn an_emptied_folder_tree_leaves_the_store_and_a_kept_one_comes_back() {
        let disk = stamp(1, 10, 1);
        let plain = session(&[
            ("docs", Synced::Dir),
            ("docs/a.txt", synced_file("a", disk)),
            ("b.txt", synced_file("b", disk)),
        ]);
        let gone = plan(
            &view(&[
                ("docs", Side::Dir),
                ("docs/a.txt", file("a")),
                ("b.txt", file("b")),
            ]),
            &plain,
            &scan(&[("b.txt", Seen::File(disk))]),
            PassMode::Scheduled,
            LATER,
        );
        assert_eq!(gone.store_deletes.len(), 1);
        assert_eq!(gone.store_dir_deletes, vec!["docs".to_string()]);

        let kept = plan(
            &view(&[
                ("docs", Side::Dir),
                ("docs/a.txt", file("a")),
                ("docs/new.txt", file("n")),
            ]),
            &plain,
            &scan(&[]),
            PassMode::Scheduled,
            LATER,
        );
        assert!(kept.store_dir_deletes.is_empty());
        assert_eq!(kept.folder_dirs, vec!["docs".to_string()]);
    }

    #[test]
    fn reserved_store_paths_never_reach_the_folder() {
        let mut index = VaultIndex::empty();
        crate::store::mkdir_logical(&mut index, "docs").unwrap();
        for (path, file_id) in [
            ("docs/a.txt", "a"),
            (crate::store::INTERNAL_WORKSPACE_FILE, "layout"),
        ] {
            crate::store::record_imported_file(
                &mut index,
                path,
                file_id.to_string(),
                0,
                Default::default(),
                None,
                None,
            )
            .unwrap();
        }
        let view = store_view(&index);
        assert!(view.contains_key("docs/a.txt"));
        assert!(!view.contains_key(crate::store::INTERNAL_WORKSPACE_FILE));
    }

    #[test]
    fn conflict_names_keep_the_extension_and_skip_taken_names() {
        let stamp = "2026-10-16 142501";
        let first = conflict_name("docs/notes.txt", stamp, |_| false).unwrap();
        assert_eq!(first, "docs/notes (conflict 2026-10-16 142501).txt");
        let second = conflict_name("docs/notes.txt", stamp, |name| name == first).unwrap();
        assert_eq!(second, "docs/notes (conflict 2026-10-16 142501_2).txt");
        assert_eq!(
            conflict_name(".bashrc", stamp, |_| false).unwrap(),
            ".bashrc (conflict 2026-10-16 142501)"
        );
        let long = format!("{}.txt", "é".repeat(200));
        let cut = conflict_name(&long, stamp, |_| false).unwrap();
        assert!(cut.len() <= LOGICAL_NAME_MAX);
        assert!(cut.ends_with(").txt"));
        assert!(conflict_name("a.txt", stamp, |_| true).is_none());
    }
}
