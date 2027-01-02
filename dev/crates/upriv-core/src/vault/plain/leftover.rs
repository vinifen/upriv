//! A plaintext folder that outlived its session: a crash, a power cut, or a
//! wipe that could not finish. The store stays the truth. The vault lists as
//! recovery until the user removes the folder. Opening never wipes it on its own.
//!
//! A record is kept while its drive is away. It is dropped only on proof: its
//! `upriv-unlocked` answers, its folder ID file holds the record's ID, and
//! nothing of the session is left there (the vault's folder is gone, or holds
//! no marker of that session: the marker is written before any file and
//! removed last). A folder that merely answers proves nothing: a mount point
//! stays as an empty folder while its drive is gone, and on Windows another
//! drive can take the same letter. A folder or marker that cannot be read
//! proves nothing either.

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};

use serde::Serialize;

use super::dest;
use super::disk;
use super::explorer_previews::ExplorerPreviews;
use super::marker::{self, Marker, MARKER_NAME};
use super::residue;
use super::sweep::{self, Visit};
use crate::device::{this_device, DeviceSystem};
use crate::error::{Result, UprivError};
use crate::folder_list::folder_file::{folder_id, remove_if_only_file, NewerFile};
use crate::folder_list::unlocked;
use crate::folder_list::UNLOCKED_FOLDER_NAME;
use crate::folder_probe::{within_limit, CheckKind, FOLDER_STATUS_CHECK_LIMIT};
use crate::paths::{DataFolder, STORE_DIR_NAME};
use crate::runtime_state::{self, PlainRecord, RuntimeState};
use crate::session::{Job, JobKind};
use crate::settings::{AppSettings, VaultSettings};
use crate::store::vault_identity;
use crate::vault::new_files::flush_folders;

/// `vault_plain_leftover`: what recovery shows for this computer.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlainLeftover {
    pub path: String,
    /// UTC time the folder was made (RFC 3339), empty when its record does
    /// not say.
    pub created_at: String,
    /// The folder is there and carries this vault's marker. When false,
    /// Remove only forgets the record.
    pub found: bool,
    pub files: u64,
    pub bytes: u64,
}

/// What a wipe of a leftover folder did. `kept` files could not be wiped;
/// the vault stays in recovery while any are left.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlainWipe {
    pub wiped: u32,
    pub kept: u32,
}

/// What this device can tell about a recorded plain-text folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PlainRecordState {
    /// The folder is there with this vault's marker: a leftover to remove.
    Leftover,
    /// Proven gone: the record can go.
    Gone,
    /// Nothing proves where the folder is: its drive is unplugged, not
    /// answering, or another drive took its place.
    Away,
    /// The folder answers with a marker a newer Upriv wrote: nothing is
    /// proven, as for [`Self::Away`].
    TooNew,
    /// Another device wrote it, and its folder is not reachable from here.
    Elsewhere,
}

/// A recorded plain-text folder as the vault list shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlainRecordView {
    /// The device that wrote it ([`crate::device::ThisDevice::record_key`]).
    pub device: String,
    /// That device's system: with the start of the ID, how the UI names it.
    pub system: DeviceSystem,
    pub path: String,
    /// Names the record for [`plain_record_forget`].
    pub token: String,
    pub state: PlainRecordState,
}

/// The state of `record` here: a time-limited look at its folder.
fn record_state(root: &DataFolder, record: &PlainRecord) -> PlainRecordState {
    inspect_record(root, record, marker::read)
}

type MarkerReader = fn(&Path) -> std::io::Result<Option<marker::Marker>>;

fn inspect_record(root: &DataFolder, record: &PlainRecord, read: MarkerReader) -> PlainRecordState {
    if !record.reachable_here() {
        return PlainRecordState::Elsewhere;
    }
    let Some(folder) = record.folder(root) else {
        return PlainRecordState::Away;
    };
    let Some(upriv_folder) = folder.parent().map(Path::to_path_buf) else {
        return PlainRecordState::Away;
    };
    let record = record.clone();
    let key = upriv_folder.clone();
    // Every vault's folder sits in one `upriv-unlocked`.
    let kind = CheckKind::of(
        "plain_record",
        format!("{folder:?} {} {}", record.token, record.folder_id),
    );
    within_limit(
        &key,
        kind,
        FOLDER_STATUS_CHECK_LIMIT,
        move || match check_marker_with(&folder, &record.token, read) {
            MarkerCheck::Ours(_) => PlainRecordState::Leftover,
            MarkerCheck::Unknown => PlainRecordState::Away,
            MarkerCheck::TooNew => PlainRecordState::TooNew,
            MarkerCheck::Absent if upriv_folder_proves(&upriv_folder, &record) => {
                PlainRecordState::Gone
            }
            MarkerCheck::Absent => PlainRecordState::Away,
        },
    )
    .unwrap_or(PlainRecordState::Away)
}

/// This device's record of `vault_id` and its state, with a proven-gone
/// record dropped.
fn settled_record(
    root: &DataFolder,
    vault_id: &str,
) -> Result<Option<(PlainRecord, PlainRecordState)>> {
    let Some(record) = runtime_state::reachable_plain_record(root, vault_id)? else {
        return Ok(None);
    };
    match record_state(root, &record) {
        PlainRecordState::Gone => {
            runtime_state::remove_plain_record(root, vault_id, &record.token)?;
            Ok(None)
        }
        state => Ok(Some((record, state))),
    }
}

/// True once no folder of `vault_id` is on record for this device: a record
/// proven gone is dropped.
pub(super) fn forget_if_gone(root: &DataFolder, vault_id: &str) -> bool {
    matches!(settled_record(root, vault_id), Ok(None))
}

/// The refusal for `record`, whose folder nothing proves here; `state` says
/// whether a newer Upriv's marker is why.
fn unreachable(root: &DataFolder, record: &PlainRecord, state: PlainRecordState) -> UprivError {
    UprivError::PlainFolderUnreachable {
        device: record.device.clone(),
        system: record.system,
        path: record.shown(root),
        too_new: state == PlainRecordState::TooNew,
    }
}

/// The leftover folder this computer can reach for `vault_id`.
pub fn plain_leftover(root: &DataFolder, vault_id: &str) -> Result<Option<PlainLeftover>> {
    let Some(record) = runtime_state::reachable_plain_record(root, vault_id)? else {
        return Ok(None);
    };
    let folder = record
        .folder(root)
        .ok_or_else(|| unreachable(root, &record, PlainRecordState::Away))?;
    let mut leftover = PlainLeftover {
        path: crate::host_fs::path_text(&folder),
        created_at: record.created_at.clone(),
        found: false,
        files: 0,
        bytes: 0,
    };
    if let Some(marker) = verified_marker(&folder, &record.token) {
        leftover.found = true;
        let mut skip = marker.trusted_helpers();
        skip.push(MARKER_NAME);
        if let Ok((files, bytes)) = disk::tally(&folder, &skip) {
            leftover.files = files;
            leftover.bytes = bytes;
        }
    }
    Ok(Some(leftover))
}

/// Remove: wipe every file in the leftover folder, as the job `job_id`, whose
/// total is the folder's bytes. A record proven gone is forgotten without
/// touching anything; one whose drive is away is refused. A stop leaves the
/// files not reached yet: the vault stays in recovery, and a later Remove
/// finishes the wipe.
pub fn remove_plain_leftover(root: &DataFolder, vault_id: &str, job_id: &str) -> Result<PlainWipe> {
    Job::run(
        job_id,
        JobKind::PlainLeftoverRemove,
        Some(vault_id),
        |job| {
            let vault_dir = root.vault_dir(vault_id)?;
            crate::session::with_vault_dir_lock(&vault_dir, || {
                ensure_closed(root, vault_id)?;
                let Some((record, state)) = settled_record(root, vault_id)? else {
                    return Ok(PlainWipe::default());
                };
                if state != PlainRecordState::Leftover {
                    return Err(unreachable(root, &record, state));
                }
                let wipe = wipe_recorded(root, vault_id, &record, job)?;
                if wipe.kept > 0 && job.is_stopped() {
                    return Err(UprivError::JobStopped);
                }
                Ok(wipe)
            })
        },
    )
}

/// Refuse while this device still has a plain-text folder of this vault on
/// record: a leftover to remove, or one on a drive that cannot be proven
/// here, and while any device's record of it does not read. A record proven
/// gone is dropped, and the unlock can continue.
pub(crate) fn ensure_no_leftover(root: &DataFolder, vault_id: &str) -> Result<()> {
    runtime_state::refuse_unreadable_plain_record(root, vault_id)?;
    match settled_record(root, vault_id)? {
        None => Ok(()),
        Some((_, PlainRecordState::Leftover)) => Err(UprivError::PlainLeftover),
        Some((record, state)) => Err(unreachable(root, &record, state)),
    }
}

/// True while this device has a leftover folder of this vault with its
/// marker. Reads only: the vault list asks this.
pub(crate) fn holds_leftover(root: &DataFolder, vault_id: &str) -> bool {
    matches!(
        runtime_state::reachable_plain_record(root, vault_id),
        Ok(Some(record)) if record_state(root, &record) == PlainRecordState::Leftover
    )
}

/// A vault's `records` but those proven gone, for the vault list. Reads
/// only; another device's record is not looked at.
pub(crate) fn plain_record_views(
    root: &DataFolder,
    records: Vec<PlainRecord>,
) -> Vec<PlainRecordView> {
    records
        .into_iter()
        .filter_map(|record| {
            let state = record_state(root, &record);
            (state != PlainRecordState::Gone).then(|| PlainRecordView {
                device: record.device.clone(),
                system: record.system,
                path: record.shown(root),
                token: record.token.clone(),
                state,
            })
        })
        .collect()
}

/// Which plain-text records [`plain_record_forget`] forgets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlainRecordTarget {
    /// The record that reads with this token.
    Token(String),
    /// Every record of the vault that does not read. Those that read stay.
    Unreadable,
}

/// `plain_record_forget`: forget plain-text folders on record, whatever
/// device wrote them. Their files stay where they are, as they are. Refused
/// while the vault is open.
pub fn plain_record_forget(
    root: &DataFolder,
    vault_id: &str,
    target: &PlainRecordTarget,
) -> Result<()> {
    let vault_dir = root.vault_dir(vault_id)?;
    crate::session::with_vault_dir_lock(&vault_dir, || {
        ensure_closed(root, vault_id)?;
        match target {
            PlainRecordTarget::Token(token) => {
                let known = runtime_state::plain_records(root, vault_id)?
                    .iter()
                    .any(|record| &record.token == token);
                if !known {
                    return Ok(());
                }
                runtime_state::remove_plain_record(root, vault_id, token)?;
            }
            PlainRecordTarget::Unreadable => {
                if !runtime_state::has_unreadable_plain_record(root, vault_id)? {
                    return Ok(());
                }
                runtime_state::remove_unreadable_plain_records(root, vault_id)?;
            }
        }
        crate::logging::log_event(
            crate::logging::LogLevel::Warn,
            "vault_plain_record_forgotten",
            &[("id", vault_id)],
        );
        Ok(())
    })
}

/// [`UprivError::VaultPlainElsewhere`] while another device has a plain-text
/// folder of this vault on record: deleting the vault would lose track of
/// files only that device can reach. [`UprivError::PlainRecordUnreadable`]
/// while a record of it does not read: no one can tell whose it is.
pub(crate) fn refuse_if_elsewhere(root: &DataFolder, vault_id: &str) -> Result<()> {
    runtime_state::refuse_unreadable_plain_record(root, vault_id)?;
    let elsewhere = runtime_state::plain_records(root, vault_id)?
        .into_iter()
        .find(|record| !record.reachable_here());
    match elsewhere {
        Some(record) => Err(UprivError::VaultPlainElsewhere {
            device: record.device,
            system: record.system,
            path: record.path,
        }),
        None => Ok(()),
    }
}

/// Why a plain-text folder cannot be wiped during Delete data folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PlainKeptReason {
    Elsewhere,
    Away,
    TooNew,
    Unreadable,
}

/// One plain-text folder that Delete data folder cannot wipe, reported in
/// `data_folder_delete_probe` for the warning block before confirmation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlainKeptWarning {
    pub vault: String,
    pub reason: PlainKeptReason,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system: Option<DeviceSystem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

/// A reachable plain-text folder planned for wiping after `.upriv/deleting.json`
/// is written.
pub(crate) struct PlainWipeTarget {
    pub(crate) vault_id: String,
    pub(crate) folder: PathBuf,
    pub(crate) token: String,
    /// Token in `state.json` when this target came from a saved record.
    pub(crate) state_token: Option<String>,
    /// Folder ID to prove absence if the folder vanished before wipe.
    pub(crate) folder_id: Option<String>,
}

/// Strictly read-only plain-text plan for a data folder delete or its probe.
pub(crate) struct PlainDeletePlan {
    pub(crate) to_wipe: Vec<PlainWipeTarget>,
    pub(crate) kept: Vec<PlainKeptWarning>,
}

/// Vault metadata gathered read-only for plain-text inspection.
pub(crate) struct PlainVaultInfo {
    pub(crate) id: String,
    pub(crate) display_name: String,
    pub(crate) settings: Option<VaultSettings>,
    /// Its content identity, when something still names it.
    pub(crate) identity: Option<uuid::Uuid>,
}

/// Inspect every plain-text record and orphan/followable folder of `root`
/// **strictly read-only** (writes nothing to `state.json`, quarantines
/// nothing, emits no log or notice).
///
/// Covers the union of `vaults` and `state.vaults` so Continue after a crash
/// still reaches records whose `vaults/<id>` directory is already gone.
pub(crate) fn inspect_plain_for_data_folder_delete(
    root: &DataFolder,
    vaults: &[PlainVaultInfo],
    state: Option<&RuntimeState>,
    app_settings: Option<&AppSettings>,
) -> PlainDeletePlan {
    let mut plan = PlainDeletePlan {
        to_wipe: Vec::new(),
        kept: Vec::new(),
    };
    let by_id: HashMap<&str, &PlainVaultInfo> =
        vaults.iter().map(|info| (info.id.as_str(), info)).collect();
    let mut ids: BTreeSet<String> = vaults.iter().map(|info| info.id.clone()).collect();
    if let Some(state) = state {
        ids.extend(state.vaults.keys().cloned());
    }
    let device = this_device();

    for vault_id in ids {
        let info = by_id.get(vault_id.as_str()).copied();
        let display_name = info
            .map(|item| item.display_name.clone())
            .unwrap_or_else(|| vault_id.clone());
        let mut has_reachable_record = false;

        if let Some(entry) = state.and_then(|s| s.vaults.get(&vault_id)) {
            for _ in 0..entry.unreadable_plain.len() {
                plan.kept.push(PlainKeptWarning {
                    vault: display_name.clone(),
                    reason: PlainKeptReason::Unreadable,
                    device: None,
                    system: None,
                    path: None,
                });
            }
            for record in &entry.plain {
                if record.reachable_here() {
                    has_reachable_record = true;
                    match inspect_record(root, record, marker::read_quiet) {
                        PlainRecordState::Leftover => {
                            if let Some(folder) = record.folder(root) {
                                plan.to_wipe.push(PlainWipeTarget {
                                    vault_id: vault_id.clone(),
                                    folder,
                                    token: record.token.clone(),
                                    state_token: Some(record.token.clone()),
                                    folder_id: Some(record.folder_id.clone()),
                                });
                            } else {
                                plan.kept.push(kept_warning(
                                    root,
                                    &display_name,
                                    record,
                                    PlainKeptReason::Away,
                                ));
                            }
                        }
                        PlainRecordState::Gone => {}
                        PlainRecordState::Away => {
                            plan.kept.push(kept_warning(
                                root,
                                &display_name,
                                record,
                                PlainKeptReason::Away,
                            ));
                        }
                        PlainRecordState::TooNew => {
                            plan.kept.push(kept_warning(
                                root,
                                &display_name,
                                record,
                                PlainKeptReason::TooNew,
                            ));
                        }
                        PlainRecordState::Elsewhere => {
                            plan.kept.push(kept_warning(
                                root,
                                &display_name,
                                record,
                                PlainKeptReason::Elsewhere,
                            ));
                        }
                    }
                } else {
                    // Check if another device's record actually
                    // answers right here with the matching marker (read-only
                    // equivalent of `follow_records`).
                    let followed_folder = if device.id.is_some() {
                        record.folder(root).filter(|folder| {
                            let probe = folder.clone();
                            let token = record.token.clone();
                            let kind = CheckKind::of("plain_follow", token.clone());
                            within_limit(folder, kind, FOLDER_STATUS_CHECK_LIMIT, move || {
                                matches!(
                                    check_marker_with(&probe, &token, marker::read_quiet),
                                    MarkerCheck::Ours(_)
                                )
                            })
                            .unwrap_or(false)
                        })
                    } else {
                        None
                    };
                    if let Some(folder) = followed_folder {
                        has_reachable_record = true;
                        plan.to_wipe.push(PlainWipeTarget {
                            vault_id: vault_id.clone(),
                            folder,
                            token: record.token.clone(),
                            state_token: Some(record.token.clone()),
                            folder_id: Some(record.folder_id.clone()),
                        });
                    } else {
                        plan.kept.push(kept_warning(
                            root,
                            &display_name,
                            record,
                            PlainKeptReason::Elsewhere,
                        ));
                    }
                }
            }
        }

        // Repeat discovery on Continue: a crash can follow the mark before
        // a folder known only in RAM has been wiped.
        if !has_reachable_record && device.id.is_some() {
            if let Some(settings) = info.and_then(|item| item.settings.as_ref()) {
                let app_unlocked = app_settings
                    .map(|s| s.unlocked_folders.clone())
                    .unwrap_or_default();
                let identity = info.and_then(|item| item.identity);
                for place in unlocked::chain(&app_unlocked, &settings.unlocked_folder, device) {
                    let destination = dest::Destination::new(root, place, &vault_id);
                    match orphan_at(root, &destination, marker::read_quiet) {
                        OrphanScan::Found { marker, .. } if !marker.names(&vault_id, identity) => {}
                        // Another vault's, on record: planned with that one.
                        OrphanScan::Found { marker, .. }
                            if state.is_some_and(|state| state.records_plain(&marker.token)) => {}
                        OrphanScan::Found { marker, folder_id } => {
                            plan.to_wipe.push(PlainWipeTarget {
                                vault_id: vault_id.clone(),
                                folder: destination.folder,
                                token: marker.token,
                                state_token: None,
                                folder_id: Some(folder_id),
                            });
                        }
                        OrphanScan::TooNew => {
                            plan.kept.push(PlainKeptWarning {
                                vault: display_name.clone(),
                                reason: PlainKeptReason::TooNew,
                                device: Some(device.record_key()),
                                system: Some(DeviceSystem::current()),
                                path: Some(crate::host_fs::path_text(&destination.folder)),
                            });
                        }
                        OrphanScan::None => {}
                    }
                }
            }
        }
    }

    plan
}

fn kept_warning(
    root: &DataFolder,
    vault_name: &str,
    record: &PlainRecord,
    reason: PlainKeptReason,
) -> PlainKeptWarning {
    PlainKeptWarning {
        vault: vault_name.to_string(),
        reason,
        device: Some(record.device.clone()),
        system: Some(record.system),
        path: Some(record.shown(root)),
    }
}

/// Post-mark wipe of every planned plain-text folder for Delete data folder.
/// Never fails the delete on a wipe or I/O error (returns `JobStopped` only if
/// the job was stopped); returns the total number of plain-text folders that
/// could not be wiped (`plainKept`).
pub(crate) fn wipe_plain_for_data_folder_delete(
    root: &DataFolder,
    plan: &PlainDeletePlan,
    job: &Job,
) -> Result<u32> {
    let mut kept = plan.kept.len() as u32;
    for target in &plan.to_wipe {
        job.ensure_running()?;
        match check_marker(&target.folder, &target.token) {
            MarkerCheck::Ours(marker) => {
                let touch_state = target.state_token.is_some();
                match wipe_folder_inner(
                    root,
                    &target.folder,
                    &marker,
                    &Job::untracked(),
                    touch_state,
                ) {
                    Ok(wipe) if wipe.kept == 0 => {
                        if let Some(token) = &target.state_token {
                            let _ =
                                runtime_state::remove_plain_record(root, &target.vault_id, token);
                        }
                    }
                    Ok(_) | Err(_) => {
                        kept += 1;
                    }
                }
            }
            MarkerCheck::Absent => {
                let proven_gone = target.folder_id.as_deref().is_some_and(|expected| {
                    target
                        .folder
                        .parent()
                        .and_then(|upriv_folder| folder_id(upriv_folder).ok().flatten())
                        .is_some_and(|id| id == expected)
                });
                if proven_gone {
                    if let Some(token) = &target.state_token {
                        let _ = runtime_state::remove_plain_record(root, &target.vault_id, token);
                    }
                } else {
                    kept += 1;
                }
            }
            MarkerCheck::Unknown | MarkerCheck::TooNew => {
                kept += 1;
            }
        }
    }
    Ok(kept)
}

/// Before a vault is deleted: wipe its leftover folder. A folder that cannot
/// be fully wiped, or whose drive is away, stops the delete.
pub(crate) fn clear_for_delete(root: &DataFolder, vault_id: &str) -> Result<()> {
    let Some((record, state)) = settled_record(root, vault_id)? else {
        return Ok(());
    };
    if state != PlainRecordState::Leftover {
        return Err(unreachable(root, &record, state));
    }
    if wipe_recorded(root, vault_id, &record, &Job::untracked())?.kept > 0 {
        return Err(UprivError::PlainLeftover);
    }
    Ok(())
}

/// Record again a folder a crash left whose record is gone (a lost
/// `state.json`, or a data folder restored from elsewhere). The folder's
/// marker names the vault and the session, and its `upriv-unlocked` the
/// drive: that is all a wipe needs. One on record for another vault is that
/// one's, whatever id its marker holds: a rename leaves the marker as it was.
pub(crate) fn adopt_orphans(root: &DataFolder, vaults: &[crate::vault::VaultListEntry]) {
    if crate::device::this_device().id.is_none() {
        return;
    }
    for vault in vaults {
        let id = vault.id.as_str();
        if runtime_state::vault_is_live(root, id) {
            continue;
        }
        let Ok(records) = runtime_state::plain_records(root, id) else {
            continue;
        };
        if records.iter().any(PlainRecord::reachable_here) {
            continue;
        }
        let Ok(store) = root.vault_dir(id).map(|dir| dir.join(STORE_DIR_NAME)) else {
            continue;
        };
        let found = dest::places(root, &vault.settings)
            .unwrap_or_default()
            .into_iter()
            .map(|place| dest::Destination::new(root, place, id))
            .find_map(|dest| match orphan_at(root, &dest, marker::read) {
                OrphanScan::Found { marker, folder_id }
                    if marker.names(id, vault_identity(&store)) =>
                {
                    Some((dest, marker.token, folder_id))
                }
                _ => None,
            });
        let Some((dest, token, folder_id)) = found else {
            continue;
        };
        let Some(path) = record_path(root, &dest) else {
            continue;
        };
        let record = PlainRecord::written_here(path, dest.in_data_folder(), token, folder_id);
        if runtime_state::adopt_plain_record(root, id, record).is_ok_and(|adopted| adopted) {
            crate::logging::log_event(
                crate::logging::LogLevel::Warn,
                "vault_plain_orphan_found",
                &[("id", id)],
            );
        }
    }
}

/// What a folder of the chain holds of a session no record names.
#[derive(Debug, Clone)]
enum OrphanScan {
    /// Its marker, and the ID of the `upriv-unlocked` around the folder.
    Found {
        marker: Marker,
        folder_id: String,
    },
    TooNew,
    None,
}

/// Look in the folder of `dest`, reading its marker with `read`.
fn orphan_at(
    root: &DataFolder,
    dest: &dest::Destination,
    read: fn(&Path) -> std::io::Result<Option<marker::Marker>>,
) -> OrphanScan {
    let folder = dest.folder.clone();
    let upriv_folder = dest.upriv_folder(root);
    let key = upriv_folder.clone();
    let kind = CheckKind::of("plain_orphan", format!("{folder:?}"));
    within_limit(&key, kind, FOLDER_STATUS_CHECK_LIMIT, move || {
        if !is_real_folder(&folder) {
            return OrphanScan::None;
        }
        match read(&folder) {
            Ok(Some(marker)) => match folder_id(&upriv_folder) {
                Ok(Some(folder_id)) => OrphanScan::Found { marker, folder_id },
                _ => OrphanScan::None,
            },
            Err(error) if marker::is_too_new(&error) => OrphanScan::TooNew,
            _ => OrphanScan::None,
        }
    })
    .unwrap_or(OrphanScan::None)
}

/// A record another device wrote becomes this device's when its folder is at
/// its path here with the vault's marker and token: the drive moved with
/// the data folder. One time-limited look per record.
pub(crate) fn follow_records(root: &DataFolder, vaults: &[crate::vault::VaultListEntry]) {
    if crate::device::this_device().id.is_none() {
        return;
    }
    for vault in vaults {
        let id = vault.id.as_str();
        let Ok(records) = runtime_state::plain_records(root, id) else {
            continue;
        };
        for record in records
            .into_iter()
            .filter(|record| !record.reachable_here())
        {
            let Some(folder) = record.folder(root) else {
                continue;
            };
            let token = record.token.clone();
            let probe = folder.clone();
            let kind = CheckKind::of("plain_follow", token.clone());
            let here = within_limit(&folder, kind, FOLDER_STATUS_CHECK_LIMIT, move || {
                verified_marker(&probe, &token).is_some()
            })
            .unwrap_or(false);
            if here && runtime_state::follow_plain_record(root, id, &record.token).is_ok() {
                crate::logging::log_event(
                    crate::logging::LogLevel::Info,
                    "vault_plain_record_followed",
                    &[("id", id)],
                );
            }
        }
    }
}

/// How many of this device's plain-text folders on record are in `upriv_folder`.
pub(crate) fn records_left_under(root: &DataFolder, upriv_folder: &Path) -> u32 {
    let Ok(state) = runtime_state::load_runtime_state(root) else {
        return 0;
    };
    state
        .vaults
        .values()
        .flat_map(|entry| entry.plain.iter())
        .filter(|record| record.reachable_here())
        .filter(|record| {
            record.folder(root).as_deref().and_then(Path::parent) == Some(upriv_folder)
        })
        .count() as u32
}

/// Drop this device's records of folders under `upriv_folder` that are proven
/// gone, before the Upriv folder itself goes and that proof with it.
pub(crate) fn forget_gone_records_under(root: &DataFolder, upriv_folder: &Path) {
    let Ok(state) = runtime_state::load_runtime_state(root) else {
        return;
    };
    for (vault_id, entry) in state.vaults {
        for record in entry.plain.iter().filter(|record| record.reachable_here()) {
            let Some(folder) = record.folder(root) else {
                continue;
            };
            if folder.parent() != Some(upriv_folder) {
                continue;
            }
            let gone = matches!(check_marker(&folder, &record.token), MarkerCheck::Absent)
                && upriv_folder_proves(upriv_folder, record);
            if gone {
                let _ = runtime_state::remove_plain_record(root, &vault_id, &record.token);
            }
        }
    }
}

/// How `state.json` names a folder: relative to the data folder with `/`
/// separators when it is inside it, so a moved data folder still finds it.
pub(super) fn record_path(root: &DataFolder, dest: &dest::Destination) -> Option<String> {
    if !dest.in_data_folder() {
        dest.folder.to_str()?;
        return crate::paths::stored::stored_here(&crate::host_fs::path_text(&dest.folder)).ok();
    }
    let relative = dest.folder.strip_prefix(root.root()).ok()?;
    let parts: Option<Vec<&str>> = relative
        .components()
        .map(|component| match component {
            std::path::Component::Normal(part) => part.to_str(),
            _ => None,
        })
        .collect();
    Some(parts?.join("/"))
}

/// Wipe a recorded folder and forget it once nothing is left.
fn wipe_recorded(
    root: &DataFolder,
    vault_id: &str,
    record: &PlainRecord,
    job: &Job,
) -> Result<PlainWipe> {
    let folder = record
        .folder(root)
        .ok_or_else(|| unreachable(root, record, PlainRecordState::Away))?;
    let wipe = match check_marker(&folder, &record.token) {
        MarkerCheck::Ours(marker) => wipe_folder(root, &folder, &marker, job)?,
        MarkerCheck::Absent
            if folder
                .parent()
                .is_some_and(|p| upriv_folder_proves(p, record)) =>
        {
            PlainWipe::default()
        }
        MarkerCheck::Absent => return Err(unreachable(root, record, PlainRecordState::Away)),
        // Read again here, the marker no longer answers: the record stays.
        MarkerCheck::Unknown => return Err(unreachable(root, record, PlainRecordState::Away)),
        MarkerCheck::TooNew => return Err(unreachable(root, record, PlainRecordState::TooNew)),
    };
    if wipe.kept == 0 {
        runtime_state::remove_plain_record(root, vault_id, &record.token)?;
    }
    crate::logging::log_event(
        crate::logging::LogLevel::Info,
        "vault_plain_leftover_wiped",
        &[
            ("id", vault_id),
            ("wiped", wipe.wiped.to_string().as_str()),
            ("kept", wipe.kept.to_string().as_str()),
        ],
    );
    Ok(wipe)
}

/// Wipe everything under a folder this vault wrote, then leave it the way
/// [`finish_folder`] does. `job` reports the bytes, and a stop keeps what is
/// left.
fn wipe_folder_inner(
    root: &DataFolder,
    folder: &Path,
    marker: &Marker,
    job: &Job,
    touch_state: bool,
) -> Result<PlainWipe> {
    if let Ok((_, bytes)) = disk::tally(folder, &[MARKER_NAME]) {
        job.set_total(bytes);
    }
    let mut previews = ExplorerPreviews::of(folder);
    previews.note_folders(folder);
    let swept = sweep::sweep_folder(folder, &[MARKER_NAME], &mut |rel, stamp| {
        if job.is_stopped() {
            return Visit::Keep;
        }
        previews.note_file(rel, stamp);
        job.advance(stamp.len);
        Visit::Wipe
    })?;
    let wipe = PlainWipe {
        wiped: swept.removed,
        kept: swept.kept.len() as u32,
    };
    let taken_out = if wipe.kept == 0 {
        take_out(folder, marker)
    } else {
        Ok(())
    };
    if wipe.kept == 0 && taken_out.is_ok() && marker.made_folder {
        if touch_state {
            release_upriv_folder_of(root, folder);
        } else if let Some(upriv_folder) = folder.parent() {
            if crate::folder_list::names_folder(upriv_folder, UNLOCKED_FOLDER_NAME) {
                remove_if_only_file(upriv_folder, NewerFile::Keep);
            }
        }
    }
    // Also when the empty folder stays: its marker may be gone, and nothing
    // would come back for them.
    residue::purge_after_close(folder, previews);
    taken_out.map(|()| wipe)
}

fn wipe_folder(root: &DataFolder, folder: &Path, marker: &Marker, job: &Job) -> Result<PlainWipe> {
    wipe_folder_inner(root, folder, marker, job, true)
}

/// The folder holds only the marker. The marker goes. A folder Upriv made
/// goes with it, and so does its `upriv-unlocked`
/// ([`release_upriv_folder_of`]). A folder the user made is left empty, with their
/// permissions.
pub(super) fn finish_folder(root: &DataFolder, folder: &Path, marker: &Marker) -> Result<()> {
    take_out(folder, marker)?;
    if marker.made_folder {
        release_upriv_folder_of(root, folder);
    }
    Ok(())
}

/// Remove the marker of a folder with nothing else of its session in it, and
/// the folder when Upriv made it. A power cut can bring back what was removed
/// until the drive holds the removal, so the files' goes there before the
/// marker, and the folder's before its record is dropped.
fn take_out(folder: &Path, marker: &Marker) -> Result<()> {
    flush_folders([folder.to_path_buf()])?;
    marker::remove(folder)?;
    let changed = if marker.made_folder {
        crate::host_fs::remove_dir(folder)?;
        folder.parent()
    } else {
        Some(folder)
    };
    flush_folders(changed.map(Path::to_path_buf))
}

/// An `upriv-unlocked` no row leads to goes with its last vault folder. The
/// records of folders under it that are gone are dropped first, while that is
/// still provable.
pub(crate) fn release_upriv_folder_of(root: &DataFolder, vault_folder: &Path) {
    let Some(upriv_folder) = vault_folder.parent() else {
        return;
    };
    if !crate::folder_list::names_folder(upriv_folder, UNLOCKED_FOLDER_NAME) {
        return;
    }
    forget_gone_records_under(root, upriv_folder);
    crate::vault::unlocked_folder::remove_unused_upriv_folder(root, upriv_folder);
}

/// What a recorded folder holds of the session that wrote it.
enum MarkerCheck {
    /// The folder is there with that session's marker: its files may be too.
    Ours(Marker),
    /// Nothing of the session is there: no folder, or one without its marker.
    Absent,
    /// The folder or its marker did not read: nothing is proven.
    Unknown,
    /// Its marker is a newer Upriv's: nothing is proven.
    TooNew,
}

fn check_marker(folder: &Path, token: &str) -> MarkerCheck {
    check_marker_with(folder, token, marker::read)
}

fn check_marker_with(folder: &Path, token: &str, read: MarkerReader) -> MarkerCheck {
    match crate::host_fs::entry_kind(folder) {
        Ok(crate::host_fs::EntryKind::Dir) => {}
        // A file or a link stands where the folder was: Upriv makes neither.
        Ok(_) => return MarkerCheck::Absent,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return MarkerCheck::Absent,
        Err(_) => return MarkerCheck::Unknown,
    }
    match read(folder) {
        Ok(Some(marker)) if marker.written_by(token) => MarkerCheck::Ours(marker),
        Ok(_) => MarkerCheck::Absent,
        Err(error) if marker::is_too_new(&error) => MarkerCheck::TooNew,
        Err(_) => MarkerCheck::Unknown,
    }
}

fn verified_marker(folder: &Path, token: &str) -> Option<Marker> {
    match check_marker(folder, token) {
        MarkerCheck::Ours(marker) => Some(marker),
        MarkerCheck::Absent | MarkerCheck::Unknown | MarkerCheck::TooNew => None,
    }
}

/// The `upriv-unlocked` that held the record's folder answers with the
/// record's ID: the same folder, on the same drive.
fn upriv_folder_proves(upriv_folder: &Path, record: &PlainRecord) -> bool {
    folder_id(upriv_folder)
        .ok()
        .flatten()
        .is_some_and(|id| id == record.folder_id)
}

fn is_real_folder(path: &Path) -> bool {
    matches!(
        crate::host_fs::entry_kind(path),
        Ok(crate::host_fs::EntryKind::Dir)
    )
}

fn ensure_closed(root: &DataFolder, vault_id: &str) -> Result<()> {
    if runtime_state::vault_is_live(root, vault_id) {
        return Err(UprivError::VaultAlreadyOpen(vault_id.to_string()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::PlainDestinationReason;
    use crate::folder_list::FOLDER_FILE_NAME;
    use crate::folder_probe::FolderState;
    use crate::settings::{load_vault_settings, VaultSettings};
    use crate::test_support::{
        data_folder_with, made_upriv_unlocked, test_job_id, unlocked_rows, VaultSpec, FAST_KDF,
    };
    use std::path::PathBuf;

    fn plain_root() -> (tempfile::TempDir, DataFolder) {
        data_folder_with(&[VaultSpec::plain_text("notes", "Notes", 1)])
    }

    /// `<tmp>/places/upriv-unlocked/notes`, and the ID of its `upriv-unlocked`.
    fn notes_folder(tmp: &tempfile::TempDir) -> (PathBuf, String) {
        let upriv_folder = tmp.path().join("places").join(UNLOCKED_FOLDER_NAME);
        std::fs::create_dir_all(upriv_folder.parent().unwrap()).unwrap();
        let id = made_upriv_unlocked(&upriv_folder);
        (upriv_folder.join("notes"), id)
    }

    fn leftover(folder: &Path, vault_id: &str, token: &str) {
        leftover_of(uuid::Uuid::nil(), folder, vault_id, token);
    }

    /// [`leftover`] of the vault of this content identity.
    fn leftover_of(identity: uuid::Uuid, folder: &Path, vault_id: &str, token: &str) {
        std::fs::create_dir_all(folder.join("sub")).unwrap();
        std::fs::write(folder.join("a.txt"), b"secret a").unwrap();
        std::fs::write(folder.join("sub").join("b.txt"), b"secret b").unwrap();
        std::fs::write(folder.join(".nomedia"), b"").unwrap();
        let helpers = vec![".nomedia".to_string()];
        marker::write(
            folder,
            &Marker::open(vault_id, identity, token, &helpers, true),
        )
        .unwrap();
    }

    fn record(folder: &Path, token: &str, folder_id: &str) -> PlainRecord {
        PlainRecord::written_here(
            folder.display().to_string(),
            false,
            token.to_string(),
            folder_id.to_string(),
        )
    }

    /// Tests run side by side, and a running job id is taken.
    fn remove_leftover(root: &DataFolder) -> Result<PlainWipe> {
        static NEXT_JOB: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let job = NEXT_JOB.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        remove_plain_leftover(root, "notes", &format!("leftover-{job}"))
    }

    #[test]
    fn a_stopped_wipe_keeps_the_rest_and_the_vault_stays_in_recovery() {
        let (tmp, root) = plain_root();
        let (folder, id) = notes_folder(&tmp);
        leftover(&folder, "notes", "t1");
        let saved = record(&folder, "t1", &id);
        runtime_state::adopt_plain_record(&root, "notes", saved.clone()).unwrap();

        let stopped = Job::stopped_by(std::sync::Arc::new(std::sync::atomic::AtomicBool::new(
            true,
        )));
        let wipe = wipe_recorded(&root, "notes", &saved, &stopped).unwrap();
        assert_eq!(wipe.wiped, 0);
        assert!(wipe.kept > 0);
        assert!(folder.join("a.txt").exists());
        assert!(holds_leftover(&root, "notes"));

        assert_eq!(remove_leftover(&root).unwrap().kept, 0);
        assert!(!holds_leftover(&root, "notes"));
    }

    /// The marker goes once the drive holds the files' removal, and the record
    /// once it holds the folder's, at a lock and at a wipe of what a crash left.
    #[cfg(unix)]
    #[test]
    fn a_folder_whose_removal_the_drive_may_not_hold_keeps_its_record() {
        for crashed in [false, true] {
            for files in [true, false] {
                let (tmp, root) = data_folder_with(&[]);
                let folder = if crashed {
                    crashed_plain_vault(&tmp, &root)
                } else {
                    open_plain_vault(&tmp, &root)
                };
                let unflushed = if files {
                    folder.as_path()
                } else {
                    folder.parent().unwrap()
                };
                crate::paths::fail_next_name_flush_of(unflushed);
                if crashed {
                    remove_leftover(&root).unwrap_err();
                } else {
                    crate::close_vault(&root, "notes").unwrap();
                }
                assert!(!folder.join("hello.txt").exists());
                assert_eq!(folder.join(MARKER_NAME).exists(), files, "{crashed}");
                let records = runtime_state::plain_records(&root, "notes").unwrap();
                assert_eq!(records.len(), 1, "{crashed}, {files}");

                assert_eq!(holds_leftover(&root, "notes"), files, "{crashed}");
                if files {
                    remove_leftover(&root).unwrap();
                }
                assert!(!folder.exists());
                crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
                crate::close_vault(&root, "notes").unwrap();
                let records = runtime_state::plain_records(&root, "notes").unwrap();
                assert!(records.is_empty());
            }
        }
    }

    #[test]
    fn a_wipe_reports_the_bytes_of_the_folder() {
        let (tmp, root) = plain_root();
        let (folder, id) = notes_folder(&tmp);
        leftover(&folder, "notes", "t1");
        let saved = record(&folder, "t1", &id);
        runtime_state::adopt_plain_record(&root, "notes", saved.clone()).unwrap();

        let job_id = test_job_id();
        let job = Job::start(&job_id).unwrap();
        wipe_recorded(&root, "notes", &saved, &job).unwrap();
        let status = crate::session::job_status(&job_id).expect("running");
        assert_eq!((status.bytes_done, status.bytes_total), (16, 16));
    }

    #[test]
    fn remove_wipes_the_folder_and_its_empty_upriv_unlocked() {
        let (tmp, root) = plain_root();
        let (folder, id) = notes_folder(&tmp);
        leftover(&folder, "notes", "t1");
        runtime_state::adopt_plain_record(&root, "notes", record(&folder, "t1", &id)).unwrap();

        let found = plain_leftover(&root, "notes").unwrap().expect("leftover");
        assert!(found.found);
        assert_eq!((found.files, found.bytes), (2, 16));

        let wipe = remove_leftover(&root).unwrap();
        assert_eq!(wipe, PlainWipe { wiped: 3, kept: 0 });
        assert!(plain_leftover(&root, "notes").unwrap().is_none());
        assert!(!folder.exists());
        assert!(!folder.parent().unwrap().exists());
        assert!(tmp.path().join("places").exists());
    }

    #[test]
    fn the_list_marks_a_leftover_until_it_is_removed() {
        let listed = |root: &DataFolder| {
            crate::list_vaults(root)
                .unwrap()
                .into_iter()
                .find(|vault| vault.id == "notes")
                .unwrap()
                .plain_leftover
        };
        let (tmp, root) = plain_root();
        assert!(!listed(&root));
        let (folder, id) = notes_folder(&tmp);
        leftover(&folder, "notes", "t1");
        runtime_state::adopt_plain_record(&root, "notes", record(&folder, "t1", &id)).unwrap();
        assert!(listed(&root));

        remove_leftover(&root).unwrap();
        assert!(!listed(&root));
    }

    #[test]
    fn the_list_does_not_mark_a_folder_with_another_token() {
        let (tmp, root) = plain_root();
        let (folder, id) = notes_folder(&tmp);
        leftover(&folder, "notes", "someone-else");
        runtime_state::adopt_plain_record(&root, "notes", record(&folder, "t1", &id)).unwrap();
        assert!(!holds_leftover(&root, "notes"));
    }

    #[test]
    fn a_marker_that_does_not_read_proves_nothing_and_keeps_the_record() {
        let (tmp, root) = plain_root();
        let (folder, id) = notes_folder(&tmp);
        leftover(&folder, "notes", "t1");
        let saved = record(&folder, "t1", &id);
        runtime_state::adopt_plain_record(&root, "notes", saved.clone()).unwrap();
        // The folder and its files are there; its marker no longer reads.
        std::fs::write(folder.join(MARKER_NAME), b"{").unwrap();

        assert!(matches!(
            ensure_no_leftover(&root, "notes"),
            Err(UprivError::PlainFolderUnreachable { .. })
        ));
        forget_gone_records_under(&root, folder.parent().unwrap());
        assert!(wipe_recorded(&root, "notes", &saved, &Job::untracked()).is_err());
        assert_eq!(
            runtime_state::plain_records(&root, "notes").unwrap().len(),
            1
        );
        assert!(folder.join("a.txt").exists());
    }

    #[test]
    fn a_folder_gone_from_its_proven_upriv_folder_drops_the_record() {
        let (tmp, root) = plain_root();
        let (folder, id) = notes_folder(&tmp);
        runtime_state::adopt_plain_record(&root, "notes", record(&folder, "t1", &id)).unwrap();
        assert!(ensure_no_leftover(&root, "notes").is_ok());
        assert!(runtime_state::plain_records(&root, "notes")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn a_folder_with_another_token_on_a_proven_drive_is_forgotten_not_wiped() {
        let (tmp, root) = plain_root();
        let (folder, id) = notes_folder(&tmp);
        leftover(&folder, "notes", "someone-else");
        runtime_state::adopt_plain_record(&root, "notes", record(&folder, "t1", &id)).unwrap();

        assert!(!plain_leftover(&root, "notes").unwrap().unwrap().found);
        assert_eq!(remove_leftover(&root).unwrap(), PlainWipe::default());
        assert!(plain_leftover(&root, "notes").unwrap().is_none());
        assert_eq!(std::fs::read(folder.join("a.txt")).unwrap(), b"secret a");
    }

    /// Every vault's folder sits in one `upriv-unlocked`: a look at a folder
    /// that is gone never answers for one that still holds its files.
    #[test]
    fn a_look_at_one_vaults_folder_never_answers_for_another_vaults() {
        static LOOKING: std::sync::Barrier = std::sync::Barrier::new(2);
        static ANSWERED: std::sync::Barrier = std::sync::Barrier::new(2);
        fn slow_read(folder: &Path) -> std::io::Result<Option<Marker>> {
            LOOKING.wait();
            ANSWERED.wait();
            marker::read(folder)
        }
        let (tmp, root) = plain_root();
        let (notes, id) = notes_folder(&tmp);
        let work = notes.with_file_name("Work");
        leftover(&notes, "notes", "someone-else");
        leftover(&work, "work", "t2");
        let (gone, kept) = (record(&notes, "t1", &id), record(&work, "t2", &id));
        std::thread::scope(|scope| {
            let first = scope.spawn(|| inspect_record(&root, &gone, slow_read));
            LOOKING.wait();
            let second = inspect_record(&root, &kept, marker::read);
            ANSWERED.wait();
            assert_eq!(second, PlainRecordState::Leftover);
            assert_eq!(first.join().unwrap(), PlainRecordState::Gone);
        });
    }

    /// The mount point is there, empty, or holds the folder of another drive:
    /// neither is the one the files were written in.
    #[test]
    fn a_folder_that_is_not_the_one_written_in_keeps_the_record() {
        let (tmp, root) = plain_root();
        let (folder, id) = notes_folder(&tmp);
        runtime_state::adopt_plain_record(&root, "notes", record(&folder, "t1", &id)).unwrap();
        let folder_file = folder.parent().unwrap().join(FOLDER_FILE_NAME);
        std::fs::remove_file(&folder_file).unwrap();
        let another = format!("format_version = 1\nid = \"{}\"\n", "0".repeat(32));
        for text in [None, Some(another.as_str()), Some("format_version = 99\n")] {
            if let Some(text) = text {
                std::fs::write(&folder_file, text).unwrap();
            }
            assert!(
                matches!(
                    ensure_no_leftover(&root, "notes"),
                    Err(UprivError::PlainFolderUnreachable { .. })
                ),
                "{text:?}"
            );
        }
        assert!(runtime_state::reachable_plain_record(&root, "notes")
            .unwrap()
            .is_some());
    }

    /// A folder whose marker a newer Upriv wrote proves nothing: the vault
    /// does not open here, the error says why, and the files stay.
    #[test]
    fn a_folder_a_newer_upriv_marked_keeps_the_record_and_its_files() {
        let (tmp, root) = plain_root();
        let (folder, id) = notes_folder(&tmp);
        leftover(&folder, "notes", "t1");
        let newer = r#"{"format_version":2,"vault_id":"notes","token":"t1"}"#;
        std::fs::write(folder.join(MARKER_NAME), newer).unwrap();
        runtime_state::adopt_plain_record(&root, "notes", record(&folder, "t1", &id)).unwrap();
        assert!(matches!(
            ensure_no_leftover(&root, "notes"),
            Err(UprivError::PlainFolderUnreachable { too_new: true, .. })
        ));
        assert!(matches!(
            remove_leftover(&root),
            Err(UprivError::PlainFolderUnreachable { too_new: true, .. })
        ));
        let records = runtime_state::plain_records(&root, "notes").unwrap();
        let views = plain_record_views(&root, records);
        assert_eq!(views[0].state, PlainRecordState::TooNew);
        assert_eq!(std::fs::read(folder.join("a.txt")).unwrap(), b"secret a");
        assert_eq!(
            std::fs::read(folder.join(MARKER_NAME)).unwrap(),
            newer.as_bytes()
        );
    }

    #[test]
    fn another_drive_in_its_place_keeps_the_record() {
        let (tmp, root) = plain_root();
        let (folder, _) = notes_folder(&tmp);
        runtime_state::adopt_plain_record(
            &root,
            "notes",
            record(&folder, "t1", "0123456789abcdef0123456789abcdef"),
        )
        .unwrap();
        assert!(matches!(
            ensure_no_leftover(&root, "notes"),
            Err(UprivError::PlainFolderUnreachable { .. })
        ));
        let records = runtime_state::plain_records(&root, "notes").unwrap();
        let views = plain_record_views(&root, records);
        assert_eq!(views.len(), 1);
        assert_eq!(views[0].state, PlainRecordState::Away);
    }

    #[test]
    fn the_right_drive_without_the_folder_drops_the_record() {
        let (tmp, root) = plain_root();
        let (folder, id) = notes_folder(&tmp);
        runtime_state::adopt_plain_record(&root, "notes", record(&folder, "t1", &id)).unwrap();
        ensure_no_leftover(&root, "notes").unwrap();
        assert!(runtime_state::reachable_plain_record(&root, "notes")
            .unwrap()
            .is_none());
    }

    #[test]
    fn forget_drops_a_record_whose_drive_is_away_and_leaves_its_files() {
        let (tmp, root) = plain_root();
        let gone = tmp
            .path()
            .join("unplugged")
            .join(UNLOCKED_FOLDER_NAME)
            .join("notes");
        runtime_state::adopt_plain_record(
            &root,
            "notes",
            record(&gone, "t1", "0123456789abcdef0123456789abcdef"),
        )
        .unwrap();
        assert!(ensure_no_leftover(&root, "notes").is_err());
        plain_record_forget(&root, "notes", &PlainRecordTarget::Token("t1".into())).unwrap();
        ensure_no_leftover(&root, "notes").unwrap();
    }

    #[test]
    fn a_record_that_does_not_read_stops_only_its_vault_until_it_is_forgotten() {
        let (_tmp, root) = data_folder_with(&[
            VaultSpec::plain_text("notes", "Notes", 1),
            VaultSpec::plain_text("taxes", "Taxes", 2),
        ]);
        let body = serde_json::json!({
            "format_version": 1,
            "vaults": {
                "notes": {
                    "session": "closed",
                    "plain": [{ "device": "d", "path": "/p", "token": "t1" }],
                },
            },
        });
        crate::host_fs::write(root.state_path(), body.to_string().as_bytes()).unwrap();

        assert!(matches!(
            ensure_no_leftover(&root, "notes"),
            Err(UprivError::PlainRecordUnreadable(_))
        ));
        assert!(matches!(
            refuse_if_elsewhere(&root, "notes"),
            Err(UprivError::PlainRecordUnreadable(_))
        ));
        ensure_no_leftover(&root, "taxes").unwrap();
        let rows = crate::vault::list_vaults(&root).unwrap();
        let row = |id: &str| rows.iter().find(|row| row.id == id).unwrap();
        assert!(row("notes").plain_record_unreadable);
        assert!(!row("taxes").plain_record_unreadable);
        assert!(
            crate::host_fs::read_to_string(root.state_path())
                .unwrap()
                .contains("\"t1\""),
            "the record stays as the file holds it"
        );

        plain_record_forget(&root, "notes", &PlainRecordTarget::Unreadable).unwrap();
        ensure_no_leftover(&root, "notes").unwrap();
        assert!(!runtime_state::load_runtime_state(&root)
            .unwrap()
            .vaults
            .contains_key("notes"));
    }

    #[test]
    fn a_record_follows_its_folder_to_this_device() {
        let (tmp, root) = plain_root();
        let (folder, id) = notes_folder(&tmp);
        leftover(&folder, "notes", "t1");
        let mut state = runtime_state::load_runtime_state(&root).unwrap();
        state.vaults.insert(
            "notes".into(),
            runtime_state::RuntimeVaultEntry {
                session: runtime_state::RecordedSession::Closed,
                plain: vec![PlainRecord {
                    device: "3e301fc022fc5185e12822bc2a251f64".into(),
                    ..record(&folder, "t1", &id)
                }],
                ..runtime_state::RuntimeVaultEntry::default()
            },
        );
        runtime_state::save_runtime_state(&root, &state).unwrap();
        assert!(!holds_leftover(&root, "notes"));

        follow_records(&root, &crate::vault::list_vault_entries(&root).unwrap());
        assert!(holds_leftover(&root, "notes"));
    }

    /// Only the vault its marker names by its identity takes it: one of the
    /// same name in another data folder on the drive leads to the same place.
    #[test]
    fn an_orphan_folder_is_recorded_from_its_marker() {
        let (tmp, root) = data_folder_with(&[]);
        let base = tmp.path().join("places");
        std::fs::create_dir(&base).unwrap();
        let settings = own_folder_settings("notes", "Notes", &base, true);
        crate::create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let (folder, _) = notes_folder(&tmp);
        let store = root.vault_dir("notes").unwrap().join(STORE_DIR_NAME);

        leftover_of(uuid::Uuid::new_v4(), &folder, "notes", "t8");
        adopt_orphans(&root, &crate::vault::list_vault_entries(&root).unwrap());
        assert!(plain_leftover(&root, "notes").unwrap().is_none());

        let identity = vault_identity(&store).unwrap();
        leftover_of(identity, &folder, "notes", "t9");
        adopt_orphans(&root, &crate::vault::list_vault_entries(&root).unwrap());
        let found = plain_leftover(&root, "notes").unwrap().expect("adopted");
        assert!(found.found);
        assert_eq!(remove_leftover(&root).unwrap().kept, 0);
    }

    /// The open plaintext vault `notes` after a crash of Upriv, with
    /// `hello.txt` readable in the folder this returns.
    fn crashed_plain_vault(tmp: &tempfile::TempDir, root: &DataFolder) -> PathBuf {
        let folder = open_plain_vault(tmp, root);
        drop(crate::session::take_session(&root.vault_dir("notes").unwrap()).unwrap());
        folder
    }

    /// The vault's folder renamed outside Upriv: its marker holds the old id,
    /// and the vault still says where its readable files are, wipes them, and
    /// opens again.
    #[test]
    fn a_vault_folder_renamed_outside_upriv_keeps_its_readable_files_in_recovery() {
        let (tmp, root) = data_folder_with(&[]);
        let folder = crashed_plain_vault(&tmp, &root);
        std::fs::rename(
            root.vault_dir("notes").unwrap(),
            root.vault_dir("work").unwrap(),
        )
        .unwrap();

        let listed = crate::list_vaults(&root).unwrap();
        assert_eq!(listed.len(), 1);
        let row = &listed[0];
        assert_eq!((row.id.as_str(), row.plain_leftover), ("work", true));
        let opened = crate::open_vault(&root, "work", b"pass-word-ok");
        assert!(matches!(opened, Err(UprivError::PlainLeftover)));
        assert!(folder.join("hello.txt").is_file());

        let wiped = remove_plain_leftover(&root, "work", &test_job_id()).unwrap();
        assert_eq!(wiped.kept, 0);
        assert!(!folder.exists());
        crate::open_vault(&root, "work", b"pass-word-ok").unwrap();
        crate::close_vault(&root, "work").unwrap();
    }

    /// A new vault with the name another one had: the readable files a crash
    /// of that one left are not taken for its own.
    #[test]
    fn readable_files_on_record_for_a_vault_are_never_an_orphan_of_another() {
        let (tmp, root) = data_folder_with(&[]);
        let folder = crashed_plain_vault(&tmp, &root);
        runtime_state::move_vault_records(&root, "notes", "work").unwrap();

        adopt_orphans(&root, &crate::vault::list_vault_entries(&root).unwrap());
        assert!(runtime_state::plain_records(&root, "notes")
            .unwrap()
            .is_empty());
        assert_eq!(
            runtime_state::plain_records(&root, "work").unwrap().len(),
            1
        );
        assert!(folder.join("hello.txt").is_file());
    }

    fn own_folder_settings(id: &str, name: &str, parent: &Path, plain: bool) -> VaultSettings {
        let mode = if plain { "plain_text" } else { "encrypted" };
        let mut settings: VaultSettings = toml::from_str(&format!(
            "[vault]\nid = \"{id}\"\ndisplay_name = \"{name}\"\norder = 1\n[storage]\nmode = \"{mode}\"\n"
        ))
        .expect("settings");
        unlocked_rows(&mut settings, &[parent]);
        settings.storage.plain_files = crate::store::VaultPlainFiles::Whole;
        settings
    }

    fn vault_folder(parent: &Path) -> PathBuf {
        parent.join(UNLOCKED_FOLDER_NAME).join("notes")
    }

    #[test]
    fn an_unplugged_row_hands_over_to_the_next_and_takes_the_vault_back_once_there() {
        let (tmp, root) = data_folder_with(&[]);
        let unplugged = tmp.path().join("unplugged");
        let second = tmp.path().join("second");
        std::fs::create_dir_all(&second).unwrap();
        let mut settings = own_folder_settings("notes", "Notes", &unplugged, true);
        unlocked_rows(&mut settings, &[&unplugged, &second]);
        crate::create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let device = crate::device::this_device();
        let rows = |root: &DataFolder| {
            let saved = load_vault_settings(root.vault_dir("notes").unwrap()).unwrap();
            saved.unlocked_folder.devices.order_here(device)
        };
        let listed = rows(&root);

        let opened = crate::open_vault(&root, "notes", b"pass-word-ok").expect("open");
        assert!(vault_folder(&second).is_dir());
        assert!(!unplugged.exists());
        let switched = opened.switched.expect("said once");
        assert_eq!(
            switched.skipped.map(|skipped| skipped.reason),
            Some(FolderState::Missing)
        );
        crate::close_vault(&root, "notes").unwrap();
        assert_eq!(rows(&root), listed, "the person's order stays");

        // The next unlock goes on there and says nothing.
        let opened = crate::open_vault(&root, "notes", b"pass-word-ok").expect("open");
        assert!(vault_folder(&second).is_dir());
        assert!(opened.switched.is_none());
        crate::close_vault(&root, "notes").unwrap();

        // Once the first is back, the next unlock uses it again.
        std::fs::create_dir_all(&unplugged).unwrap();
        let opened = crate::open_vault(&root, "notes", b"pass-word-ok").expect("open");
        assert!(vault_folder(&unplugged).is_dir());
        assert!(!vault_folder(&second).exists());
        let switched = opened.switched.expect("back on the first");
        assert!(switched.skipped.is_none());
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn open_fills_the_folder_and_close_wipes_it() {
        let (tmp, root) = data_folder_with(&[]);
        let parent = tmp.path().join("places");
        std::fs::create_dir_all(&parent).unwrap();
        crate::create_vault(
            &root,
            own_folder_settings("notes", "Notes", &parent, true),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let folder = vault_folder(&parent);
        crate::open_vault(&root, "notes", b"pass-word-ok").expect("open");
        assert!(folder.is_dir());
        crate::vault::fs_write_file(&root, "notes", "/hello.txt", b"secret").unwrap();
        crate::plain_sync(&root, "notes").unwrap();
        assert_eq!(std::fs::read(folder.join("hello.txt")).unwrap(), b"secret");

        let closed = crate::close_vault(&root, "notes").unwrap();
        assert_eq!(closed.plain.unwrap().kept, 0);
        assert!(!folder.exists());

        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs_read_file(&root, "notes", "/hello.txt").unwrap(),
            b"secret"
        );
        crate::close_vault(&root, "notes").unwrap();
    }

    /// A plaintext vault open in
    /// `<tmp>/places/upriv-unlocked/notes` with `hello.txt` saved.
    fn open_plain_vault(tmp: &tempfile::TempDir, root: &DataFolder) -> std::path::PathBuf {
        let parent = tmp.path().join("places");
        std::fs::create_dir_all(&parent).unwrap();
        crate::create_vault(
            root,
            own_folder_settings("notes", "Notes", &parent, true),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let folder = vault_folder(&parent);
        crate::open_vault(root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(root, "notes", "/hello.txt", b"secret").unwrap();
        crate::plain_sync(root, "notes").unwrap();
        folder
    }

    /// Two data folders with a vault of one name, both with their unlocked
    /// folder in the same place: the second leaves the first one's as it is,
    /// open or after a crash, and neither vault loses a file.
    #[test]
    fn a_vault_of_the_same_name_elsewhere_keeps_its_folder() {
        for crashed in [false, true] {
            let (tmp, first) = data_folder_with(&[]);
            let folder = open_plain_vault(&tmp, &first);
            if crashed {
                drop(crate::session::take_session(&first.vault_dir("notes").unwrap()).unwrap());
            }
            let before = crate::test_support::dir_bytes(&folder);

            let (_other, second) = data_folder_with(&[]);
            let settings = own_folder_settings("notes", "Notes", &tmp.path().join("places"), true);
            crate::create_vault(&second, settings, b"pass-word-ok", FAST_KDF).unwrap();
            crate::list_vaults(&second).unwrap();
            let refused = crate::open_vault(&second, "notes", b"pass-word-ok").unwrap_err();
            assert!(
                matches!(
                    &refused,
                    UprivError::PlainDestinationInvalid { path, reason }
                        if *path == crate::host_fs::exact_path(&folder)
                            && *reason == PlainDestinationReason::AnotherVault
                ),
                "{refused:?}"
            );
            assert_eq!(crate::test_support::dir_bytes(&folder), before);
            if !crashed {
                crate::close_vault(&first, "notes").unwrap();
                crate::open_vault(&second, "notes", b"pass-word-ok").unwrap();
                assert!(folder.is_dir() && !folder.join("hello.txt").exists());
                crate::close_vault(&second, "notes").unwrap();
            }
        }
    }

    /// Another app writes `text` to `path` and is done with it.
    fn written_by_another_app(path: &Path, text: &str) {
        std::fs::write(path, text).unwrap();
        let file = std::fs::File::options().write(true).open(path).unwrap();
        let before = std::time::SystemTime::now() - std::time::Duration::from_secs(30);
        file.set_modified(before).unwrap();
    }

    /// What `folder` holds, but for the files Upriv keeps there.
    fn names_in(folder: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(folder)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| !name.starts_with('.'))
            .collect();
        names.sort();
        names
    }

    /// The disk loses what a pass, or the last pass of a close, just saved:
    /// the folder still holds it, so it is saved again. An edit of the same
    /// size and a new file too.
    #[test]
    fn a_copy_whose_saved_data_the_disk_lost_is_saved_again() {
        for edit in ["my longer new text", "SECRET"] {
            for closing in [false, true] {
                let (tmp, root) = data_folder_with(&[]);
                let folder = open_plain_vault(&tmp, &root);
                written_by_another_app(&folder.join("hello.txt"), edit);
                written_by_another_app(&folder.join("new.txt"), "the only copy");
                crate::vault::lost_writes::lose_writes_of(1);
                if !closing {
                    crate::plain_sync(&root, "notes").unwrap();
                    assert_eq!(
                        std::fs::read_to_string(folder.join("hello.txt")).unwrap(),
                        edit
                    );
                    crate::plain_sync(&root, "notes").unwrap();
                    assert_eq!(names_in(&folder), ["hello.txt", "new.txt"]);
                }
                let closed = crate::close_vault(&root, "notes").unwrap().plain.unwrap();
                crate::vault::lost_writes::lose_writes_of(0);
                assert_eq!((closed.kept, closed.conflicts), (0, 0));

                crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
                let read = |path| crate::vault::fs_read_file(&root, "notes", path).unwrap();
                assert_eq!(read("/hello.txt"), edit.as_bytes(), "closing: {closing}");
                assert_eq!(read("/new.txt"), b"the only copy", "closing: {closing}");
                assert_eq!(names_in(&folder), ["hello.txt", "new.txt"]);
                crate::close_vault(&root, "notes").unwrap();
            }
        }
    }

    /// A disk that loses it each time: the copy stays in the folder, which the
    /// vault lists as left behind.
    #[test]
    fn a_copy_the_disk_never_keeps_stays_in_the_folder() {
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_plain_vault(&tmp, &root);
        written_by_another_app(&folder.join("hello.txt"), "my new text");
        crate::vault::lost_writes::lose_writes_of(2);
        let closed = crate::close_vault(&root, "notes").unwrap().plain.unwrap();
        crate::vault::lost_writes::lose_writes_of(0);
        assert_eq!((closed.kept, closed.leftover), (1, true));
        assert_eq!(
            std::fs::read_to_string(folder.join("hello.txt")).unwrap(),
            "my new text"
        );
    }

    /// Everything another app does to a file in a phone's folder reaches the
    /// vault, an edit that keeps its size included, also where the storage
    /// tells no date, and the folder goes with the close.
    #[cfg(unix)]
    #[test]
    fn a_phone_folder_saves_an_edit_that_keeps_the_size() {
        use std::sync::atomic::Ordering;
        use std::sync::Arc;
        let _mounted = crate::host_fs::test_bridge::MOUNT_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for undated in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let bridge = crate::host_fs::test_bridge::TempBridge::new(tmp.path());
            bridge.undated.store(undated, Ordering::Relaxed);
            crate::host_fs::mount_bridge(Arc::new(bridge));
            struct Unmount;
            impl Drop for Unmount {
                fn drop(&mut self) {
                    crate::host_fs::unmount();
                }
            }
            let _unmount = Unmount;
            let logical = Path::new(crate::host_fs::SAF_DATA_FOLDER);
            let root = crate::paths::initialize_data_folder(logical).unwrap();
            let places = logical.join("places");
            crate::host_fs::create_dir_all(&places).unwrap();
            let settings = own_folder_settings("notes", "Notes", &places, true);
            crate::create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
            crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
            for name in ["list.txt", "kept.txt"] {
                crate::vault::fs_write_file(&root, "notes", &format!("/{name}"), b"[ ] buy milk")
                    .unwrap();
            }
            crate::plain_sync(&root, "notes").unwrap();

            // Another app writes the file long enough after to have another date.
            let edited = vault_folder(&tmp.path().join("places")).join("list.txt");
            let file = std::fs::File::options().write(true).open(&edited).unwrap();
            std::io::Write::write_all(&mut &file, b"[x] buy milk").unwrap();
            file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(9))
                .unwrap();
            drop(file);

            let closed = crate::close_vault(&root, "notes").unwrap();
            assert_eq!(closed.plain.unwrap().kept, 0, "undated: {undated}");
            assert!(!edited.exists());
            crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
            let read = |name: &str| crate::vault::fs_read_file(&root, "notes", name).unwrap();
            assert_eq!(read("/list.txt"), b"[x] buy milk", "undated: {undated}");
            assert_eq!(read("/kept.txt"), b"[ ] buy milk");
            crate::close_vault(&root, "notes").unwrap();
        }
    }

    /// A plaintext vault of chosen files, open, with two files in `docs/` and
    /// one at the top, none of them sent.
    fn open_chosen_vault(tmp: &tempfile::TempDir, root: &DataFolder) -> std::path::PathBuf {
        let parent = tmp.path().join("places");
        std::fs::create_dir_all(&parent).unwrap();
        let mut settings = own_folder_settings("notes", "Notes", &parent, true);
        settings.storage.plain_files = crate::store::VaultPlainFiles::Chosen;
        crate::create_vault(root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let folder = vault_folder(&parent);
        crate::open_vault(root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_mkdir(root, "notes", "/docs").unwrap();
        crate::vault::fs_write_file(root, "notes", "/docs/a.txt", b"first").unwrap();
        crate::vault::fs_write_file(root, "notes", "/docs/b.txt", b"second").unwrap();
        crate::vault::fs_write_file(root, "notes", "/top.txt", b"third").unwrap();
        crate::plain_sync(root, "notes").unwrap();
        folder
    }

    fn send(root: &DataFolder, paths: &[&str]) -> u32 {
        let paths: Vec<String> = paths.iter().map(|path| path.to_string()).collect();
        let queued = crate::plain_send(root, "notes", &paths).unwrap();
        crate::plain_sync(root, "notes").unwrap();
        queued
    }

    fn folder_files(folder: &Path) -> Vec<String> {
        let mut found = Vec::new();
        let mut pending = vec![folder.to_path_buf()];
        while let Some(dir) = pending.pop() {
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if entry.path().is_dir() {
                    pending.push(entry.path());
                } else if !name.starts_with('.') {
                    found.push(name);
                }
            }
        }
        found.sort();
        found
    }

    #[test]
    fn chosen_files_leave_the_folder_empty_until_one_is_sent() {
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_chosen_vault(&tmp, &root);
        assert!(folder_files(&folder).is_empty());
        assert!(!folder.join("docs").exists());

        assert_eq!(send(&root, &["/docs/a.txt"]), 1);
        assert_eq!(folder_files(&folder), ["a.txt"]);
        assert_eq!(std::fs::read(folder.join("docs/a.txt")).unwrap(), b"first");
        crate::close_vault(&root, "notes").unwrap();
        assert!(!folder.exists());
    }

    #[test]
    fn sending_a_folder_sends_what_is_under_it() {
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_chosen_vault(&tmp, &root);
        assert_eq!(send(&root, &["/docs"]), 2);
        assert_eq!(folder_files(&folder), ["a.txt", "b.txt"]);
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn the_tree_marks_only_what_the_folder_holds() {
        let (tmp, root) = data_folder_with(&[]);
        open_chosen_vault(&tmp, &root);
        send(&root, &["/docs/a.txt"]);
        let tree = crate::vault::fs::fs_full_tree(&root, "notes").unwrap();
        assert_eq!(tree.in_folder, Some(true));
        let children = tree.children.unwrap();
        let docs = children.iter().find(|node| node.name == "docs").unwrap();
        assert_eq!(docs.in_folder, Some(true));
        let inner = docs.children.as_ref().unwrap();
        let marks: Vec<_> = inner.iter().map(|node| node.in_folder).collect();
        assert_eq!(marks, [Some(true), Some(false)]);
        let top = children.iter().find(|node| node.name == "top.txt").unwrap();
        assert_eq!(top.in_folder, Some(false));
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_whole_vault_tree_carries_no_marks() {
        let (tmp, root) = data_folder_with(&[]);
        open_plain_vault(&tmp, &root);
        let tree = crate::vault::fs::fs_full_tree(&root, "notes").unwrap();
        assert_eq!(tree.in_folder, None);
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn the_app_edits_and_deletes_files_never_sent() {
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_chosen_vault(&tmp, &root);
        crate::vault::fs_write_file(&root, "notes", "/top.txt", b"edited").unwrap();
        crate::vault::fs_delete(&root, "notes", &["/docs/b.txt".into()], None).unwrap();
        crate::plain_sync(&root, "notes").unwrap();
        assert!(folder_files(&folder).is_empty());
        assert_eq!(
            crate::vault::fs_read_file(&root, "notes", "/top.txt").unwrap(),
            b"edited"
        );
        assert!(crate::vault::fs_read_file(&root, "notes", "/docs/b.txt").is_err());
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn deleting_a_sent_file_from_the_folder_deletes_it_from_the_vault() {
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_chosen_vault(&tmp, &root);
        send(&root, &["/docs/a.txt", "/top.txt"]);
        std::fs::remove_file(folder.join("docs/a.txt")).unwrap();
        crate::plain_sync(&root, "notes").unwrap();
        assert!(crate::vault::fs_read_file(&root, "notes", "/docs/a.txt").is_err());
        assert_eq!(
            crate::vault::fs_read_file(&root, "notes", "/docs/b.txt").unwrap(),
            b"second"
        );
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn deleting_a_folder_from_disk_keeps_the_files_never_sent() {
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_chosen_vault(&tmp, &root);
        send(&root, &["/docs/a.txt", "/top.txt"]);
        std::fs::remove_dir_all(folder.join("docs")).unwrap();
        crate::plain_sync(&root, "notes").unwrap();
        crate::plain_sync(&root, "notes").unwrap();
        assert!(crate::vault::fs_read_file(&root, "notes", "/docs/a.txt").is_err());
        assert_eq!(
            crate::vault::fs_read_file(&root, "notes", "/docs/b.txt").unwrap(),
            b"second"
        );
        assert!(!folder.join("docs").exists());
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_file_another_app_adds_joins_the_vault() {
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_chosen_vault(&tmp, &root);
        let before = crate::vault::fs_tree_revision(&root, "notes").unwrap();
        std::fs::write(folder.join("new.txt"), b"from an app").unwrap();
        // Explicit sync imports freshly written files without waiting for settle.
        crate::plain_sync(&root, "notes").unwrap();
        assert!(crate::vault::fs_tree_revision(&root, "notes").unwrap() > before);
        assert_eq!(
            crate::vault::fs_read_file(&root, "notes", "/new.txt").unwrap(),
            b"from an app"
        );
        let after_add = crate::vault::fs_tree_revision(&root, "notes").unwrap();
        std::fs::write(folder.join("new.txt"), b"edited right away").unwrap();
        crate::plain_sync(&root, "notes").unwrap();
        assert!(crate::vault::fs_tree_revision(&root, "notes").unwrap() > after_add);
        assert_eq!(
            crate::vault::fs_read_file(&root, "notes", "/new.txt").unwrap(),
            b"edited right away"
        );
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn removing_from_the_folder_keeps_the_file_in_the_vault() {
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_chosen_vault(&tmp, &root);
        send(&root, &["/docs/a.txt", "/top.txt"]);
        let outcome = crate::plain_unsend(&root, "notes", &["/docs/a.txt".to_string()]).unwrap();
        assert_eq!((outcome.removed, outcome.kept), (1, 0));
        crate::plain_sync(&root, "notes").unwrap();
        assert_eq!(folder_files(&folder), ["top.txt"]);
        assert!(!folder.join("docs").exists());
        assert_eq!(
            crate::vault::fs_read_file(&root, "notes", "/docs/a.txt").unwrap(),
            b"first"
        );
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_sent_file_follows_a_rename_in_the_app() {
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_chosen_vault(&tmp, &root);
        send(&root, &["/top.txt"]);
        crate::vault::fs_rename(&root, "notes", "/top.txt", "renamed.txt").unwrap();
        let shown = crate::vault::fs_tree_revision(&root, "notes").unwrap();
        crate::plain_sync(&root, "notes").unwrap();
        assert_eq!(folder_files(&folder), ["renamed.txt"]);
        // Same count of files, another name: the marks still have to move.
        assert!(crate::vault::fs_tree_revision(&root, "notes").unwrap() > shown);
        let tree = crate::vault::fs::fs_full_tree(&root, "notes").unwrap();
        let children = tree.children.unwrap();
        let renamed = children.iter().find(|node| node.name == "renamed.txt");
        assert_eq!(renamed.and_then(|node| node.in_folder), Some(true));
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_sent_folder_follows_a_rename_and_a_move_in_the_app() {
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_chosen_vault(&tmp, &root);
        send(&root, &["/docs"]);
        crate::vault::fs_rename(&root, "notes", "/docs", "papers").unwrap();
        crate::plain_sync(&root, "notes").unwrap();
        assert!(folder.join("papers/a.txt").exists());
        assert!(folder.join("papers/b.txt").exists());
        assert!(!folder.join("docs").exists());

        crate::vault::fs_mkdir(&root, "notes", "/shelf").unwrap();
        crate::vault::fs_move(&root, "notes", &["/papers/a.txt".into()], "/shelf").unwrap();
        crate::plain_sync(&root, "notes").unwrap();
        assert!(folder.join("shelf/a.txt").exists());
        assert!(!folder.join("papers/a.txt").exists());
        assert!(folder.join("papers/b.txt").exists());
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_whole_vault_folder_holds_a_damaged_file_with_zeros_and_marks_it() {
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_plain_vault(&tmp, &root);
        crate::vault::fs_write_file(&root, "notes", "/broken.txt", b"lost bytes").unwrap();
        let blob =
            crate::session::with_open_session(&root.vault_dir("notes").unwrap(), |session| {
                let (file_id, _, _) = session
                    .index
                    .find("broken.txt")
                    .and_then(|node| node.as_file())
                    .expect("broken.txt");
                crate::store::blob_path(root.vault_store_dir("notes").unwrap(), file_id)
            })
            .unwrap();
        crate::close_vault(&root, "notes").unwrap();
        // Past the key copy and the 24-byte nonce: the first chunk fails its tag.
        let mut bytes = std::fs::read(&blob).unwrap();
        bytes[crate::store::KEY_COPY_LEN as usize + 24] ^= 0x01;
        std::fs::write(&blob, &bytes).unwrap();

        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(std::fs::read(folder.join("hello.txt")).unwrap(), b"secret");
        assert_eq!(
            std::fs::read(folder.join("broken.txt")).unwrap(),
            vec![0u8; b"lost bytes".len()]
        );
        let mark = crate::vault::fs::fs_full_tree(&root, "notes")
            .unwrap()
            .children
            .unwrap_or_default()
            .into_iter()
            .find(|child| child.name == "broken.txt")
            .and_then(|child| child.problem);
        assert_eq!(mark, Some(crate::store::FileProblem::Damaged));
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_whole_vault_folder_keeps_every_file() {
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_plain_vault(&tmp, &root);
        let outcome = crate::plain_unsend(&root, "notes", &["/hello.txt".to_string()]).unwrap();
        assert_eq!((outcome.removed, outcome.kept), (0, 0));
        assert!(folder.join("hello.txt").exists());
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_file_changed_this_moment_stays_in_the_folder() {
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_chosen_vault(&tmp, &root);
        send(&root, &["/top.txt"]);
        std::fs::write(folder.join("top.txt"), b"still being written").unwrap();
        let outcome = crate::plain_unsend(&root, "notes", &["/top.txt".to_string()]).unwrap();
        assert_eq!((outcome.removed, outcome.kept), (0, 1));
        assert_eq!(
            std::fs::read(folder.join("top.txt")).unwrap(),
            b"still being written"
        );
        crate::close_vault(&root, "notes").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_close_now_sends_the_same_files_again() {
        use std::os::unix::fs::PermissionsExt;
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_chosen_vault(&tmp, &root);
        send(&root, &["/docs/a.txt"]);
        let index = root.vault_dir("notes").unwrap().join("store/index");
        std::fs::set_permissions(&index, std::fs::Permissions::from_mode(0o500)).unwrap();
        let failed = crate::close_vault_now(&root, "notes");
        std::fs::set_permissions(&index, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(failed.is_err());

        crate::plain_sync(&root, "notes").unwrap();
        assert_eq!(folder_files(&folder), ["a.txt"]);
        // `a.txt` and the folder's helper file, once: what the failed close
        // removed is not counted again.
        let closed = crate::close_vault(&root, "notes").unwrap();
        assert_eq!(closed.plain.unwrap().removed, 2);
    }

    #[test]
    fn close_now_removes_the_folder_and_loses_what_the_last_pass_never_saw() {
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_plain_vault(&tmp, &root);
        std::fs::write(folder.join("hello.txt"), b"changed").unwrap();
        std::fs::write(folder.join("unsaved.txt"), b"new").unwrap();

        let closed = crate::close_vault_now(&root, "notes").unwrap();
        let summary = closed.plain.unwrap();
        assert_eq!((summary.saved, summary.kept), (0, 0));
        assert!(!folder.exists());
        assert!(plain_leftover(&root, "notes").unwrap().is_none());

        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs_read_file(&root, "notes", "/hello.txt").unwrap(),
            b"secret"
        );
        assert!(crate::vault::fs_read_file(&root, "notes", "/unsaved.txt").is_err());
        crate::close_vault(&root, "notes").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_close_now_that_cannot_seal_keeps_the_vault_open_and_refills_the_folder() {
        use std::os::unix::fs::PermissionsExt;
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_plain_vault(&tmp, &root);
        let index = root.vault_dir("notes").unwrap().join("store/index");
        std::fs::set_permissions(&index, std::fs::Permissions::from_mode(0o500)).unwrap();
        let failed = crate::close_vault_now(&root, "notes");
        std::fs::set_permissions(&index, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(failed.is_err());
        assert!(!folder.join("hello.txt").exists());

        crate::plain_sync(&root, "notes").unwrap();
        assert_eq!(std::fs::read(folder.join("hello.txt")).unwrap(), b"secret");
        assert_eq!(
            crate::vault::fs_read_file(&root, "notes", "/hello.txt").unwrap(),
            b"secret"
        );
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn close_now_keeps_files_it_cannot_prove_are_the_sessions() {
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_plain_vault(&tmp, &root);
        std::fs::remove_file(folder.join(marker::MARKER_NAME)).unwrap();
        std::fs::write(folder.join("theirs.txt"), b"not the vault's").unwrap();

        let closed = crate::close_vault_now(&root, "notes").unwrap();
        let summary = closed.plain.unwrap();
        assert_eq!((summary.kept, summary.leftover), (1, false));
        assert!(!folder.join("hello.txt").exists());
        assert_eq!(
            std::fs::read(folder.join("theirs.txt")).unwrap(),
            b"not the vault's"
        );
    }

    #[test]
    fn a_close_that_keeps_files_reports_the_leftover_the_list_shows() {
        let listed = |root: &DataFolder| {
            crate::list_vaults(root)
                .unwrap()
                .into_iter()
                .find(|vault| vault.id == "notes")
                .unwrap()
        };
        let (tmp, root) = data_folder_with(&[]);
        let folder = open_plain_vault(&tmp, &root);
        // A name the vault never holds: the closing pass leaves it in the folder.
        std::fs::create_dir_all(folder.join(".upriv-meta")).unwrap();
        std::fs::write(folder.join(".upriv-meta/notes.txt"), b"not the vault's").unwrap();

        let summary = crate::close_vault(&root, "notes").unwrap().plain.unwrap();
        assert_eq!((summary.kept, summary.leftover), (1, true));
        assert!(listed(&root).plain_leftover);

        remove_leftover(&root).unwrap();
        let after = listed(&root);
        assert!(!after.plain_leftover);
        assert_eq!(after.session, None);
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_the_user_made_stays_empty_with_its_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let (tmp, root) = data_folder_with(&[]);
        let parent = tmp.path().join("places");
        let folder = vault_folder(&parent);
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o750)).unwrap();
        crate::create_vault(
            &root,
            own_folder_settings("notes", "Notes", &parent, true),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/hello.txt", b"secret").unwrap();
        crate::plain_sync(&root, "notes").unwrap();

        let closed = crate::close_vault(&root, "notes").unwrap();
        assert_eq!(closed.plain.unwrap().kept, 0);
        assert!(std::fs::read_dir(&folder).unwrap().next().is_none());
        let mode = std::fs::metadata(&folder).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o750);
    }

    #[test]
    fn encrypted_open_does_not_write_a_plaintext_folder() {
        let (tmp, root) = data_folder_with(&[]);
        let parent = tmp.path().join("places");
        std::fs::create_dir_all(&parent).unwrap();
        crate::create_vault(
            &root,
            own_folder_settings("notes", "Notes", &parent, false),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/hello.txt", b"secret").unwrap();
        assert!(!parent.join(UNLOCKED_FOLDER_NAME).exists());
        crate::close_vault(&root, "notes").unwrap();
        assert!(!parent.join(UNLOCKED_FOLDER_NAME).exists());
    }

    /// A leftover is real plain text on the disk, whatever `vault_settings.toml`
    /// says the vault is: an open whose copy says encrypted is refused too,
    /// and Delete the folder lets it through.
    #[test]
    fn a_leftover_blocks_an_open_whose_copy_says_encrypted() {
        let (tmp, root) = data_folder_with(&[]);
        crate::create_vault(
            &root,
            crate::test_support::quiet_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let (folder, id) = notes_folder(&tmp);
        leftover(&folder, "notes", "t1");
        runtime_state::adopt_plain_record(&root, "notes", record(&folder, "t1", &id)).unwrap();

        assert!(matches!(
            crate::open_vault(&root, "notes", b"pass-word-ok"),
            Err(UprivError::PlainLeftover)
        ));
        assert_eq!(remove_leftover(&root).unwrap().kept, 0);
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::close_vault(&root, "notes").unwrap();
    }
}
