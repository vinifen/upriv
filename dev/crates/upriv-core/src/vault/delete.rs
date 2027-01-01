//! Delete vault, as a job (`vault_delete`, no time limit), with the mode the
//! person chose ([`DeleteMode`]: `none`, `keys`, or `all`) and the delete
//! engine (`super::erase`).
//!
//! 1. The delete is recorded in `vault_settings.toml` (`[deleting]`, with the mode,
//!    the outside-backups choice, and the vault's content identity) and
//!    flushed. From then the vault's row
//!    is `deleting` and nothing opens or changes it
//!    ([`UprivError::VaultDeleting`]). In a mode that overwrites, the file
//!    is written down to what lists the row, the wipe settings, and the
//!    mark, and the file it replaced, which held the folder lists and other
//!    settings, is overwritten whole ([`mark_deleting`]).
//! 2. A leftover plain-text folder is wiped, every byte, whatever the mode.
//! 3. The zips the vault keeps outside the data folder are read from
//!    `persistence.json`, its only record of them, and each folder that holds
//!    one to erase is asked whether it answers.
//! 4. In a mode that overwrites, the positions list (`super::positions`) is
//!    read before anything is overwritten: in `keys`, each blob of
//!    `store/data/` it places loses its key copy, the block at the start of
//!    every slot, and every record, and any other blob goes whole
//!    ([`vault_reach`]).
//! 5. In a mode that overwrites, every zip to erase takes the name
//!    `<name>.deleting` first, as in the delete of backups: one a cut left
//!    half overwritten reads as no backup, and Continue takes it by that name.
//! 6. The engine measures what it overwrites, then erases, in this order:
//!    every file of `store/data/`, `unclaimed/`, and the waiting folder, the
//!    header and index files, the rest of `store/`, the vault's backups in
//!    the data folder's `upriv-backups/<id>/` (the zips of its identity
//!    there, [`super::backup::data_folder_zips`]), the zips outside the data
//!    folder (those it wrote when the switch is on, and every zip whose
//!    delete did not finish), `persistence.json`, and anything else in the
//!    folder. `all` runs that order twice ([`Eraser::passes`]): first what
//!    `keys` overwrites in every file, made durable, then every other byte;
//!    names go in the second, and so does all of `persistence.json`, which
//!    opens nothing and tells a Continue where the outside zips are. Then
//!    `vault_settings.toml`, of which only the name
//!    goes, then the empty folder, and `upriv-backups/<id>/` with its
//!    `rotating/` and `saves/`, then `upriv-backups/`, once each is empty.
//!
//! `vault_settings.toml` goes last, once every other name is gone, and is never
//! overwritten there: at every point a crash, a quit, or a removal that
//! fails can stop the delete, the row is there, as `deleting`, and starting
//! the delete again (Continue) goes on from what is left, with the choice it
//! began with, from the first pass. Delete now (`job_hurry`, or
//! `now`) removes what is not overwritten yet with no overwrite. A quit stops
//! a running delete where it is; nothing goes on by itself at launch.

use std::path::{Path, PathBuf};

use crate::device::this_device;
use crate::error::{Result, UprivError};
use crate::folder_list::backup::BackupPlace;
use crate::folder_list::unlocked::{UnlockedPlace, UnlockedRow};
use crate::folder_probe::{within_limit, FOLDER_STATUS_CHECK_LIMIT};
use crate::logging::{log_event, LogLevel};
use crate::paths::{
    default_backup_folder, DataFolder, ASIDE_MARK, ERASING_DIR_NAME, POSITIONS_FILE_NAME,
    STORE_DIR_NAME, UNCLAIMED_DIR_NAME,
};
use crate::session::{
    are_vault_backups_in_use_at, is_vault_closing_at, is_vault_open_at, is_vault_preparing_at,
    record_unlock_success, with_vault_dir_lock, ClosingGuard, Job, JobKind,
};
use crate::settings::vault_settings::VaultDeletingSection;
use crate::settings::{
    load_app_settings_at, load_vault_settings, remove_vault_from_groups, save_vault_settings,
    serialize_vault_settings_toml, update_app_settings, vault_settings_path, VaultIdentitySection,
    VaultSettings,
};
use crate::store::{blob_file_id, DATA_DIR_NAME, HEADER_DIR_NAME, INDEX_DIR_NAME};

use super::backup::{
    backup_file_reach, data_folder_zips, outside_zips, refuse_newer_data_folder_backups,
    DataFolderZips, OutsideZips,
};
use super::backup_folder::remove_if_empty;
use super::erase::{DeleteMode, Eraser, Reach};
use super::named_folders::NamedFolders;
use super::persistence::persistence_path;
use super::positions::PositionsList;
use super::wipe::{CopyPart, PreviousCopies};

fn refuse_if_busy(vault_dir: &Path) -> Result<()> {
    if is_vault_open_at(vault_dir)
        || is_vault_closing_at(vault_dir)
        || is_vault_preparing_at(vault_dir)
        || are_vault_backups_in_use_at(vault_dir)
    {
        return Err(UprivError::VaultSettingsBusy {
            target: "action.delete".into(),
        });
    }
    Ok(())
}

/// Refused with [`UprivError::VaultDeleting`] once a delete of the vault at
/// `vault_dir` started: its `vault_settings.toml` holds `[deleting]`.
pub(crate) fn refuse_deleting(vault_dir: &Path) -> Result<()> {
    if is_deleting(vault_dir) {
        return Err(UprivError::VaultDeleting);
    }
    Ok(())
}

/// True once a delete of the vault at `vault_dir` started.
pub(crate) fn is_deleting(vault_dir: &Path) -> bool {
    load_vault_settings(vault_dir).is_ok_and(|settings| settings.deleting.is_some())
}

fn clear_last_opened(root: &DataFolder, vault_id: &str) -> Result<()> {
    let loaded = match load_app_settings_at(root.root()) {
        Ok(loaded) => loaded,
        Err(UprivError::DataFolderNotFound(_)) => return Ok(()),
        Err(error) => return Err(error),
    };
    if loaded.settings.ui.last_opened_vault.trim() != vault_id {
        return Ok(());
    }
    update_app_settings(root.root(), |settings| {
        if settings.ui.last_opened_vault.trim() == vault_id {
            settings.ui.last_opened_vault.clear();
        }
    })
}

/// What a delete did with the backups the vault keeps outside the data
/// folder. A zip whose delete did not finish counts as one the person asked
/// to remove.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutsideBackups {
    /// The vault keeps none.
    None,
    /// The person left the zips it wrote, so they stay where they were
    /// created.
    Kept,
    Removed,
    /// A zip the person asked to remove stayed: its folder could not be
    /// reached, or the zip could not be erased.
    Failed,
}

impl OutsideBackups {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Kept => "kept",
            Self::Removed => "removed",
            Self::Failed => "failed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultDeleteOutcome {
    pub outside: OutsideBackups,
    /// The folders whose backups stay: every one holding a zip it wrote when
    /// the person kept them, and those that kept a zip the person asked to
    /// remove.
    pub folders: Vec<PathBuf>,
}

/// Delete the closed vault `vault_id`, as the job `job_id`, by the steps of
/// the module documentation, with `choice`: its mode, and whether the zips
/// it wrote outside the data folder go too (only zips on its own list; a
/// folder that cannot be reached keeps them). A delete that did not finish
/// goes on with the choice it began with. `now` is Delete now from the
/// start.
pub fn delete_vault(
    root: &DataFolder,
    vault_id: &str,
    choice: VaultDeletingSection,
    now: bool,
    job_id: &str,
) -> Result<VaultDeleteOutcome> {
    let vault_id = vault_id.trim();
    Job::run(job_id, JobKind::VaultDelete, Some(vault_id), |job| {
        delete_as(root, vault_id, choice, now, job)
    })
}

/// Remove a vault an import made and could not finish, with what it holds:
/// the delete of [`delete_vault`] in `keys` mode, run as part of the
/// import's own work.
pub(crate) fn delete_unfinished_import(root: &DataFolder, vault_id: &str) -> Result<()> {
    let choice = VaultDeletingSection {
        outside_backups: false,
        overwrite: DeleteMode::Keys,
        identity: None,
    };
    delete_as(root, vault_id, choice, false, &Job::untracked()).map(|_| ())
}

fn delete_as(
    root: &DataFolder,
    vault_id: &str,
    choice: VaultDeletingSection,
    now: bool,
    job: &Job,
) -> Result<VaultDeleteOutcome> {
    let vault_dir = root.vault_dir(vault_id)?;
    if !crate::host_fs::symlink_metadata(&vault_dir)
        .is_ok_and(|meta| !meta.file_type().is_symlink() && meta.is_dir())
    {
        return Err(UprivError::VaultNotFound(vault_dir));
    }
    refuse_if_busy(&vault_dir)?;
    // The vault's busy mark: nothing opens it, and the data folder stays.
    let _closing = ClosingGuard::enter(&vault_dir);
    if now {
        job.hurry();
    }
    with_vault_dir_lock(&vault_dir, || {
        if is_vault_open_at(&vault_dir)
            || is_vault_preparing_at(&vault_dir)
            || are_vault_backups_in_use_at(&vault_dir)
        {
            return Err(UprivError::VaultSettingsBusy {
                target: "action.delete".into(),
            });
        }
        let settings = load_vault_settings(&vault_dir)?;
        super::refuse_newer_vault_files(root, &vault_dir)?;
        super::plain::refuse_if_elsewhere(root, vault_id)?;
        release_vault(root, vault_id)?;
        let lock_path = root.runtime_lock_path(vault_id)?;
        // Hold the cross-process lock for the delete. A live flock means
        // another Upriv still has this vault open. Every refusal comes before
        // the delete is recorded, so a refused delete leaves no mark.
        let _lock = crate::lockfile::acquire_vault_lock(lock_path)?;
        // A delete that did not finish goes on with the choice it began with,
        // and its backups are the zips of the identity it recorded.
        let continued = settings.deleting.is_some();
        let mut choice = settings.deleting.unwrap_or(choice);
        choice.identity = choice
            .identity
            .or_else(|| crate::store::vault_identity(&vault_dir.join(STORE_DIR_NAME)));
        refuse_newer_data_folder_backups(&vault_dir)?;
        let mut outside = outside_zips(root, &vault_dir, choice.outside_backups)?;
        let row_folders = RowFolders::of(root, &settings);
        mark_deleting(&vault_dir, settings, choice)?;
        super::plain::clear_for_delete(root, vault_id)?;
        let _ = crate::runtime_state::forget_vault(root, vault_id);
        record_unlock_success(&vault_dir);
        let kept = erase_vault(&vault_dir, job, choice, continued, &mut outside)?;
        super::persistence::forget_skipped_hash(&vault_dir);
        let outcome = outside_outcome(&outside, choice.outside_backups, kept);
        if outcome.outside != OutsideBackups::None {
            log_event(
                LogLevel::Info,
                "vault_deleted_outside_backups",
                &[("id", vault_id), ("outcome", outcome.outside.as_str())],
            );
        }
        let _ = remove_vault_from_groups(root, vault_id);
        let _ = clear_last_opened(root, vault_id);
        crate::folder_list::session::vault_gone(root.root(), vault_id);
        row_folders.release(root, vault_id);
        log_event(
            LogLevel::Info,
            "vault_deleted",
            &[
                ("id", vault_id),
                ("mode", choice.overwrite.as_str()),
                ("now", if job.hurried() { "true" } else { "false" }),
            ],
        );
        crate::settings::app_settings::reconcile_devices(root);
        Ok(outcome)
    })
}

/// The folders Upriv made in this device's rows of the vault's own lists,
/// read before the delete takes the lists away.
struct RowFolders {
    unlocked: Vec<PathBuf>,
    backups: Vec<PathBuf>,
}

impl RowFolders {
    fn of(root: &DataFolder, settings: &VaultSettings) -> Self {
        let device = this_device();
        let unlocked = settings.unlocked_folder.devices.rows_here(device).iter();
        let backups = settings.backup.devices.rows_here(device).iter();
        Self {
            unlocked: unlocked
                .map(|row| {
                    let row = UnlockedRow::new(row.clone(), None);
                    UnlockedPlace::VaultRow(row).upriv_folder(root.root())
                })
                .collect(),
            backups: backups
                .filter_map(|row| {
                    let upriv_folder = BackupPlace::VaultRow(row.clone()).upriv_folder()?;
                    Some(upriv_folder.join(&settings.vault.id))
                })
                .collect(),
        }
    }

    /// Once the vault is gone, remove each folder that holds nothing of the
    /// person's and that no row of another list names. A folder that does not
    /// answer stays.
    fn release(self, root: &DataFolder, vault_id: &str) {
        for upriv_folder in self.unlocked {
            super::release_unlocked_upriv_folder(root, &upriv_folder);
        }
        let named = NamedFolders::backups(root, vault_id);
        for dir in self.backups {
            let named = named.clone();
            within_limit(
                &dir.clone(),
                "release",
                FOLDER_STATUS_CHECK_LIMIT,
                move || remove_if_empty(&dir, &named),
            );
        }
    }
}

/// Record the delete in `vault_settings.toml` and flush it, unless a delete that did
/// not finish recorded it already.
///
/// In a mode that overwrites, the file is written down to its mark
/// ([`deleting_settings`]), and the file it replaced is overwritten whole once
/// the new one is surely in place, as a header copy is. So the last step only
/// removes its name, and a removal that fails leaves a file that reads.
fn mark_deleting(
    vault_dir: &Path,
    mut settings: VaultSettings,
    choice: VaultDeletingSection,
) -> Result<()> {
    if settings.deleting.is_some() {
        return Ok(());
    }
    if choice.overwrite.overwrites() {
        let body = serialize_vault_settings_toml(&deleting_settings(&settings, choice))?;
        PreviousCopies::Erase.write_alone(
            &vault_dir.join(STORE_DIR_NAME),
            &vault_settings_path(vault_dir),
            body.as_bytes(),
            CopyPart::Whole,
        )?;
    } else {
        settings.deleting = Some(choice);
        save_vault_settings(vault_dir, &settings)?;
    }
    Ok(())
}

/// `vault_settings.toml` of a vault a delete in a mode that overwrites runs on: what
/// lists the row (`[vault]` id, name, order, hidden), its storage copy, its
/// marks, and `choice`, which is all a Continue reads. Every list of folders
/// and every other setting are left out.
fn deleting_settings(settings: &VaultSettings, choice: VaultDeletingSection) -> VaultSettings {
    VaultSettings {
        vault: VaultIdentitySection {
            id: settings.vault.id.clone(),
            display_name: settings.vault.display_name.clone(),
            order: settings.vault.order,
            hidden: settings.vault.hidden,
        },
        storage: settings.storage,
        unlocked_folder: Default::default(),
        backup: Default::default(),
        security: Default::default(),
        auto_close: Default::default(),
        clipboard: Default::default(),
        file_manager: Default::default(),
        seven_zip: Default::default(),
        deleting: Some(choice),
        importing: settings.importing.clone(),
    }
}

/// Release what this process still holds of the vault: a recorded mount.
fn release_vault(root: &DataFolder, vault_id: &str) -> Result<()> {
    crate::runtime_state::release_recorded_mount(root, vault_id);
    Ok(())
}

/// What `keys` mode overwrites in each file of the vault folder `vault_dir`:
/// in each blob of `store/data/` that `list` places, its key copy, the block
/// at the start of every slot, and every record ([`Reach::Pieces`]); any
/// other file of `store/data/`, every file of `unclaimed/` and the waiting folder,
/// the header and index files, the positions list, `persistence.json`, and a
/// `vault_settings.toml` a crash left aside whole; what opens each zip of its
/// `upriv-backups/<id>/` beside `.upriv`; nothing in any other file.
/// `vault_settings.toml` itself loses only its name, in every mode
/// ([`mark_deleting`]).
pub(crate) fn vault_reach<'a>(
    vault_dir: &Path,
    list: Option<&'a PositionsList>,
) -> impl Fn(&Path) -> Reach<'a> {
    let store = vault_dir.join(STORE_DIR_NAME);
    let data = store.join(DATA_DIR_NAME);
    let whole = [
        vault_dir.join(UNCLAIMED_DIR_NAME),
        vault_dir.join(ERASING_DIR_NAME),
        store.join(HEADER_DIR_NAME),
        store.join(INDEX_DIR_NAME),
    ];
    let whole_files = [store.join(POSITIONS_FILE_NAME), persistence_path(vault_dir)];
    let settings = vault_settings_path(vault_dir);
    // The file the mark's write sets aside on Windows and in a storage-access
    // folder (`vault_settings.toml.old.<pid>.<nonce>`), until it is erased.
    let settings_aside = settings
        .file_name()
        .map(|name| format!("{}{ASIDE_MARK}", name.to_string_lossy()))
        .unwrap_or_default();
    let backups = default_backup_folder(vault_dir);
    move |path: &Path| {
        if path == settings {
            Reach::Name
        } else if path.parent() == settings.parent()
            && path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(&settings_aside))
        {
            Reach::Whole
        } else if path.starts_with(&data) {
            list.and_then(|list| list.runs_of(blob_file_id(path)?))
                .map_or(Reach::Whole, Reach::Pieces)
        } else if whole.iter().any(|dir| path.starts_with(dir))
            || whole_files.iter().any(|file| path == file)
        {
            Reach::Whole
        } else if path.starts_with(&backups) {
            backup_file_reach(path)
        } else {
            Reach::NoKeys
        }
    }
}

/// Erase every file of `vault_dir` (except `vault_settings.toml`), its `backups` in
/// the data folder, and its `outside` backup zips in the delete order,
/// inside one pass of [`Eraser::passes`]. Appends outside folders that kept
/// a zip to `kept`. Shared by Delete vault and Delete data folder.
pub(crate) fn erase_vault_files<'a>(
    eraser: &mut Eraser<'_>,
    vault_dir: &Path,
    reach: &impl Fn(&Path) -> Reach<'a>,
    mode: DeleteMode,
    backups: &DataFolderZips,
    outside: &OutsideZips,
    kept: &mut Vec<PathBuf>,
) -> Result<()> {
    let store = vault_dir.join(STORE_DIR_NAME);
    let settings = vault_settings_path(vault_dir);
    let persistence = persistence_path(vault_dir);
    let firsts = [
        store.join(DATA_DIR_NAME),
        vault_dir.join(UNCLAIMED_DIR_NAME),
        vault_dir.join(ERASING_DIR_NAME),
        store.join(HEADER_DIR_NAME),
        store.join(INDEX_DIR_NAME),
    ];
    // Never descend through a store link into a directory outside the vault.
    if crate::host_fs::symlink_metadata(&store).is_ok_and(|meta| meta.is_dir()) {
        for dir in &firsts {
            eraser.tree(dir, reach, mode)?;
        }
        for path in eraser.entries_besides(&store, &firsts)? {
            eraser.tree(&path, reach, mode)?;
        }
        eraser.folder(&store)?;
    } else {
        eraser.tree(&store, reach, mode)?;
        for dir in [
            vault_dir.join(UNCLAIMED_DIR_NAME),
            vault_dir.join(ERASING_DIR_NAME),
        ] {
            eraser.tree(&dir, reach, mode)?;
        }
    }
    backups.erase(eraser, reach, mode)?;
    // Settle `.upriv` files first so an outside-drive failure cannot affect a
    // batch holding `.upriv` files, and disable `going_on` for outside zips so
    // failures report `kept` without keeping `.upriv/deleting.json`.
    eraser.settle()?;
    let outside_kept = eraser.without_going_on(|eraser| outside.erase(eraser, mode))?;
    for dir in outside_kept {
        if !kept.contains(&dir) {
            kept.push(dir);
        }
    }
    // It opens nothing, and it alone names the outside zips: in `all` it goes
    // whole in the second pass, after them, so that a Continue finds them.
    let persistence_reach = match mode {
        DeleteMode::All => Reach::NoKeys,
        DeleteMode::Keys | DeleteMode::None => Reach::Whole,
    };
    eraser.file(&persistence, persistence_reach, mode)?;
    let handled = [
        store,
        vault_dir.join(UNCLAIMED_DIR_NAME),
        vault_dir.join(ERASING_DIR_NAME),
        persistence,
        settings,
    ];
    for path in eraser.entries_besides(vault_dir, &handled)? {
        eraser.tree(&path, reach, mode)?;
    }
    Ok(())
}

/// Steps 4 to 6 of the module documentation: read the positions list and
/// the vault's backups in the data folder, set the zips aside, measure, then
/// erase in its order. `continued` when a delete cut short goes on. Returns
/// the outside folders that kept a zip.
fn erase_vault(
    vault_dir: &Path,
    job: &Job,
    choice: VaultDeletingSection,
    continued: bool,
    outside: &mut OutsideZips,
) -> Result<Vec<PathBuf>> {
    let mode = choice.overwrite;
    let store = vault_dir.join(STORE_DIR_NAME);
    let list = mode
        .overwrites()
        .then(|| super::positions::read_in(&store))
        .flatten();
    let reach = vault_reach(vault_dir, list.as_ref());
    let settings = vault_settings_path(vault_dir);
    let mut backups = data_folder_zips(vault_dir, choice.identity, continued)?;
    let mut eraser = Eraser::new(job);
    if mode.overwrites() {
        backups.set_aside(&mut eraser)?;
        outside.set_aside();
    }
    eraser.measure_tree(vault_dir, &reach, mode);
    backups.measure(&mut eraser, &reach, mode);
    outside.measure(&mut eraser, mode);
    eraser.begin();
    let mut kept = Vec::new();
    eraser.passes(mode == DeleteMode::All, |eraser| {
        erase_vault_files(
            eraser, vault_dir, &reach, mode, &backups, outside, &mut kept,
        )
    })?;
    // `vault_settings.toml` goes only once every other name is gone, in one pass,
    // and only its name: a removal that fails, or a cut in the first pass of
    // `all`, keeps a file that reads, with the `[deleting]` mark and
    // Continue.
    #[cfg(test)]
    if take_failed_settings_removal() {
        return Err(std::io::Error::other("test: vault_settings.toml is held").into());
    }
    eraser.file(&settings, Reach::Name, mode)?;
    eraser.settle()?;
    crate::host_fs::remove_dir(vault_dir)?;
    backups.remove_folders();
    Ok(kept)
}

#[cfg(test)]
thread_local! {
    /// The next removal of `vault_settings.toml` on this thread fails, as one an
    /// indexer or an antivirus holds open fails on Windows.
    static FAILED_SETTINGS_REMOVAL: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(all(test, unix))]
fn fail_settings_removal() {
    FAILED_SETTINGS_REMOVAL.with(|fail| fail.set(true));
}

#[cfg(test)]
fn take_failed_settings_removal() -> bool {
    FAILED_SETTINGS_REMOVAL.with(|fail| fail.replace(false))
}

/// What the delete did outside the data folder. A zip whose delete did not
/// finish counts as one the person asked to remove.
fn outside_outcome(
    outside: &OutsideZips,
    with_written: bool,
    kept: Vec<PathBuf>,
) -> VaultDeleteOutcome {
    let written = outside.written_folders();
    let (settled, folders) = if !with_written && !written.is_empty() {
        let mut folders = written;
        for dir in kept {
            if !folders.contains(&dir) {
                folders.push(dir);
            }
        }
        (OutsideBackups::Kept, folders)
    } else if !kept.is_empty() {
        (OutsideBackups::Failed, kept)
    } else if outside.has_targets() {
        (OutsideBackups::Removed, Vec::new())
    } else {
        (OutsideBackups::None, Vec::new())
    };
    VaultDeleteOutcome {
        outside: settled,
        folders,
    }
}

#[cfg(test)]
mod tests {
    use super::super::erase::cut_in_the_second_pass;
    use super::*;
    use crate::host_fs::HostFsQuery;
    use crate::test_support::FAST_KDF;
    use crate::test_support::{data_folder_with, exact_tempdir, quiet_settings, test_job_id};
    use crate::vault::{close_vault, create_vault, fs_write_file, open_vault};
    #[cfg(unix)]
    use {
        super::super::erase::after_first_pass,
        super::super::zip_io::store_zip_ranges,
        crate::session::hurry_job,
        crate::store::{record_chain, CHUNK_SIZE, KEY_COPY_LEN},
    };

    const PW: &[u8] = b"pass-word-ok";
    /// A full piece on disk: its plaintext, its nonce, and its tag.
    #[cfg(unix)]
    const SPACING: u64 = CHUNK_SIZE as u64 + 40;

    fn choice(mode: DeleteMode) -> VaultDeletingSection {
        VaultDeletingSection {
            outside_backups: false,
            overwrite: mode,
            identity: None,
        }
    }

    /// A data folder with the closed vault `notes` holding two files, one
    /// longer than a key copy. Overwrites on this thread write zeros.
    fn notes() -> (tempfile::TempDir, DataFolder) {
        crate::vault::wipe::overwrite_with_zeros();
        let (tmp, root) = data_folder_with(&[]);
        create_vault(&root, quiet_settings("notes", "Notes"), PW, FAST_KDF).unwrap();
        open_vault(&root, "notes", PW).unwrap();
        fs_write_file(&root, "notes", "/a.txt", &[1; 10_000]).unwrap();
        fs_write_file(&root, "notes", "/b.txt", b"second").unwrap();
        close_vault(&root, "notes").unwrap();
        (tmp, root)
    }

    /// [`notes`] with one backup in its data folder (Back up now writes it
    /// to `saves/`), and that zip's path.
    fn notes_with_backup() -> (tempfile::TempDir, DataFolder, PathBuf) {
        let (tmp, root) = notes();
        let zip = saved_backup(&root);
        (tmp, root, zip)
    }

    /// What Back up now writes, by its path.
    fn saved_backup(root: &DataFolder) -> PathBuf {
        super::super::backup::save_backup_now(root, "notes", &test_job_id())
            .unwrap()
            .entry
            .path
    }

    /// Where a delete in a mode that overwrites sets the zip at `zip` aside.
    fn set_aside(zip: &Path) -> PathBuf {
        zip.with_extension("zip.deleting")
    }

    fn delete(root: &DataFolder, mode: DeleteMode, now: bool) -> Result<VaultDeleteOutcome> {
        delete_vault(root, "notes", choice(mode), now, &test_job_id())
    }

    /// Open read handles for each file in `files`, so a test reads what the
    /// delete left in their bytes after unlink without adding hard links.
    #[cfg(unix)]
    fn linked(files: &[PathBuf], _into: &Path) -> Vec<(crate::test_support::KeptFile, Vec<u8>)> {
        files
            .iter()
            .map(|file| {
                let kept = crate::test_support::keep_file(file);
                let before = kept.read();
                (kept, before)
            })
            .collect()
    }

    #[cfg(unix)]
    fn blobs(root: &DataFolder) -> Vec<PathBuf> {
        let store = root.vault_store_dir("notes").unwrap();
        crate::store::list_blobs(&store)
            .unwrap()
            .into_iter()
            .map(|(blob, _)| blob)
            .collect()
    }

    /// `before`, a blob written in one go, as the slot rule leaves it: its
    /// key copy, the block at the start of each slot, and every record are
    /// zeros, and the rest of each piece is as it was.
    #[cfg(unix)]
    fn by_slots(before: &[u8]) -> Vec<u8> {
        let len = before.len() as u64;
        let records = record_chain(&mut std::io::Cursor::new(before), 0, len).unwrap();
        let mut after = before.to_vec();
        after[..KEY_COPY_LEN as usize].fill(0);
        let mut slot = KEY_COPY_LEN;
        while slot < records[0].0 {
            let block = slot - slot % KEY_COPY_LEN;
            let end = (slot + 24).div_ceil(KEY_COPY_LEN) * KEY_COPY_LEN;
            after[block as usize..end.min(len) as usize].fill(0);
            slot += SPACING;
        }
        for (start, record_len) in records {
            after[start as usize..(start + record_len) as usize].fill(0);
        }
        after
    }

    /// `before`, the bytes of the zip at `zip`, once what opens it is zeros.
    #[cfg(unix)]
    fn keys_zeroed(zip: &Path, before: &[u8]) -> Vec<u8> {
        let mut after = before.to_vec();
        for (start, len) in store_zip_ranges(zip).unwrap() {
            after[start as usize..(start + len) as usize].fill(0);
        }
        after
    }

    /// The files of `notes` a delete overwrites whole in every mode that
    /// overwrites: its header and index files, its positions list, and
    /// `persistence.json`.
    #[cfg(unix)]
    fn whole_files(root: &DataFolder) -> Vec<PathBuf> {
        let dir = root.vault_dir("notes").unwrap();
        let store = dir.join(STORE_DIR_NAME);
        let mut files: Vec<PathBuf> = [HEADER_DIR_NAME, INDEX_DIR_NAME]
            .iter()
            .flat_map(|sub| crate::host_fs::read_dir(store.join(sub)).unwrap())
            .map(|entry| entry.unwrap().path())
            .collect();
        files.push(store.join(POSITIONS_FILE_NAME));
        files.push(persistence_path(&dir));
        files
    }

    #[test]
    fn delete_removes_the_closed_vault_and_its_folder_in_every_mode() {
        for mode in [DeleteMode::None, DeleteMode::Keys, DeleteMode::All] {
            let (_tmp, root) = notes();
            let dir = root.vault_dir("notes").unwrap();
            crate::host_fs::write(dir.join("leftover.bin"), vec![7u8; 4096]).unwrap();
            let outcome = delete(&root, mode, false).unwrap();
            assert_eq!(outcome.outside, OutsideBackups::None);
            assert!(!dir.host_exists(), "{mode:?}");
            assert!(crate::vault::list_vaults(&root).unwrap().is_empty());
        }
    }

    /// Overwrite the keys reaches, with no password, each blob by the slot
    /// rule with the vault's positions list, every file that holds a key
    /// whole, and what opens each backup; the bodies of the pieces stay.
    #[cfg(unix)]
    #[test]
    fn keys_overwrites_what_opens_each_blob_by_its_slots_and_each_backup() {
        let (tmp, root, zip) = notes_with_backup();
        let blob_links = linked(&blobs(&root), &tmp.path().join("blobs"));
        let whole_links = linked(&whole_files(&root), &tmp.path().join("whole"));
        let (zip_link, zip_before) =
            linked(std::slice::from_ref(&zip), &tmp.path().join("zips")).remove(0);
        let zip_after = keys_zeroed(&zip, &zip_before);
        delete(&root, DeleteMode::Keys, false).unwrap();

        for (link, before) in &blob_links {
            assert_eq!(link.read(), by_slots(before));
        }
        assert!(
            blob_links
                .iter()
                .any(|(link, _)| link.read().iter().any(|byte| *byte != 0)),
            "the bodies of a large file's pieces stay"
        );
        for (link, _) in &whole_links {
            assert!(link.read().iter().all(|byte| *byte == 0));
        }
        assert_eq!(zip_link.read(), zip_after);
    }

    /// Only a positions list written for the index beside it places a blob:
    /// with a stale one, Overwrite the keys overwrites each blob whole.
    #[cfg(unix)]
    #[test]
    fn a_stale_positions_list_means_the_whole_overwrite_of_each_blob() {
        let (tmp, root) = notes();
        let list = root
            .vault_store_dir("notes")
            .unwrap()
            .join(POSITIONS_FILE_NAME);
        let mut read: serde_json::Value =
            serde_json::from_slice(&crate::host_fs::read(&list).unwrap()).unwrap();
        read["index"] = serde_json::json!(crate::store::index_file_hash(b"another index"));
        crate::host_fs::write(&list, serde_json::to_vec(&read).unwrap()).unwrap();
        let links = linked(&blobs(&root), &tmp.path().join("links"));
        delete(&root, DeleteMode::Keys, false).unwrap();
        for (link, _) in &links {
            assert!(link.read().iter().all(|byte| *byte == 0));
        }
    }

    /// Overwrite everything reaches what opens every file of the vault, made
    /// durable, before any other byte: cut there, every name stays,
    /// `vault_settings.toml` keeps its mark, `persistence.json` its records, and only
    /// bodies are left. Continue goes on from the first pass with the mode the
    /// delete began with.
    #[cfg(unix)]
    #[test]
    fn overwrite_everything_reaches_what_opens_every_file_before_any_other_byte() {
        let (tmp, root, zip) = notes_with_backup();
        let dir = root.vault_dir("notes").unwrap();
        let blob_links = linked(&blobs(&root), &tmp.path().join("blobs"));
        let mut whole_links = linked(&whole_files(&root), &tmp.path().join("whole"));
        // `whole_files` names `persistence.json` last.
        let (records, records_before) = whole_links.pop().unwrap();
        let (zip_link, zip_before) =
            linked(std::slice::from_ref(&zip), &tmp.path().join("zips")).remove(0);
        let zip_after = keys_zeroed(&zip, &zip_before);
        let (at_cut, whole_at_cut, records_at_cut, zip_at_cut) = (
            blob_links.clone(),
            whole_links.clone(),
            records.clone(),
            zip_link.clone(),
        );
        after_first_pass(move || {
            for (link, before) in &at_cut {
                assert_eq!(link.read(), by_slots(before));
            }
            for (link, _) in &whole_at_cut {
                assert!(link.read().iter().all(|byte| *byte == 0));
            }
            assert_eq!(records_at_cut.read(), records_before);
            assert_eq!(zip_at_cut.read(), zip_after);
            true
        });
        assert!(delete(&root, DeleteMode::All, false).is_err());
        assert!(is_deleting(&dir));
        assert_eq!(blobs(&root).len(), blob_links.len());
        assert!(set_aside(&zip).host_is_file() && !zip.host_exists());

        delete(&root, DeleteMode::None, false).unwrap();
        assert!(!dir.host_exists());
        let mut links: Vec<crate::test_support::KeptFile> =
            blob_links.into_iter().map(|(link, _)| link).collect();
        links.extend(whole_links.into_iter().map(|(link, _)| link));
        links.extend([zip_link, records]);
        for link in &links {
            assert!(link.read().iter().all(|byte| *byte == 0));
        }
    }

    /// Delete now in the second pass of Overwrite everything removes what is
    /// left at once: what opens data is gone, the bodies stay.
    #[cfg(unix)]
    #[test]
    fn delete_now_in_the_second_pass_leaves_the_bodies_and_nothing_that_opens() {
        let (tmp, root, zip) = notes_with_backup();
        let blob_links = linked(&blobs(&root), &tmp.path().join("blobs"));
        let (zip_link, zip_before) =
            linked(std::slice::from_ref(&zip), &tmp.path().join("zips")).remove(0);
        let zip_after = keys_zeroed(&zip, &zip_before);
        let job = test_job_id();
        let hurried = job.clone();
        after_first_pass(move || {
            assert!(hurry_job(&hurried).unwrap());
            false
        });
        delete_vault(&root, "notes", choice(DeleteMode::All), false, &job).unwrap();
        assert!(!root.vault_dir("notes").unwrap().host_exists());
        for (link, before) in &blob_links {
            assert_eq!(link.read(), by_slots(before));
        }
        assert_eq!(zip_link.read(), zip_after);
    }

    #[cfg(unix)]
    #[test]
    fn all_overwrites_every_byte_and_none_leaves_every_byte() {
        let (tmp, root, zip) = notes_with_backup();
        let mut files = blobs(&root);
        files.push(zip);
        let links = linked(&files, &tmp.path().join("links"));
        delete(&root, DeleteMode::All, false).unwrap();
        for (link, _) in &links {
            assert!(link.read().iter().all(|byte| *byte == 0));
        }

        let (tmp, root, zip) = notes_with_backup();
        let mut files = blobs(&root);
        files.push(zip);
        let links = linked(&files, &tmp.path().join("links"));
        delete(&root, DeleteMode::None, false).unwrap();
        for (link, before) in &links {
            assert_eq!(&link.read(), before);
        }
    }

    #[cfg(unix)]
    #[test]
    fn delete_now_overwrites_nothing() {
        for mode in [DeleteMode::Keys, DeleteMode::All] {
            let (tmp, root) = notes();
            let links = linked(&blobs(&root), &tmp.path().join("links"));
            delete(&root, mode, true).unwrap();
            assert!(!root.vault_dir("notes").unwrap().host_exists());
            // Only the overwrite is left out: the bytes stay until the disk
            // reuses the space.
            for (link, before) in &links {
                assert_eq!(&link.read(), before, "{mode:?}");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_delete_of_an_unfinished_import_overwrites_the_keys() {
        let (tmp, root) = notes();
        let links = linked(&blobs(&root), &tmp.path().join("links"));
        delete_unfinished_import(&root, "notes").unwrap();
        assert!(!root.vault_dir("notes").unwrap().host_exists());
        for (link, before) in &links {
            assert_eq!(link.read(), by_slots(before));
        }
    }

    /// Cut the delete `notes` short right after it records itself.
    fn cut_short(root: &DataFolder, mode: DeleteMode) {
        let job = test_job_id();
        let stop = job.clone();
        let mut calls = 0;
        // The first write a delete makes is its record in `vault_settings.toml`; the
        // stop then ends it before the first file.
        crate::paths::observe_atomic_writes(Some(Box::new(move || {
            calls += 1;
            if calls == 2 {
                let _ = crate::session::stop_job(&stop);
            }
        })));
        let stopped = delete_vault(root, "notes", choice(mode), false, &job);
        crate::paths::observe_atomic_writes(None);
        assert!(matches!(stopped, Err(UprivError::JobStopped)));
    }

    #[test]
    fn a_recreated_vault_does_not_inherit_the_deleted_vaults_seal() {
        use crate::vault::persistence::{remember_skipped_hash, skipped_hash};

        let (_tmp, root) = notes();
        let dir = root.vault_dir("notes").unwrap();
        remember_skipped_hash(&dir, "previous-seal".into());
        cut_short(&root, DeleteMode::Keys);
        assert_eq!(skipped_hash(&dir).as_deref(), Some("previous-seal"));

        delete(&root, DeleteMode::Keys, false).unwrap();
        assert_eq!(skipped_hash(&dir), None);
        create_vault(&root, quiet_settings("notes", "Notes"), PW, FAST_KDF).unwrap();
        let item = crate::vault::vault_list_item(&root, "notes").unwrap();
        assert_eq!(item.session, None);
    }

    #[test]
    fn a_delete_cut_short_shows_as_deleting_and_continue_ends_it() {
        let (_tmp, root) = notes();
        cut_short(&root, DeleteMode::All);

        let item = crate::vault::vault_list_item(&root, "notes").unwrap();
        assert_eq!(item.session, Some("deleting"));
        assert!(item.delete_unfinished);
        assert_eq!(item.delete_mode, Some(DeleteMode::All));
        assert!(matches!(
            open_vault(&root, "notes", PW),
            Err(UprivError::VaultDeleting)
        ));
        assert!(matches!(
            crate::vault::change_vault_password(
                &root,
                "notes",
                PW,
                b"next-pass-ok",
                false,
                &test_job_id()
            ),
            Err(UprivError::VaultDeleting)
        ));
        assert!(matches!(
            crate::vault::rename_vault(&root, "notes", "Other"),
            Err(UprivError::VaultDeleting)
        ));

        delete(&root, DeleteMode::None, false).unwrap();
        assert!(!root.vault_dir("notes").unwrap().host_exists());
    }

    #[cfg(unix)]
    #[test]
    fn continue_goes_on_with_the_mode_the_delete_began_with() {
        let (tmp, root) = notes();
        let links = linked(&blobs(&root), &tmp.path().join("links"));
        cut_short(&root, DeleteMode::All);
        delete(&root, DeleteMode::None, false).unwrap();
        for (link, _) in &links {
            assert!(link.read().iter().all(|byte| *byte == 0));
        }
    }

    /// In a mode that overwrites, the delete writes `vault_settings.toml` down to
    /// what lists the row and its mark when it begins, and overwrites the
    /// file that held the rest: the folder lists and other settings. Its
    /// last step removes only the name, so a removal that fails leaves a
    /// file that reads, the row `deleting` with Continue, which ends it.
    #[cfg(unix)]
    #[test]
    fn vault_settings_keep_only_their_mark_and_a_removal_that_fails_keeps_continue() {
        for mode in [DeleteMode::Keys, DeleteMode::All] {
            let (tmp, root) = notes();
            let dir = root.vault_dir("notes").unwrap();
            let mut settings = load_vault_settings(&dir).unwrap();
            settings.backup.devices.0.insert(
                crate::device::DeviceId::parse("3e301fc022fc5185e12822bc2a251f64").unwrap(),
                crate::folder_list::DeviceGroup {
                    membership: None,
                    system: crate::device::DeviceSystem::Linux,
                    order: vec![crate::folder_list::Choice::Row(1)],
                    next_number: 2,
                    rows: vec![crate::folder_list::Row {
                        number: 1,
                        name: "USB".into(),
                        path: "/mnt/private-drive".into(),
                        id: None,
                    }],
                },
            );
            save_vault_settings(&dir, &settings).unwrap();
            let (link, _) =
                linked(&[vault_settings_path(&dir)], &tmp.path().join("settings")).remove(0);

            fail_settings_removal();
            assert!(delete(&root, mode, false).is_err());
            assert!(
                link.read().iter().all(|byte| *byte == 0),
                "{mode:?}: the replaced file is overwritten whole"
            );
            assert!(!dir.join(STORE_DIR_NAME).host_exists(), "{mode:?}");
            let kept = load_vault_settings(&dir).unwrap();
            assert_eq!(kept.deleting.map(|deleting| deleting.overwrite), Some(mode));
            assert_eq!(kept.vault.display_name, "Notes");
            assert!(kept.backup.devices.is_empty());
            let item = crate::vault::vault_list_item(&root, "notes").unwrap();
            assert_eq!(item.session, Some("deleting"), "{mode:?}");
            assert!(item.delete_unfinished);

            delete(&root, DeleteMode::None, false).unwrap();
            assert!(!dir.host_exists(), "{mode:?}");
        }
    }

    #[test]
    fn a_vault_with_no_header_or_index_deletes_in_every_mode() {
        for mode in [DeleteMode::None, DeleteMode::Keys, DeleteMode::All] {
            let (_tmp, root) = notes();
            let store = root.vault_store_dir("notes").unwrap();
            crate::host_fs::remove_dir_all(store.join(HEADER_DIR_NAME)).unwrap();
            crate::host_fs::remove_dir_all(store.join(INDEX_DIR_NAME)).unwrap();
            delete(&root, mode, false).unwrap();
            assert!(!root.vault_dir("notes").unwrap().host_exists(), "{mode:?}");
        }
    }

    /// Overwrite the keys reaches files by place, whatever their name or
    /// shape: a file of `data/` the list does not place, everything in
    /// `unclaimed/` and the waiting folder, and a zip that does not read (one
    /// a crash left unfinished beside the vault's backups), whole.
    #[cfg(unix)]
    #[test]
    fn keys_reaches_files_by_place_whatever_their_name_or_shape() {
        let (tmp, root) = notes();
        let dir = root.vault_dir("notes").unwrap();
        let unplaced = dir
            .join(STORE_DIR_NAME)
            .join(DATA_DIR_NAME)
            .join("zz/unplaced.blob");
        let unclaimed = dir.join(UNCLAIMED_DIR_NAME).join("stray.bin");
        let waiting = dir
            .join(ERASING_DIR_NAME)
            .join(format!("{}.blob", uuid::Uuid::new_v4()));
        let broken = default_backup_folder(&dir).join("rotating/20260101000000-notes.zip.partial");
        let files = [unplaced, unclaimed, waiting, broken];
        for file in &files {
            crate::host_fs::create_dir_all(file.parent().unwrap()).unwrap();
            crate::host_fs::write(file, vec![5u8; 9000]).unwrap();
        }
        let links = linked(&files, &tmp.path().join("links"));
        delete(&root, DeleteMode::Keys, false).unwrap();
        for (link, _) in &links {
            assert_eq!(link.read(), [0; 9000]);
        }
    }

    #[cfg(unix)]
    #[test]
    fn delete_refuses_links_at_every_level_of_the_backup_folder() {
        for zips in ["rotating", "saves"] {
            for depth in 0..3 {
                let (_tmp, root) = notes();
                let outside = tempfile::tempdir().unwrap();
                let dir = root.backups_dir("notes").unwrap();
                let paths = [root.backups_folder(), dir.clone(), dir.join(zips)];
                let link = &paths[depth];
                let _ = std::fs::remove_dir_all(link);
                std::fs::create_dir_all(link.parent().unwrap()).unwrap();
                std::os::unix::fs::symlink(outside.path(), link).unwrap();
                std::fs::create_dir_all(&paths[2]).unwrap();
                let file = paths[2].join("20260101000000-notes.zip.partial");
                std::fs::write(&file, b"mine").unwrap();
                assert!(delete(&root, DeleteMode::All, false).is_err());
                assert_eq!(std::fs::read(file).unwrap(), b"mine");
            }
        }
    }

    #[test]
    fn pending_partial_follows_the_reserved_file_and_never_a_replacement() {
        use crate::vault::persistence::{update_vault_persistence, WrittenZip, DEFAULT_FOLDER_REF};
        let (_tmp, root, completed) = notes_with_backup();
        let vault = root.vault_dir("notes").unwrap();
        let backups = root.backups_dir("notes").unwrap();
        let completed_partial = completed.with_extension("zip.partial");
        std::fs::write(&completed_partial, b"mine").unwrap();
        let name = "20260101000000-notes.zip";
        let rotating = backups.join("rotating");
        std::fs::create_dir_all(&rotating).unwrap();
        let partial = rotating.join(format!("{name}.partial"));
        std::fs::write(&partial, b"unfinished").unwrap();
        let file = crate::host_fs::File::open(&partial).unwrap();
        let proof = crate::runtime_state::PartialIdentity::capture(&partial, &file).unwrap();
        drop(file);
        update_vault_persistence(&vault, "notes", |state| {
            state.backups_written.push(WrittenZip {
                written_at: "2026-01-01T00:00:00.000Z".into(),
                name: name.into(),
                folder: DEFAULT_FOLDER_REF.into(),
                pending: Some(proof),
                index_hash: None,
                damaged: Vec::new(),
            });
        })
        .unwrap();
        let replacement = backups.join("saves").join(format!("{name}.partial"));
        std::fs::write(&replacement, b"mine").unwrap();
        delete(&root, DeleteMode::None, false).unwrap();
        assert!(!partial.exists());
        for kept in [replacement, completed_partial] {
            assert_eq!(std::fs::read(kept).unwrap(), b"mine");
        }
    }

    #[test]
    fn a_named_backup_partly_erased_is_still_owned_by_its_delete_record() {
        use crate::vault::persistence::{
            update_vault_persistence, DeletingZip, DEFAULT_FOLDER_REF,
        };
        let (_tmp, root, _zip) = notes_with_backup();
        let dir = root.backups_dir("notes").unwrap();
        let name = "holiday.zip.deleting";
        let pin = dir.join("saves").join(name);
        std::fs::write(&pin, [0; 256]).unwrap();
        let other = dir.join("rotating").join(name);
        std::fs::create_dir_all(other.parent().unwrap()).unwrap();
        std::fs::write(&other, b"mine").unwrap();
        update_vault_persistence(&root.vault_dir("notes").unwrap(), "notes", |state| {
            state.backups_deleting.push(DeletingZip {
                written_at: None,
                name: "holiday.zip".into(),
                folder: DEFAULT_FOLDER_REF.into(),
                saved: true,
                overwrite: DeleteMode::Keys,
            });
        })
        .unwrap();
        delete(&root, DeleteMode::Keys, false).unwrap();
        assert!(!pin.exists());
        assert_eq!(std::fs::read(&other).unwrap(), b"mine");
    }

    /// Beside the data folder a delete takes this vault's zips and what a
    /// crash left half written or set aside, and leaves a zip of another
    /// vault in its folder as it is.
    #[test]
    fn the_backups_beside_the_data_folder_go_only_when_they_are_this_vaults() {
        for mode in [DeleteMode::None, DeleteMode::Keys] {
            let (_tmp, root, ours) = notes_with_backup();
            let (_other_tmp, _other, theirs) = notes_with_backup();
            let backups = root.backups_dir("notes").unwrap();
            let copied = backups.join("saves").join("theirs.zip");
            std::fs::copy(&theirs, &copied).unwrap();
            let rotating = backups.join("rotating");
            std::fs::create_dir_all(&rotating).unwrap();
            let partial = rotating.join("20260101000000-notes.zip.partial");
            let set_aside = backups.join("saves").join("named.zip.deleting");
            crate::host_fs::write(&partial, vec![5u8; 64]).unwrap();
            std::fs::copy(&ours, &set_aside).unwrap();
            let foreign = [
                "personal.partial",
                "personal.deleting",
                "20260101000000-other.zip.partial",
                "personal.zip.deleting",
            ];
            for name in foreign {
                std::fs::write(rotating.join(name), b"mine").unwrap();
            }
            delete(&root, mode, false).unwrap();
            for name in foreign {
                assert_eq!(std::fs::read(rotating.join(name)).unwrap(), b"mine");
            }
            for gone in [&ours, &partial, &set_aside] {
                assert!(!gone.host_exists(), "{mode:?} {gone:?}");
            }
            assert_eq!(
                crate::host_fs::read(&copied).unwrap(),
                crate::host_fs::read(&theirs).unwrap()
            );
            assert!(!root.vault_dir("notes").unwrap().host_exists());
        }
    }

    /// With nothing of the store left to name the vault, a Continue takes the
    /// zips of the identity its mark recorded.
    #[test]
    fn a_continue_takes_the_zips_of_the_identity_its_mark_recorded() {
        let (_tmp, root, ours) = notes_with_backup();
        let (_other_tmp, _other, theirs) = notes_with_backup();
        let copied = root
            .backups_dir("notes")
            .unwrap()
            .join("saves")
            .join("theirs.zip");
        std::fs::copy(&theirs, &copied).unwrap();
        let dir = root.vault_dir("notes").unwrap();
        let store = dir.join(STORE_DIR_NAME);
        let identity = crate::store::vault_identity(&store).unwrap();
        let mut settings = crate::settings::load_vault_settings(&dir).unwrap();
        settings.deleting = Some(VaultDeletingSection {
            overwrite: DeleteMode::None,
            outside_backups: false,
            identity: Some(identity),
        });
        crate::settings::save_vault_settings(&dir, &settings).unwrap();
        for sub in [HEADER_DIR_NAME, DATA_DIR_NAME] {
            crate::host_fs::remove_dir_all(store.join(sub)).unwrap();
        }
        assert_eq!(crate::store::vault_identity(&store), None);

        delete(&root, DeleteMode::None, false).unwrap();
        assert!(!ours.host_exists());
        assert!(copied.host_is_file());
        assert!(!dir.host_exists());
    }

    /// A zip a cut delete had begun to overwrite reads as no backup, and the
    /// record of the vault's zips may be gone: Continue still takes it, beside
    /// the data folder and in a row's folder, set aside before the first byte.
    #[test]
    fn a_continue_takes_the_zip_a_cut_delete_was_overwriting() {
        for in_a_row in [false, true] {
            let (_tmp, root) = notes();
            let drive = exact_tempdir();
            let row = drive.path();
            if in_a_row {
                let vault_dir = root.vault_dir("notes").unwrap();
                let mut settings = load_vault_settings(&vault_dir).unwrap();
                crate::test_support::backup_rows(&mut settings, &[row]);
                save_vault_settings(&vault_dir, &settings).unwrap();
            }
            let zip = saved_backup(&root);
            assert_eq!(zip.starts_with(row), in_a_row);
            let asked = VaultDeletingSection {
                outside_backups: true,
                ..choice(DeleteMode::All)
            };
            let backups = zip.parent().unwrap().parent().unwrap().to_path_buf();
            cut_in_the_second_pass(backups.clone());
            assert!(delete_vault(&root, "notes", asked, false, &test_job_id()).is_err());
            assert!(set_aside(&zip).host_is_file() && !zip.host_exists());

            let outcome = delete(&root, DeleteMode::None, false).unwrap();
            assert!(!backups.host_exists(), "in a row: {in_a_row}");
            let outside = match in_a_row {
                true => OutsideBackups::Removed,
                false => OutsideBackups::None,
            };
            assert_eq!(outcome.outside, outside);
            assert!(!root.vault_dir("notes").unwrap().host_exists());
        }
    }

    /// A zip whose name leaves no room for the one it is set aside under goes
    /// under its own.
    #[test]
    fn a_zip_with_no_room_to_be_set_aside_is_erased_under_its_name() {
        for mode in [DeleteMode::Keys, DeleteMode::All] {
            let (_tmp, root, zip) = notes_with_backup();
            let long = zip.with_file_name(format!("{}.zip", "a".repeat(250)));
            std::fs::rename(&zip, &long).unwrap();
            delete(&root, mode, false).unwrap();
            assert!(!root.backups_folder().host_exists(), "{mode:?}");
        }
    }

    /// The folder Upriv made in a row of the vault's own goes with it, once
    /// nothing but its file is in it and no other row leads there. While the
    /// settings of another vault do not read, a row of theirs may.
    #[test]
    fn the_empty_folders_of_the_vaults_own_rows_go_with_it() {
        use crate::folder_list::folder_file::{ensure, Kept};
        use crate::folder_list::ListKind;
        for other_reads in [true, false] {
            let (tmp, root) = notes();
            let (own, shared) = (tmp.path().join("own"), tmp.path().join("shared"));
            let vault_dir = root.vault_dir("notes").unwrap();
            let mut settings = load_vault_settings(&vault_dir).unwrap();
            crate::test_support::unlocked_rows(&mut settings, &[&own, &shared]);
            crate::test_support::backup_rows(&mut settings, &[&own]);
            save_vault_settings(&vault_dir, &settings).unwrap();
            let unlocked = |row: &Path| row.join(crate::folder_list::UNLOCKED_FOLDER_NAME);
            for row in [&own, &shared] {
                std::fs::create_dir(row).unwrap();
                crate::test_support::made_upriv_unlocked(&unlocked(row));
            }
            let backups = own.join("upriv-backups");
            let zips = backups.join("notes");
            crate::folder_list::backup_dirs::make_zips_dir(&zips, false).unwrap();
            ensure(&backups, ListKind::BackupFolder, Kept::default()).unwrap();
            let mut other = crate::test_support::quiet_settings("other", "Other");
            crate::test_support::unlocked_rows(&mut other, &[&shared]);
            create_vault(&root, other, b"pass-word-ok", FAST_KDF).unwrap();
            if !other_reads {
                let settings = vault_settings_path(root.vault_dir("other").unwrap());
                crate::host_fs::write(settings, b"format_version = 9\n").unwrap();
            }

            delete(&root, DeleteMode::Keys, false).unwrap();
            assert_eq!(unlocked(&own).exists(), !other_reads);
            assert_eq!(backups.exists(), !other_reads);
            assert!(unlocked(&shared).is_dir());
        }
    }

    /// The app's list leads to the same `upriv-backups`, so it stays when the
    /// vault goes, empty or with the backups the person kept.
    #[test]
    fn the_backups_folder_the_apps_list_shares_stays() {
        for takes_backups in [true, false] {
            let (tmp, root) = notes();
            let drive = tmp.path().join("drive");
            std::fs::create_dir(&drive).unwrap();
            crate::settings::update_app_settings(root.root(), |app| {
                let group = crate::folder_list::DeviceGroup::with_rows(&[&drive]);
                app.backup_folders.devices.set_here(group);
            })
            .unwrap();
            let vault_dir = root.vault_dir("notes").unwrap();
            let mut settings = load_vault_settings(&vault_dir).unwrap();
            crate::test_support::backup_rows(&mut settings, &[&drive]);
            save_vault_settings(&vault_dir, &settings).unwrap();
            crate::vault::save_backup_now(&root, "notes", &test_job_id()).unwrap();
            let listing = crate::vault::backup_listing(&root, "notes").unwrap();
            let on_drive = listing.sections.iter();
            let on_drive = on_drive.filter(|section| section.path.starts_with(&drive));
            assert_eq!(on_drive.count(), 1, "one folder, whichever list names it");

            let choice = VaultDeletingSection {
                outside_backups: takes_backups,
                ..choice(DeleteMode::Keys)
            };
            delete_vault(&root, "notes", choice, false, &test_job_id()).unwrap();
            let upriv_folder = drive.join("upriv-backups");
            assert!(upriv_folder
                .join(crate::folder_list::FOLDER_FILE_NAME)
                .is_file());
            assert_eq!(upriv_folder.join("notes").exists(), !takes_backups);
        }
    }

    /// The mark records the vault's identity, read before anything is
    /// erased, in every mode, also in the file a mode that overwrites leaves.
    #[test]
    fn the_mark_records_the_identity_in_every_mode() {
        for mode in [DeleteMode::None, DeleteMode::Keys, DeleteMode::All] {
            let (_tmp, root) = notes();
            let dir = root.vault_dir("notes").unwrap();
            let identity = crate::store::vault_identity(&dir.join(STORE_DIR_NAME));
            assert!(identity.is_some());
            cut_short(&root, mode);
            let mark = load_vault_settings(&dir).unwrap().deleting.unwrap();
            assert_eq!(mark.overwrite, mode);
            assert_eq!(mark.identity, identity, "{mode:?}");
        }
    }

    /// With its header gone the vault knows its zips by a blob's key copy;
    /// with no identity anywhere every backup in its folder goes.
    #[test]
    fn with_no_header_a_key_copy_names_the_zips_and_with_no_identity_all_go() {
        for blobs_left in [true, false] {
            let (_tmp, root, ours) = notes_with_backup();
            let (_other_tmp, _other, theirs) = notes_with_backup();
            let copied = root
                .backups_dir("notes")
                .unwrap()
                .join("saves")
                .join("theirs.zip");
            std::fs::copy(&theirs, &copied).unwrap();
            let store = root.vault_store_dir("notes").unwrap();
            crate::host_fs::remove_dir_all(store.join(HEADER_DIR_NAME)).unwrap();
            if !blobs_left {
                crate::host_fs::remove_dir_all(store.join(DATA_DIR_NAME)).unwrap();
            }
            delete(&root, DeleteMode::None, false).unwrap();
            assert!(!ours.host_exists());
            assert_eq!(copied.host_exists(), blobs_left, "{blobs_left}");
        }
    }

    /// A zip a newer Upriv wrote among the vault's backups in the data folder
    /// refuses the delete before anything is marked.
    #[test]
    fn a_newer_zip_beside_the_data_folder_refuses_the_delete() {
        let (_tmp, root, zip) = notes_with_backup();
        crate::test_support::make_backup_too_new(&zip);
        assert!(matches!(
            delete(&root, DeleteMode::Keys, false),
            Err(UprivError::FileTooNew { .. })
        ));
        assert!(!is_deleting(&root.vault_dir("notes").unwrap()));
        assert!(zip.host_is_file());
    }

    /// A zip beside the data folder that cannot be removed stops the delete:
    /// the mark stays, and Continue ends it.
    #[cfg(unix)]
    #[test]
    fn a_backup_that_cannot_be_removed_stops_the_delete_and_continue_ends_it() {
        use std::os::unix::fs::PermissionsExt;
        if crate::test_support::running_as_root() {
            return;
        }
        let (_tmp, root, zip) = notes_with_backup();
        let saves = zip.parent().unwrap().to_path_buf();
        std::fs::set_permissions(&saves, std::fs::Permissions::from_mode(0o500)).unwrap();
        let stopped = delete(&root, DeleteMode::None, false);
        std::fs::set_permissions(&saves, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(stopped.is_err());
        let dir = root.vault_dir("notes").unwrap();
        assert!(is_deleting(&dir));
        assert!(zip.host_is_file());

        delete(&root, DeleteMode::None, false).unwrap();
        assert!(!zip.host_exists());
        assert!(!dir.host_exists());
        assert!(!root.backups_folder().host_exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_file_that_cannot_be_written_stops_the_delete_and_keeps_its_mark() {
        use std::os::unix::fs::PermissionsExt;
        if crate::test_support::running_as_root() {
            return;
        }
        let (_tmp, root) = notes();
        let blob = blobs(&root).remove(0);
        std::fs::set_permissions(&blob, std::fs::Permissions::from_mode(0o444)).unwrap();
        assert!(delete(&root, DeleteMode::Keys, false).is_err());
        let dir = root.vault_dir("notes").unwrap();
        assert!(is_deleting(&dir));
        assert!(blob.host_is_file());

        std::fs::set_permissions(&blob, std::fs::Permissions::from_mode(0o644)).unwrap();
        delete(&root, DeleteMode::Keys, false).unwrap();
        assert!(!dir.host_exists());
    }

    #[test]
    fn an_empty_vault_folder_does_not_block_a_create_of_its_id() {
        let (_tmp, root) = data_folder_with(&[]);
        let dir = root.vault_dir("notes").unwrap();
        crate::host_fs::create_dir_all(&dir).unwrap();
        assert!(!crate::settings::known_vault_ids(&root)
            .unwrap()
            .contains("notes"));
        create_vault(&root, quiet_settings("notes", "Notes"), PW, FAST_KDF).unwrap();
        assert!(crate::settings::load_vault_settings(&dir).is_ok());
    }

    #[test]
    fn delete_refuses_when_another_process_holds_the_lock_and_leaves_no_mark() {
        let (_tmp, root) = notes();
        let lock_path = root.runtime_lock_path("notes").unwrap();
        let _lock = crate::lockfile::held_by_another_process(&lock_path);
        let err = delete(&root, DeleteMode::Keys, false).unwrap_err();
        assert!(matches!(err, UprivError::VaultOpenElsewhere(_)));
        let dir = root.vault_dir("notes").unwrap();
        assert!(dir.host_is_dir());
        assert!(!is_deleting(&dir));
    }

    /// A record a newer Upriv wrote refuses the delete before its mark, and
    /// stays; one that does not parse lets it go on.
    #[test]
    fn a_newer_record_refuses_the_delete_and_one_that_does_not_parse_does_not() {
        let (_tmp, root) = notes();
        let dir = root.vault_dir("notes").unwrap();
        let record = persistence_path(&dir);
        let newer = r#"{"format_version":2}"#;
        crate::host_fs::write(&record, newer).unwrap();
        let err = delete(&root, DeleteMode::Keys, false).unwrap_err();
        assert!(matches!(
            err,
            UprivError::FileTooNew {
                file: crate::settings::tolerant::FileKind::Persistence,
                format_version: 2
            }
        ));
        assert!(!is_deleting(&dir));
        assert_eq!(crate::host_fs::read_to_string(&record).unwrap(), newer);

        crate::host_fs::write(&record, "not json").unwrap();
        delete(&root, DeleteMode::Keys, false).unwrap();
        assert!(!dir.host_exists());
    }

    #[test]
    fn delete_refuses_while_export_or_a_change_holds_the_vault() {
        let (_tmp, root) = notes();
        let dir = root.vault_dir("notes").unwrap();
        let _hold = crate::session::PreparingGuard::enter_exclusive(&dir).expect("hold");
        let err = delete(&root, DeleteMode::Keys, false).unwrap_err();
        assert!(matches!(err, UprivError::VaultSettingsBusy { .. }));
        assert!(dir.host_is_dir());
        assert!(!is_deleting(&dir));
    }

    #[test]
    fn delete_refuses_while_another_device_has_plain_text_of_the_vault() {
        let (_tmp, root) = notes();
        let laptop = crate::device::DeviceId::from_machine_id(b"laptop")
            .as_str()
            .to_string();
        let elsewhere = crate::runtime_state::PlainRecord {
            device: laptop.clone(),
            ..crate::runtime_state::PlainRecord::written_here(
                "/media/usb/upriv-unlocked/notes".into(),
                false,
                "token".into(),
                "0123456789abcdef0123456789abcdef".into(),
            )
        };
        crate::runtime_state::adopt_plain_record(&root, "notes", elsewhere).unwrap();

        let err = delete(&root, DeleteMode::Keys, false).unwrap_err();
        assert!(matches!(
            err,
            UprivError::VaultPlainElsewhere { ref device, ref path, .. }
                if *device == laptop && path == "/media/usb/upriv-unlocked/notes"
        ));
        assert!(root.vault_dir("notes").unwrap().host_is_dir());
        assert_eq!(
            crate::runtime_state::plain_records(&root, "notes")
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn a_recorded_delete_reads_its_mode_and_a_mode_it_does_not_know_as_keys() {
        let (_tmp, root) = notes();
        let dir = root.vault_dir("notes").unwrap();
        let path = vault_settings_path(&dir);
        let toml = crate::host_fs::read_to_string(&path).unwrap();
        for (deleting, mode) in [
            (
                "outside_backups = true\noverwrite = \"all\"\n",
                DeleteMode::All,
            ),
            ("outside_backups = true\n", DeleteMode::Keys),
            (
                "outside_backups = true\noverwrite = \"shred\"\n",
                DeleteMode::Keys,
            ),
        ] {
            crate::host_fs::write(&path, format!("{toml}\n[deleting]\n{deleting}")).unwrap();
            let recorded = load_vault_settings(&dir).unwrap().deleting.unwrap();
            assert_eq!(recorded.overwrite, mode, "{deleting}");
            assert!(recorded.outside_backups);
        }
    }

    #[cfg(unix)]
    #[test]
    fn delete_refuses_a_symlinked_vault_directory() {
        let (_tmp, root) = notes();
        let real_vault = root.vault_dir("notes").unwrap();
        let alias = root.vault_dir("alias").unwrap();
        std::os::unix::fs::symlink(&real_vault, &alias).unwrap();

        let err = delete_as(
            &root,
            "alias",
            VaultDeletingSection {
                outside_backups: false,
                overwrite: DeleteMode::All,
                identity: None,
            },
            false,
            &Job::untracked(),
        )
        .unwrap_err();
        assert!(matches!(err, UprivError::VaultNotFound(_)));
        assert!(real_vault.host_is_dir());
        assert!(vault_settings_path(&real_vault).host_exists());
    }
}
