//! Plaintext vaults (`upriv_plain`). While one is open, its files can also be
//! real files in a folder other apps can open, with no FUSE or WinFsp. With
//! `plain_files = "chosen"` the folder starts empty and holds what the person
//! sends from the file manager; with `"whole"` it holds every file. The store
//! stays the vault: the folder is a working copy, kept in sync both ways, and
//! wiped at close. Deleting a file from the folder deletes it from the vault;
//! [`plain_unsend`] takes it out instead. Files nobody saved stay, and the
//! vault lists as recovery until the user decides what happens to them. Close
//! now, from the start or partway through a close, skips what is left of the
//! closing pass and removes the files without overwriting them; what other apps
//! changed since the last pass is lost.
//!
//! Open order: the vault's unlocked folder chain is walked, each place
//! checked, the folder recorded in `state.json`, made and marked, then
//! filled. A place that fails before the first byte hands over to the next;
//! one that fails after it is wiped first, and hands over only when that
//! wipe finishes.

mod dest;
mod disk;
mod leftover;
mod marker;
mod names;
mod residue;
mod sweep;
mod sync;
mod volume;
mod worker;

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde::Serialize;

use self::disk::DiskStamp;
use self::marker::{Marker, MARKER_NAME};
use self::names::NameRules;
use self::sweep::Visit;
use self::sync::Synced;
use crate::config::{load_vault_config, VaultConfig};
use crate::error::{Result, UprivError};
use crate::folder_list::{fail_over, Failover, Switch, Try};
use crate::folder_probe::FolderState;
use crate::logging::{log_event, LogLevel};
use crate::paths::VaultRoot;
use crate::runtime_state::{self, PlainRecord};
use crate::session::{is_vault_closing_at, with_open_session, Job};
use crate::store::{from_ui_path, is_reserved_logical, parent_logical, VaultPlainFiles};
use crate::vault::wipe::WipeOptions;

pub(crate) use dest::{plain_destination, preview_place};
pub use leftover::{plain_leftover, remove_plain_leftover, PlainLeftover, PlainWipe};
pub(crate) use residue::purge_recent_async;
pub use volume::PlainFolderClass;
pub use worker::{set_plain_observer, PlainObserver};

/// Classify where `folder` physically lives (local, removable, network, cloud)
/// so both plain-text and encrypted mount prompts can show warnings.
pub(crate) fn classify_folder(folder: &Path) -> PlainFolderClass {
    volume::inspect(folder).class
}

pub(crate) use leftover::{
    adopt_orphans, clear_for_delete, ensure_no_leftover, follow_records, forget_gone_records_under,
    plain_record_views, records_left_under, refuse_if_elsewhere,
};
pub use leftover::{plain_record_forget, PlainRecordState, PlainRecordView};
pub(crate) use worker::store_changed;

/// Free space a folder must have beyond the vault's files: room for the
/// temp copy of the largest write and for the filesystem's own overhead.
const SPACE_MARGIN_MIN: u64 = 16 * 1024 * 1024;
/// Most held deletions one status lists by name.
const MAX_HELD_LISTED: usize = 50;

/// An open plaintext vault's folder, and what both sides looked like after
/// the last pass.
pub(crate) struct PlainSession {
    folder: PathBuf,
    /// Also in the folder's marker and the `state.json` record.
    token: String,
    /// Helper files at the top of the folder (`.nomedia`); never vault files.
    helpers: Vec<String>,
    made_folder: bool,
    bridge: bool,
    rules: NameRules,
    /// `plain_files = "whole"`: every store file belongs in the folder.
    whole: bool,
    synced: HashMap<String, Synced>,
    /// Store paths sent from the file manager that the folder does not hold yet.
    pending: BTreeSet<String>,
    /// Paths of `synced` the file manager was last told about.
    listed: HashSet<String>,
    /// Folder deletions waiting for the user after a mass change. Not the
    /// vault's set-aside blobs (`store::held`).
    held_deletions: BTreeSet<String>,
    /// Paths other apps changed or removed this session.
    touched: HashSet<String>,
    /// Most files the vault's folder held at once this session; with chosen
    /// files, the most the vault held.
    tracked: usize,
    /// Files Close now removed before the seal.
    dropped: u32,
    totals: PlainTotals,
    last: Option<PlainSyncReport>,
    since: String,
}

impl PlainSession {
    fn new(
        folder: PathBuf,
        token: String,
        helpers: Vec<String>,
        made_folder: bool,
        rules: NameRules,
        whole: bool,
    ) -> Self {
        Self {
            bridge: crate::host_fs::is_bridge_path(&folder),
            folder,
            token,
            helpers,
            made_folder,
            rules,
            whole,
            synced: HashMap::new(),
            pending: BTreeSet::new(),
            listed: HashSet::new(),
            held_deletions: BTreeSet::new(),
            touched: HashSet::new(),
            tracked: 0,
            dropped: 0,
            totals: PlainTotals::default(),
            last: None,
            since: crate::time::utc_timestamp_iso_millis(),
        }
    }

    pub(crate) fn folder(&self) -> &Path {
        &self.folder
    }

    /// A pass should write this store path to the folder.
    fn wants(&self, path: &str) -> bool {
        self.whole || self.pending.contains(path)
    }

    /// Remember what the folder holds. True when the file manager's marks are
    /// out of date. A whole-vault tree carries none.
    fn listing_changed(&mut self) -> bool {
        let same = self.listed.len() == self.synced.len()
            && self.synced.keys().all(|path| self.listed.contains(path));
        if self.whole || same {
            return false;
        }
        self.listed = self.synced.keys().cloned().collect();
        true
    }

    /// Other apps changed most of the vault this session: close keeps the
    /// backup from before it, so the new one cannot push it out.
    fn mass_changed(&self) -> bool {
        sync::is_mass_change(self.touched.len(), self.tracked)
    }

    #[cfg(test)]
    fn for_tests(family: volume::FsFamily) -> Self {
        Self::new(
            PathBuf::from("/folder"),
            "token".into(),
            Vec::new(),
            true,
            NameRules::new(family),
            true,
        )
    }
}

/// What one pass did.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlainSyncReport {
    /// Folder changes saved into the store.
    pub saved: u32,
    /// Store changes written to the folder.
    pub written: u32,
    /// Files changed on both sides. The folder copy was saved under a new name.
    pub conflicts: u32,
    /// Folder deletions waiting for the user.
    pub held_deletions: u32,
    /// Links, special files, unreadable entries, and names a vault cannot hold.
    pub skipped: u32,
    /// Store files the folder refused: names its system cannot hold, or a full drive.
    pub unwritable: u32,
    /// Steps left for the next pass because a side moved on meanwhile.
    pub retry: u32,
    /// The folder or its marker is gone. Nothing synced.
    pub folder_missing: bool,
}

/// What other apps did this session, as saved into the store.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlainTotals {
    pub added: u32,
    pub changed: u32,
    pub removed: u32,
}

/// `vault_plain_status`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlainStatus {
    pub folder: String,
    /// UTC time the folder was filled (RFC 3339).
    pub since: String,
    pub last: Option<PlainSyncReport>,
    /// The first held deletions by path, for the prompt.
    pub held_deletions: Vec<String>,
    pub held_count: u32,
    pub totals: PlainTotals,
}

/// What close did with the folder. `kept` files could not be saved or
/// removed; while any are left the vault lists as recovery.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlainCloseSummary {
    /// Folder changes the closing pass saved.
    pub saved: u32,
    pub conflicts: u32,
    /// Deletions the user never confirmed. The store kept those files.
    pub held_deletions: u32,
    pub removed: u32,
    pub kept: u32,
    /// The kept files stay in a folder its marker still proves is this
    /// vault's: the list shows a leftover until Remove the folder wipes it.
    pub leftover: bool,
    pub totals: PlainTotals,
    /// The backup from before this session was kept for good.
    pub backup_pinned: bool,
}

/// A plain-text folder is recorded by the device that writes it, so a device
/// with no ID writes none.
pub(crate) fn require_known_device() -> Result<()> {
    if crate::device::this_device().id.is_none() {
        return Err(UprivError::DeviceUnknown);
    }
    Ok(())
}

/// Before the unlock of a vault whose copy says plain text: an unknown
/// device, nothing selected, or no place of the chain that can take the
/// folder stops the open before the key is derived. A leftover folder is
/// checked for every open, whatever the mode ([`ensure_no_leftover`]).
pub(crate) fn check_before_unlock(
    root: &VaultRoot,
    vault_id: &str,
    config: &VaultConfig,
) -> Result<()> {
    require_known_device()?;
    let places = dest::places(root, config)?;
    let display_name = config.vault.display_name.as_str();
    match fail_over(&places.selected, &places.chain, |place| {
        dest::try_place(root, vault_id, place, display_name, false)
    }) {
        Failover::Kept(_) | Failover::Switched { .. } => Ok(()),
        Failover::Stopped(error) => Err(error),
        Failover::Unavailable(_) => Err(UprivError::UnlockedFolderUnavailable(
            places.selected.container(root.root()),
        )),
    }
}

/// What the store gives a fill: its size and helper names.
struct FillPlan<'a> {
    whole: bool,
    bytes: u64,
    helpers: Vec<String>,
    wipe: &'a WipeOptions,
}

/// Fill the folder of a vault that was just unlocked: the first place of its
/// unlocked folder chain that takes it. Returns the switches made when the
/// selected place failed, saved in the lists (the caller holds the vault's
/// directory lock).
///
/// On failure, or a stop of `job`, the caller drops the session. What was
/// written is wiped first; when that wipe falls short, the record stays and
/// the vault lists as recovery. The fill is the job's last stoppable step.
pub(crate) fn activate(
    root: &VaultRoot,
    vault_id: &str,
    vault_dir: &Path,
    job: &Job,
) -> Result<Vec<Switch>> {
    require_known_device()?;
    let config = load_vault_config(vault_dir)?;
    let wipe = WipeOptions::from_vault_config(&config);
    let places = dest::places(root, &config)?;
    let whole = config.storage.plain_files == VaultPlainFiles::Whole;
    let (bytes, helpers) = with_open_session(vault_dir, |session| {
        // Chosen files are checked as they are sent.
        let bytes = if whole {
            crate::vault::files_bytes(&session.index)
        } else {
            0
        };
        Ok((bytes, residue::helper_names(&session.index)))
    })?;
    let plan = FillPlan {
        whole,
        bytes,
        helpers,
        wipe: &wipe,
    };
    let display_name = config.vault.display_name.as_str();
    let outcome = fail_over(&places.selected, &places.chain, |place| {
        if job.is_stopped() {
            return Try::Stop(UprivError::JobCancelled);
        }
        // Never fail over into a destination not yet sealed in `VaultIndex`.
        let trusted = with_open_session(vault_dir, |session| {
            Ok(super::unlocked_trust::is_plain_place_trusted(
                root,
                &session.index,
                place,
            ))
        })
        .unwrap_or(false);
        if !trusted {
            return Try::Fails(FolderState::Refused);
        }
        match dest::try_place(root, vault_id, place, display_name, true) {
            Try::Works(dest) => fill_place(root, vault_id, vault_dir, &dest, &plan, job),
            Try::Fails(state) => Try::Fails(state),
            Try::Stop(error) => Try::Stop(error),
        }
    });
    let device = crate::device::this_device();
    match outcome {
        Failover::Kept(()) => Ok(Vec::new()),
        Failover::Switched { link, reason, .. } => {
            let taking = crate::folder_list::unlocked::selections_taking(
                &places.app,
                &config.unlocked_folder,
                device,
                link,
            );
            let mut switches = crate::folder_list::unlocked::switches(
                &places.app,
                &config.unlocked_folder,
                device,
                vault_id,
                taking,
                reason,
            );
            let saved = crate::config::list_saves::save_unlocked_switch(root, vault_dir, taking);
            for switch in &mut switches {
                switch.saved = saved;
                switch.log();
            }
            Ok(switches)
        }
        Failover::Stopped(error) => Err(error),
        Failover::Unavailable(_) => Err(UprivError::UnlockedFolderUnavailable(
            places.selected.container(root.root()),
        )),
    }
}

/// Fill `dest`: room and names first, so those failures hand over with
/// nothing written; then the record, the folder, and every file.
fn fill_place(
    root: &VaultRoot,
    vault_id: &str,
    vault_dir: &Path,
    dest: &dest::Destination,
    plan: &FillPlan<'_>,
    job: &Job,
) -> Try<(), UprivError> {
    let volume = volume::inspect(&dest.folder);
    let rules = NameRules::new(volume.family);
    if plan.whole {
        let unsupported = with_open_session(vault_dir, |session| {
            Ok(names::unsupported_names(&session.index, &rules))
        });
        match unsupported {
            Ok(names) if !names.is_empty() => return Try::Fails(FolderState::NamesUnsupported),
            Ok(_) => {}
            Err(error) => return Try::Stop(error),
        }
    }
    if let Some(available) = crate::host_fs::free_bytes(&dest.folder) {
        if available < space_needed(plan.bytes) {
            return Try::Fails(FolderState::NoRoom);
        }
    }
    let leaf = match dest::inspect_leaf(&dest.folder, vault_id) {
        Ok(leaf) => leaf,
        Err(UprivError::Io(error)) => return Try::Fails(FolderState::of_io(&error)),
        Err(error) => return Try::Stop(error),
    };
    let folder_id = match crate::folder_list::unlocked::container_id(&dest.container(root)) {
        Ok(Some(id)) => id,
        Ok(None) => return Try::Fails(FolderState::Missing),
        Err(error) => return Try::Fails(FolderState::of_failure(&error)),
    };
    let Some(record_path) = leftover::record_path(root, dest) else {
        return Try::Stop(UprivError::UnlockedFolderUnavailable(dest.folder.clone()));
    };
    let token = uuid::Uuid::new_v4().simple().to_string();
    let record =
        PlainRecord::written_here(record_path, dest.in_data_folder(), token.clone(), folder_id);
    if let Err(error) = runtime_state::add_plain_record(root, vault_id, record) {
        return Try::Stop(error);
    }
    let plain = PlainSession::new(
        dest.folder.clone(),
        token,
        plan.helpers.clone(),
        leaf == dest::Leaf::Missing,
        rules,
        plan.whole,
    );
    let marker = Marker::open(vault_id, &plain.token, &plain.helpers, plain.made_folder);
    if let Err(error) = with_open_session(vault_dir, |session| {
        session.plain = Some(plain);
        Ok(())
    }) {
        let _ = runtime_state::remove_plain_record(root, vault_id, &marker.token);
        return Try::Stop(error);
    }
    let worker = worker::register(vault_id, vault_dir, *plan.wipe, job.stop_flag());
    match fill(dest, leaf, &marker, &worker) {
        Ok(Filled::Done(files)) => {
            if let Err(error) = job
                .final_step()
                .and_then(|()| worker::start(&worker, &dest.folder))
            {
                abandon(root, vault_id, vault_dir, plan.wipe);
                return Try::Stop(error);
            }
            residue::watch(&dest.folder);
            log_event(
                LogLevel::Info,
                "vault_plain_opened",
                &[("id", vault_id), ("files", files.to_string().as_str())],
            );
            Try::Works(())
        }
        // Close asked to stop while the folder was filling. It runs next and
        // wipes what was written.
        Ok(Filled::Cancelled) if is_vault_closing_at(vault_dir) => Try::Works(()),
        // The person stopped the open: wipe what was written here.
        Ok(Filled::Cancelled) => {
            abandon(root, vault_id, vault_dir, plan.wipe);
            Try::Stop(UprivError::JobCancelled)
        }
        Err(error) => {
            let kept = abandon(root, vault_id, vault_dir, plan.wipe);
            match folder_failure(&error) {
                Some(state) if kept == 0 => Try::Fails(state),
                _ => Try::Stop(error),
            }
        }
    }
}

/// The failure of a fill that is the folder's own, so the open may hand over
/// once the wipe of what was written finishes.
fn folder_failure(error: &UprivError) -> Option<FolderState> {
    match error {
        UprivError::UnlockedFolderUnavailable(_) => Some(FolderState::Missing),
        UprivError::PlainFolderUnwritable { .. } => Some(FolderState::FileTooLarge),
        UprivError::Io(io) => Some(FolderState::of_io(io)),
        _ => None,
    }
}

enum Filled {
    Done(u32),
    Cancelled,
}

/// Make the folder, mark it, and write every file.
fn fill(
    dest: &dest::Destination,
    leaf: dest::Leaf,
    marker: &Marker,
    worker: &worker::Worker,
) -> Result<Filled> {
    let folder = dest.folder.as_path();
    if leaf == dest::Leaf::Missing {
        disk::make_leaf(folder)?;
    }
    marker::write(folder, marker)?;
    residue::protect_folder(folder, &marker.helpers);
    let report = worker.pass(sync::PassMode::Immediate)?;
    if worker.cancel_flag().load(Ordering::Relaxed) {
        return Ok(Filled::Cancelled);
    }
    if report.folder_missing {
        return Err(UprivError::UnlockedFolderUnavailable(folder.to_path_buf()));
    }
    if report.unwritable > 0 {
        return Err(UprivError::PlainFolderUnwritable {
            count: report.unwritable as usize,
        });
    }
    Ok(Filled::Done(report.written))
}

/// Undo a fill that ended: wipe what it wrote and drop the folder session.
/// Returns the files the wipe could not remove; while any are left, the
/// record stays.
fn abandon(root: &VaultRoot, vault_id: &str, vault_dir: &Path, wipe: &WipeOptions) -> u32 {
    worker::release(vault_dir);
    let plain = with_open_session(vault_dir, |session| Ok(session.plain.take()))
        .ok()
        .flatten();
    let Some(plain) = plain else {
        return 0;
    };
    let cleared = clear_folder(root, vault_id, &plain, wipe, &AtomicBool::new(false));
    log_event(
        LogLevel::Warn,
        "vault_plain_open_abandoned",
        &[
            ("id", vault_id),
            ("kept", cleared.kept.to_string().as_str()),
        ],
    );
    cleared.kept
}

/// Free space `total` bytes of files need in the folder.
fn space_needed(total: u64) -> u64 {
    total.saturating_add((total / 50).max(SPACE_MARGIN_MIN))
}

/// Whether a store path is in the folder now, for a vault of chosen files;
/// `None` for a whole vault, whose explorer carries no marks.
pub(crate) fn folder_marks(plain: &PlainSession) -> Option<impl Fn(&str) -> bool + '_> {
    (!plain.whole).then_some(move |path: &str| plain.synced.contains_key(path))
}

fn picked(picks: &[String], path: &str) -> bool {
    picks
        .iter()
        .any(|pick| pick.is_empty() || pick == path || disk::is_under(path, pick))
}

fn logical_paths(ui_paths: &[String]) -> Result<Vec<String>> {
    ui_paths.iter().map(|path| from_ui_path(path)).collect()
}

/// `vault_plain_send`: put these files, and everything under these folders,
/// in the folder. The sync thread writes them; this returns how many files
/// are on their way. Refused whole when a name does not fit the folder or the
/// drive lacks the room.
pub fn plain_send(root: &VaultRoot, vault_id: &str, ui_paths: &[String]) -> Result<u32> {
    let vault_dir = plain_vault_dir(root, vault_id)?;
    let picks = logical_paths(ui_paths)?;
    let queued = with_open_session(&vault_dir, |session| {
        let index = &session.index;
        let plain = session
            .plain
            .as_mut()
            .ok_or_else(|| UprivError::VaultNotOpen(vault_id.to_string()))?;
        let new: Vec<_> = index
            .nodes()
            .iter()
            .filter(|node| {
                !is_reserved_logical(&node.path)
                    && !plain.synced.contains_key(&node.path)
                    && picked(&picks, &node.path)
            })
            .collect();
        let already = plain.synced.keys().map(String::as_str);
        let unsupported = names::unsupported_paths(
            already.chain(new.iter().map(|node| node.path.as_str())),
            &plain.rules,
        );
        if !unsupported.is_empty() {
            return Err(UprivError::PlainNamesUnsupported {
                count: unsupported.len(),
                examples: unsupported
                    .into_iter()
                    .take(names::MAX_NAME_EXAMPLES)
                    .collect(),
            });
        }
        let sizes = new
            .iter()
            .filter_map(|node| node.as_file().map(|(_, size, _)| size));
        let files = sizes.clone().count() as u32;
        let needed = space_needed(sizes.fold(0u64, u64::saturating_add));
        if let Some(available) = crate::host_fs::free_bytes(&plain.folder) {
            if available < needed {
                return Err(UprivError::PlainSpaceShort { needed, available });
            }
        }
        plain
            .pending
            .extend(new.iter().map(|node| node.path.clone()));
        Ok(files)
    })?;
    store_changed(&vault_dir);
    log_event(
        LogLevel::Info,
        "vault_plain_sent",
        &[("id", vault_id), ("files", queued.to_string().as_str())],
    );
    Ok(queued)
}

/// What `vault_plain_unsend` did. `kept` files changed after the vault last
/// saved them, so they stay in the folder until a pass saves them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlainUnsend {
    pub removed: u32,
    pub kept: u32,
}

/// `vault_plain_unsend`: wipe these files, and everything under these folders,
/// from the folder. The vault keeps them. A pass runs first, so what other
/// apps changed is saved before the folder copy goes. A whole-vault folder
/// holds every file by choice, so nothing leaves it.
pub fn plain_unsend(root: &VaultRoot, vault_id: &str, ui_paths: &[String]) -> Result<PlainUnsend> {
    let vault_dir = plain_vault_dir(root, vault_id)?;
    let picks = logical_paths(ui_paths)?;
    let whole = with_open_session(&vault_dir, |session| {
        Ok(session.plain.as_ref().is_some_and(|plain| plain.whole))
    })?;
    if whole {
        return Ok(PlainUnsend::default());
    }
    // Keep the settle window here so Remove from folder never wipes a file
    // another app modified moments ago.
    worker::run_now(&vault_dir, vault_id, sync::PassMode::Scheduled)?;
    let wipe = WipeOptions::for_vault_dir(&vault_dir);
    let outcome = worker::exclusive(&vault_dir, vault_id, || {
        let (folder, files, mut dirs) = with_open_session(&vault_dir, |session| {
            let plain = session
                .plain
                .as_mut()
                .ok_or_else(|| UprivError::VaultNotOpen(vault_id.to_string()))?;
            plain.pending.retain(|path| !picked(&picks, path));
            let mut files = Vec::new();
            let mut dirs = BTreeSet::new();
            for (path, entry) in plain.synced.iter().filter(|(path, _)| picked(&picks, path)) {
                match entry {
                    Synced::File { disk: stamp, .. } => files.push((path.clone(), *stamp)),
                    Synced::Dir => {
                        dirs.insert(path.clone());
                    }
                }
            }
            Ok((plain.folder.clone(), files, dirs))
        })?;
        let mut removed = Vec::new();
        let mut outcome = PlainUnsend::default();
        for (path, stamp) in files {
            let gone = sweep::wipe_one(&folder, &path, &stamp, &wipe).unwrap_or(false)
                || matches!(disk::stamp_at(&disk::os_path(&folder, &path)), Ok(None));
            if gone {
                outcome.removed += 1;
                let mut parent = parent_logical(&path);
                while let Some(dir) = parent {
                    dirs.insert(dir.to_string());
                    parent = parent_logical(dir);
                }
                removed.push(path);
            } else {
                outcome.kept += 1;
            }
        }
        // Deepest first. A folder that still holds something stays.
        let mut dirs: Vec<String> = dirs.into_iter().collect();
        dirs.sort_by_key(|path| std::cmp::Reverse(path.len()));
        dirs.retain(|path| crate::host_fs::remove_dir(disk::os_path(&folder, path)).is_ok());
        removed.extend(dirs);
        with_open_session(&vault_dir, |session| {
            if let Some(plain) = session.plain.as_mut() {
                for path in &removed {
                    plain.synced.remove(path);
                }
                if plain.listing_changed() {
                    session.tree_revision = session.tree_revision.saturating_add(1);
                }
            }
            Ok(())
        })?;
        Ok(outcome)
    })?;
    log_event(
        LogLevel::Info,
        "vault_plain_unsent",
        &[
            ("id", vault_id),
            ("removed", outcome.removed.to_string().as_str()),
            ("kept", outcome.kept.to_string().as_str()),
        ],
    );
    Ok(outcome)
}

/// The closing pass of a plaintext vault: the thread stops, then one last
/// pass saves what other apps changed. `None` for any other vault. `hurry`
/// skips the pass, or ends it at the next file.
///
/// Waits for an open that is still filling the folder; [`activate`] stops
/// early once this cancels it.
pub(crate) fn before_close(vault_dir: &Path, hurry: &AtomicBool) -> Option<PlainSyncReport> {
    worker::cancel(vault_dir);
    let closing = crate::session::with_vault_dir_lock(vault_dir, || {
        let plain = with_open_session(vault_dir, |session| Ok(session.plain.is_some()))?;
        if !plain {
            return Ok(None);
        }
        worker::stop(vault_dir);
        if hurry.load(Ordering::Relaxed) {
            return Ok(None);
        }
        let wipe = WipeOptions::for_vault_dir(vault_dir);
        match sync::run(vault_dir, sync::PassMode::Closing, hurry, &wipe) {
            Ok(report) => Ok(Some(report)),
            Err(_) => {
                log_event(LogLevel::Warn, "vault_plain_close_pass_failed", &[]);
                Ok(Some(PlainSyncReport::default()))
            }
        }
    });
    closing.ok().flatten()
}

/// Stop the sync of a vault whose data folder Upriv left: no pass may save
/// into its store anymore. Nothing of its plain-text folder is touched, as
/// after a crash.
pub(crate) fn stop_sync(vault_dir: &Path) {
    worker::stop(vault_dir);
}

/// Close could not save the store and put the session back: sync resumes.
pub(crate) fn resume_after_failed_close(vault_dir: &Path, vault_id: &str) {
    let folder = with_open_session(vault_dir, |session| {
        Ok(session.plain.as_mut().map(|plain| {
            plain.dropped = 0;
            plain.folder.clone()
        }))
    });
    let Ok(Some(folder)) = folder else {
        return;
    };
    let wipe = WipeOptions::for_vault_dir(vault_dir);
    let worker = worker::register(vault_id, vault_dir, wipe, Arc::default());
    if worker::start(&worker, &folder).is_err() {
        log_event(
            LogLevel::Warn,
            "vault_plain_sync_stopped",
            &[("id", vault_id)],
        );
    }
}

/// Close pins the backup from before this session when other apps changed
/// most of the vault.
pub(crate) fn wants_pinned_backup(plain: &PlainSession) -> bool {
    plain.mass_changed()
}

/// The marker in the folder, when it proves the folder is this session's.
fn session_marker(vault_id: &str, plain: &PlainSession) -> Option<Marker> {
    marker::read(&plain.folder)
        .ok()
        .flatten()
        .filter(|marker| marker.written_by(vault_id, &plain.token))
}

/// Close now, before the seal: remove the files, so the system drops what it
/// has not written of them and the seal does not wait behind that. The store
/// keeps every saved file. Nothing is recorded as synced afterwards, so if the
/// seal fails the session goes back and the next pass fills the folder again.
/// A folder the marker does not prove is left to [`clear_folder`].
pub(crate) fn drop_files_before_seal(vault_id: &str, vault_dir: &Path, plain: &mut PlainSession) {
    if session_marker(vault_id, plain).is_none() {
        return;
    }
    let mut skip = vec![MARKER_NAME];
    skip.extend(plain.helpers.iter().map(String::as_str));
    let opts = WipeOptions::for_vault_dir(vault_dir);
    let swept = sweep::sweep_folder(&plain.folder, &skip, &opts, &mut |_, _| Visit::Delete);
    plain.dropped = swept.map_or(0, |swept| swept.removed);
    plain
        .pending
        .extend(plain.synced.drain().map(|(path, _)| path));
}

/// After the store is saved: clear what the folder holds, and leave the
/// folder the way the next open expects. `hurry` is the running close's flag.
pub(crate) fn after_close(
    root: &VaultRoot,
    vault_id: &str,
    vault_dir: &Path,
    plain: PlainSession,
    closing: Option<PlainSyncReport>,
    backup_pinned: bool,
    hurry: &AtomicBool,
) -> PlainCloseSummary {
    let wipe = WipeOptions::for_vault_dir(vault_dir);
    let cleared = clear_folder(root, vault_id, &plain, &wipe, hurry);
    let closing = closing.unwrap_or_default();
    let summary = PlainCloseSummary {
        saved: closing.saved,
        conflicts: closing.conflicts,
        held_deletions: plain.held_deletions.len() as u32,
        removed: plain.dropped + cleared.removed,
        kept: cleared.kept,
        leftover: cleared.kept > 0 && leftover::holds_leftover(root, vault_id),
        totals: plain.totals,
        backup_pinned,
    };
    log_event(
        LogLevel::Info,
        "vault_plain_closed",
        &[
            ("id", vault_id),
            ("removed", summary.removed.to_string().as_str()),
            ("kept", summary.kept.to_string().as_str()),
        ],
    );
    summary
}

/// What clearing the folder did. `kept` files are still in it.
#[derive(Default)]
struct FolderCleared {
    removed: u32,
    kept: u32,
}

/// Remove what this session wrote or saved, then the folder when nothing of
/// the user's was left in it.
///
/// Only files whose stamp is the one the last pass saw are removed, so this
/// runs even when the marker is gone: a folder put in its place holds none
/// of them. From the moment `hurry` is set the rest go with no overwrite,
/// and that also takes what the last pass never saw while the marker proves
/// the folder is this session's.
fn clear_folder(
    root: &VaultRoot,
    vault_id: &str,
    plain: &PlainSession,
    opts: &WipeOptions,
    hurry: &AtomicBool,
) -> FolderCleared {
    let folder = plain.folder.as_path();
    let marker = session_marker(vault_id, plain);
    let proven = marker.is_some();
    let mut choose = |rel: &str, stamp: &DiskStamp| {
        let known = saved_or_ours(plain, rel, stamp);
        if !hurry.load(Ordering::Relaxed) {
            known
        } else if proven || known == Visit::Wipe {
            Visit::Delete
        } else {
            Visit::Keep
        }
    };
    let cleared = match sweep::sweep_folder_until(folder, &[MARKER_NAME], opts, hurry, &mut choose)
    {
        Ok(swept) => FolderCleared {
            removed: swept.removed,
            kept: swept.kept.len() as u32,
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => FolderCleared::default(),
        Err(_) => FolderCleared {
            removed: 0,
            kept: 1,
        },
    };
    if cleared.kept == 0 {
        let finished = match &marker {
            Some(marker) => leftover::finish_folder(root, folder, marker).is_ok(),
            None => {
                if plain.made_folder && crate::host_fs::remove_dir(folder).is_ok() {
                    leftover::release_container_of(root, folder);
                }
                true
            }
        };
        if finished {
            let _ = runtime_state::remove_plain_record(root, vault_id, &plain.token);
        }
    }
    residue::purge_after_close(folder, opts);
    cleared
}

/// A file the store holds as it is on disk, a temp file of the sync, or a
/// helper file the session wrote.
fn saved_or_ours(plain: &PlainSession, rel: &str, stamp: &DiskStamp) -> Visit {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    let helper = !rel.contains('/') && plain.helpers.iter().any(|helper| helper == rel);
    let saved = matches!(plain.synced.get(rel), Some(Synced::File { disk, .. }) if disk == stamp);
    if helper || saved || disk::is_temp_name(name) {
        Visit::Wipe
    } else {
        Visit::Keep
    }
}

fn plain_vault_dir(root: &VaultRoot, vault_id: &str) -> Result<PathBuf> {
    let vault_dir = root.vault_dir(vault_id)?;
    let open_plain = with_open_session(&vault_dir, |session| Ok(session.plain.is_some()))?;
    if !open_plain {
        return Err(UprivError::VaultNotOpen(vault_id.to_string()));
    }
    Ok(vault_dir)
}

/// `vault_plain_sync`: one immediate two-way pass now, for an explicit
/// explorer refresh or a phone app returning to the foreground.
pub fn plain_sync(root: &VaultRoot, vault_id: &str) -> Result<PlainSyncReport> {
    let vault_dir = plain_vault_dir(root, vault_id)?;
    worker::run_now(&vault_dir, vault_id, sync::PassMode::Immediate)
}

/// `vault_plain_status`: the open folder and how syncing went.
pub fn plain_status(root: &VaultRoot, vault_id: &str) -> Result<PlainStatus> {
    let vault_dir = plain_vault_dir(root, vault_id)?;
    with_open_session(&vault_dir, |session| {
        let plain = session
            .plain
            .as_ref()
            .ok_or_else(|| UprivError::VaultNotOpen(vault_id.to_string()))?;
        Ok(PlainStatus {
            folder: plain.folder.display().to_string(),
            since: plain.since.clone(),
            last: plain.last.clone(),
            held_deletions: plain
                .held_deletions
                .iter()
                .take(MAX_HELD_LISTED)
                .cloned()
                .collect(),
            held_count: plain.held_deletions.len() as u32,
            totals: plain.totals,
        })
    })
}

/// `vault_plain_deletions`: remove the files whose deletion is held from the
/// store (`apply`), or write them back to the folder.
pub fn plain_deletions(root: &VaultRoot, vault_id: &str, apply: bool) -> Result<PlainStatus> {
    let vault_dir = plain_vault_dir(root, vault_id)?;
    let removed = worker::exclusive(&vault_dir, vault_id, || {
        with_open_session(&vault_dir, |session| {
            sync::settle_held_deletions(session, apply)
        })
    })?;
    log_event(
        LogLevel::Info,
        "vault_plain_deletions_settled",
        &[("id", vault_id), ("removed", removed.to_string().as_str())],
    );
    store_changed(&vault_dir);
    plain_status(root, vault_id)
}
