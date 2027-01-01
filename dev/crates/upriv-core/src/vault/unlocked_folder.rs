//! An open encrypted vault's unlocked folder: the folder of the OS where its
//! files appear to other apps (FUSE on Linux, WinFsp on Windows).
//!
//! The open never waits for it. Once the vault is open, the desktop asks for
//! it with [`attach_unlocked_folder`], a job of its own that walks the
//! vault's unlocked folders on this device and mounts in the first one that
//! works. A close stops it, and none starts once a close has begun.

use crate::host_fs::{entry_kind, path_text, EntryKind};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::named_folders::NamedFolders;
use super::persistence::{note_folder_in_use, VaultList};
use super::plain::PlainFolderClass;
use super::unlocked_destination::UnlockedDestination;
use super::unlocked_trust;
use crate::device::{this_device, DeviceSystem};
use crate::error::{Result, UprivError};
use crate::folder_list::folder_file::{
    self, holds_only_file, remove_if_only_file, Kept, NewerFile,
};
use crate::folder_list::moved::{find_moved, SlowDrives, Sought};
use crate::folder_list::unlocked::{
    self, encrypted_folder_on, ensure_upriv_folder, EncryptedSwitch, UnlockedPlace,
};
use crate::folder_list::{
    first_that_works, real_path_issue, ListKind, Row, Skipped, Switch, Try, Walk,
};
use crate::folder_probe::{
    can_hold_name, probe_writable, within_limit, CheckKind, FolderState, FOLDER_STATUS_CHECK_LIMIT,
    FOLDER_SWITCH_CHECK_LIMIT,
};
use crate::logging::{log_event, LogLevel};
use crate::mount::MountedVault;
use crate::paths::DataFolder;
use crate::runtime_state::mark_session_open;
use crate::session::{
    is_vault_closing_at, open_session_ids, with_open_session, with_vault_dir_lock, AttachState,
    Job, JobKind,
};
use crate::settings::list_saves::keep_folder_file;
use crate::settings::{
    load_app_settings_at, load_vault_settings, save_vault_settings, VaultSettings,
};
use crate::store::VaultStorage;

/// The person's answer to an [`AttachAnswer::NeedsConfirmation`] prompt. An
/// approval is for the folder the prompt showed: when a drive came or went
/// meanwhile and the files would go somewhere else, the prompt shows again.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "answer", rename_all = "snake_case")]
pub enum AttachDecision {
    /// Approve `path` inside the encrypted index and attach now.
    Approve { path: String },
    /// Approve `path`, disable future unlocked-folder confirmation prompts for
    /// this vault across all devices (sealed in the encrypted index), and
    /// attach now.
    ApproveAlways { path: String },
    /// Decline the destination without touching disk; turn off this vault's
    /// mount switch (or reset its vault-level override) and keep the vault open
    /// in the in-app file manager.
    Reject,
}

impl AttachDecision {
    fn approves(&self, folder: &Path) -> bool {
        match self {
            Self::Approve { path } | Self::ApproveAlways { path } => *path == path_text(folder),
            Self::Reject => false,
        }
    }

    fn trust_always(&self) -> bool {
        matches!(self, Self::ApproveAlways { .. })
    }
}

/// What [`attach_unlocked_folder`] did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum AttachAnswer {
    /// The vault's files are at `path`, in the first folder of its list that
    /// works. `switched` when that is not the one used last time.
    Mounted {
        path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        switched: Option<Switch>,
    },
    /// The vault's switch is off, or this device mounts no folder.
    Off,
    /// The unlocked-folder switch or resolved path is not yet approved inside
    /// this vault's encrypted index on this device: nothing was mounted or
    /// written to disk.
    NeedsConfirmation {
        path: String,
        class: PlainFolderClass,
    },
    /// FUSE or WinFsp is not installed.
    DriverMissing,
    /// This device's lists name no folder.
    Unset,
    /// No folder of the list works. `path` and `reason` are the first one's.
    Unavailable { path: String, reason: FolderState },
    /// The mount failed for a reason that is not the folder's.
    Failed,
}

/// Why the walk stopped at a folder without trying the next.
enum Stop {
    NeedsConfirmation {
        path: String,
        class: PlainFolderClass,
    },
    Driver,
    Cancelled,
    Failed,
}

/// `vault_unlocked_folder_attach`: mount the open encrypted vault's unlocked
/// folder, as the job `job_id`. Each folder check has its own limit; the job
/// has none. Refused when the vault is not open or a close has begun.
pub fn attach_unlocked_folder(
    root: &DataFolder,
    vault_id: &str,
    job_id: &str,
) -> Result<AttachAnswer> {
    attach_unlocked_folder_with_decision(root, vault_id, job_id, None)
}

/// [`attach_unlocked_folder`] with an optional explicit user decision after a
/// confirmation prompt. Also activates a plain-text vault whose open deferred
/// extraction pending confirmation.
pub fn attach_unlocked_folder_with_decision(
    root: &DataFolder,
    vault_id: &str,
    job_id: &str,
    decision: Option<AttachDecision>,
) -> Result<AttachAnswer> {
    let vault_dir = root.vault_dir(vault_id)?;
    Job::run(
        job_id,
        JobKind::UnlockedFolderAttach,
        Some(vault_id),
        |job| {
            if let Some(path) = begin(&vault_dir, job)? {
                return Ok(AttachAnswer::Mounted {
                    path,
                    switched: None,
                });
            }
            let answer = attach(root, vault_id, &vault_dir, decision, job);
            let _ = with_open_session(&vault_dir, |session| {
                session.attach = AttachState::Idle;
                Ok(())
            });
            answer
        },
    )
}

/// Mark the attach as running. `Some(path)` when the vault already has a live
/// mount or plain-text folder.
fn begin(vault_dir: &Path, job: &Job) -> Result<Option<String>> {
    if is_vault_closing_at(vault_dir) {
        return Err(UprivError::JobStopped);
    }
    with_open_session(vault_dir, |session| {
        if let Some(mount) = session.mount.as_ref() {
            return Ok(Some(path_text(mount.mount_point())));
        }
        if let Some(plain) = session.plain.as_ref() {
            return Ok(Some(path_text(plain.folder())));
        }
        if matches!(session.attach, AttachState::Running(_)) {
            return Err(UprivError::VaultBusy);
        }
        session.attach = AttachState::Running(job.stop_flag());
        Ok(None)
    })
}

fn attach(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
    decision: Option<AttachDecision>,
    job: &Job,
) -> Result<AttachAnswer> {
    // A session whose open reset its storage value gets no folder, whatever
    // the files say: they are what something changed outside Upriv. Nor does
    // an import's session: nothing outside the app sees a vault files go into.
    if with_open_session(vault_dir, |session| {
        Ok(session.storage_reset || session.ingest.is_some())
    })? {
        return Ok(AttachAnswer::Off);
    }
    let settings = load_vault_settings(vault_dir)?;
    let Some(storage) = agreed_storage(vault_dir, &settings)? else {
        return Ok(AttachAnswer::Off);
    };
    if storage.is_plain() {
        return attach_plain(root, vault_id, vault_dir, &settings, decision, job);
    }
    if !DeviceSystem::current().mounts_folders() {
        return Ok(AttachAnswer::Off);
    }
    if decision == Some(AttachDecision::Reject) {
        let _ = with_vault_dir_lock(vault_dir, || {
            let mut latest = load_vault_settings(vault_dir)?;
            if latest.unlocked_folder.when_encrypted != EncryptedSwitch::Off {
                latest.unlocked_folder.when_encrypted = EncryptedSwitch::Off;
                save_vault_settings(vault_dir, &latest)?;
            }
            Ok(())
        });
        let _ = with_open_session(vault_dir, |session| {
            if unlocked_trust::clear_encrypted_trust(&mut session.index) {
                let _ = super::fs::commit(session);
            }
            Ok(())
        });
        log_event(
            LogLevel::Info,
            "unlocked_folder_rejected",
            &[("id", vault_id)],
        );
        return Ok(AttachAnswer::Off);
    }
    let (app, selected) = session_lists(root, &settings)?;
    let vault = &selected;
    let _ = with_open_session(vault_dir, |session| {
        if unlocked_trust::prune_for_this_device(root, &mut session.index, &app, vault) {
            let _ = super::fs::commit(session);
        }
        Ok(())
    });
    if !encrypted_folder_on(&app, vault) {
        return Ok(AttachAnswer::Off);
    }
    let chain = unlocked::chain(&app, vault, this_device());
    let walk = first_that_works(&chain, |place| {
        if job.is_stopped() || is_vault_closing_at(vault_dir) {
            return Try::Stop(Stop::Cancelled);
        }
        // Check reachability without creating `upriv-unlocked` before trust is confirmed.
        let (place, state) = reach_place(
            root,
            &chain,
            place,
            Some(vault_id),
            FOLDER_SWITCH_CHECK_LIMIT,
        );
        if !state.is_ok() {
            return Try::Fails(state);
        }
        let place = &place;
        let trusted = with_open_session(vault_dir, |session| {
            Ok(unlocked_trust::is_encrypted_place_trusted(
                root,
                &session.index,
                place,
            ))
        })
        .unwrap_or(false);
        if !trusted {
            let folder = place.vault_folder(root.root(), vault_id);
            let approval = decision.as_ref().filter(|it| it.approves(&folder));
            let Some(approval) = approval else {
                let class = super::plain::classify_folder(&folder);
                return Try::Stop(Stop::NeedsConfirmation {
                    path: path_text(&folder),
                    class,
                });
            };
            let trust_always = approval.trust_always();
            let approved = with_open_session(vault_dir, |session| {
                let prev_folders = session.index.unlocked_folders.clone();
                let prev_confirm = session.index.confirm_changes;
                unlocked_trust::approve_place(root, &mut session.index, place, true, trust_always);
                if let Err(err) = super::fs::commit(session) {
                    session.index.unlocked_folders = prev_folders;
                    session.index.confirm_changes = prev_confirm;
                    return Err(err);
                }
                Ok(())
            });
            if approved.is_err() {
                return Try::Stop(Stop::Failed);
            }
            if trust_always {
                let _ = with_vault_dir_lock(vault_dir, || {
                    let mut latest = load_vault_settings(vault_dir)?;
                    if latest.unlocked_folder.confirm_changes {
                        latest.unlocked_folder.confirm_changes = false;
                        save_vault_settings(vault_dir, &latest)?;
                    }
                    Ok(())
                });
            }
            log_event(
                LogLevel::Info,
                "unlocked_folder_approved",
                &[("id", vault_id)],
            );
        }
        try_mount(root, vault_id, vault_dir, place, job)
    });
    match walk {
        Walk::Works {
            value: (place, mounted),
            skipped,
            ..
        } => {
            let path = install(root, vault_id, vault_dir, mounted, job)?;
            let switched = with_vault_dir_lock(vault_dir, || {
                Ok(note_place_in_use(
                    root, vault_id, vault_dir, &chain, &place, skipped,
                ))
            })
            .unwrap_or_default();
            Ok(AttachAnswer::Mounted { path, switched })
        }
        Walk::Stopped(Stop::NeedsConfirmation { path, class }) => {
            Ok(AttachAnswer::NeedsConfirmation { path, class })
        }
        Walk::Stopped(Stop::Driver) => Ok(AttachAnswer::DriverMissing),
        Walk::Stopped(Stop::Cancelled) => Err(UprivError::JobStopped),
        Walk::Stopped(Stop::Failed) => Ok(AttachAnswer::Failed),
        Walk::Unavailable(None) => Ok(AttachAnswer::Unset),
        Walk::Unavailable(Some(reason)) => {
            log_event(
                LogLevel::Warn,
                "unlocked_folder_unavailable",
                &[("id", vault_id), ("reason", reason.as_str())],
            );
            Ok(AttachAnswer::Unavailable {
                path: path_text(&chain[0].upriv_folder(root.root())),
                reason,
            })
        }
    }
}

/// The storage value an open vault goes by outside the app: the one sealed in
/// its index, while its copy, `[storage]` of `settings`, says the same. `None`
/// once something changed the copy after the open: the vault gets no folder,
/// and the next unlock resets both.
pub(crate) fn agreed_storage(
    vault_dir: &Path,
    settings: &VaultSettings,
) -> Result<Option<VaultStorage>> {
    with_open_session(vault_dir, |session| {
        let sealed = session.index.storage;
        if sealed == settings.storage {
            return Ok(Some(sealed));
        }
        log_event(
            LogLevel::Warn,
            "vault_storage_differs",
            &[("id", session.vault_id.as_str())],
        );
        Ok(None)
    })
}

/// Complete or decline activation of an open `plain_text` vault whose open
/// deferred extraction because its destination path was not yet sealed in the
/// encrypted index.
fn attach_plain(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
    settings: &VaultSettings,
    decision: Option<AttachDecision>,
    job: &Job,
) -> Result<AttachAnswer> {
    if decision == Some(AttachDecision::Reject) {
        // Nothing was written to disk: drop the RAM session cleanly without
        // mutating `vault_settings.toml`, so the UI can open the standard place picker
        // (`PlainPlaceModal`) just like when no path is configured.
        super::open_close::drop_unfinished_session(root, vault_id, vault_dir);
        log_event(
            LogLevel::Info,
            "unlocked_folder_rejected",
            &[("id", vault_id)],
        );
        return Ok(AttachAnswer::Off);
    }
    let (place, folder, class) = super::plain::preview_place(root, vault_id, settings)?;
    let trusted = with_open_session(vault_dir, |session| {
        Ok(unlocked_trust::is_plain_place_trusted(
            root,
            &session.index,
            &place,
        ))
    })?;
    if !trusted {
        let Some(approval) = decision.filter(|it| it.approves(&folder)) else {
            return Ok(AttachAnswer::NeedsConfirmation {
                path: path_text(&folder),
                class,
            });
        };
        let trust_always = approval.trust_always();
        with_open_session(vault_dir, |session| {
            let prev_folders = session.index.unlocked_folders.clone();
            let prev_confirm = session.index.confirm_changes;
            unlocked_trust::approve_place(root, &mut session.index, &place, false, trust_always);
            if let Err(err) = super::fs::commit(session) {
                session.index.unlocked_folders = prev_folders;
                session.index.confirm_changes = prev_confirm;
                return Err(err);
            }
            Ok(())
        })?;
        if trust_always {
            let _ = with_vault_dir_lock(vault_dir, || {
                let mut latest = load_vault_settings(vault_dir)?;
                if latest.unlocked_folder.confirm_changes {
                    latest.unlocked_folder.confirm_changes = false;
                    save_vault_settings(vault_dir, &latest)?;
                }
                Ok(())
            });
        }
        log_event(
            LogLevel::Info,
            "unlocked_folder_approved",
            &[("id", vault_id)],
        );
    }
    let switched = with_vault_dir_lock(vault_dir, || {
        super::plain::activate(root, vault_id, vault_dir, job)
    })?;
    let path = with_open_session(vault_dir, |session| {
        let plain = session.plain.as_ref();
        Ok(plain.map(|plain| path_text(plain.folder())))
    })?;
    Ok(
        path.map_or(AttachAnswer::Off, |path| AttachAnswer::Mounted {
            path,
            switched,
        }),
    )
}

/// The encrypted half of [`crate::vault::unlocked_destination`]: the folder
/// the attach would mount, each place of the chain checked the way the
/// attach checks it, with nothing made.
pub(crate) fn mount_destination(
    root: &DataFolder,
    settings: &VaultSettings,
) -> Result<UnlockedDestination> {
    if !DeviceSystem::current().mounts_folders() {
        return Ok(UnlockedDestination::Off);
    }
    let (app, selected) = session_lists(root, settings)?;
    let (id, vault) = (settings.vault.id.as_str(), &selected);
    if !encrypted_folder_on(&app, vault) {
        return Ok(UnlockedDestination::Off);
    }
    let chain = unlocked::chain(&app, vault, this_device());
    let walk = first_that_works(&chain, |place| {
        let (place, state) = reach_place(root, &chain, place, Some(id), FOLDER_SWITCH_CHECK_LIMIT);
        if state.is_ok() {
            Try::<PathBuf, UprivError>::Works(place.vault_folder(root.root(), id))
        } else {
            Try::Fails(state)
        }
    });
    UnlockedDestination::of(root, &chain, walk)
}

/// What looking at a place gave.
#[derive(Clone, Copy)]
struct PlaceLook {
    state: FolderState,
    /// Its `upriv-unlocked` is there.
    made: bool,
}

/// Look at `place` where it is: whether its folder answers, takes a write,
/// and can hold a folder of `vault_id`. With `make`, `upriv-unlocked` is made
/// there with its folder file. Within `limit`; the folder of the row is never
/// made. That folder may be a link, to where the list's rules let one be;
/// `upriv-unlocked` may not.
fn look_at(
    root: &DataFolder,
    place: &UnlockedPlace,
    vault_id: Option<&str>,
    limit: Duration,
    make: bool,
) -> PlaceLook {
    const REFUSED: PlaceLook = PlaceLook {
        state: FolderState::Refused,
        made: false,
    };
    let row = place.row();
    if row.is_some_and(|row| !row.usable(this_device(), ListKind::UnlockedFolder)) {
        return REFUSED;
    }
    let row = row.cloned();
    let upriv_folder = place.upriv_folder(root.root());
    let base = place.base(root.root());
    let key = base.clone();
    let name = vault_id.map(str::to_owned);
    let what = if make {
        "unlocked_place_make"
    } else {
        "unlocked_place"
    };
    let kind = CheckKind::of(what, vault_id.unwrap_or_default());
    within_limit(&key, kind, limit, move || {
        let made = match entry_kind(&upriv_folder) {
            Ok(EntryKind::Dir) => true,
            Ok(EntryKind::File | EntryKind::Symlink) => return REFUSED,
            Err(_) => false,
        };
        if row.is_some() && real_path_issue(ListKind::UnlockedFolder, &upriv_folder).is_some() {
            return REFUSED;
        }
        let mut state = probe_writable(if made { &upriv_folder } else { &base });
        if state.is_ok() && name.is_some_and(|name| !can_hold_name(&base, &name)) {
            state = FolderState::NamesUnsupported;
        }
        if !state.is_ok() || !make {
            return PlaceLook { state, made };
        }
        let kept = row.as_ref().map(Kept::of).unwrap_or_default();
        match ensure_upriv_folder(&upriv_folder, kept) {
            Ok(()) => PlaceLook { state, made: true },
            Err(error) => PlaceLook {
                state: FolderState::of_failure(&error),
                made,
            },
        }
    })
    .unwrap_or(PlaceLook {
        state: FolderState::NotResponding,
        made: false,
    })
}

/// Whether `place`, where [`reach_place`] found it, can hold the unlocked
/// folder of `vault_id` now, with its `upriv-unlocked` made there.
pub(crate) fn make_place(
    root: &DataFolder,
    place: &UnlockedPlace,
    vault_id: &str,
    limit: Duration,
) -> FolderState {
    look_at(root, place, Some(vault_id), limit, true).state
}

/// `place`, one of `chain`, where its `upriv-unlocked` is now, and whether
/// it can hold the unlocked folder of `vault_id`, or of any vault. Nothing is
/// made. The saved path comes first, whatever its folder holds; once nothing
/// of Upriv's is there, the ID its row kept finds the folder on another drive
/// letter or mount point.
pub(crate) fn reach_place(
    root: &DataFolder,
    chain: &[UnlockedPlace],
    place: &UnlockedPlace,
    vault_id: Option<&str>,
    limit: Duration,
) -> (UnlockedPlace, FolderState) {
    let look = look_at(root, place, vault_id, limit, false);
    let may_be_elsewhere = match look.state {
        FolderState::Missing => true,
        FolderState::Ok => !look.made,
        _ => false,
    };
    if may_be_elsewhere {
        if let Some(found) = found_elsewhere(root, chain, place) {
            let state = look_at(root, &found, vault_id, limit, false).state;
            if state.is_ok() || !look.state.is_ok() {
                return (found, state);
            }
        }
    }
    (place.clone(), look.state)
}

fn found_elsewhere(
    root: &DataFolder,
    chain: &[UnlockedPlace],
    place: &UnlockedPlace,
) -> Option<UnlockedPlace> {
    let id = place.row()?.id.as_deref()?;
    let upriv_folder = place.upriv_folder(root.root());
    if crate::host_fs::is_bridge_path(&upriv_folder) {
        return None;
    }
    // A row that kept the same ID names this same folder, in the other list.
    let taken: Vec<PathBuf> = chain
        .iter()
        .filter(|other| other.row().and_then(|row| row.id.as_deref()) != Some(id))
        .map(|other| other.upriv_folder(root.root()))
        .collect();
    let sought = Sought {
        path: &path_text(&upriv_folder),
        system: DeviceSystem::current(),
        id,
    };
    find_moved(&sought, &taken, SlowDrives::Later).map(|found| place.found_at(found))
}

/// `used`, one of `chain`, holds the vault's files now. Its row keeps the ID
/// and the name of its folder. The answer is what the person is told when it
/// is not the one used last time. `skipped` is why the first one is not used.
/// The caller holds the vault's directory lock.
pub(crate) fn note_place_in_use(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
    chain: &[UnlockedPlace],
    used: &UnlockedPlace,
    skipped: Option<FolderState>,
) -> Option<Switch> {
    let upriv_folder = used.upriv_folder(root.root());
    if let Some(row) = used.listed() {
        if let Ok(Some(file)) = folder_file::read(&upriv_folder) {
            keep_folder_file(root, vault_dir, ListKind::UnlockedFolder, row, &file);
        }
    }
    let first = chain.first()?;
    let (first_key, used_key) = (first.key(), used.key());
    let list = VaultList::UnlockedFolder;
    if !note_folder_in_use(vault_dir, vault_id, list, &first_key, &used_key) {
        return None;
    }
    let switched = Switch {
        list: ListKind::UnlockedFolder,
        vault: Some(vault_id.to_string()),
        to: used.choice_name(),
        skipped: skipped.map(|reason| Skipped {
            choice: first.choice_name(),
            reason,
        }),
        found_at: used.found().map(|_| path_text(&used.base(root.root()))),
    };
    switched.log();
    Some(switched)
}

fn try_mount(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
    place: &UnlockedPlace,
    job: &Job,
) -> Try<(UnlockedPlace, MountedVault), Stop> {
    if job.is_stopped() || is_vault_closing_at(vault_dir) {
        return Try::Stop(Stop::Cancelled);
    }
    let state = make_place(root, place, vault_id, FOLDER_SWITCH_CHECK_LIMIT);
    if !state.is_ok() {
        return Try::Fails(state);
    }
    let mount_point = place.vault_folder(root.root(), vault_id);
    if mount_point.to_str().is_none() {
        return Try::Fails(FolderState::Refused);
    }
    let recorded = mark_session_open(root, vault_id, Some(path_text(&mount_point)));
    let result = recorded.and_then(|()| {
        crate::mount::mount_encrypted(root.clone(), vault_id.to_string(), mount_point)
            .inspect_err(|_| crate::runtime_state::release_recorded_mount(root, vault_id))
    });
    match result {
        Ok(mounted) => Try::Works((place.clone(), mounted)),
        Err(UprivError::MountDriverMissing) => Try::Stop(Stop::Driver),
        Err(UprivError::MountUnsupported(_)) => {
            // One that held a folder before keeps its `upriv-unlocked`.
            if place.row().is_none_or(|row| row.id.is_none()) {
                remove_if_only_file(&place.upriv_folder(root.root()), NewerFile::Keep);
            }
            Try::Fails(FolderState::Unsupported)
        }
        Err(error) => {
            log_event(
                LogLevel::Warn,
                "vault_mount_failed",
                &[
                    ("id", vault_id),
                    ("reason", FolderState::of_failure(&error).as_str()),
                ],
            );
            Try::Stop(Stop::Failed)
        }
    }
}

/// Put the mount in the session and record it, unless a close began or the
/// job was stopped meanwhile: then it is let go.
fn install(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
    mounted: MountedVault,
    job: &Job,
) -> Result<String> {
    let path = path_text(mounted.mount_point());
    let mut pending = Some(mounted);
    let installed = with_open_session(vault_dir, |session| {
        if job.is_stopped() || is_vault_closing_at(vault_dir) {
            return Err(UprivError::JobStopped);
        }
        session.mount = pending.take();
        Ok(())
    });
    if let Err(error) = installed {
        drop(pending);
        crate::runtime_state::release_recorded_mount(root, vault_id);
        return Err(error);
    }
    log_event(LogLevel::Info, "vault_mounted", &[("id", vault_id)]);
    Ok(path)
}

/// Stop the attach of a vault whose close begins, or whose session ends with
/// the data folder Upriv left.
pub(crate) fn stop_attach(vault_dir: &Path) {
    let _ = with_open_session(vault_dir, |session| {
        if let AttachState::Running(stop) = &session.attach {
            stop.store(true, std::sync::atomic::Ordering::Relaxed);
        }
        Ok(())
    });
}

/// The folders open vaults use now: mounts and plain-text folders.
pub(crate) fn folders_in_use(root: &DataFolder) -> Vec<PathBuf> {
    let mut folders = Vec::new();
    for id in open_session_ids() {
        let Ok(dir) = root.vault_dir(&id) else {
            continue;
        };
        let _ = with_open_session(&dir, |session| {
            if let Some(plain) = session.plain.as_ref() {
                folders.push(plain.folder().to_path_buf());
            }
            if let Some(mount) = session.mount.as_ref() {
                folders.push(mount.mount_point().to_path_buf());
            }
            Ok(())
        });
    }
    folders
}

/// The names of the vaults open now in `upriv_folder`.
pub(crate) fn open_vault_names_under(root: &DataFolder, upriv_folder: &Path) -> Vec<String> {
    let mut names = Vec::new();
    for id in open_session_ids() {
        let Ok(dir) = root.vault_dir(&id) else {
            continue;
        };
        let _ = with_open_session(&dir, |session| {
            let folder = session
                .plain
                .as_ref()
                .map(|plain| plain.folder().to_path_buf())
                .or_else(|| {
                    session
                        .mount
                        .as_ref()
                        .map(|mount| mount.mount_point().to_path_buf())
                });
            if folder.is_some_and(|folder| folder.starts_with(upriv_folder)) {
                names.push(session.display_name.clone());
            }
            Ok(())
        });
    }
    names.sort();
    names
}

/// Refuse to let rows go while an open vault uses their `upriv-unlocked`.
pub(crate) fn refuse_folders_in_use(root: &DataFolder, leaving: &[Row]) -> Result<()> {
    if leaving.is_empty() {
        return Ok(());
    }
    let in_use = folders_in_use(root);
    for row in leaving {
        let upriv_folder = unlocked::upriv_folder_of_row(row);
        if in_use
            .iter()
            .any(|folder| folder.starts_with(&upriv_folder))
        {
            return Err(UprivError::FolderInUse {
                path: path_text(&upriv_folder),
            });
        }
    }
    Ok(())
}

/// Remove `upriv_folder` when it holds nothing but its folder file and no
/// row leads to it ([`NamedFolders`]). True when it is gone.
pub(crate) fn remove_unused_upriv_folder(root: &DataFolder, upriv_folder: &Path) -> bool {
    if holds_only_file(upriv_folder) && NamedFolders::unlocked(root).hold(upriv_folder) {
        return false;
    }
    remove_if_only_file(upriv_folder, NewerFile::Keep)
}

/// [`remove_unused_upriv_folder`], within [`FOLDER_STATUS_CHECK_LIMIT`]. This
/// device's records of plain-text folders under it that are gone are dropped
/// first, while that is still provable.
pub(crate) fn release_unlocked_upriv_folder(root: &DataFolder, upriv_folder: &Path) -> bool {
    let root = root.clone();
    let target = upriv_folder.to_path_buf();
    within_limit(
        upriv_folder,
        "release",
        FOLDER_STATUS_CHECK_LIMIT,
        move || {
            super::plain::forget_gone_records_under(&root, &target);
            remove_unused_upriv_folder(&root, &target)
        },
    )
    .unwrap_or(false)
}

/// What a vault's unlocked folder is on this device, for its Info window.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlockedFolderInfo {
    /// The first choice of the vault's own list: a row, or the app's list.
    pub choice: crate::folder_list::ChoiceName,
    /// Where its files are now, or while they are nowhere, its folder in the
    /// first choice of its list.
    pub path: Option<String>,
    pub mounted: bool,
}

/// [`UnlockedFolderInfo`] of `vault_id`.
pub fn unlocked_folder_info(root: &DataFolder, vault_id: &str) -> Result<UnlockedFolderInfo> {
    let vault_dir = root.vault_dir(vault_id)?;
    let settings = load_vault_settings(&vault_dir)?;
    let (app, selected) = session_lists(root, &settings)?;
    let device = this_device();
    let in_use = with_open_session(&vault_dir, |session| {
        let mount = session.mount.as_ref().map(MountedVault::mount_point);
        let plain = session.plain.as_ref().map(|plain| plain.folder());
        Ok(mount.or(plain).map(Path::to_path_buf))
    })
    .ok()
    .flatten();
    let mounted = in_use.is_some();
    let path = in_use.or_else(|| {
        let chain = unlocked::chain(&app, &selected, device);
        let first = chain.first()?;
        Some(first.vault_folder(root.root(), vault_id))
    });
    Ok(UnlockedFolderInfo {
        choice: unlocked::vault_choice_name(&selected, device),
        path: path.as_deref().map(path_text),
        mounted,
    })
}

pub(crate) fn session_lists(
    root: &DataFolder,
    settings: &VaultSettings,
) -> Result<(unlocked::AppUnlockedFolders, unlocked::VaultUnlockedFolder)> {
    let mut app = load_app_settings_at(root.root())?.settings.unlocked_folders;
    let mut selected = settings.unlocked_folder.clone();
    crate::folder_list::session::prioritize(root.root(), None, &mut app.devices);
    crate::folder_list::session::prioritize(
        root.root(),
        Some(&settings.vault.id),
        &mut selected.devices,
    );
    Ok((app, selected))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::folder_list::moved::tests::pretend_drive;
    use crate::folder_list::unlocked::UnlockedRow;
    use crate::folder_list::Choice;
    use crate::folder_list::{PlacedRow, FOLDER_FILE_NAME};
    use crate::host_fs::HostFsQuery;
    use crate::test_support::{data_folder_with, exact_tempdir, made_upriv_unlocked};

    const LIMIT: Duration = FOLDER_STATUS_CHECK_LIMIT;

    fn row(path: &Path, id: Option<&str>) -> UnlockedPlace {
        let row = Row {
            number: 1,
            name: String::new(),
            path: path_text(path),
            id: id.map(str::to_string),
        };
        UnlockedPlace::AppRow(UnlockedRow::new(PlacedRow::unplaced(row), None))
    }

    #[test]
    fn a_folder_is_found_again_on_another_drive_letter() {
        let (_tmp, root) = data_folder_with(&[]);
        let drives = exact_tempdir();
        let (old, new) = (drives.path().join("old"), drives.path().join("new"));
        let upriv_folder = new.join("Vaults/upriv-unlocked");
        std::fs::create_dir_all(new.join("Vaults")).unwrap();
        let id = made_upriv_unlocked(&upriv_folder);
        pretend_drive(&new);

        let place = row(&old.join("Vaults"), Some(&id));
        let chain = [place.clone()];
        let (found, state) = reach_place(&root, &chain, &place, None, LIMIT);
        assert_eq!(state, FolderState::Ok);
        assert_eq!(found.upriv_folder(root.root()), upriv_folder);
        assert_eq!(
            reach_place(&root, &chain, &row(&old, None), None, LIMIT).1,
            FolderState::Missing,
            "a row with no ID"
        );

        // The empty folder a drive leaves behind is not the drive.
        std::fs::create_dir_all(old.join("Vaults")).unwrap();
        let (found, _) = reach_place(&root, &chain, &place, None, LIMIT);
        assert_eq!(found.upriv_folder(root.root()), upriv_folder);

        // What is at the path the person chose is used, whatever its ID.
        made_upriv_unlocked(&old.join("Vaults/upriv-unlocked"));
        assert_eq!(
            reach_place(&root, &chain, &place, None, LIMIT),
            (place.clone(), FolderState::Ok)
        );
        std::fs::remove_dir_all(&old).unwrap();
        std::fs::remove_dir_all(&new).unwrap();
        std::fs::create_dir_all(old.join("Vaults")).unwrap();
        assert_eq!(
            reach_place(&root, &chain, &place, None, LIMIT),
            (place, FolderState::Ok),
            "a folder that is nowhere is made again"
        );
    }

    #[test]
    fn a_folder_that_answers_gets_upriv_unlocked_with_its_id() {
        let (tmp, root) = data_folder_with(&[]);
        let drive = tmp.path().join("drive");
        std::fs::create_dir(&drive).unwrap();
        assert_eq!(
            make_place(&root, &row(&drive, None), "notes", LIMIT),
            FolderState::Ok
        );
        assert!(drive
            .join("upriv-unlocked")
            .join(FOLDER_FILE_NAME)
            .is_file());
    }

    #[test]
    fn an_unplugged_drive_is_missing_and_never_made() {
        let (tmp, root) = data_folder_with(&[]);
        let drive = tmp.path().join("unplugged");
        assert_eq!(
            make_place(&root, &row(&drive, None), "notes", LIMIT),
            FolderState::Missing
        );
        assert!(!drive.exists());
    }

    #[test]
    fn a_drive_without_the_letters_of_the_vaults_name_is_passed_over() {
        let (tmp, root) = data_folder_with(&[]);
        let drive = tmp.path().join("drive");
        std::fs::create_dir(&drive).unwrap();
        let place = row(&drive, None);
        let chain = [place.clone()];
        crate::volumes::tests::on_a_drive_that_loses_letters(&drive, || {
            for (vault, state) in [
                (Some("写真"), FolderState::NamesUnsupported),
                (Some("fotos"), FolderState::Ok),
                (None, FolderState::Ok),
            ] {
                assert_eq!(reach_place(&root, &chain, &place, vault, LIMIT).1, state);
            }
            assert_eq!(
                make_place(&root, &place, "写真", LIMIT),
                FolderState::NamesUnsupported
            );
        });
        assert!(crate::host_fs::read_dir(&drive).unwrap().next().is_none());
        assert_eq!(make_place(&root, &place, "写真", LIMIT), FolderState::Ok);
    }

    #[test]
    fn a_row_the_rules_refuse_is_refused_before_any_check() {
        let (tmp, root) = data_folder_with(&[]);
        let inside = tmp.path().join("x").join("upriv-backups").join("notes");
        assert_eq!(
            make_place(&root, &row(&inside, None), "notes", LIMIT),
            FolderState::Refused
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_row_that_is_a_link_gets_upriv_unlocked_where_it_leads() {
        let (_tmp, root) = data_folder_with(&[]);
        let drive = tempfile::tempdir().unwrap();
        let (folder, link) = (drive.path().join("Open"), drive.path().join("link"));
        std::fs::create_dir(&folder).unwrap();
        std::os::unix::fs::symlink(&folder, &link).unwrap();
        assert_eq!(
            make_place(&root, &row(&link, None), "notes", LIMIT),
            FolderState::Ok
        );
        assert!(folder
            .join("upriv-unlocked")
            .join(FOLDER_FILE_NAME)
            .is_file());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_where_no_unlocked_folder_goes_is_refused() {
        let (_tmp, root) = data_folder_with(&[]);
        let drive = tempfile::tempdir().unwrap();
        let link = drive.path().join("link");
        for folder in [
            root.vaults_dir(),
            drive.path().join("upriv-backups/notes"),
            drive.path().join("upriv-unlocked/notes"),
        ] {
            std::fs::create_dir_all(&folder).unwrap();
            std::os::unix::fs::symlink(&folder, &link).unwrap();
            assert_eq!(
                make_place(&root, &row(&link, None), "notes", LIMIT),
                FolderState::Refused,
                "{folder:?}"
            );
            assert!(!folder.join("upriv-unlocked").exists());
            std::fs::remove_file(&link).unwrap();
        }
    }

    /// Only the folder the person chose may be a link, never the one Upriv
    /// makes in it.
    #[cfg(unix)]
    #[test]
    fn a_link_in_the_place_of_upriv_unlocked_is_refused() {
        let (_tmp, root) = data_folder_with(&[]);
        let drive = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let upriv_folder = drive.path().join("upriv-unlocked");
        std::os::unix::fs::symlink(elsewhere.path(), &upriv_folder).unwrap();
        for chosen in [drive.path(), &upriv_folder] {
            assert_eq!(
                make_place(&root, &row(chosen, None), "notes", LIMIT),
                FolderState::Refused,
                "{chosen:?}"
            );
        }
        assert_eq!(std::fs::read_dir(elsewhere.path()).unwrap().count(), 0);
    }

    /// An encrypted vault `notes`, whose folder appears beside the data
    /// folder.
    fn vault_beside(root: &DataFolder) -> PathBuf {
        use crate::test_support::{quiet_settings, FAST_KDF};
        crate::create_vault(root, quiet_settings("notes", "Notes"), PW, FAST_KDF).unwrap();
        crate::settings::update_app_settings(root.root(), |settings| {
            settings.unlocked_folders.when_encrypted = true;
            settings.unlocked_folders.devices.use_always_here(
                this_device(),
                Choice::Fixed(unlocked::AppUnlockedChoice::BesideDataFolder),
            );
        })
        .unwrap();
        UnlockedPlace::Beside.vault_folder(root.root(), "notes")
    }

    const PW: &[u8] = b"pass-word-ok";

    /// A lock takes the vault's folder and the `upriv-unlocked` around it, and
    /// leaves no mount on record: the next unlock finds nothing in its way.
    #[test]
    fn a_lock_forgets_the_mount_it_let_go() {
        let (_tmp, root) = data_folder_with(&[]);
        let point = vault_beside(&root);
        let dir = root.vault_dir("notes").unwrap();
        for _ in 0..2 {
            crate::open_vault(&root, "notes", PW).unwrap();
            let state = make_place(&root, &UnlockedPlace::Beside, "notes", LIMIT);
            assert_eq!(state, FolderState::Ok);
            crate::host_fs::create_dir(&point).unwrap();
            mark_session_open(&root, "notes", Some(point.display().to_string())).unwrap();
            with_open_session(&dir, |session| {
                session.mount = Some(MountedVault::pretend(point.clone()));
                Ok(())
            })
            .unwrap();
            crate::close_vault(&root, "notes").unwrap();
            assert!(!point.parent().unwrap().host_exists());
            let state = crate::runtime_state::load_runtime_state(&root).unwrap();
            assert!(state.vaults.is_empty());
        }
    }

    /// The vault's folder appears at every unlock, with what the last one
    /// wrote through it.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "mounts a real FUSE filesystem; requires /dev/fuse and libupriv_fuse.so"]
    fn a_vault_appears_again_after_each_lock_on_linux_fuse() {
        use crate::test_support::test_job_id;
        let (_tmp, root) = data_folder_with(&[]);
        let point = vault_beside(&root);
        let attach = |decision| {
            attach_unlocked_folder_with_decision(&root, "notes", &test_job_id(), decision).unwrap()
        };
        for turn in 0..3 {
            crate::open_vault(&root, "notes", PW).unwrap();
            let path = point.display().to_string();
            let mut answer = attach(None);
            if matches!(answer, AttachAnswer::NeedsConfirmation { .. }) {
                answer = attach(Some(AttachDecision::ApproveAlways { path: path.clone() }));
            }
            let mounted = AttachAnswer::Mounted {
                path,
                switched: None,
            };
            assert_eq!(answer, mounted, "unlock {turn}");
            // A mount that is there keeps its record.
            let other = point.with_file_name("Other").display().to_string();
            assert!(mark_session_open(&root, "notes", Some(other)).is_err());

            let entries = std::fs::read_dir(&point).unwrap().flatten();
            let is_text = |entry: &std::fs::DirEntry| entry.path().extension().is_some();
            assert_eq!(entries.filter(is_text).count(), turn);
            std::fs::write(point.join(format!("{turn}.txt")), b"written there").unwrap();
            crate::close_vault(&root, "notes").unwrap();
            assert!(!point.host_exists());
        }
    }

    /// The mount table names the real place of a folder a link leads to. The
    /// lock takes that mount away also once the link leads elsewhere.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "mounts a real FUSE filesystem; requires /dev/fuse and libupriv_fuse.so"]
    fn a_folder_reached_by_a_link_is_mounted_and_released_on_linux_fuse() {
        use crate::folder_list::UNLOCKED_FOLDER_NAME;
        use crate::mount::{is_mounted, is_served};
        use crate::test_support::{quiet_settings, test_job_id, unlocked_rows, FAST_KDF};
        use std::os::unix::fs::symlink;
        let (_tmp, root) = data_folder_with(&[]);
        let base = crate::test_support::exact_tempdir();
        let (drive, other) = (base.path().join("drive"), base.path().join("other"));
        for folder in [&drive, &other] {
            std::fs::create_dir(folder).unwrap();
        }
        let link = base.path().join("link");
        symlink(&drive, &link).unwrap();
        let mut settings = quiet_settings("notes", "Notes");
        settings.unlocked_folder.when_encrypted = EncryptedSwitch::On;
        unlocked_rows(&mut settings, &[&link]);
        crate::create_vault(&root, settings, PW, FAST_KDF).unwrap();
        let in_unlocked = |folder: &Path| folder.join(UNLOCKED_FOLDER_NAME).join("notes");
        let (point, real) = (in_unlocked(&link), in_unlocked(&drive));
        for moved in [false, true] {
            crate::open_vault(&root, "notes", PW).unwrap();
            let path = point.display().to_string();
            let approve = Some(AttachDecision::ApproveAlways { path: path.clone() });
            let answer =
                attach_unlocked_folder_with_decision(&root, "notes", &test_job_id(), approve);
            let switched = None;
            assert_eq!(answer.unwrap(), AttachAnswer::Mounted { path, switched });
            for name in [&point, &real] {
                assert!(is_mounted(name) && is_served(name), "{name:?}");
            }
            if moved {
                std::fs::remove_file(&link).unwrap();
                symlink(&other, &link).unwrap();
            }
            crate::close_vault(&root, "notes").unwrap();
            assert!(!is_mounted(&real));
            assert_eq!(real.exists(), moved, "its empty folder stays with the link");
        }
        assert_eq!(std::fs::read_dir(&other).unwrap().count(), 0);
    }

    /// Two data folders with a vault of one name, both with their unlocked
    /// folder in the same place: while the first shows its files there, the
    /// second gets no folder and leaves the first one's as it is, and takes
    /// the place once the first locks.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "mounts a real FUSE filesystem; requires /dev/fuse and libupriv_fuse.so"]
    fn a_vault_of_the_same_name_elsewhere_keeps_its_mount_on_linux_fuse() {
        use crate::folder_list::UNLOCKED_FOLDER_NAME;
        use crate::store::VaultStorageMode;
        use crate::test_support::{quiet_settings, test_job_id, unlocked_rows, FAST_KDF};
        let drive = crate::test_support::exact_tempdir();
        let point = drive.path().join(UNLOCKED_FOLDER_NAME).join("notes");
        let with_vault = |plain: bool| {
            let (tmp, root) = data_folder_with(&[]);
            let mut settings = quiet_settings("notes", "Notes");
            settings.unlocked_folder.when_encrypted = EncryptedSwitch::On;
            if plain {
                settings.storage.mode = VaultStorageMode::PlainText;
            }
            unlocked_rows(&mut settings, &[drive.path()]);
            crate::create_vault(&root, settings, PW, FAST_KDF).unwrap();
            (tmp, root)
        };
        let attach = |root: &DataFolder| {
            let path = point.display().to_string();
            let approve = Some(AttachDecision::ApproveAlways { path });
            attach_unlocked_folder_with_decision(root, "notes", &test_job_id(), approve).unwrap()
        };
        let (_a, first) = with_vault(false);
        let (_b, second) = with_vault(false);
        let (_c, plain) = with_vault(true);
        crate::open_vault(&first, "notes", PW).unwrap();
        assert!(matches!(attach(&first), AttachAnswer::Mounted { .. }));
        std::fs::write(point.join("mine.txt"), b"the first one's").unwrap();

        crate::open_vault(&second, "notes", PW).unwrap();
        assert_eq!(attach(&second), AttachAnswer::Failed);
        assert!(matches!(
            crate::open_vault(&plain, "notes", PW).unwrap_err(),
            UprivError::PlainDestinationInvalid {
                reason: crate::error::PlainDestinationReason::AnotherVault,
                ..
            }
        ));
        // The record a crash of the second one left names the same folder.
        crate::close_vault(&second, "notes").unwrap();
        mark_session_open(&second, "notes", Some(point.display().to_string())).unwrap();
        let swept = crate::runtime_state::sweep_stale_mount_leaves(&second).unwrap();
        assert_eq!(swept, ["notes"]);
        assert_eq!(
            std::fs::read(point.join("mine.txt")).unwrap(),
            b"the first one's"
        );

        crate::close_vault(&first, "notes").unwrap();
        assert!(!point.host_exists());
        crate::open_vault(&second, "notes", PW).unwrap();
        assert!(matches!(attach(&second), AttachAnswer::Mounted { .. }));
        assert!(!point.join("mine.txt").exists());
        crate::close_vault(&second, "notes").unwrap();
    }

    /// Taking a row off its list changes the list alone: an empty
    /// `upriv-unlocked` stays, with its ID.
    #[test]
    fn a_row_taken_off_its_list_leaves_its_folder_as_it_is() {
        use crate::folder_list::{GroupChange, ListChanges};
        use crate::settings::VaultListChanges;
        let (_tmp, root) = data_folder_with(&[]);
        let drive = crate::test_support::exact_tempdir();
        let mut settings = crate::test_support::quiet_settings("notes", "Notes");
        crate::test_support::unlocked_rows(&mut settings, &[drive.path()]);
        crate::create_vault(
            &root,
            settings,
            b"pass-word-ok",
            crate::test_support::FAST_KDF,
        )
        .unwrap();
        make_place(&root, &row(drive.path(), None), "notes", LIMIT);
        let before = crate::test_support::dir_bytes(drive.path());
        assert_eq!(before.len(), 1, "its folder file");

        let no_rows = GroupChange {
            rows: Some(Vec::new()),
            ..Default::default()
        };
        let lists = VaultListChanges {
            unlocked_folder: ListChanges {
                groups: [(this_device().id.clone().unwrap(), no_rows)].into(),
            },
            ..Default::default()
        };
        crate::test_support::save_vault_lists(&root, "notes", &lists).unwrap();
        assert_eq!(crate::test_support::dir_bytes(drive.path()), before);
    }

    #[test]
    fn an_empty_upriv_folder_stays_while_a_row_leads_to_it() {
        let (tmp, root) = data_folder_with(&[]);
        let drive = tmp.path().join("drive");
        std::fs::create_dir(&drive).unwrap();
        let place = row(&drive, None);
        make_place(&root, &place, "notes", LIMIT);
        let upriv_folder = place.upriv_folder(root.root());
        let list = |path: &Path, id: Option<String>| {
            crate::settings::app_settings::update_app_settings(root.root(), |settings| {
                let devices = &mut settings.unlocked_folders.devices;
                devices.0.clear();
                devices.use_always_here(this_device(), Choice::Row(1));
                let group = devices.0.values_mut().next().unwrap();
                group.rows = vec![Row {
                    number: 1,
                    name: String::new(),
                    path: path.display().to_string(),
                    id,
                }];
            })
            .unwrap();
        };
        list(&drive, None);
        assert!(!release_unlocked_upriv_folder(&root, &upriv_folder));
        let id = folder_file::folder_id(&upriv_folder).unwrap();
        list(&tmp.path().join("old letter"), id);
        assert!(!release_unlocked_upriv_folder(&root, &upriv_folder));
        list(&tmp.path().join("other"), None);
        assert!(release_unlocked_upriv_folder(&root, &upriv_folder));
        assert!(!upriv_folder.exists());
        assert!(drive.exists());
    }
}
