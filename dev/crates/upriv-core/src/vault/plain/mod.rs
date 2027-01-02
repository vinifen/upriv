//! Plaintext vaults (`plain_text`). While one is open, its files can also be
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
//! Open order: the vault's unlocked folders are walked, each place checked,
//! the folder recorded in `state.json`, made, marked, and held open, then
//! filled. A place that fails before the first byte hands over to the next;
//! one that fails after it is wiped first, and hands over only when that
//! wipe finishes.
//!
//! A folder whose drive goes away while the vault is open says nothing about
//! the vault's files anymore, also once it is back: no pass runs until the
//! next unlock, and the record keeps the folder known.

mod dest;
mod disk;
mod explorer_previews;
mod leftover;
mod marker;
mod names;
mod residue;
mod sweep;
mod sync;
mod volume;
mod worker;

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde::Serialize;

use self::disk::DiskStamp;
use self::explorer_previews::ExplorerPreviews;
use self::marker::{Marker, MARKER_NAME};
use self::names::NameRules;
use self::sweep::Visit;
use self::sync::{Loss, Synced, SyncedFile};
use crate::error::{Result, UprivError};
use crate::folder_list::folder_file::folder_id;
use crate::folder_list::{first_that_works, Switch, Try, Walk};
use crate::folder_probe::{FolderState, FOLDER_SWITCH_CHECK_LIMIT};
use crate::held_folder::HeldFolder;
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::runtime_state::{self, PlainRecord};
use crate::session::{is_vault_closing_at, with_open_session, Job};
use crate::settings::{load_vault_settings, VaultSettings};
use crate::store::{
    from_ui_path, is_reserved_logical, parent_logical, VaultPlainFiles, VaultStorage,
};
use crate::vault::unlocked_folder::{agreed_storage, make_place, note_place_in_use};

pub(crate) use dest::{plain_destination, preview_place};
pub(crate) use leftover::{
    inspect_plain_for_data_folder_delete, wipe_plain_for_data_folder_delete, PlainVaultInfo,
};
pub use leftover::{
    plain_leftover, remove_plain_leftover, PlainKeptReason, PlainKeptWarning, PlainLeftover,
    PlainWipe,
};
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
pub use leftover::{plain_record_forget, PlainRecordState, PlainRecordTarget, PlainRecordView};
pub(crate) use sync::read_copies_again;
pub(crate) use worker::store_changed;

/// Free space a folder must have beyond the vault's files: room for the
/// temp copy of the largest write and for the filesystem's own overhead.
const SPACE_MARGIN_MIN: u64 = 16 * 1024 * 1024;
/// Most files one list of a status names.
const MAX_HELD_LISTED: usize = 50;

/// An open plaintext vault's folder, and what both sides looked like after
/// the last pass.
pub(crate) struct PlainSession {
    folder: PathBuf,
    /// The folder held open since it was marked: what its path leads to now
    /// counts only while that is the same folder. `None` before that.
    anchor: Option<Arc<HeldFolder>>,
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
    /// Files whose copies are gone, empty, or shorter, waiting for the person
    /// ([`Loss`]). Not the vault's unclaimed blobs (`store::unclaimed`).
    held: BTreeMap<String, Loss>,
    /// The ones the person told Upriv to do in the vault too, for the pass
    /// that follows.
    accepted: BTreeMap<String, Loss>,
    /// Paths other apps changed or removed this session.
    touched: HashSet<String>,
    /// Files other apps left empty, and the vault with them.
    emptied: HashSet<String>,
    /// Most files the vault's folder held at once this session; with chosen
    /// files, the most the vault held.
    tracked: usize,
    /// Files Close now removed before the seal.
    dropped: u32,
    /// What Explorer may have drawn of the folder this session.
    previews: ExplorerPreviews,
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
            previews: ExplorerPreviews::default(),
            folder,
            anchor: None,
            token,
            helpers,
            made_folder,
            rules,
            whole,
            synced: HashMap::new(),
            pending: BTreeSet::new(),
            listed: HashSet::new(),
            held: BTreeMap::new(),
            accepted: BTreeMap::new(),
            touched: HashSet::new(),
            emptied: HashSet::new(),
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

    /// Other apps changed most of the vault this session, or left a file of
    /// it empty: close keeps the backup from before it, so the new one cannot
    /// push it out.
    pub(crate) fn wants_pinned_backup(&self) -> bool {
        !self.emptied.is_empty() || sync::is_mass_change(self.touched.len(), self.tracked)
    }

    /// Fails with [`UprivError::PlainFolderLost`] when the folder's path does
    /// not lead to it anymore, or its drive was away meanwhile.
    fn ensure_in_place(&self) -> Result<()> {
        let in_place = self
            .anchor
            .as_ref()
            .is_some_and(|anchor| anchor.ensure_same().is_ok());
        in_place.then_some(()).ok_or(UprivError::PlainFolderLost)
    }

    fn held_like(&self, wanted: impl Fn(&Loss) -> bool) -> PlainHeldFiles {
        let paths = || {
            self.held
                .iter()
                .filter(|(_, loss)| wanted(loss))
                .map(|(path, _)| path)
        };
        PlainHeldFiles {
            count: paths().count() as u32,
            paths: paths().take(MAX_HELD_LISTED).cloned().collect(),
        }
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
    /// Files whose copies are gone, empty, or shorter, waiting for the person.
    pub held: u32,
    /// Links, special files, unreadable entries, and names a vault cannot hold.
    pub skipped: u32,
    /// Store files the folder refused: names its system cannot hold, or a full drive.
    pub unwritable: u32,
    /// Steps left for the next pass because a side moved on meanwhile.
    pub retry: u32,
    /// The folder or its marker is gone, or its drive was away meanwhile.
    /// Nothing of it was saved.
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

/// Files of the vault whose copies wait for the person.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlainHeldFiles {
    pub count: u32,
    /// The first of them, for the prompt.
    pub paths: Vec<String>,
}

/// `vault_plain_status`. Empty while the open vault has no folder yet.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlainStatus {
    pub folder: String,
    /// UTC time the folder was filled (RFC 3339).
    pub since: String,
    pub last: Option<PlainSyncReport>,
    /// Copies that are gone from the folder.
    pub held_removed: PlainHeldFiles,
    /// Copies that became empty or shorter.
    pub held_shrunk: PlainHeldFiles,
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
    /// Files whose copies were gone, empty, or shorter, with no answer from
    /// the person. The store kept them.
    pub held: u32,
    pub removed: u32,
    pub kept: u32,
    /// The kept files stay in a folder its marker still proves is this
    /// vault's: the list shows a leftover until Delete the folder wipes it.
    pub leftover: bool,
    /// The folder did not answer, so nothing was wiped there: its record
    /// stays until it does, or until the person forgets it.
    pub folder_missing: bool,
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
/// device, lists that name no folder, or no place that can take the folder
/// stops the open before the key is derived. A leftover folder is
/// checked for every open, whatever the mode ([`ensure_no_leftover`]).
pub(crate) fn check_before_unlock(
    root: &DataFolder,
    vault_id: &str,
    settings: &VaultSettings,
) -> Result<()> {
    dest::preview_place(root, vault_id, settings).map(|_| ())
}

/// What the store gives a fill: its size and helper names.
struct FillPlan {
    whole: bool,
    bytes: u64,
    helpers: Vec<String>,
}

/// Fill the folder of a vault that was just unlocked: the first of its
/// unlocked folders that takes it. Returns what the person is told when that
/// is not the one used last time. The caller holds the vault's directory
/// lock. This is the one place that starts writing readable files, so it goes
/// by the storage value itself ([`agreed_storage`]): with none agreed, or one
/// that is not plain text, it writes nothing.
///
/// On failure, or a stop of `job`, the caller drops the session. What was
/// written is wiped first; when that wipe falls short, the record stays and
/// the vault lists as recovery. The fill is the job's last stoppable step.
pub(crate) fn activate(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
    job: &Job,
) -> Result<Option<Switch>> {
    require_known_device()?;
    let settings = load_vault_settings(vault_dir)?;
    let agreed = agreed_storage(vault_dir, &settings)?;
    let Some(storage) = agreed.filter(VaultStorage::is_plain) else {
        return Ok(None);
    };
    let chain = dest::places(root, &settings)?;
    let whole = storage.plain_files == VaultPlainFiles::Whole;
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
    };
    let walk = first_that_works(&chain, |place| {
        if job.is_stopped() {
            return Try::Stop(UprivError::JobStopped);
        }
        let dest = match dest::try_place(root, vault_id, &chain, place) {
            Try::Works(dest) => dest,
            Try::Fails(state) => return Try::Fails(state),
            Try::Stop(error) => return Try::Stop(error),
        };
        // Never fill a destination not yet sealed in `VaultIndex`.
        let trusted = with_open_session(vault_dir, |session| {
            Ok(super::unlocked_trust::is_plain_place_trusted(
                root,
                &session.index,
                &dest.place,
            ))
        })
        .unwrap_or(false);
        if !trusted {
            return Try::Fails(FolderState::Refused);
        }
        let state = make_place(root, &dest.place, vault_id, FOLDER_SWITCH_CHECK_LIMIT);
        if !state.is_ok() {
            return Try::Fails(state);
        }
        match fill_place(root, vault_id, vault_dir, &dest, &plan, job) {
            Try::Works(()) => Try::Works(dest.place),
            Try::Fails(state) => Try::Fails(state),
            Try::Stop(error) => Try::Stop(error),
        }
    });
    match walk {
        Walk::Works {
            value: place,
            skipped,
            ..
        } => Ok(note_place_in_use(
            root, vault_id, vault_dir, &chain, &place, skipped,
        )),
        Walk::Stopped(error) => Err(error),
        Walk::Unavailable(_) => Err(dest::unavailable(root, &chain)),
    }
}

/// Fill `dest`: room and names first, so those failures hand over with
/// nothing written; then the record, the folder, and every file.
fn fill_place(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
    dest: &dest::Destination,
    plan: &FillPlan,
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
    let leaf = match dest::inspect_leaf(root, &dest.folder, vault_id) {
        Ok(leaf) => leaf,
        Err(UprivError::Io(error)) => return Try::Fails(FolderState::of_io(&error)),
        Err(error) => return Try::Stop(error),
    };
    let folder_id = match folder_id(&dest.upriv_folder(root)) {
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
        token.clone(),
        plan.helpers.clone(),
        leaf == dest::Leaf::Missing,
        rules,
        plan.whole,
    );
    let marked = with_open_session(vault_dir, |session| {
        let identity = session.keys.identity();
        let marker = Marker::open(
            vault_id,
            identity,
            &plain.token,
            &plain.helpers,
            plain.made_folder,
        );
        session.plain = Some(plain);
        Ok(marker)
    });
    let marker = match marked {
        Ok(marker) => marker,
        Err(error) => {
            let _ = runtime_state::remove_plain_record(root, vault_id, &token);
            return Try::Stop(error);
        }
    };
    let worker = worker::register(vault_id, vault_dir, job.stop_flag());
    match fill(vault_dir, dest, leaf, &marker, &worker) {
        Ok(Filled::Done(files)) => {
            if let Err(error) = job
                .final_step()
                .and_then(|()| worker::start(&worker, &dest.folder))
            {
                abandon(root, vault_id, vault_dir);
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
            abandon(root, vault_id, vault_dir);
            Try::Stop(UprivError::JobStopped)
        }
        Err(error) => {
            let kept = abandon(root, vault_id, vault_dir);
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

/// Make the folder, mark it, hold it open, and write every file.
fn fill(
    vault_dir: &Path,
    dest: &dest::Destination,
    leaf: dest::Leaf,
    marker: &Marker,
    worker: &worker::Worker,
) -> Result<Filled> {
    let folder = dest.folder.as_path();
    match leaf {
        dest::Leaf::Missing => disk::make_leaf(folder)?,
        dest::Leaf::Empty => wipe_temps(folder)?,
    }
    marker::write(folder, marker)?;
    let anchor = Arc::new(HeldFolder::open(folder)?);
    with_open_session(vault_dir, |session| {
        if let Some(plain) = session.plain.as_mut() {
            plain.anchor = Some(anchor);
        }
        Ok(())
    })?;
    residue::protect_folder(folder, &marker.helper_files);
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

/// Wipe the temporary files an open that was cut off left in `folder`.
fn wipe_temps(folder: &Path) -> Result<()> {
    sweep::sweep_folder(folder, &[], &mut |rel, _| {
        if disk::is_temp_name(rel) {
            Visit::Wipe
        } else {
            Visit::Keep
        }
    })?;
    Ok(())
}

/// Undo a fill that ended: wipe what it wrote and drop the folder session.
/// Returns the files the wipe could not remove; while any are left, the
/// record stays.
fn abandon(root: &DataFolder, vault_id: &str, vault_dir: &Path) -> u32 {
    worker::release(vault_dir);
    let plain = with_open_session(vault_dir, |session| Ok(session.plain.take()))
        .ok()
        .flatten();
    let Some(plain) = plain else {
        return 0;
    };
    let cleared = clear_folder(root, vault_id, plain, &AtomicBool::new(false));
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
pub fn plain_send(root: &DataFolder, vault_id: &str, ui_paths: &[String]) -> Result<u32> {
    let vault_dir = plain_vault_dir(root, vault_id)?;
    let picks = logical_paths(ui_paths)?;
    let queued = with_open_session(&vault_dir, |session| {
        let index = &session.index;
        let plain = session
            .plain
            .as_mut()
            .ok_or_else(|| UprivError::VaultNotOpen(vault_id.to_string()))?;
        plain.ensure_in_place()?;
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
pub fn plain_unsend(root: &DataFolder, vault_id: &str, ui_paths: &[String]) -> Result<PlainUnsend> {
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
    let report = worker::run_now(&vault_dir, vault_id, sync::PassMode::Scheduled)?;
    if report.folder_missing {
        return Err(UprivError::PlainFolderLost);
    }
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
                    Synced::File(file) => files.push((path.clone(), file.disk)),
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
            let gone = sweep::wipe_one(&folder, &path, &stamp).unwrap_or(false)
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

/// The closing pass of a plaintext vault: the thread stops, then a last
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
        match sync::run_closing(vault_dir, hurry) {
            Ok(report) => Ok(Some(report)),
            Err(_) => {
                log_event(LogLevel::Warn, "vault_plain_close_pass_failed", &[]);
                Ok(Some(PlainSyncReport::default()))
            }
        }
    });
    closing.ok().flatten()
}

/// Stop the sync of a vault whose session core ended: no pass may save into
/// its store anymore. Nothing of its plain-text folder is touched, as after a
/// crash. Not for the sync's own thread, which this waits for.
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
    let worker = worker::register(vault_id, vault_dir, Arc::default());
    if worker::start(&worker, &folder).is_err() {
        log_event(
            LogLevel::Warn,
            "vault_plain_sync_stopped",
            &[("id", vault_id)],
        );
    }
}

/// The marker in the folder, when it proves the folder is this session's.
fn session_marker(plain: &PlainSession) -> Option<Marker> {
    marker::read(&plain.folder)
        .ok()
        .flatten()
        .filter(|marker| marker.written_by(&plain.token))
}

/// Close now, before the seal: remove the files, so the system drops what it
/// has not written of them and the seal does not wait behind that. The store
/// keeps every saved file. Nothing is recorded as synced afterwards, so if the
/// seal fails the session goes back and the next pass fills the folder again.
/// A folder the marker does not prove is left to [`clear_folder`].
pub(crate) fn drop_files_before_seal(plain: &mut PlainSession) {
    if session_marker(plain).is_none() {
        return;
    }
    let mut skip = vec![MARKER_NAME];
    skip.extend(plain.helpers.iter().map(String::as_str));
    let previews = &mut plain.previews;
    previews.note_folders(&plain.folder);
    let swept = sweep::sweep_folder(&plain.folder, &skip, &mut |rel, stamp| {
        previews.note_file(rel, stamp);
        Visit::Delete
    });
    plain.dropped = swept.map_or(0, |swept| swept.removed);
    plain
        .pending
        .extend(plain.synced.drain().map(|(path, _)| path));
}

/// After the store is saved: clear what the folder holds, and leave the
/// folder the way the next open expects. `hurry` is the running close's flag.
pub(crate) fn after_close(
    root: &DataFolder,
    vault_id: &str,
    plain: PlainSession,
    closing: Option<PlainSyncReport>,
    backup_pinned: bool,
    hurry: &AtomicBool,
) -> PlainCloseSummary {
    let (held, dropped, totals) = (plain.held.len() as u32, plain.dropped, plain.totals);
    let cleared = clear_folder(root, vault_id, plain, hurry);
    let closing = closing.unwrap_or_default();
    let summary = PlainCloseSummary {
        saved: closing.saved,
        conflicts: closing.conflicts,
        held,
        removed: dropped + cleared.removed,
        kept: cleared.kept,
        leftover: cleared.kept > 0 && leftover::holds_leftover(root, vault_id),
        folder_missing: cleared.kept == 0 && !cleared.settled,
        totals,
        backup_pinned,
    };
    log_event(
        LogLevel::Info,
        "vault_plain_closed",
        &[
            ("id", vault_id),
            ("removed", summary.removed.to_string().as_str()),
            ("kept", summary.kept.to_string().as_str()),
            (
                "folder_missing",
                summary.folder_missing.to_string().as_str(),
            ),
        ],
    );
    summary
}

/// What clearing the folder did. `kept` files are still in it.
#[derive(Default)]
struct FolderCleared {
    removed: u32,
    kept: u32,
    /// Nothing of the session is on the disk, and the record of it is gone.
    settled: bool,
}

/// Remove what this session wrote or saved, then the folder when nothing of
/// the user's was left in it.
///
/// Only files whose stamp is the one the last pass saw are removed, so this
/// runs even when the marker is gone: a folder put in its place holds none
/// of them. From the moment `hurry` is set the rest go with no overwrite,
/// and that also takes what the last pass never saw while the marker proves
/// the folder is this session's.
///
/// The record goes once the folder is wiped, or proven gone. A folder that
/// does not answer may be on a drive that is away, with its files.
fn clear_folder(
    root: &DataFolder,
    vault_id: &str,
    mut plain: PlainSession,
    hurry: &AtomicBool,
) -> FolderCleared {
    // Windows keeps the name of a folder on some drives while it is open.
    plain.anchor = None;
    let marker = session_marker(&plain);
    let proven = marker.is_some();
    let mut previews = std::mem::take(&mut plain.previews);
    previews.note_folders(&plain.folder);
    let folder = plain.folder.as_path();
    let mut choose = |rel: &str, stamp: &DiskStamp| {
        previews.note_file(rel, stamp);
        let known = saved_or_ours(&plain, rel, stamp);
        if !hurry.load(Ordering::Relaxed) {
            known
        } else if proven || known == Visit::Wipe {
            Visit::Delete
        } else {
            Visit::Keep
        }
    };
    let (removed, kept) =
        match sweep::sweep_folder_until(folder, &[MARKER_NAME], hurry, &mut choose) {
            Ok(swept) => (swept.removed, swept.kept.len() as u32),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (0, 0),
            Err(_) => (0, 1),
        };
    let settled = kept == 0
        && match &marker {
            Some(marker) => {
                leftover::finish_folder(root, folder, marker).is_ok()
                    && runtime_state::remove_plain_record(root, vault_id, &plain.token).is_ok()
            }
            None => {
                let gone = leftover::forget_if_gone(root, vault_id);
                if gone && plain.made_folder && crate::host_fs::remove_dir(folder).is_ok() {
                    leftover::release_upriv_folder_of(root, folder);
                }
                gone
            }
        };
    residue::purge_after_close(folder, previews);
    FolderCleared {
        removed,
        kept,
        settled,
    }
}

/// A file the store holds as it is on disk, a temp file of the sync, a helper
/// file the session wrote, or an empty copy of a file the store kept, which
/// has nothing of its own.
fn saved_or_ours(plain: &PlainSession, rel: &str, stamp: &DiskStamp) -> Visit {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    let helper = !rel.contains('/') && plain.helpers.iter().any(|helper| helper == rel);
    let saved = matches!(
        plain.synced.get(rel),
        Some(Synced::File(SyncedFile { disk, .. })) if disk == stamp || stamp.len == 0
    );
    if helper || saved || disk::is_temp_name(name) {
        Visit::Wipe
    } else {
        Visit::Keep
    }
}

fn plain_vault_dir(root: &DataFolder, vault_id: &str) -> Result<PathBuf> {
    let vault_dir = root.vault_dir(vault_id)?;
    let open_plain = with_open_session(&vault_dir, |session| Ok(session.plain.is_some()))?;
    if !open_plain {
        return Err(UprivError::VaultNotOpen(vault_id.to_string()));
    }
    Ok(vault_dir)
}

/// `vault_plain_sync`: one immediate two-way pass now, for an explicit
/// explorer refresh or a phone app returning to the foreground. An open vault
/// with no folder, such as one whose folder waits for the person's yes, has
/// nothing to pass over.
pub fn plain_sync(root: &DataFolder, vault_id: &str) -> Result<PlainSyncReport> {
    let vault_dir = root.vault_dir(vault_id)?;
    if !with_open_session(&vault_dir, |session| Ok(session.plain.is_some()))? {
        return Ok(PlainSyncReport::default());
    }
    worker::run_now(&vault_dir, vault_id, sync::PassMode::Immediate)
}

/// `vault_plain_status`: the open folder and how syncing went.
pub fn plain_status(root: &DataFolder, vault_id: &str) -> Result<PlainStatus> {
    let vault_dir = root.vault_dir(vault_id)?;
    with_open_session(&vault_dir, |session| {
        let Some(plain) = session.plain.as_ref() else {
            return Ok(PlainStatus::default());
        };
        Ok(PlainStatus {
            folder: crate::host_fs::path_text(&plain.folder),
            since: plain.since.clone(),
            last: plain.last.clone(),
            held_removed: plain.held_like(|loss| *loss == Loss::Removed),
            held_shrunk: plain.held_like(|loss| *loss != Loss::Removed),
            totals: plain.totals,
        })
    })
}

/// `vault_plain_held_answer`: do in the vault what happened to the copies that
/// wait for the person (`apply`), or write the vault's files back to the
/// folder. The sync thread does it right after.
pub fn plain_held_answer(root: &DataFolder, vault_id: &str, apply: bool) -> Result<PlainStatus> {
    let vault_dir = plain_vault_dir(root, vault_id)?;
    let files = worker::exclusive(&vault_dir, vault_id, || {
        with_open_session(&vault_dir, |session| {
            let plain = session
                .plain
                .as_mut()
                .ok_or_else(|| UprivError::VaultNotOpen(vault_id.to_string()))?;
            plain.ensure_in_place()?;
            Ok(sync::answer_held(plain, apply))
        })
    })?;
    log_event(
        LogLevel::Info,
        "vault_plain_held_answered",
        &[
            ("id", vault_id),
            ("files", files.to_string().as_str()),
            ("applied", apply.to_string().as_str()),
        ],
    );
    store_changed(&vault_dir);
    plain_status(root, vault_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{VaultStorageMode, KEY_COPY_LEN};
    use crate::test_support::{
        data_folder_with, quiet_settings, unlocked_rows, write_with_folders, FAST_KDF,
    };
    use crate::vault::{fs_read_file, fs_write_file};
    use crate::{close_vault, create_vault, open_vault};

    const PW: &[u8] = b"pass-word-ok";

    /// An open plain-text vault with `files` files (`f0.txt`, …), every one of
    /// them in its folder and on the drive.
    struct Open {
        _tmp: tempfile::TempDir,
        root: DataFolder,
        names: Vec<String>,
        folder: PathBuf,
    }

    impl Open {
        fn new(files: usize, plain_files: VaultPlainFiles) -> Self {
            Self::with(files, plain_files, |_| {})
        }

        fn with(
            files: usize,
            plain_files: VaultPlainFiles,
            edit: impl FnOnce(&mut VaultSettings),
        ) -> Self {
            let (tmp, root) = data_folder_with(&[]);
            let place = tmp.path().join("place");
            std::fs::create_dir(&place).unwrap();
            let mut settings = quiet_settings("notes", "Notes");
            settings.storage.mode = VaultStorageMode::PlainText;
            settings.storage.plain_files = plain_files;
            unlocked_rows(&mut settings, &[&place]);
            edit(&mut settings);
            create_vault(&root, settings, PW, FAST_KDF).unwrap();
            open_vault(&root, "notes", PW).unwrap();
            let names: Vec<String> = (0..files).map(|n| format!("f{n}.txt")).collect();
            for name in &names {
                fs_write_file(&root, "notes", &format!("/{name}"), &body(name)).unwrap();
            }
            let open = Self {
                folder: place.join("upriv-unlocked/notes"),
                _tmp: tmp,
                root,
                names,
            };
            if plain_files == VaultPlainFiles::Chosen {
                let sent: Vec<String> = open.names.iter().map(|name| format!("/{name}")).collect();
                plain_send(&open.root, "notes", &sent).unwrap();
            }
            open.sync();
            open
        }

        fn sync(&self) -> PlainSyncReport {
            plain_sync(&self.root, "notes").unwrap()
        }

        fn status(&self) -> PlainStatus {
            plain_status(&self.root, "notes").unwrap()
        }

        fn copy(&self, name: &str) -> PathBuf {
            self.folder.join(name)
        }

        fn read(&self, name: &str) -> Option<Vec<u8>> {
            fs_read_file(&self.root, "notes", &format!("/{name}")).ok()
        }

        /// Another app replaces what `name` holds.
        fn edit(&self, name: &str, body: &[u8]) {
            std::fs::write(self.copy(name), body).unwrap();
        }

        /// The vault holds every file as `body` gave it.
        fn assert_whole(&self, case: &str) {
            for name in &self.names {
                assert_eq!(self.read(name), Some(body(name)), "{case}: {name}");
            }
        }
    }

    fn body(name: &str) -> Vec<u8> {
        format!("what {name} holds\n").repeat(20).into_bytes()
    }

    /// How a copy comes back after its drive lost contact.
    #[derive(Debug, Clone, Copy)]
    enum Back {
        Empty,
        Missing,
        #[cfg(unix)]
        Older,
    }

    /// The drive of the folder at `path` went away and came back with every
    /// copy as `back` says: another folder to the system, with this one's
    /// marker.
    #[cfg(unix)]
    fn reconnect(path: &Path, back: Back) {
        let before = path.with_file_name("before");
        std::fs::rename(path, &before).unwrap();
        std::fs::create_dir(path).unwrap();
        for entry in std::fs::read_dir(&before).unwrap().flatten() {
            let (from, to) = (entry.path(), path.join(entry.file_name()));
            if entry.file_name().to_string_lossy().starts_with('.') {
                std::fs::copy(from, to).unwrap();
                continue;
            }
            match back {
                Back::Empty => std::fs::write(to, b"").unwrap(),
                Back::Missing => {}
                Back::Older => std::fs::write(to, b"an older version").unwrap(),
            }
        }
        std::fs::remove_dir_all(before).unwrap();
    }

    /// Whatever the drive lost, for a folder of any size, after an unlock and
    /// after a save, the vault keeps its files through every pass, its close,
    /// and the next unlock, and no pass writes into what came back.
    #[cfg(unix)]
    fn a_reconnect_changes_nothing_in_the_vault(back: Back) {
        use VaultPlainFiles::{Chosen, Whole};
        let cases = [
            (Whole, 1, true),
            (Whole, 6, false),
            (Chosen, 1, false),
            (Chosen, 6, true),
        ];
        for (plain_files, files, saved) in cases {
            let case = format!("{plain_files:?}, {files} files, {back:?}");
            let open = Open::new(files, plain_files);
            if saved {
                fs_write_file(&open.root, "notes", "/f0.txt", b"saved in the app").unwrap();
                open.sync();
                fs_write_file(&open.root, "notes", "/f0.txt", &body("f0.txt")).unwrap();
                open.sync();
            }
            reconnect(&open.folder, back);
            let report = open.sync();
            assert!(report.folder_missing, "{case}");
            assert_eq!((report.saved, report.written, report.held), (0, 0, 0));
            open.assert_whole(&case);

            let send = plain_send(&open.root, "notes", &["/f0.txt".into()]);
            assert!(matches!(send, Err(UprivError::PlainFolderLost)), "{case}");
            if plain_files == Chosen {
                let unsend = plain_unsend(&open.root, "notes", &["/f0.txt".into()]);
                assert!(matches!(unsend, Err(UprivError::PlainFolderLost)));
            }

            let closed = close_vault(&open.root, "notes").unwrap().plain.unwrap();
            assert_eq!((closed.saved, closed.conflicts), (0, 0), "{case}");
            if closed.leftover {
                let job = crate::test_support::test_job_id();
                remove_plain_leftover(&open.root, "notes", &job).unwrap();
            }
            open_vault(&open.root, "notes", PW).unwrap();
            open.assert_whole(&case);
            close_vault(&open.root, "notes").unwrap();
        }
    }

    /// Without the exact path Windows would drop the end of each of these
    /// names: `a.` would read as `a`, and stay on the disk after the close.
    #[cfg(windows)]
    #[test]
    fn names_that_end_in_a_dot_or_a_space_are_saved_and_leave_with_the_folder() {
        let open = Open::new(1, VaultPlainFiles::Whole);
        let folder = crate::host_fs::exact_path(&open.folder);
        let typed: PathBuf = open.folder.components().collect();
        assert_eq!(open.status().folder, typed.display().to_string());
        let odd = ["a", "a.", "a ", "dir.\\in"];
        std::fs::create_dir(folder.join("dir.")).unwrap();
        for name in odd {
            std::fs::write(folder.join(name), format!("what {name} holds")).unwrap();
        }
        open.sync();
        open.sync();
        for name in odd {
            let held = format!("what {name} holds").into_bytes();
            assert_eq!(open.read(&name.replace('\\', "/")), Some(held), "{name}");
        }
        let closed = close_vault(&open.root, "notes").unwrap().plain.unwrap();
        assert!(!closed.leftover && !closed.folder_missing && closed.kept == 0);
        assert_eq!(
            std::fs::symlink_metadata(&folder).unwrap_err().kind(),
            std::io::ErrorKind::NotFound
        );
        assert!(plain_leftover(&open.root, "notes").unwrap().is_none());
    }

    /// The next pass seals what a failed seal left in RAM, and only then does
    /// the blob the edit replaced go.
    #[cfg(unix)]
    #[test]
    fn a_pass_whose_seal_fails_leaves_the_next_one_to_seal() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let open = Open::new(1, VaultPlainFiles::Whole);
        let store = open.root.vault_store_dir("notes").unwrap();
        let before = crate::store::list_blobs(&store).unwrap();
        let gone = || {
            let blobs = crate::store::list_blobs(&store).unwrap();
            before.iter().filter(|blob| !blobs.contains(blob)).count()
        };
        open.edit("f0.txt", b"what another app wrote");

        let index = store.join(crate::store::INDEX_DIR_NAME);
        let set_mode = |mode| {
            std::fs::set_permissions(&index, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        set_mode(0o500);
        assert!(plain_sync(&open.root, "notes").is_err());
        set_mode(0o700);
        assert_eq!(gone(), 0);

        open.sync();
        assert_eq!(gone(), 1);
        assert_eq!(open.read("f0.txt").unwrap(), b"what another app wrote");
    }

    /// An open cut off before its marker was in leaves a temporary file, and
    /// nothing that says whose the folder is. The next open takes the folder.
    #[test]
    fn a_folder_an_open_was_cut_off_in_opens_again() {
        let open = Open::new(1, VaultPlainFiles::Whole);
        close_vault(&open.root, "notes").unwrap();
        crate::host_fs::create_dir_all(&open.folder).unwrap();
        let (temp, _) = disk::create_temp(&open.folder).unwrap();

        open_vault(&open.root, "notes", PW).unwrap();
        assert!(!temp.exists());
        assert_eq!(open.read("f0.txt"), Some(body("f0.txt")));
        close_vault(&open.root, "notes").unwrap();
        assert!(!open.copy("f0.txt").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_drive_that_comes_back_with_empty_copies_changes_nothing_in_the_vault() {
        a_reconnect_changes_nothing_in_the_vault(Back::Empty);
    }

    #[cfg(unix)]
    #[test]
    fn a_drive_that_comes_back_without_the_copies_changes_nothing_in_the_vault() {
        a_reconnect_changes_nothing_in_the_vault(Back::Missing);
    }

    #[cfg(unix)]
    #[test]
    fn a_drive_that_comes_back_with_older_copies_changes_nothing_in_the_vault() {
        a_reconnect_changes_nothing_in_the_vault(Back::Older);
    }

    /// A drive that is away at the lock still holds the files, so its record
    /// stays, whichever close it is. Back again, the folder is a leftover.
    #[cfg(unix)]
    #[test]
    fn a_folder_that_is_away_at_the_lock_stays_on_record() {
        type Close = fn(&DataFolder, &str) -> Result<crate::CloseVaultOutcome>;
        for close in [close_vault as Close, crate::close_vault_now as Close] {
            let open = Open::new(2, VaultPlainFiles::Whole);
            let state = || {
                let vaults = crate::list_vaults(&open.root).unwrap();
                let row = vaults.into_iter().find(|vault| vault.id == "notes");
                let records = row.unwrap().plain_records;
                records
                    .iter()
                    .map(|record| record.state)
                    .collect::<Vec<_>>()
            };
            let place = open.folder.ancestors().nth(2).unwrap();
            let away = place.with_file_name("away");
            std::fs::rename(place, &away).unwrap();
            let closed = close(&open.root, "notes").unwrap().plain.unwrap();
            assert!(closed.folder_missing && !closed.leftover);
            assert_eq!(state(), vec![PlainRecordState::Away]);
            assert!(open_vault(&open.root, "notes", PW).is_err());

            std::fs::rename(&away, place).unwrap();
            assert_eq!(state(), vec![PlainRecordState::Leftover]);
        }
    }

    #[test]
    fn a_folder_someone_deleted_from_its_drive_leaves_no_record() {
        let open = Open::new(2, VaultPlainFiles::Whole);
        std::fs::remove_dir_all(&open.folder).unwrap();
        let closed = close_vault(&open.root, "notes").unwrap().plain.unwrap();
        assert!(!closed.folder_missing && !closed.leftover);
        assert!(plain_leftover(&open.root, "notes").unwrap().is_none());
        open_vault(&open.root, "notes", PW).unwrap();
        open.assert_whole("deleted");
        close_vault(&open.root, "notes").unwrap();
    }

    /// What empties or deletes most of a folder waits for the person, who may
    /// put the files back or let the vault follow.
    fn a_loss_waits_for_the_person(emptied: bool) {
        for (files, apply) in [(1, true), (1, false), (6, true), (6, false)] {
            let case = format!("{files} files, emptied: {emptied}, apply: {apply}");
            let open = Open::new(files, VaultPlainFiles::Whole);
            for name in &open.names {
                if emptied {
                    open.edit(name, b"");
                } else {
                    std::fs::remove_file(open.copy(name)).unwrap();
                }
            }
            assert_eq!(open.sync().held as usize, files, "{case}");
            // Nothing changes while it waits.
            assert_eq!(open.sync().saved, 0);
            open.assert_whole(&case);
            let status = open.status();
            let (held, other) = if emptied {
                (status.held_shrunk, status.held_removed)
            } else {
                (status.held_removed, status.held_shrunk)
            };
            assert_eq!((held.count as usize, other.count), (files, 0), "{case}");
            assert_eq!(held.paths, open.names);

            plain_held_answer(&open.root, "notes", apply).unwrap();
            open.sync();
            assert_eq!(open.status().last.unwrap().held, 0, "{case}");
            for name in &open.names {
                let (vault, copy) = (open.read(name), std::fs::read(open.copy(name)).ok());
                let expected = match (apply, emptied) {
                    (true, true) => Some(Vec::new()),
                    (true, false) => None,
                    (false, _) => Some(body(name)),
                };
                assert_eq!((&vault, &copy), (&expected, &expected), "{case}: {name}");
            }
            close_vault(&open.root, "notes").unwrap();
        }
    }

    #[test]
    fn copies_emptied_at_once_wait_for_the_person() {
        a_loss_waits_for_the_person(true);
    }

    #[test]
    fn copies_deleted_at_once_wait_for_the_person() {
        a_loss_waits_for_the_person(false);
    }

    #[test]
    fn a_close_before_the_answer_keeps_the_vaults_files_and_leaves_no_folder() {
        let open = Open::new(3, VaultPlainFiles::Whole);
        open.edit("f0.txt", b"");
        open.edit("f1.txt", b"");
        std::fs::remove_file(open.copy("f2.txt")).unwrap();
        let closed = close_vault(&open.root, "notes").unwrap().plain.unwrap();
        assert_eq!((closed.held, closed.kept, closed.saved), (3, 0, 0));
        assert!(!open.folder.exists());
        open_vault(&open.root, "notes", PW).unwrap();
        open.assert_whole("closed");
        close_vault(&open.root, "notes").unwrap();
    }

    /// The pass after a write of the app's can come while another app is still
    /// writing in the folder, and no change follows to ask for another one.
    #[test]
    fn a_file_a_pass_left_for_later_gets_a_pass_of_its_own() {
        let open = Open::new(1, VaultPlainFiles::Whole);
        open.edit("new.txt", b"fresh");
        let dir = open.root.vault_dir("notes").unwrap();
        let report = worker::run_now(&dir, "notes", sync::PassMode::Scheduled).unwrap();
        assert_eq!((report.saved, report.retry), (0, 1));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while open.read("new.txt").is_none() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        assert_eq!(open.read("new.txt").as_deref(), Some(&b"fresh"[..]));
    }

    /// A drive that refuses a flush may not hold the copy, so its loss is
    /// never read as the person's.
    #[test]
    fn a_copy_whose_flush_failed_is_written_again() {
        for back in [Back::Empty, Back::Missing] {
            let open = Open::new(3, VaultPlainFiles::Whole);
            fs_write_file(&open.root, "notes", "/f0.txt", &body("f0.txt")).unwrap();
            crate::paths::fail_file_flushes(1);
            assert!(plain_sync(&open.root, "notes").is_err());
            match back {
                Back::Empty => {
                    open.edit("f0.txt", b"");
                    // An app may be about to write it: it waits. FAT keeps a
                    // date that can be two seconds ahead.
                    assert_eq!(open.sync().retry, 1);
                    std::thread::sleep(std::time::Duration::from_millis(2_100));
                    while open.sync().retry == 1 {
                        std::thread::sleep(std::time::Duration::from_millis(200));
                    }
                }
                _ => std::fs::remove_file(open.copy("f0.txt")).unwrap(),
            }
            let report = open.sync();
            assert_eq!((report.saved, report.held), (0, 0), "{back:?}");
            assert_eq!(std::fs::read(open.copy("f0.txt")).unwrap(), body("f0.txt"));
            open.assert_whole(&format!("{back:?}"));
            close_vault(&open.root, "notes").unwrap();
        }
    }

    #[test]
    fn a_new_date_alone_saves_nothing() {
        let open = Open::new(1, VaultPlainFiles::Whole);
        let file = std::fs::File::options()
            .write(true)
            .open(open.copy("f0.txt"))
            .unwrap();
        file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(9))
            .unwrap();
        drop(file);
        let revision = crate::vault::fs_tree_revision(&open.root, "notes").unwrap();
        assert_eq!(open.sync(), PlainSyncReport::default());
        assert_eq!(
            crate::vault::fs_tree_revision(&open.root, "notes").unwrap(),
            revision
        );
        // The date it has now is the one a deletion is judged by.
        open.edit("f0.txt", &body("f0.txt").to_ascii_uppercase());
        assert_eq!(open.sync().saved, 1);
        assert_eq!(
            open.read("f0.txt"),
            Some(body("f0.txt").to_ascii_uppercase())
        );
        close_vault(&open.root, "notes").unwrap();
    }

    /// The copy of a file the vault cannot read in full has zeros in the parts
    /// that are lost. Whatever an app does to it, the vault's file stays, with
    /// what still reads.
    #[test]
    fn a_copy_with_zeros_for_lost_data_never_replaces_its_file() {
        type Change = fn(&Path);
        let changes: [Change; 4] = [
            |copy| {
                let file = std::fs::File::options().write(true).open(copy).unwrap();
                let later = std::time::SystemTime::now() + std::time::Duration::from_secs(9);
                file.set_modified(later).unwrap();
            },
            |copy| {
                let mut bytes = std::fs::read(copy).unwrap();
                bytes.extend(b"added by an app");
                std::fs::write(copy, bytes).unwrap();
            },
            |copy| std::fs::write(copy, b"").unwrap(),
            |copy| std::fs::remove_file(copy).unwrap(),
        ];
        for (at, change) in changes.into_iter().enumerate() {
            let open = Open::new(5, VaultPlainFiles::Whole);
            let vault_dir = open.root.vault_dir("notes").unwrap();
            let node = |open: &Open| {
                with_open_session(&open.root.vault_dir("notes").unwrap(), |session| {
                    let node = session.index.find("f0.txt").and_then(|node| node.as_file());
                    Ok(node.map(|(file_id, ..)| file_id.to_string()))
                })
                .unwrap()
            };
            let file_id = node(&open).unwrap();
            let blob = crate::store::blob_path(vault_dir.join("store"), &file_id).unwrap();
            close_vault(&open.root, "notes").unwrap();
            let mut bytes = std::fs::read(&blob).unwrap();
            // Past the key copy and the nonce: the only chunk fails its tag.
            bytes[KEY_COPY_LEN as usize + 24] ^= 1;
            std::fs::write(&blob, bytes).unwrap();
            open_vault(&open.root, "notes", PW).unwrap();
            assert_eq!(
                std::fs::read(open.copy("f0.txt")).unwrap(),
                vec![0; body("f0.txt").len()]
            );

            change(&open.copy("f0.txt"));
            open.sync();
            assert_eq!(node(&open), Some(file_id.clone()), "change {at}");
            close_vault(&open.root, "notes").unwrap();
            open_vault(&open.root, "notes", PW).unwrap();
            assert_eq!(node(&open), Some(file_id), "change {at}, next unlock");
            close_vault(&open.root, "notes").unwrap();
        }
    }

    /// One emptied file of several is the person's edit, and the backup from
    /// before it is kept for good. After an edit that leaves content, the
    /// close's backup takes its place.
    #[test]
    fn a_file_left_empty_keeps_the_backup_from_before_it() {
        for (edit, saves) in [(&b""[..], &[false, true][..]), (b"shorter", &[false])] {
            let open = Open::with(3, VaultPlainFiles::Whole, |settings| {
                settings.backup.enabled = true;
                settings.backup.retention = crate::settings::VaultBackupRetention::KeepLast;
                settings.backup.keep_last = 1;
            });
            close_vault(&open.root, "notes").unwrap();
            open_vault(&open.root, "notes", PW).unwrap();
            open.edit("f0.txt", edit);
            assert_eq!(open.sync().saved, 1);
            let closed = close_vault(&open.root, "notes").unwrap().plain.unwrap();
            assert_eq!(closed.backup_pinned, saves.len() == 2);
            let backups = crate::list_backups(&open.root, "notes").unwrap();
            let kept: Vec<bool> = backups.iter().map(|backup| backup.pinned).collect();
            assert_eq!(kept, saves);
        }
    }

    /// Keeps the name of `file` where it is while this lives: its folder takes
    /// no change on Unix, and another program has it open on Windows.
    struct Refusing {
        #[cfg(unix)]
        folder: PathBuf,
        #[cfg(windows)]
        _open: std::fs::File,
    }

    impl Refusing {
        #[cfg(unix)]
        fn removal_of(file: &Path) -> Self {
            use std::os::unix::fs::PermissionsExt;
            let folder = file.parent().unwrap().to_path_buf();
            std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o555)).unwrap();
            Self { folder }
        }

        #[cfg(windows)]
        fn removal_of(file: &Path) -> Self {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_SHARE_READ_AND_WRITE: u32 = 0x1 | 0x2;
            let mut options = std::fs::OpenOptions::new();
            options.read(true).share_mode(FILE_SHARE_READ_AND_WRITE);
            Self {
                _open: options.open(file).unwrap(),
            }
        }
    }

    #[cfg(unix)]
    impl Drop for Refusing {
        fn drop(&mut self) {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.folder, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    /// A copy that cannot leave the folder stays whole there, so what the
    /// vault holds never changes because of it.
    #[test]
    fn a_copy_that_cannot_be_removed_stays_whole_and_out_of_the_vaults_way() {
        #[cfg(unix)]
        if crate::test_support::running_as_root() {
            return;
        }
        let open = Open::new(0, VaultPlainFiles::Chosen);
        for name in ["kept.txt", "deleted.txt"] {
            write_with_folders(&open.root, "notes", &format!("/docs/{name}"), &body(name));
        }
        plain_send(&open.root, "notes", &["/docs".into()]).unwrap();
        open.sync();
        let on_disk = |name: &str| std::fs::read(open.copy(&format!("docs/{name}"))).ok();

        let refusing = ["kept.txt", "deleted.txt"]
            .map(|name| Refusing::removal_of(&open.copy(&format!("docs/{name}"))));
        let kept = plain_unsend(&open.root, "notes", &["/docs/kept.txt".into()]).unwrap();
        assert_eq!((kept.removed, kept.kept), (0, 1));
        crate::vault::fs_delete(&open.root, "notes", &["/docs/deleted.txt".into()], None).unwrap();
        for _ in 0..2 {
            let report = open.sync();
            assert_eq!((report.saved, report.conflicts, report.retry), (0, 0, 1));
        }
        for name in ["kept.txt", "deleted.txt"] {
            assert_eq!(on_disk(name), Some(body(name)));
        }
        assert_eq!(open.read("docs/kept.txt"), Some(body("kept.txt")));
        assert_eq!(open.read("docs/deleted.txt"), None);

        drop(refusing);
        open.sync();
        assert_eq!(on_disk("deleted.txt"), None);
        let gone = plain_unsend(&open.root, "notes", &["/docs/kept.txt".into()]).unwrap();
        assert_eq!((gone.removed, gone.kept), (1, 0));
        assert_eq!(open.read("docs/kept.txt"), Some(body("kept.txt")));
        assert_eq!(open.read("docs/deleted.txt"), None);
        assert_eq!(
            close_vault(&open.root, "notes")
                .unwrap()
                .plain
                .unwrap()
                .kept,
            0
        );
        assert!(!open.folder.exists());
    }
}
