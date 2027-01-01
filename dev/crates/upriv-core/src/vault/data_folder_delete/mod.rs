//! Delete a whole data folder (`.upriv`), as a job (`data_folder_delete`),
//! with the mode the person chose (`none`, `keys`, or `all`) and an optional
//! outside-backups toggle, plus a strictly read-only probe
//! (`data_folder_delete_probe`) for the confirmation window.
//!
//! 1. Target resolution runs under `lock_data_folder_list`: `UPRIV_DATA_FOLDER`
//!    refuses with [`UprivError::DataFolderExplicit`]; a newer list refuses
//!    with [`UprivError::FileTooNew`]; on Android, targeting Default while a
//!    row is mounted in use is refused.
//! 2. Exclusive holds cover the data folder job and every vault folder. For
//!    the data folder in use (and every target on Android), any vault activity
//!    or backup read anywhere in the process refuses with
//!    [`UprivError::DataFolderDeleteBusy`].
//! 3. Pre-mark inspection is strictly read-only in RAM: no recovery writes, no
//!    quarantines, no global file notices. Every vault's cross-process runtime
//!    lock is acquired before the mark so a vault open in another running
//!    Upriv refuses with [`UprivError::DataFolderDeleteRefused`] naming that
//!    vault, leaving no mark and erasing nothing.
//! 4. `.upriv/deleting.json` is written atomically and flushed first (recording
//!    the overwrite mode, the outside-backups choice, and each vault's content
//!    identity, which names its backups beside `.upriv`). For the folder in use,
//!    the logging session clears and `data_folder_ready` resets immediately so
//!    nothing reopens `.upriv/logs`.
//! 5. Reachable plain-text folders (from `state.json` and RAM-discovered
//!    orphans / followable records) are wiped; unreachable / elsewhere / newer
//!    / partially kept ones count in `plainKept`.
//! 6. One [`Eraser`] in `going_on()` mode erases every vault (sharing
//!    [`super::delete::erase_vault_files`]) with its backups in
//!    `upriv-backups/<id>/` (the zips of its identity there), every remaining
//!    entry in `vaults/`, and every remaining entry in `.upriv` (outside
//!    `deleting.json` and `.upriv` itself). In `all` mode, pass 1 reaches the
//!    keys of every vault before pass 2 starts. Any file or folder that fails
//!    stays in `left`, keeping `.upriv/deleting.json` and ending with
//!    [`UprivError::DataFolderDeleteIncomplete`]; a vault whose backups are
//!    left keeps its folder, empty, so a Continue erases them.
//! 7. Once `left` is empty, `deleting.json` and `.upriv` are removed (through
//!    a `.upriv` link its contents go and the link goes, leaving the target
//!    folder empty). Then, each only when it is Upriv's and empty: the
//!    folder's `README.md`, `upriv-unlocked` (holding only its folder file;
//!    the ones in this device's rows go too), each vault's folder of
//!    `upriv-backups/` with its `rotating/` and `saves/`, `upriv-backups/`
//!    (holding only its folder file), and the folder itself when it is named
//!    Upriv. The target row leaves
//!    `.upriv-data-folders.toml`, and an in-use folder leaves via
//!    `leave_lost_data_folder`.

pub(crate) mod mark;

use std::collections::BTreeSet;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::device::{this_device, DeviceSystem};
use crate::error::{DataFolderDeleteRefusal, Result, UprivError};
use crate::folder_list::backup_dirs::remove_empty_backup_folders;
use crate::folder_list::data_folder::{
    load_data_folder_list, lock_data_folder_list, save_data_folder_list, DataFolderChoice,
};
use crate::folder_list::folder_file::{remove_if_only_file, NewerFile};
use crate::folder_list::unlocked::{UnlockedPlace, UnlockedRow};
use crate::folder_list::{Choice, UNLOCKED_FOLDER_NAME};
use crate::folder_probe::{within_limit, FolderState, FOLDER_STATUS_CHECK_LIMIT};
use crate::host_fs::HostFsQuery;
use crate::lockfile::{acquire_vault_lock, VaultLock};
use crate::logging::{clear_logging_session, log_event, reset_data_folder_ready, LogLevel};
use crate::paths::listing::folders_in;
use crate::paths::opened::forget_opened_choice;
use crate::paths::{app_home_dir, DataFolder, DATA_FOLDER_README, STORE_DIR_NAME};
use crate::runtime_state::{load_runtime_state_readonly, release_recorded_mount};
use crate::session::{record_unlock_success, with_vault_dir_lock, DataFolderJob, Job, JobKind};
use crate::settings::app_settings::{read_app_settings_readonly, DeviceRegistry};
use crate::settings::tolerant::read_toml_readonly;
use crate::settings::vault_settings::load_vault_settings_readonly;
use crate::settings::{
    vault_groups_path, vault_settings_path, AppSettings, VaultGroupsFile, VaultSettings,
};

use super::backup::{
    data_folder_zips, has_written_outside_backups, outside_zips_for_data_folder_delete,
    refuse_newer_data_folder_backups, DataFolderZips, OutsideZips,
};
use super::data_folder::{data_folder_target, DataFolderTarget};
use super::data_folder_export::{data_folder_name, hold_data_folder_for, HoldDataFolderOptions};
use super::delete::{erase_vault_files, vault_reach};
use super::erase::{DeleteMode, Eraser, Reach};
use super::lost_sessions::leave_lost_data_folder;
use super::persistence;
use super::plain::{
    inspect_plain_for_data_folder_delete, wipe_plain_for_data_folder_delete, PlainKeptWarning,
    PlainVaultInfo,
};
use super::positions::PositionsList;
use mark::{mark_path, read_mark, write_mark, DataFolderDeleteMark, DELETING_MARK_FILE};

/// `data_folder_delete_probe`: strictly read-only summary for the Delete data
/// folder confirmation window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataFolderDeleteProbe {
    /// Opaque digest of the selected location, directory identity and confirmed contents.
    pub confirmation: String,
    /// Saved row path, so the window can reject a stale list selection.
    pub row_path: Option<String>,
    /// Portable folder name (`Upriv` on a phone), used in the confirmation
    /// phrase `<name>_<vaults>`.
    pub name: String,
    /// Real vault directories under `vaults/`, hidden and recovery included.
    pub vaults: u32,
    /// True when this target is the active data folder in use.
    pub in_use: bool,
    /// Recorded overwrite mode when `.upriv/deleting.json` is already present.
    pub recorded: Option<DeleteMode>,
    /// Recorded outside-backups choice when `.upriv/deleting.json` is present.
    pub recorded_outside_backups: bool,
    /// True when any vault's `persistence.json` records written backup zips
    /// outside the data folder.
    pub has_outside_backups: bool,
    /// True when any vault or data-folder metadata file was written by a newer
    /// Upriv.
    pub too_new: bool,
    /// Plain-text folders the delete cannot wipe.
    pub plain_kept: Vec<PlainKeptWarning>,
    /// This data folder's `[devices]` registry from `app_settings.toml`, so the
    /// window labels devices of `plain_kept` accurately even for another data
    /// folder or at the Gate.
    pub devices: DeviceRegistry,
}

/// Outcome returned by [`delete_data_folder`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataFolderDeleteOutcome {
    pub in_use: bool,
    pub outside_kept: bool,
    pub plain_kept: u32,
}

/// The data folder a delete or its probe acts on ([`data_folder_target`]).
fn delete_target(row: Option<u32>) -> Result<DataFolderTarget> {
    data_folder_target(row, || UprivError::DataFolderDeleteBusy)
}

/// Real directories under `vaults/` (symlinks and stray files excluded), by
/// folder name, sorted for deterministic inspection and lock order.
fn real_vault_dirs(vaults_dir: &Path) -> Result<Vec<(String, PathBuf)>> {
    Ok(folders_in(vaults_dir)?
        .into_iter()
        .map(|path| {
            let name = path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            (name, path)
        })
        .collect())
}

/// True when any of the vault's own files (other than `vault_settings.toml`, checked
/// separately) was written by a newer Upriv. Strictly read-only.
fn vault_store_or_backups_too_new(vault_dir: &Path) -> bool {
    if matches!(
        persistence::load_vault_persistence_readonly(vault_dir),
        Err(UprivError::FileTooNew { .. })
    ) {
        return true;
    }
    if matches!(
        crate::store::inspect_header_versions(&vault_dir.join(STORE_DIR_NAME)),
        Err(UprivError::FileTooNew { .. })
    ) {
        return true;
    }
    matches!(
        refuse_newer_data_folder_backups(vault_dir),
        Err(UprivError::FileTooNew { .. })
    )
}

/// Strictly read-only probe for the Delete data folder modal, bounded by
/// [`FOLDER_STATUS_CHECK_LIMIT`].
pub fn data_folder_delete_probe(row: Option<u32>) -> Result<DataFolderDeleteProbe> {
    probe_with_limit(row, FOLDER_STATUS_CHECK_LIMIT, delete_target)
}

fn probe_with_limit(
    row: Option<u32>,
    limit: std::time::Duration,
    resolve: impl FnOnce(Option<u32>) -> Result<DataFolderTarget> + Send + 'static,
) -> Result<DataFolderDeleteProbe> {
    // Even resolving the path can block on a disconnected volume. Key the
    // shared worker by choice without doing any filesystem I/O on the caller.
    let key = PathBuf::from(format!("data-folder-choice-{row:?}"));
    let answer = within_limit(&key, "data_folder_delete_probe", limit, move || {
        resolve(row).and_then(probe_resolved).map_err(|error| {
            // Joiners share successful previews. An IO error can only be moved once.
            std::sync::Arc::new(std::sync::Mutex::new(Some(error)))
        })
    });
    match answer {
        Some(Ok(probe)) => Ok(probe),
        Some(Err(error)) => Err(crate::session::lock_table(&error).take().unwrap_or(
            UprivError::DataFolderUnavailable(FolderState::NotResponding),
        )),
        None => Err(UprivError::DataFolderUnavailable(
            FolderState::NotResponding,
        )),
    }
}

fn confirmation(
    target: &DataFolderTarget,
    mark: Option<&DataFolderDeleteMark>,
    dirs: &[(String, PathBuf)],
) -> Result<String> {
    use sha2::{Digest, Sha256};
    let upriv = target.folder.join(".upriv");
    let mut hash = Sha256::new();
    let mut add = |bytes: &[u8]| {
        hash.update((bytes.len() as u64).to_le_bytes());
        hash.update(bytes);
    };
    if let Some(number) = target.row_number {
        add(&number.to_le_bytes());
    } else {
        add(&[]);
    }
    add(target.row_path.as_deref().unwrap_or_default().as_bytes());
    add(target.folder.as_os_str().as_encoded_bytes());
    add(&crate::host_fs::directory_identity(&upriv)?);
    add(&[target.in_use as u8, target.marked as u8]);
    if let Some(mark) = mark {
        add(mark.overwrite.as_str().as_bytes());
        add(&[mark.outside_backups as u8]);
    }
    for (_, dir) in dirs {
        add(dir.as_os_str().as_encoded_bytes());
    }
    Ok(crate::store::sha256_hex(hash))
}

fn probe_resolved(target: DataFolderTarget) -> Result<DataFolderDeleteProbe> {
    let root = DataFolder::new(&target.folder);
    let upriv = target.folder.join(".upriv");
    let recorded_mark = if target.marked {
        read_mark(&upriv)?
    } else {
        None
    };

    let mut too_new = false;
    let app_settings = match read_app_settings_readonly(root.root()) {
        Ok(app_settings) => app_settings,
        Err(UprivError::FileTooNew { .. }) => {
            too_new = true;
            None
        }
        Err(_) => None,
    };
    let state = match load_runtime_state_readonly(&root) {
        Ok(state) => state,
        Err(UprivError::FileTooNew { .. }) => {
            too_new = true;
            None
        }
        Err(_) => None,
    };
    if matches!(
        read_toml_readonly::<VaultGroupsFile>(&vault_groups_path(&root)),
        Err(UprivError::FileTooNew { .. })
    ) {
        too_new = true;
    }

    let dirs = real_vault_dirs(&root.vaults_dir())?;
    let confirmation = confirmation(&target, recorded_mark.as_ref(), &dirs)?;
    let mut has_outside_backups = false;
    let mut plain_vaults = Vec::with_capacity(dirs.len());

    for (folder_name, vault_dir) in &dirs {
        let settings = match load_vault_settings_readonly(vault_dir) {
            Ok(settings) => settings,
            Err(UprivError::FileTooNew { .. }) => {
                too_new = true;
                None
            }
            Err(_) => None,
        };
        // The store of a newer Upriv names no identity this one reads.
        let newer_store = vault_store_or_backups_too_new(vault_dir);
        too_new |= newer_store;
        if has_written_outside_backups(vault_dir) {
            has_outside_backups = true;
        }
        let display_name = settings
            .as_ref()
            .map(|c| c.vault.display_name.clone())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| folder_name.clone());
        let mark = recorded_mark.as_ref();
        let identity = if newer_store {
            None
        } else {
            vault_identity_of(folder_name, vault_dir, settings.as_ref(), mark)
        };
        plain_vaults.push(PlainVaultInfo {
            id: folder_name.clone(),
            display_name,
            settings,
            identity,
        });
    }

    let plain_plan = inspect_plain_for_data_folder_delete(
        &root,
        &plain_vaults,
        state.as_ref(),
        app_settings.as_ref(),
    );

    Ok(DataFolderDeleteProbe {
        confirmation,
        row_path: target.row_path,
        name: data_folder_name(&root),
        vaults: dirs.len() as u32,
        in_use: target.in_use,
        recorded: recorded_mark.as_ref().map(|mark| mark.overwrite),
        recorded_outside_backups: recorded_mark.is_some_and(|mark| mark.outside_backups),
        has_outside_backups,
        too_new,
        plain_kept: plain_plan.kept,
        devices: app_settings.map(|s| s.devices).unwrap_or_default(),
    })
}

/// Read-only list of this device's SAF backup tree URIs recorded in the target
/// data folder's `app_settings.toml` and vault `vault_settings.toml` files. Used on Android
/// to mount outside backup trees before deleting a non-active data folder with
/// `outside_backups = true`.
pub fn data_folder_backup_trees(row: Option<u32>) -> Result<Vec<String>> {
    let target = delete_target(row)?;
    let root = DataFolder::new(&target.folder);
    let device = this_device();
    let mut trees = BTreeSet::new();
    let mut take = |rows: &[crate::folder_list::Row]| {
        for item in rows {
            let trimmed = item.path.trim();
            if crate::paths::is_content_uri(trimmed) {
                trees.insert(trimmed.to_string());
            }
        }
    };
    if let Ok(Some(app_settings)) = read_app_settings_readonly(root.root()) {
        take(app_settings.backup_folders.devices.rows_here(device));
    }
    for (_, vault_dir) in real_vault_dirs(&root.vaults_dir()).unwrap_or_default() {
        if let Ok(Some(settings)) = load_vault_settings_readonly(&vault_dir) {
            take(settings.backup.devices.rows_here(device));
        }
    }
    Ok(trees.into_iter().collect())
}

struct VaultDeletePlan {
    id: String,
    dir: PathBuf,
    display_name: String,
    is_newer: bool,
    backups: DataFolderZips,
    outside: OutsideZips,
    skipped_too_new_outside: bool,
    positions: Option<PositionsList>,
}

impl VaultDeletePlan {
    fn reach<'a>(&'a self) -> impl Fn(&Path) -> Reach<'a> {
        let inner = vault_reach(&self.dir, self.positions.as_ref());
        let store = self.dir.join(STORE_DIR_NAME);
        let backups = crate::paths::default_backup_folder(&self.dir);
        move |path| {
            if self.is_newer || !(path.starts_with(&store) || path.starts_with(&backups)) {
                Reach::Whole
            } else {
                inner(path)
            }
        }
    }
}

/// Delete the data folder (`row: None` = Default) as the job `job_id`, with
/// `mode` and optional `outside_backups` removal. On Continue (`.upriv/deleting.json`
/// already present), the recorded mode and outside-backups choice win over the
/// request's arguments. `now` starts in Delete now mode.
pub fn delete_data_folder(
    row: Option<u32>,
    expected: &str,
    mode: DeleteMode,
    outside_backups: bool,
    now: bool,
    job_id: &str,
) -> Result<DataFolderDeleteOutcome> {
    Job::run(job_id, JobKind::DataFolderDelete, None, |job| {
        if now {
            job.hurry();
        }
        delete_as(row, expected, mode, outside_backups, job)
    })
}

fn delete_as(
    row: Option<u32>,
    expected: &str,
    mode: DeleteMode,
    outside_backups: bool,
    job: &Job,
) -> Result<DataFolderDeleteOutcome> {
    let target = delete_target(row)?;
    let root = DataFolder::new(&target.folder);
    let upriv = target.folder.join(".upriv");

    // Exclusive holds on the data folder job and every vault folder.
    let require_process_idle = target.in_use || DeviceSystem::current() == DeviceSystem::Android;
    let _held = hold_data_folder_for(
        &root,
        HoldDataFolderOptions {
            kind: DataFolderJob::Delete,
            busy_error: || UprivError::DataFolderDeleteBusy,
            hold_locks: false,
            require_process_idle,
        },
    )?;

    // Strictly read-only pre-mark inspection.
    let existing_mark = if target.marked {
        read_mark(&upriv)?
    } else {
        None
    };
    let mut effective_mark = existing_mark.clone().unwrap_or(DataFolderDeleteMark {
        overwrite: mode,
        outside_backups,
        identities: Default::default(),
    });
    let effective_mode = effective_mark.overwrite;

    let app_settings = read_app_settings_readonly(root.root()).ok().flatten();
    let state = load_runtime_state_readonly(&root).ok().flatten();
    let dirs = real_vault_dirs(&root.vaults_dir())?;

    if confirmation(&target, existing_mark.as_ref(), &dirs)? != expected {
        return Err(UprivError::DataFolderDeleteChanged);
    }
    let mut plain_vaults = Vec::with_capacity(dirs.len());
    let mut vault_plans = Vec::with_capacity(dirs.len());

    for (folder_name, vault_dir) in dirs {
        let mut is_newer = false;
        let settings = match load_vault_settings_readonly(&vault_dir) {
            Ok(settings) => settings,
            Err(UprivError::FileTooNew { .. }) => {
                is_newer = true;
                None
            }
            Err(_) => None,
        };
        if vault_store_or_backups_too_new(&vault_dir) {
            is_newer = true;
        }
        let display_name = settings
            .as_ref()
            .map(|c| c.vault.display_name.clone())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| folder_name.clone());
        let vault_deleting = settings.as_ref().and_then(|c| c.deleting);
        let vault_deleting_outside =
            vault_deleting.is_some_and(|deleting| deleting.outside_backups);
        let identity = vault_identity_of(
            &folder_name,
            &vault_dir,
            settings.as_ref(),
            Some(&effective_mark),
        );
        if let Some(identity) = identity {
            effective_mark
                .identities
                .insert(folder_name.clone(), identity);
        }
        let continued = target.marked || vault_deleting.is_some();
        let backups = data_folder_zips(&vault_dir, identity, continued)?;
        let with_written = effective_mark.outside_backups || vault_deleting_outside;
        let (outside, skipped_too_new_outside) =
            outside_zips_for_data_folder_delete(&vault_dir, with_written);

        plain_vaults.push(PlainVaultInfo {
            id: folder_name.clone(),
            display_name: display_name.clone(),
            settings,
            identity,
        });
        vault_plans.push(VaultDeletePlan {
            id: folder_name,
            dir: vault_dir,
            display_name,
            is_newer,
            backups,
            outside,
            skipped_too_new_outside,
            positions: None,
        });
    }

    let unlocked_upriv_folders =
        row_unlocked_upriv_folders(&root, app_settings.as_ref(), &plain_vaults);
    let plain_plan = inspect_plain_for_data_folder_delete(
        &root,
        &plain_vaults,
        state.as_ref(),
        app_settings.as_ref(),
    );

    // Acquire every vault's cross-process runtime lock before the mark.
    let mut locks: Vec<VaultLock> = Vec::new();
    for vault in &vault_plans {
        let Ok(lock_path) = root.runtime_lock_path(&vault.id) else {
            // A stray non-slug folder inside `vaults/` cannot hold a runtime lock.
            continue;
        };
        let guard = with_vault_dir_lock(&vault.dir, || {
            acquire_vault_lock(lock_path).map_err(|error| match error {
                UprivError::VaultOpenElsewhere(_) => UprivError::DataFolderDeleteRefused {
                    vault: vault.display_name.clone(),
                    reason: DataFolderDeleteRefusal::VaultOpenElsewhere,
                },
                other => other,
            })
        })?;
        locks.push(guard);
    }

    // Re-read the choice after the locks and slow backup checks. A changed
    // selection, mark or vault list requires a fresh confirmation.
    let current = delete_target(row)?;
    if confirmation(
        &current,
        read_mark(&current.folder.join(".upriv"))?.as_ref(),
        &real_vault_dirs(&current.folder.join(".upriv/vaults"))?,
    )? != expected
    {
        return Err(UprivError::DataFolderDeleteChanged);
    }
    job.ensure_running()?;
    // Write the mark (point of no return).
    if existing_mark.is_none() {
        write_mark(&upriv, &effective_mark)?;
    }

    // Once the mark is on disk, an in-use data folder is unavailable:
    // drop the logger and ready flag immediately so nothing recreates `.upriv/logs`,
    // and ensure `IN_USE` leaves on every exit path (done, incomplete, or stop).
    struct LeaveInUseOnExit(bool);
    impl Drop for LeaveInUseOnExit {
        fn drop(&mut self) {
            if self.0 {
                leave_lost_data_folder();
            }
        }
    }
    if target.in_use {
        clear_logging_session();
        reset_data_folder_ready();
    }
    let _leave_in_use = LeaveInUseOnExit(target.in_use);

    // Only locked vaults can have a stale mount. A refusal must leave every
    // live mount and the runtime records untouched.
    for vault in &vault_plans {
        if root.runtime_lock_path(&vault.id).is_ok() {
            release_recorded_mount(&root, &vault.id);
        }
    }
    // Wipe reachable plain-text folders before releasing runtime locks.
    let plain_kept = wipe_plain_for_data_folder_delete(&root, &plain_plan, job)?;
    for vault in &vault_plans {
        record_unlock_success(&vault.dir);
        persistence::forget_skipped_hash(&vault.dir);
    }

    // Release runtime locks before erasing `.upriv` (Windows cannot remove
    // held lock files; `.upriv/deleting.json` prevents any other Upriv
    // from opening the data folder).
    drop(locks);

    // Measure and erase the entire `.upriv` with one `going_on` eraser.
    if effective_mode.overwrites() {
        for vault in &mut vault_plans {
            if !vault.is_newer {
                vault.positions = super::positions::read_in(&vault.dir.join(STORE_DIR_NAME));
            }
        }
    }

    let vaults_dir = root.vaults_dir();
    let mark_file = mark_path(&upriv);
    let mut eraser = Eraser::new(job).going_on();

    if effective_mode.overwrites() {
        for vault in &mut vault_plans {
            vault.backups.set_aside(&mut eraser)?;
            vault.outside.set_aside();
        }
    }
    for vault in &vault_plans {
        eraser.measure_tree(&vault.dir, vault.reach(), effective_mode);
        vault
            .backups
            .measure(&mut eraser, &vault.reach(), effective_mode);
        vault.outside.measure(&mut eraser, effective_mode);
    }

    // Measure non-vault entries inside `vaults/` and all other entries inside
    // `.upriv` (excluding `vaults/` and `deleting.json`), listing through a
    // `.upriv` symlink when needed.
    let vault_dir_set: Vec<PathBuf> = vault_plans.iter().map(|v| v.dir.clone()).collect();
    let vaults_is_dir =
        || crate::host_fs::symlink_metadata(&vaults_dir).is_ok_and(|meta| meta.host_is_dir());
    if vaults_is_dir() {
        if let Ok(entries) = crate::host_fs::read_dir(&vaults_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if !vault_dir_set.contains(&path) {
                    eraser.measure_tree(&path, |_| Reach::Whole, effective_mode);
                }
            }
        }
    } else {
        eraser.measure_tree(&vaults_dir, |_| Reach::Whole, effective_mode);
    }
    if let Ok(entries) = crate::host_fs::read_dir(&upriv) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            if path == vaults_dir || name == DELETING_MARK_FILE {
                continue;
            }
            eraser.measure_tree(&path, |_| Reach::Whole, effective_mode);
        }
    }

    eraser.begin();

    let mut kept_outside_dirs: Vec<PathBuf> = Vec::new();
    let mut outside_kept = vault_plans.iter().any(|v| v.skipped_too_new_outside);
    let upriv_is_symlink =
        crate::host_fs::symlink_metadata(&upriv).is_ok_and(|meta| meta.file_type().is_symlink());

    eraser.passes(effective_mode == DeleteMode::All, |eraser| {
        // 1. Each vault folder in order.
        for vault in &vault_plans {
            let settings = vault_settings_path(&vault.dir);
            erase_vault_files(
                eraser,
                &vault.dir,
                &vault.reach(),
                effective_mode,
                &vault.backups,
                &vault.outside,
                &mut kept_outside_dirs,
            )?;
            eraser.file(&settings, Reach::Whole, effective_mode)?;
            // A vault whose backups are left keeps its folder, so a Continue
            // makes its plan again and erases them.
            if !vault.backups.left_in(eraser) {
                eraser.folder(&vault.dir)?;
            }
        }

        // 2. Remaining entries of `vaults/` (links, stray files), then `vaults/`.
        if vaults_is_dir() {
            for path in eraser.entries_besides(&vaults_dir, &vault_dir_set)? {
                eraser.tree(&path, |_| Reach::Whole, effective_mode)?;
            }
            eraser.folder(&vaults_dir)?;
        } else {
            eraser.tree(&vaults_dir, |_| Reach::Whole, effective_mode)?;
        }

        // 3. Every remaining entry of `.upriv` except `vaults/` and the mark.
        let handled = [vaults_dir.clone(), mark_file.clone()];
        for path in eraser.entries_besides(&upriv, &handled)? {
            eraser.tree(&path, |_| Reach::Whole, effective_mode)?;
        }
        Ok(())
    })?;

    if !kept_outside_dirs.is_empty() {
        outside_kept = true;
    }

    // If anything could not be erased, keep `.upriv/deleting.json` and `.upriv`
    // so the row stays as Delete not finished with Continue.
    if eraser.left_count() > 0 {
        return Err(UprivError::DataFolderDeleteIncomplete {
            left: eraser.left_count(),
        });
    }

    finish_delete(&mut eraser, &upriv, &effective_mark, || {
        if upriv_is_symlink {
            crate::host_fs::remove_file(&upriv)
        } else {
            crate::host_fs::remove_dir(&upriv)
        }
    })?;

    remove_upriv_folder_leftovers(&target.folder);

    for upriv_folder in unlocked_upriv_folders {
        let at = upriv_folder.clone();
        within_limit(
            &upriv_folder,
            "release",
            FOLDER_STATUS_CHECK_LIMIT,
            move || remove_if_only_file(&at, NewerFile::Keep),
        );
    }

    forget_in_list(&target);
    if target.in_use {
        forget_opened_choice();
    }

    // Leave the in-use folder before logging.
    drop(_leave_in_use);

    // Log summary (no path, folder name, or vault name).
    log_event(
        LogLevel::Info,
        "data_folder_deleted",
        &[
            ("mode", effective_mode.as_str()),
            ("now", if job.hurried() { "true" } else { "false" }),
            ("vaults", &vault_plans.len().to_string()),
            ("in_use", if target.in_use { "true" } else { "false" }),
            (
                "outside_backups",
                if effective_mark.outside_backups {
                    "true"
                } else {
                    "false"
                },
            ),
        ],
    );

    Ok(DataFolderDeleteOutcome {
        in_use: target.in_use,
        outside_kept,
        plain_kept,
    })
}

/// Step 7's folders of Upriv's beside the gone `.upriv`, in `folder`, each
/// only when it is Upriv's and empty, best effort: the README,
/// `upriv-unlocked/`, each vault's folder of `upriv-backups/` (walked, so a
/// folder an earlier pass emptied goes too) and that folder, then `folder`
/// itself when it is named Upriv. A phone's folder is the storage-access
/// folder the data folder is bound to, and stays. A removal that fails
/// leaves its entry and is logged with no path.
fn remove_upriv_folder_leftovers(folder: &Path) {
    leave_if_failed("readme", DATA_FOLDER_README.remove_from(folder));
    remove_if_only_file(&folder.join(UNLOCKED_FOLDER_NAME), NewerFile::Remove);
    let upriv_folder = folder.join(crate::folder_list::BACKUPS_FOLDER_NAME);
    if matches!(
        crate::host_fs::entry_kind(&upriv_folder),
        Ok(crate::host_fs::EntryKind::Symlink)
    ) {
        return;
    }
    remove_empty_backup_folders(&upriv_folder);
    remove_if_only_file(&upriv_folder, NewerFile::Remove);
    let upriv_named = crate::paths::folder_name(folder).is_some_and(crate::paths::is_upriv_name);
    if upriv_named && !crate::host_fs::is_bridge_path(folder) {
        leave_if_failed("folder", crate::host_fs::remove_dir(folder));
    }
}

/// Log a removal of step 7 that failed for another reason than the entry
/// being gone or holding something.
fn leave_if_failed(entry: &str, removed: std::io::Result<()>) {
    if let Err(error) = removed {
        if !matches!(
            error.kind(),
            ErrorKind::NotFound | ErrorKind::DirectoryNotEmpty
        ) {
            let class = crate::failure::classify_write_failure(&error.into());
            log_event(
                LogLevel::Warn,
                "data_folder_delete_leftover",
                &[("entry", entry), ("reason", class.reason)],
            );
        }
    }
}

/// Refuse unexpected entries before unlinking the mark. If removing the
/// empty directory or link fails, restore Continue with the recorded choices.
fn finish_delete(
    eraser: &mut Eraser<'_>,
    upriv: &Path,
    mark: &DataFolderDeleteMark,
    remove: impl FnOnce() -> std::io::Result<()>,
) -> Result<()> {
    let path = mark_path(upriv);
    let remaining = eraser.entries_besides(upriv, std::slice::from_ref(&path))?;
    let left = remaining.len() + eraser.left_count();
    if left != 0 {
        return Err(UprivError::DataFolderDeleteIncomplete { left });
    }
    eraser.file(&path, Reach::Name, mark.overwrite)?;
    if eraser.left_count() != 0 {
        return Err(UprivError::DataFolderDeleteIncomplete {
            left: eraser.left_count(),
        });
    }
    if let Err(error) = remove() {
        if error.kind() != ErrorKind::NotFound {
            write_mark(upriv, mark)?;
            return Err(UprivError::DataFolderDeleteIncomplete { left: 1 });
        }
    }
    eraser.settle()?;
    if let Some(parent) = upriv.parent() {
        crate::paths::sync_dir(parent)?;
    }
    Ok(())
}

/// Take the deleted choice out of the data folder list: its row, when it still
/// holds the path the delete began with, and the note that this device used it
/// last.
fn forget_in_list(target: &DataFolderTarget) {
    let Ok(home) = app_home_dir() else {
        return;
    };
    let device = this_device();
    let Some(device_id) = device.id.as_ref() else {
        return;
    };
    let _lock = lock_data_folder_list();
    let Ok(mut list) = load_data_folder_list(&home) else {
        return;
    };
    let before = list.clone();
    let deleted = match (target.row_number, target.row_path.as_deref()) {
        (Some(number), Some(path)) => {
            let Some(group) = list.devices.0.get_mut(device_id) else {
                return;
            };
            let choice = Choice::Row(number);
            if group.row(number).is_none_or(|row| row.path != path) {
                return;
            }
            group.rows.retain(|row| row.number != number);
            group.order.retain(|other| *other != choice);
            if !group.holds_something() {
                list.devices.0.remove(device_id);
            }
            choice
        }
        _ => Choice::Fixed(DataFolderChoice::Default),
    };
    list.last_used
        .retain(|id, last| id != device_id || last.choice != deleted);
    if list != before {
        let _ = save_data_folder_list(&home, &list);
    }
}

/// The identity `mark` recorded for a vault, else the one the vault's own
/// delete recorded, else what its store says now.
fn vault_identity_of(
    id: &str,
    vault_dir: &Path,
    settings: Option<&VaultSettings>,
    mark: Option<&DataFolderDeleteMark>,
) -> Option<uuid::Uuid> {
    mark.and_then(|mark| mark.identities.get(id).copied())
        .or_else(|| settings?.deleting?.identity)
        .or_else(|| crate::store::vault_identity(&vault_dir.join(STORE_DIR_NAME)))
}

/// The `upriv-unlocked` folders of this device's rows, the app's and each
/// vault's.
fn row_unlocked_upriv_folders(
    root: &DataFolder,
    app_settings: Option<&AppSettings>,
    vaults: &[PlainVaultInfo],
) -> Vec<PathBuf> {
    let device = this_device();
    let app =
        app_settings.map(|app_settings| app_settings.unlocked_folders.devices.rows_here(device));
    let own = vaults
        .iter()
        .filter_map(|vault| vault.settings.as_ref())
        .map(|settings| settings.unlocked_folder.devices.rows_here(device));
    app.into_iter()
        .chain(own)
        .flatten()
        .map(|row| UnlockedPlace::AppRow(UnlockedRow::new(row.clone(), None)))
        .map(|place| place.upriv_folder(root.root()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::folder_list::data_folder::{
        list_path, save_data_folder_list, DataFolderChoice, DataFolderList, DataFolderPlace,
    };
    use crate::folder_list::DeviceGroup;
    use crate::paths::{
        content_of, initialize_data_folder, open_or_initialize_data_folder, resolve_data_folder,
        DataFolderContent, EnvGuard, ResolveDataFolder, ResolveDataFolderOptions, APP_SETTINGS_REL,
        ENV_LOCK,
    };
    use crate::test_support::{exact_tempdir, test_job_id, FAST_KDF};
    use crate::vault::lost_sessions::{data_folder_entered, forget_data_folder_in_use};
    use crate::vault::{
        apply_data_folder, create_vault, data_folder_status, search_data_folder, DataFolderApply,
    };

    fn delete_confirmed(
        row: Option<u32>,
        mode: DeleteMode,
        outside: bool,
        now: bool,
        job: &str,
    ) -> Result<DataFolderDeleteOutcome> {
        let probe = data_folder_delete_probe(row)?;
        delete_data_folder(row, &probe.confirmation, mode, outside, now, job)
    }

    struct TestHome {
        dir: tempfile::TempDir,
        _env: EnvGuard,
        _job_slot: std::sync::MutexGuard<'static, ()>,
        _lock: std::sync::MutexGuard<'static, ()>,
    }

    impl TestHome {
        fn new() -> Self {
            let lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let env = EnvGuard::capture(&[
                "UPRIV_DEFAULT_DATA_FOLDER_ANCHOR",
                "APPIMAGE",
                "UPRIV_DATA_FOLDER",
            ]);
            let dir = tempfile::tempdir().unwrap();
            std::env::set_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", dir.path());
            std::env::remove_var("APPIMAGE");
            std::env::remove_var("UPRIV_DATA_FOLDER");
            crate::logging::reset_data_folder_ready();
            forget_data_folder_in_use();
            Self {
                dir,
                _env: env,
                _job_slot: crate::test_support::data_folder_job_lock(),
                _lock: lock,
            }
        }

        fn path(&self) -> &Path {
            self.dir.path()
        }
    }

    impl Drop for TestHome {
        fn drop(&mut self) {
            crate::logging::reset_data_folder_ready();
            forget_data_folder_in_use();
        }
    }

    fn save_group(home: &Path, group: DeviceGroup<DataFolderChoice>) {
        let mut list = DataFolderList::default();
        list.devices.set_here(group);
        save_data_folder_list(home, &list).unwrap();
    }

    /// `folder` as this device's row 1, first in the list.
    fn save_row(home: &Path, folder: &Path) {
        save_group(home, DeviceGroup::with_rows(&[folder]));
    }

    fn save_row_below_default(home: &Path, folder: &Path) {
        let first = Choice::Fixed(DataFolderChoice::Default);
        save_group(home, DeviceGroup::with_rows(&[folder]).with_first(first));
    }

    fn make_vault(root: &DataFolder, id: &str, name: &str, hidden: bool) {
        let settings = toml::from_str(&format!(
            "[vault]\nid = \"{id}\"\ndisplay_name = \"{name}\"\norder = 1\nhidden = {hidden}\n\
             [storage]\nmode = \"encrypted\"\n"
        ))
        .unwrap();
        create_vault(root, settings, b"pass-word-ok", FAST_KDF).unwrap();
    }

    #[test]
    fn a_stalled_resolution_is_covered_by_the_probe_deadline() {
        use std::time::Duration;
        let (release, wait) = std::sync::mpsc::channel::<()>();
        let result = probe_with_limit(Some(u32::MAX), Duration::from_millis(30), move |_| {
            let _ = wait.recv_timeout(Duration::from_secs(2));
            Err(UprivError::DeviceUnknown)
        });
        drop(release);
        assert!(matches!(
            result,
            Err(UprivError::DataFolderUnavailable(
                FolderState::NotResponding
            ))
        ));
    }

    #[test]
    fn a_replaced_folder_at_the_same_path_needs_fresh_confirmation() {
        let home = TestHome::new();
        let root = initialize_data_folder(home.path()).unwrap();
        let preview = data_folder_delete_probe(None).unwrap();
        let upriv = root.upriv_dir();
        std::fs::rename(&upriv, home.path().join("original")).unwrap();
        initialize_data_folder(home.path()).unwrap();
        let result = delete_data_folder(
            None,
            &preview.confirmation,
            DeleteMode::None,
            false,
            false,
            &test_job_id(),
        );
        assert!(matches!(result, Err(UprivError::DataFolderDeleteChanged)));
        assert!(!mark_path(&upriv).exists());
        assert!(home.path().join(APP_SETTINGS_REL).exists());
    }

    #[test]
    fn a_different_path_for_the_same_row_needs_fresh_confirmation() {
        let home = TestHome::new();
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let select = |path: &Path| {
            initialize_data_folder(path).unwrap();
            save_row_below_default(home.path(), path);
        };
        select(first.path());
        let preview = data_folder_delete_probe(Some(1)).unwrap();
        assert_eq!(preview.row_path.as_deref(), first.path().to_str());
        select(second.path());
        let result = delete_data_folder(
            Some(1),
            &preview.confirmation,
            DeleteMode::None,
            false,
            false,
            &test_job_id(),
        );
        assert!(matches!(result, Err(UprivError::DataFolderDeleteChanged)));
        for path in [first.path(), second.path()] {
            assert_eq!(content_of(path).unwrap(), DataFolderContent::Valid);
        }
    }

    #[test]
    fn a_new_vault_or_a_changed_mark_invalidates_confirmation() {
        let home = TestHome::new();
        let root = initialize_data_folder(home.path()).unwrap();
        let stale = data_folder_delete_probe(None).unwrap();
        make_vault(&root, "alpha", "Alpha", false);
        let changed = |preview: DataFolderDeleteProbe| {
            let result = delete_data_folder(
                None,
                &preview.confirmation,
                DeleteMode::None,
                false,
                false,
                &test_job_id(),
            );
            assert!(matches!(result, Err(UprivError::DataFolderDeleteChanged)));
            assert!(root.vault_dir("alpha").unwrap().exists());
        };
        changed(stale);
        let stale = data_folder_delete_probe(None).unwrap();
        write_mark(&root.upriv_dir(), &DataFolderDeleteMark::default()).unwrap();
        changed(stale);
    }

    #[test]
    fn an_unremovable_root_keeps_continue_and_its_choices() {
        let tmp = tempfile::tempdir().unwrap();
        let upriv = tmp.path().join(".upriv");
        std::fs::create_dir(&upriv).unwrap();
        let mark = DataFolderDeleteMark {
            overwrite: DeleteMode::All,
            outside_backups: true,
            identities: [("notes".to_string(), uuid::Uuid::from_u128(7))].into(),
        };
        write_mark(&upriv, &mark).unwrap();
        let job = Job::untracked();
        let mut eraser = Eraser::new(&job).going_on();
        let result = finish_delete(&mut eraser, &upriv, &mark, || {
            assert!(!mark_path(&upriv).exists());
            Err(ErrorKind::PermissionDenied.into())
        });
        assert!(matches!(
            result,
            Err(UprivError::DataFolderDeleteIncomplete { left: 1 })
        ));
        assert_eq!(read_mark(&upriv).unwrap().as_ref(), Some(&mark));
        assert_eq!(content_of(tmp.path()).unwrap(), DataFolderContent::Deleting);
        std::fs::write(upriv.join("late"), b"late").unwrap();
        assert!(finish_delete(&mut eraser, &upriv, &mark, || panic!("still occupied")).is_err());
        assert_eq!(read_mark(&upriv).unwrap(), Some(mark));
    }

    #[test]
    fn probing_a_newer_header_is_silent() {
        let home = TestHome::new();
        let root = initialize_data_folder(home.path()).unwrap();
        make_vault(&root, "alpha", "Alpha", false);
        let header = root
            .vault_dir("alpha")
            .unwrap()
            .join("store/header/vault.header");
        std::fs::write(header, br#"{"format_version":99}"#).unwrap();
        assert!(data_folder_delete_probe(None).unwrap().too_new);
        assert!(crate::settings::too_new::too_new_files(Some(root.root()), None).is_empty());
    }

    /// Whether Continue leaves a plain-text folder no record names, whose
    /// marker holds the identity `marked`, for a vault of the identity `named`.
    fn folder_stays_on_continue(marked: uuid::Uuid, named: uuid::Uuid) -> bool {
        let home = TestHome::new();
        let root = initialize_data_folder(home.path()).unwrap();
        make_vault(&root, "notes", "Notes", false);
        let dir = root.vault_dir("notes").unwrap();
        let mut settings = crate::settings::load_vault_settings(&dir).unwrap();
        let outside = tempfile::tempdir().unwrap();
        crate::test_support::unlocked_rows(&mut settings, &[outside.path()]);
        crate::settings::save_vault_settings(&dir, &settings).unwrap();
        let upriv_folder = outside.path().join(UNLOCKED_FOLDER_NAME);
        crate::test_support::made_upriv_unlocked(&upriv_folder);
        let folder = upriv_folder.join("notes");
        std::fs::create_dir(&folder).unwrap();
        let marker = format!(
            r#"{{"vault_id":"notes","identity":"{marked}","token":"t9","helper_files":[],"made_folder":true}}"#
        );
        std::fs::write(folder.join(".upriv-plain"), marker).unwrap();
        std::fs::write(folder.join("sample"), b"fixture").unwrap();
        let mark = DataFolderDeleteMark {
            identities: [("notes".to_string(), named)].into(),
            ..Default::default()
        };
        write_mark(&root.upriv_dir(), &mark).unwrap();
        let result =
            delete_confirmed(None, DeleteMode::None, false, false, &test_job_id()).unwrap();
        assert_eq!(result.plain_kept, 0);
        folder.exists()
    }

    #[test]
    fn continue_rediscovers_plain_folders_known_only_in_memory() {
        let identity = uuid::Uuid::new_v4();
        assert!(!folder_stays_on_continue(identity, identity));
        // A vault of the same name, of another data folder.
        assert!(folder_stays_on_continue(identity, uuid::Uuid::new_v4()));
    }

    #[cfg(unix)]
    #[test]
    fn internal_vaults_and_store_links_lose_only_the_link() {
        for link_store in [false, true] {
            let home = TestHome::new();
            let root = initialize_data_folder(home.path()).unwrap();
            let outside = tempfile::tempdir().unwrap();
            let data = outside.path().join("data");
            std::fs::create_dir(&data).unwrap();
            let keep = data.join("keep");
            std::fs::write(&keep, b"untouched").unwrap();
            let link = if link_store {
                let dir = root.vaults_dir().join("notes");
                std::fs::create_dir_all(&dir).unwrap();
                dir.join("store")
            } else {
                let _ = std::fs::remove_dir(root.vaults_dir());
                root.vaults_dir()
            };
            std::os::unix::fs::symlink(outside.path(), link).unwrap();
            delete_confirmed(None, DeleteMode::All, false, false, &test_job_id()).unwrap();
            assert_eq!(std::fs::read(keep).unwrap(), b"untouched");
            assert!(!home.path().join(".upriv").exists());
        }
    }

    /// Once `.upriv` is gone, so are its README, the vaults' backups folders
    /// beside it, each folder's own file, and the Upriv folder that held them;
    /// a file not Upriv's keeps the folder.
    #[test]
    fn an_upriv_folder_goes_with_its_data_folder_unless_it_holds_something_else() {
        for foreign in [false, true] {
            let home = TestHome::new();
            let outside = tempfile::tempdir().unwrap();
            let folder = outside.path().join("Upriv");
            std::fs::create_dir(&folder).unwrap();
            let target = initialize_data_folder(&folder).unwrap();
            DATA_FOLDER_README.write_in(&folder);
            make_vault(&target, "notes", "Notes", false);
            crate::vault::save_backup_now(&target, "notes", &test_job_id()).unwrap();
            for made in [target.upriv_dir(), target.backups_folder()] {
                let file = made.join(crate::folder_list::FOLDER_FILE_NAME);
                std::fs::write(file, b"format_version = 1").unwrap();
            }
            let stray = target.backups_dir("gone").unwrap();
            for (dir, _) in crate::folder_list::backup_dirs::zips_dirs(&stray) {
                std::fs::create_dir_all(dir).unwrap();
            }
            crate::paths::ROTATING_README.write_in(&stray.join("rotating"));
            if foreign {
                std::fs::write(folder.join("mine.txt"), b"mine").unwrap();
            }
            save_row(home.path(), &folder);
            delete_confirmed(Some(1), DeleteMode::Keys, false, false, &test_job_id()).unwrap();
            if foreign {
                let left: Vec<_> = std::fs::read_dir(&folder)
                    .unwrap()
                    .map(|entry| entry.unwrap().file_name())
                    .collect();
                assert_eq!(left, ["mine.txt"]);
            } else {
                assert!(!folder.exists());
                assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 0);
            }
        }
    }

    /// Each vault's identity is recorded with the mark, so a Continue after
    /// the first pass erased the stores' headers takes only that vault's zips
    /// beside the data folder.
    #[test]
    fn the_mark_records_each_vaults_identity_for_a_continue() {
        let home = TestHome::new();
        let outside = tempfile::tempdir().unwrap();
        let target = initialize_data_folder(outside.path()).unwrap();
        make_vault(&target, "notes", "Notes", false);
        let ours = crate::vault::save_backup_now(&target, "notes", &test_job_id())
            .unwrap()
            .entry
            .path;
        let other_dir = tempfile::tempdir().unwrap();
        let other = initialize_data_folder(other_dir.path()).unwrap();
        make_vault(&other, "notes", "Notes", false);
        let theirs = crate::vault::save_backup_now(&other, "notes", &test_job_id())
            .unwrap()
            .entry
            .path;
        let copied = ours.with_file_name("theirs.zip");
        std::fs::copy(&theirs, &copied).unwrap();
        save_row(home.path(), outside.path());
        let store = target.vault_store_dir("notes").unwrap();
        let identity = crate::store::vault_identity(&store).unwrap();
        let mark = DataFolderDeleteMark {
            overwrite: DeleteMode::None,
            outside_backups: false,
            identities: [("notes".to_string(), identity)].into(),
        };
        write_mark(&target.upriv_dir(), &mark).unwrap();
        for sub in [crate::store::HEADER_DIR_NAME, crate::store::DATA_DIR_NAME] {
            std::fs::remove_dir_all(store.join(sub)).unwrap();
        }
        delete_confirmed(Some(1), DeleteMode::None, false, false, &test_job_id()).unwrap();
        assert!(!ours.exists());
        assert!(copied.is_file());
        assert!(!target.upriv_dir().exists());
    }

    /// The mark the first run writes, before anything is erased, names each
    /// vault's identity by its folder.
    #[test]
    fn the_first_run_writes_each_vaults_identity_into_its_mark() {
        let home = TestHome::new();
        let target = initialize_data_folder(home.path()).unwrap();
        make_vault(&target, "notes", "Notes", false);
        let store = target.vault_store_dir("notes").unwrap();
        let identity = crate::store::vault_identity(&store).unwrap();
        let upriv = target.upriv_dir();
        let seen = std::rc::Rc::new(std::cell::RefCell::new(None));
        let watch = seen.clone();
        crate::paths::observe_atomic_writes(Some(Box::new(move || {
            if watch.borrow().is_none() {
                if let Ok(Some(mark)) = read_mark(&upriv) {
                    *watch.borrow_mut() = Some(mark);
                }
            }
        })));
        let deleted = delete_confirmed(None, DeleteMode::None, false, false, &test_job_id());
        crate::paths::observe_atomic_writes(None);
        deleted.unwrap();
        let mark = seen.borrow_mut().take().unwrap();
        assert_eq!(
            mark.identities,
            std::collections::BTreeMap::from([("notes".to_string(), identity)])
        );
    }

    #[test]
    fn a_probe_preserves_an_unreadable_list_without_selecting_default() {
        let home = TestHome::new();
        initialize_data_folder(home.path()).unwrap();
        let list = list_path(home.path());
        std::fs::write(&list, b"[broken").unwrap();
        assert!(matches!(
            data_folder_delete_probe(None),
            Err(UprivError::FolderListInvalid { .. })
        ));
        assert_eq!(std::fs::read(list).unwrap(), b"[broken");
    }

    /// The folder Upriv made on a drive for the vaults of a data folder goes
    /// with it once it holds only its ID, and the drive stays as it was.
    #[test]
    fn a_delete_takes_the_empty_unlocked_folders_of_its_vaults() {
        let home = TestHome::new();
        data_folder_entered(initialize_data_folder(home.path()).unwrap().root());
        let drives = tempfile::tempdir().unwrap();
        let (gone, drive) = (drives.path().join("gone"), drives.path().join("drive"));
        std::fs::create_dir(&gone).unwrap();
        std::fs::create_dir(&drive).unwrap();
        let root = initialize_data_folder(&gone).unwrap();
        save_row_below_default(home.path(), &gone);
        make_vault(&root, "notes", "Notes", false);
        let vault_dir = root.vault_dir("notes").unwrap();
        let mut settings = crate::settings::load_vault_settings(&vault_dir).unwrap();
        crate::test_support::unlocked_rows(&mut settings, &[&drive]);
        crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();
        crate::test_support::made_upriv_unlocked(&drive.join(UNLOCKED_FOLDER_NAME));

        delete_confirmed(Some(1), DeleteMode::None, false, false, &test_job_id()).unwrap();
        assert_eq!(std::fs::read_dir(&drive).unwrap().count(), 0);
    }

    #[test]
    fn deletes_data_folder_in_each_mode_and_removes_row_while_keeping_holding_dir() {
        for mode in [DeleteMode::None, DeleteMode::Keys, DeleteMode::All] {
            let home = TestHome::new();
            let active = initialize_data_folder(home.path()).unwrap();
            data_folder_entered(active.root());

            let other_dir = tempfile::tempdir().unwrap();
            let other = initialize_data_folder(other_dir.path()).unwrap();
            make_vault(&other, "notes", "Notes", false);
            make_vault(&other, "secret", "Secret", true);
            // Add a corrupt file, log, stray file, and external link inside `vaults/`.
            let outside_keep = tempfile::tempdir().unwrap();
            let outside_file = outside_keep.path().join("keep.txt");
            std::fs::write(&outside_file, b"keep-me").unwrap();
            std::fs::write(
                other.root().join(".upriv/app_settings.toml.corrupt.1"),
                b"bad",
            )
            .unwrap();
            std::fs::write(other.logs_dir().join("current-1.log"), b"log-line").unwrap();
            std::fs::write(other.vaults_dir().join("stray.txt"), b"stray").unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(&outside_file, other.vaults_dir().join("link-out")).unwrap();

            save_row_below_default(home.path(), other_dir.path());

            let probe = data_folder_delete_probe(Some(1)).unwrap();
            assert_eq!(probe.vaults, 2);
            assert!(!probe.in_use);
            assert_eq!(probe.recorded, None);
            assert!(!probe.too_new);

            let outcome = delete_confirmed(Some(1), mode, false, false, &test_job_id()).unwrap();
            assert!(!outcome.in_use);
            assert!(!outcome.outside_kept);
            assert_eq!(outcome.plain_kept, 0);

            assert!(other_dir.path().is_dir(), "holding folder stays");
            assert!(!other_dir.path().join(".upriv").exists(), ".upriv is gone");
            assert_eq!(
                std::fs::read(&outside_file).unwrap(),
                b"keep-me",
                "link target stays untouched"
            );
            let list = load_data_folder_list(home.path()).unwrap();
            assert!(list.devices.rows_here(this_device()).is_empty());
        }
    }

    #[test]
    fn marked_folder_refuses_open_apply_init_and_search_and_resolves_as_deleting() {
        let home = TestHome::new();
        let target_dir = tempfile::tempdir().unwrap();
        let target = initialize_data_folder(target_dir.path()).unwrap();
        write_mark(
            &target.root().join(".upriv"),
            &DataFolderDeleteMark {
                overwrite: DeleteMode::All,
                outside_backups: true,
                identities: Default::default(),
            },
        )
        .unwrap();

        assert_eq!(
            crate::paths::inspect_data_folder_at(target.root()),
            DataFolderContent::Deleting
        );
        let status = data_folder_status(Some(&target_dir.path().display().to_string())).unwrap();
        assert_eq!(status.content, Some(DataFolderContent::Deleting));
        assert!(status.details.is_none());

        assert!(matches!(
            open_or_initialize_data_folder(target.root(), None),
            Err(UprivError::DataFolderDeleting(_))
        ));
        assert!(matches!(
            initialize_data_folder(target.root()),
            Err(UprivError::DataFolderDeleting(_))
        ));

        save_row(home.path(), target_dir.path());
        match resolve_data_folder(ResolveDataFolderOptions::default()).unwrap() {
            ResolveDataFolder::ChoiceFailed {
                place: DataFolderPlace::Row(row),
                reason,
            } => {
                assert_eq!(row.number, 1);
                assert_eq!(reason, FolderState::Deleting);
            }
            other => panic!("expected ChoiceFailed(Deleting), got {other:?}"),
        }

        let applied = apply_data_folder(&DataFolderApply {
            changes: Default::default(),
            open: None,
            initial_settings: Default::default(),
        });
        assert!(matches!(applied, Err(UprivError::DataFolderDeleting(_))));

        // Search skips marked folders.
        let found = search_data_folder(&test_job_id()).unwrap();
        assert_eq!(found.found, None);

        // Probe reads recorded mode + outside_backups, and Continue uses them.
        let probe = data_folder_delete_probe(Some(1)).unwrap();
        assert_eq!(probe.recorded, Some(DeleteMode::All));
        assert!(probe.recorded_outside_backups);

        delete_confirmed(Some(1), DeleteMode::None, false, false, &test_job_id()).unwrap();
        assert!(!target_dir.path().join(".upriv").exists());
        let list = load_data_folder_list(home.path()).unwrap();
        assert_eq!(
            list.devices.order_here(this_device()),
            [Choice::Fixed(DataFolderChoice::Default)]
        );
    }

    #[test]
    fn default_marked_folder_resolves_as_deleting_and_explicit_returns_deleting() {
        let home = TestHome::new();
        initialize_data_folder(home.path()).unwrap();
        write_mark(
            &home.path().join(".upriv"),
            &DataFolderDeleteMark::default(),
        )
        .unwrap();

        match resolve_data_folder(ResolveDataFolderOptions::default()).unwrap() {
            ResolveDataFolder::ChoiceFailed {
                place: DataFolderPlace::Default,
                reason,
            } => assert_eq!(reason, FolderState::Deleting),
            other => panic!("expected Default ChoiceFailed(Deleting), got {other:?}"),
        }

        std::env::set_var("UPRIV_DATA_FOLDER", home.path());
        assert!(matches!(
            resolve_data_folder(ResolveDataFolderOptions::default()),
            Err(UprivError::DataFolderDeleting(_))
        ));
        assert!(matches!(
            delete_confirmed(None, DeleteMode::Keys, false, false, &test_job_id()),
            Err(UprivError::DataFolderExplicit)
        ));
    }

    #[test]
    fn refusal_for_vault_locked_elsewhere_leaves_no_mark_and_names_vault() {
        let home = TestHome::new();
        let target_dir = tempfile::tempdir().unwrap();
        let target = initialize_data_folder(target_dir.path()).unwrap();
        make_vault(&target, "alpha", "Alpha", false);

        save_row_below_default(home.path(), target_dir.path());

        let upriv_folder = target.root().join(UNLOCKED_FOLDER_NAME);
        crate::test_support::made_upriv_unlocked(&upriv_folder);
        let mount = upriv_folder.join("Alpha");
        std::fs::create_dir(&mount).unwrap();
        crate::runtime_state::mark_session_open(
            &target,
            "alpha",
            Some(mount.display().to_string()),
        )
        .unwrap();
        let state = std::fs::read(target.state_path()).unwrap();
        let lock_path = target.runtime_lock_path("alpha").unwrap();
        let _lock = crate::lockfile::held_by_another_process(&lock_path);
        let err =
            delete_confirmed(Some(1), DeleteMode::Keys, false, false, &test_job_id()).unwrap_err();
        match err {
            UprivError::DataFolderDeleteRefused { vault, reason } => {
                assert_eq!(vault, "Alpha");
                assert_eq!(reason, DataFolderDeleteRefusal::VaultOpenElsewhere);
            }
            other => panic!("expected DataFolderDeleteRefused, got {other:?}"),
        }
        assert!(
            !mark_path(&target.root().join(".upriv")).exists(),
            "refused delete must leave no mark"
        );
        assert!(target.vault_dir("alpha").unwrap().is_dir());
        assert!(mount.is_dir());
        assert_eq!(std::fs::read(target.state_path()).unwrap(), state);
    }

    #[test]
    fn deletes_data_folder_with_newer_and_damaged_files() {
        let home = TestHome::new();
        let target_dir = tempfile::tempdir().unwrap();
        let target = initialize_data_folder(target_dir.path()).unwrap();
        make_vault(&target, "newer", "Newer", false);
        make_vault(&target, "broken", "Broken", false);

        // Make `app_settings.toml` and `newer/vault_settings.toml` look written by a newer Upriv.
        std::fs::write(target.root().join(APP_SETTINGS_REL), "format_version = 9\n").unwrap();
        std::fs::write(
            vault_settings_path(target.vault_dir("newer").unwrap()),
            "format_version = 9\n",
        )
        .unwrap();
        // Damage `broken/vault_settings.toml` and remove its header.
        std::fs::write(
            vault_settings_path(target.vault_dir("broken").unwrap()),
            "not valid toml [[[",
        )
        .unwrap();
        let _ = std::fs::remove_dir_all(target.vault_dir("broken").unwrap().join("store/header"));

        save_row_below_default(home.path(), target_dir.path());

        // Probe must report `too_new` and must NOT quarantine or modify any file.
        let probe = data_folder_delete_probe(Some(1)).unwrap();
        assert!(probe.too_new);
        assert_eq!(probe.vaults, 2);
        assert_eq!(
            std::fs::read_to_string(vault_settings_path(target.vault_dir("broken").unwrap()))
                .unwrap(),
            "not valid toml [[["
        );

        delete_confirmed(Some(1), DeleteMode::Keys, false, false, &test_job_id()).unwrap();
        assert!(!target_dir.path().join(".upriv").exists());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_upriv_erases_contents_and_removes_link_leaving_target_empty() {
        let home = TestHome::new();
        let real_target = tempfile::tempdir().unwrap();
        let real_upriv = real_target.path().join("actual-upriv");
        let holder = tempfile::tempdir().unwrap();
        std::fs::create_dir(&real_upriv).unwrap();
        std::os::unix::fs::symlink(&real_upriv, holder.path().join(".upriv")).unwrap();
        let root = initialize_data_folder(holder.path()).unwrap();
        make_vault(&root, "linked", "Linked", false);

        save_row_below_default(home.path(), holder.path());

        delete_confirmed(Some(1), DeleteMode::Keys, false, false, &test_job_id()).unwrap();
        assert!(
            std::fs::symlink_metadata(holder.path().join(".upriv")).is_err(),
            ".upriv link must be removed"
        );
        assert!(real_upriv.is_dir(), "target directory stays");
        assert!(
            std::fs::read_dir(&real_upriv).unwrap().next().is_none(),
            "target directory must be empty"
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_alias_to_active_data_folder_counts_as_in_use_and_blocks_when_vault_open() {
        use crate::vault::{close_vault, open_vault};
        let home = TestHome::new();
        let active = initialize_data_folder(home.path()).unwrap();
        make_vault(&active, "notes", "Notes", false);
        data_folder_entered(active.root());

        let alias = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(active.root().join(".upriv"), alias.path().join(".upriv"))
            .unwrap();
        save_row_below_default(home.path(), alias.path());

        let probe = data_folder_delete_probe(Some(1)).unwrap();
        assert!(probe.in_use);

        open_vault(&active, "notes", b"pass-word-ok").unwrap();
        let busy = delete_confirmed(Some(1), DeleteMode::Keys, false, false, &test_job_id());
        assert!(matches!(busy, Err(UprivError::DataFolderDeleteBusy)));
        close_vault(&active, "notes").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn unremovable_file_keeps_mark_and_finishes_on_continue() {
        use std::os::unix::fs::PermissionsExt;

        let home = TestHome::new();
        let target_dir = tempfile::tempdir().unwrap();
        let target = initialize_data_folder(target_dir.path()).unwrap();
        make_vault(&target, "good", "Good", false);
        let stuck_dir = target.root().join(".upriv/stuck");
        let stuck_file = stuck_dir.join("locked.dat");
        std::fs::create_dir(&stuck_dir).unwrap();
        std::fs::write(&stuck_file, b"cannot-unlink").unwrap();
        // Make `stuck_dir` read-only so unlinking `locked.dat` fails (skip if running as root).
        std::fs::set_permissions(&stuck_dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let unremovable = std::fs::remove_file(&stuck_file).is_err();
        if !unremovable {
            std::fs::set_permissions(&stuck_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
            return;
        }

        save_row_below_default(home.path(), target_dir.path());

        let err =
            delete_confirmed(Some(1), DeleteMode::Keys, false, false, &test_job_id()).unwrap_err();
        assert!(matches!(
            err,
            UprivError::DataFolderDeleteIncomplete { left } if left >= 1
        ));
        assert!(
            !target.vault_dir("good").unwrap().exists(),
            "other vault was erased despite stuck file"
        );
        assert!(
            mark_path(&target.root().join(".upriv")).exists(),
            "mark stays for Continue"
        );
        assert_eq!(
            load_data_folder_list(home.path())
                .unwrap()
                .devices
                .rows_here(this_device())
                .len(),
            1,
            "row stays while incomplete"
        );

        std::fs::set_permissions(&stuck_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        delete_confirmed(Some(1), DeleteMode::None, false, false, &test_job_id()).unwrap();
        assert!(!target_dir.path().join(".upriv").exists());
        assert!(load_data_folder_list(home.path())
            .unwrap()
            .devices
            .rows_here(this_device())
            .is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn all_mode_cut_after_first_pass_overwrites_every_vault_header_and_settings() {
        let home = TestHome::new();
        let target_dir = tempfile::tempdir().unwrap();
        let target = initialize_data_folder(target_dir.path()).unwrap();
        make_vault(&target, "first", "First", false);
        make_vault(&target, "second", "Second", false);

        save_row_below_default(home.path(), target_dir.path());

        crate::vault::wipe::overwrite_with_zeros();
        super::super::erase::after_first_pass(|| true);
        let err = delete_confirmed(Some(1), DeleteMode::All, false, false, &test_job_id());
        assert!(err.is_err(), "cut after first pass stops before pass 2");
        assert!(mark_path(&target.root().join(".upriv")).exists());

        // Every vault's header and vault_settings.toml had their bytes overwritten in pass 1.
        for id in ["first", "second"] {
            let vdir = target.vault_dir(id).unwrap();
            let header = std::fs::read(vdir.join("store/header/vault.header")).unwrap();
            assert!(
                header.iter().all(|&b| b == 0),
                "{id} header must be zeroed after pass 1"
            );
            let settings = std::fs::read(vault_settings_path(&vdir)).unwrap();
            assert!(
                settings.iter().all(|&b| b == 0),
                "{id} vault_settings.toml must be zeroed after pass 1"
            );
        }

        // Continue finishes in recorded `all` mode.
        delete_confirmed(Some(1), DeleteMode::None, false, false, &test_job_id()).unwrap();
        assert!(!target_dir.path().join(".upriv").exists());
    }

    #[test]
    fn plain_text_records_elsewhere_away_and_unreadable_warn_and_count_without_stopping() {
        let home = TestHome::new();
        let target_dir = tempfile::tempdir().unwrap();
        let target = initialize_data_folder(target_dir.path()).unwrap();
        make_vault(&target, "plain-v", "Plain V", false);

        let device_key = this_device().record_key();
        // Write a `state.json` containing one record on another device, one on
        // this device pointing at a missing/away drive, and one unreadable record.
        let state_json = serde_json::json!({
            "format_version": 1,
            "vaults": {
                "plain-v": {
                    "session": "open",
                    "plain": [
                        {
                            "device": "deadbeef12345678",
                            "system": "windows",
                            "path": "C:\\away\\upriv-unlocked\\Plain V",
                            "in_data_folder": false,
                            "token": "tok-other",
                            "folder_id": "id-other",
                            "created_at": "2026-01-01T00:00:00Z"
                        },
                        {
                            "device": device_key,
                            "system": DeviceSystem::current(),
                            "path": "/nonexistent-upriv-drive-xyz/upriv-unlocked/Plain V",
                            "in_data_folder": false,
                            "token": "tok-away",
                            "folder_id": "id-away",
                            "created_at": "2026-01-01T00:00:00Z"
                        },
                        { "broken": 123 }
                    ]
                }
            }
        });
        std::fs::write(
            target.state_path(),
            serde_json::to_vec_pretty(&state_json).unwrap(),
        )
        .unwrap();

        save_row_below_default(home.path(), target_dir.path());

        let probe = data_folder_delete_probe(Some(1)).unwrap();
        assert_eq!(probe.plain_kept.len(), 3);
        assert!(probe
            .plain_kept
            .iter()
            .any(|w| w.reason == crate::vault::PlainKeptReason::Elsewhere));
        assert!(probe
            .plain_kept
            .iter()
            .any(|w| w.reason == crate::vault::PlainKeptReason::Away));
        assert!(probe
            .plain_kept
            .iter()
            .any(|w| w.reason == crate::vault::PlainKeptReason::Unreadable));

        let outcome =
            delete_confirmed(Some(1), DeleteMode::Keys, false, false, &test_job_id()).unwrap();
        assert_eq!(outcome.plain_kept, 3);
        assert!(!target_dir.path().join(".upriv").exists());
    }

    /// The vault `id` with one backup, in the first of `rows` or, with none,
    /// beside the data folder. Answers the zip's path.
    fn make_vault_backed_up(root: &DataFolder, id: &str, rows: &[&Path]) -> PathBuf {
        let mut settings = crate::test_support::quiet_settings(id, id);
        crate::test_support::backup_rows(&mut settings, rows);
        create_vault(root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let saved = crate::vault::save_backup_now(root, id, &test_job_id()).unwrap();
        saved.entry.path
    }

    /// Cut while it overwrote every byte of a zip, which then reads as no
    /// backup, the delete takes that zip on Continue.
    #[test]
    fn a_continue_takes_the_zip_a_cut_delete_was_overwriting() {
        let home = TestHome::new();
        for in_a_row in [false, true] {
            let target_dir = exact_tempdir();
            let target = initialize_data_folder(target_dir.path()).unwrap();
            let drive = exact_tempdir();
            let rows: &[&Path] = if in_a_row { &[drive.path()] } else { &[] };
            let zip = make_vault_backed_up(&target, "notes", rows);
            assert_eq!(zip.starts_with(drive.path()), in_a_row);
            save_row_below_default(home.path(), target_dir.path());

            let backups = zip.parent().unwrap().parent().unwrap().to_path_buf();
            super::super::erase::cut_in_the_second_pass(backups.clone());
            let cut = delete_confirmed(Some(1), DeleteMode::All, true, false, &test_job_id());
            assert!(cut.is_err());
            assert!(zip.with_extension("zip.deleting").is_file() && !zip.exists());

            let job = test_job_id();
            let outcome = delete_confirmed(Some(1), DeleteMode::None, false, false, &job).unwrap();
            assert!(!outcome.outside_kept);
            assert!(!backups.exists(), "in a row: {in_a_row}");
            assert!(!target_dir.path().join(".upriv").exists());
        }
    }

    #[test]
    fn outside_backups_toggle_controls_whether_external_zips_are_erased() {
        let home = TestHome::new();
        for erase_outside in [false, true] {
            let target_dir = exact_tempdir();
            let target = initialize_data_folder(target_dir.path()).unwrap();
            let ext_dir = exact_tempdir();

            let zip_path = make_vault_backed_up(&target, "notes", &[ext_dir.path()]);
            assert!(zip_path.starts_with(ext_dir.path()));

            save_row_below_default(home.path(), target_dir.path());

            let probe = data_folder_delete_probe(Some(1)).unwrap();
            assert!(probe.has_outside_backups);

            let outcome = delete_confirmed(
                Some(1),
                DeleteMode::Keys,
                erase_outside,
                false,
                &test_job_id(),
            )
            .unwrap();
            assert!(!outcome.outside_kept);
            assert!(!target_dir.path().join(".upriv").exists());
            assert_eq!(
                zip_path.exists(),
                !erase_outside,
                "erase_outside={erase_outside}"
            );
        }
    }
}
