//! Where a vault's backups go on this device, and whether a folder can take
//! one now.
//!
//! A folder can be a drive that is unplugged, full, read-only, or a network
//! share that stopped answering. Each check has its own limit
//! ([`crate::folder_probe`]), so one stuck drive never holds up the rest.
//! Upriv uses the first folder of the list that works, asked again at each
//! backup: a drive that was away takes the next backup once it is back.

use std::collections::HashMap;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::device::{this_device, DeviceSystem};
use crate::error::{Result, UprivError};
use crate::folder_list::backup::{self, AppBackupFolders, BackupPlace, VaultBackupChoice};
use crate::folder_list::backup_dirs::remove_empty_zips_dirs;
use crate::folder_list::folder_file::{
    claim, folder_id, remove_if_only_file, FolderFile, Kept, NewerFile, OtherFolder,
};
use crate::folder_list::moved::{find_moved, SlowDrives, Sought};
use crate::folder_list::{
    real_path_issue, DeviceGroups, ListKind, PlacedRow, Row, BACKUPS_FOLDER_NAME,
};
use crate::folder_probe::{
    can_hold_name, probe_writable, room_for, within_limit, within_limit_unless, CheckKind,
    FolderState, FOLDER_STATUS_CHECK_LIMIT,
};
use crate::host_fs::{entry_kind, real_place, HostFsQuery};
use crate::paths::DataFolder;
use crate::settings::{load_app_settings_at, load_vault_settings};

use super::named_folders::NamedFolders;
use super::persistence::{
    load_vault_persistence, load_vault_persistence_readonly, update_vault_persistence,
    BackupFolderRef, VaultPersistence,
};

/// What decides where a vault's backups go. A settings file that cannot be
/// read means the data folder, the one place that always exists.
struct BackupLists {
    app: AppBackupFolders,
    vault: DeviceGroups<VaultBackupChoice>,
    /// The folders that still have the name of an earlier id of the vault.
    waiting: Vec<BackupFolderRef>,
}

fn backup_lists(root: &DataFolder, vault_id: &str, vault_dir: &Path) -> BackupLists {
    BackupLists {
        app: load_app_settings_at(root.root())
            .map(|loaded| loaded.settings.backup_folders)
            .unwrap_or_default(),
        vault: load_vault_settings(vault_dir)
            .map(|settings| settings.backup.devices)
            .unwrap_or_default(),
        waiting: load_vault_persistence_readonly(vault_dir)
            .ok()
            .flatten()
            .map(|saved| saved.waiting_here(vault_id).cloned().collect())
            .unwrap_or_default(),
    }
}

/// A choice of the backup chain, resolved for one vault.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct BackupTarget {
    pub place: BackupPlace,
    /// The folder that must be there: a row's, which is never made, or the
    /// data folder.
    pub base: PathBuf,
    /// The folder that holds this vault's zips.
    pub dir: PathBuf,
    /// The `upriv-backups` that holds `dir`, with its folder file.
    pub upriv_folder: PathBuf,
    /// The data folder's own `upriv-backups`, Default folder's.
    default_folder: PathBuf,
    /// The row's drive has another letter or mount point: `base`, `dir`, and
    /// `upriv_folder` are where it is now.
    pub moved: bool,
}

impl BackupTarget {
    pub(super) fn of(place: BackupPlace, vault_dir: &Path, vault_id: &str) -> Self {
        let default = crate::paths::default_backup_folder(vault_dir);
        let default_folder = backup::upriv_folder_of(&default).to_path_buf();
        let (upriv_folder, base, dir) = match (place.upriv_folder(), place.row_folder()) {
            (Some(upriv_folder), Some(base)) => {
                let dir = upriv_folder.join(vault_id);
                (upriv_folder, base, dir)
            }
            _ => {
                // The folder that holds `.upriv`.
                let base = default_folder.parent().unwrap_or(&default).to_path_buf();
                (default_folder.clone(), base, default)
            }
        };
        Self {
            place,
            base,
            dir,
            upriv_folder,
            default_folder,
            moved: false,
        }
    }

    /// This target while its folder is one of `waiting`: a renamed vault's
    /// backups stay where they are, also the next one, until the folder takes
    /// the name of the vault's id. So no second folder is made beside it. The
    /// default folder takes that name with the rename itself.
    fn or_waiting(mut self, waiting: &[BackupFolderRef]) -> Self {
        if self.is_default() {
            return self;
        }
        let at = |folder: &BackupFolderRef| self.upriv_folder.join(folder.vault_folder_name());
        let same_id =
            |folder: &BackupFolderRef| self.id().is_some() && self.id() == folder.id.as_deref();
        let there = waiting
            .iter()
            .find(|folder| same_id(folder) || folder.is_at(&at(folder), self.id()))
            .map(at);
        if let Some(dir) = there {
            self.dir = dir;
        }
        self
    }

    /// An app row for every vault: its whole `upriv-backups`.
    pub(super) fn of_every_vault(row: Row, root: &DataFolder) -> Self {
        let place = BackupPlace::AppRow(PlacedRow::unplaced(row));
        let upriv_folder = place.upriv_folder().unwrap_or_default();
        Self {
            base: place.row_folder().unwrap_or_default(),
            dir: upriv_folder.clone(),
            upriv_folder,
            default_folder: root.root().join(BACKUPS_FOLDER_NAME),
            place,
            moved: false,
        }
    }

    pub(super) fn is_default(&self) -> bool {
        self.place == BackupPlace::Default
    }

    /// The name of the vault's own folder. `None` for a target of every vault.
    fn vault_folder_name(&self) -> Option<&str> {
        let every_vault = self.upriv_folder == self.dir;
        self.dir.file_name()?.to_str().filter(|_| !every_vault)
    }

    /// The ID of the row's folder, as the row keeps it.
    pub(super) fn id(&self) -> Option<&str> {
        self.place.row()?.id.as_deref()
    }

    /// This target at `upriv_folder`, the `upriv-backups` of the row, found on
    /// another drive letter or mount point.
    fn moved_to(&self, upriv_folder: PathBuf) -> Self {
        let name = self.vault_folder_name();
        // The row's folder is what holds it, or the folder itself.
        let itself = self.upriv_folder == self.base;
        let base = upriv_folder.parent().filter(|_| !itself);
        Self {
            dir: name.map_or_else(|| upriv_folder.clone(), |name| upriv_folder.join(name)),
            base: base.unwrap_or(&upriv_folder).to_path_buf(),
            upriv_folder,
            default_folder: self.default_folder.clone(),
            place: self.place.clone(),
            moved: true,
        }
    }

    /// Where the folder of this target is, when it is not at its saved path
    /// and the ID its row kept finds it on another drive. `chain` holds the
    /// choices whose folders it is not taken for. One that kept the same ID,
    /// in the app's list and in the vault's, names this same folder.
    fn found_elsewhere(&self, chain: &[BackupTarget]) -> Option<Self> {
        let id = self.id()?;
        if crate::host_fs::is_bridge_path(&self.upriv_folder) {
            return None;
        }
        let taken: Vec<PathBuf> = chain
            .iter()
            .filter(|other| other.id() != Some(id))
            .map(|other| other.upriv_folder.clone())
            .collect();
        let sought = Sought {
            path: &crate::host_fs::path_text(&self.upriv_folder),
            system: DeviceSystem::current(),
            id,
        };
        find_moved(&sought, &taken, SlowDrives::Later).map(|found| self.moved_to(found))
    }
}

/// The folders this vault's backups may go to on this device, first to last.
pub(super) fn targets(root: &DataFolder, vault_id: &str, vault_dir: &Path) -> Vec<BackupTarget> {
    let mut lists = backup_lists(root, vault_id, vault_dir);
    crate::folder_list::session::prioritize(root.root(), None, &mut lists.app.devices);
    crate::folder_list::session::prioritize(root.root(), Some(vault_id), &mut lists.vault);
    targets_of(
        &lists.app,
        &lists.vault,
        &lists.waiting,
        vault_id,
        vault_dir,
    )
}

/// [`targets`] by lists already read, and the folders of the vault that are
/// `waiting` for a rename.
pub(super) fn targets_of(
    app: &AppBackupFolders,
    vault: &DeviceGroups<VaultBackupChoice>,
    waiting: &[BackupFolderRef],
    vault_id: &str,
    vault_dir: &Path,
) -> Vec<BackupTarget> {
    let default = crate::paths::default_backup_folder(vault_dir);
    backup::chain(backup::upriv_folder_of(&default), app, vault, this_device())
        .into_iter()
        .map(|place| BackupTarget::of(place, vault_dir, vault_id).or_waiting(waiting))
        .collect()
}

/// The target at `at` of `chain` where its folder is now, and whether it can
/// take a zip of `needed` bytes. The saved path comes first, whatever its
/// folder holds. Each folder is asked within `limit`, and the wait ends once
/// `stopped` says so.
pub(super) fn reach(
    chain: &[BackupTarget],
    at: usize,
    needed: Option<u64>,
    limit: Duration,
    stopped: &dyn Fn() -> bool,
) -> (BackupTarget, FolderState) {
    let target = &chain[at];
    let state = check_target(target, needed, limit, stopped);
    if !matches!(state, FolderState::Missing | FolderState::UprivFolderGone) {
        return (target.clone(), state);
    }
    match target.found_elsewhere(chain) {
        Some(found) => {
            let state = check_target(&found, needed, limit, stopped);
            (found, state)
        }
        None => (target.clone(), state),
    }
}

/// The name the lists keep of each folder Upriv made, by its ID, whichever
/// device's list it is in.
pub(super) fn kept_names(root: &DataFolder, vault_dir: &Path) -> HashMap<String, String> {
    let app = load_app_settings_at(root.root()).map(|loaded| loaded.settings.backup_folders);
    let vault = load_vault_settings(vault_dir).map(|settings| settings.backup.devices);
    let app = app.unwrap_or_default().devices.0.into_values();
    let vault = vault.unwrap_or_default().0.into_values();
    let rows = vault
        .flat_map(|group| group.rows)
        .chain(app.flat_map(|group| group.rows));
    let mut names = HashMap::new();
    for row in rows.filter(|row| !row.name.is_empty()) {
        if let Some(id) = row.id {
            names.entry(id).or_insert(row.name);
        }
    }
    names
}

/// The folder the next backup of a vault goes to ([`folder_in_use`]).
pub(super) struct InUse {
    pub target: BackupTarget,
    pub state: FolderState,
    /// The folders above it in the list that do not answer.
    pub away: Vec<BackupTarget>,
}

/// The first folder of the list that can take a zip of the vault now, each
/// asked within `limit`. When none can, the first of the list, with what is
/// wrong with it.
pub(super) fn folder_in_use(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
    limit: Duration,
    stopped: &dyn Fn() -> bool,
) -> InUse {
    let chain = targets(root, vault_id, vault_dir);
    let mut away = Vec::new();
    if let [only] = chain.as_slice() {
        // The default folder alone: nothing to choose between.
        return InUse {
            target: only.clone(),
            state: FolderState::Ok,
            away,
        };
    }
    let needed = zip_bytes_of(vault_dir, vault_id);
    let mut first = None;
    for at in 0..chain.len() {
        let (target, state) = reach(&chain, at, needed, limit, stopped);
        if state.is_ok() {
            return InUse {
                target,
                state,
                away,
            };
        }
        if state.is_away() {
            away.push(target.clone());
        }
        first.get_or_insert((target, state));
    }
    let (target, state) = first.expect("the default folder always has a place");
    InUse {
        target,
        state,
        away,
    }
}

/// Whether `target` can take a zip of `needed` bytes now, within `limit`. The
/// folder of a row is never made; what Upriv makes in it is made by the
/// write, as `upriv-backups/<id>/` is beside the data folder's `.upriv`:
/// until it is there, the folder that will hold it is checked. A row whose
/// folder Upriv used before and that is gone is a drive that is away, or was
/// deleted: Upriv makes none in its place until the person starts over there.
/// A row's folder may be a link, to where the list's rules let one be.
pub(super) fn check_target(
    target: &BackupTarget,
    needed: Option<u64>,
    limit: Duration,
    stopped: &dyn Fn() -> bool,
) -> FolderState {
    let row = target.place.row();
    if row.is_some_and(|row| !row.usable(this_device(), ListKind::BackupFolder)) {
        return FolderState::Refused;
    }
    let made_before = target.id().map(|_| target.upriv_folder.clone());
    let (base, dir) = (target.base.clone(), target.dir.clone());
    let of_row = row.map(|_| (target.upriv_folder.clone(), target.default_folder.clone()));
    let name = target.vault_folder_name().map(str::to_owned);
    // One row takes the zips of several vaults, each of its own size.
    let kind = CheckKind::of(
        "backup_target",
        format!("{dir:?} {made_before:?} {needed:?}"),
    );
    within_limit_unless(&target.base, kind, limit, stopped, move || {
        // A writable probe itself creates a file, so validate the chain first.
        match super::backup::check_backup_dirs(&dir) {
            Ok(()) => {}
            Err(UprivError::Io(error)) => return FolderState::of_io(&error),
            Err(_) => return FolderState::Refused,
        }
        if !base.host_is_dir() {
            return FolderState::Missing;
        }
        if of_row.is_some_and(|(upriv_folder, default_folder)| {
            real_path_issue(ListKind::BackupFolder, &upriv_folder).is_some()
                || real_place(&upriv_folder) == real_place(&default_folder)
        }) {
            return FolderState::Refused;
        }
        if made_before.is_some_and(|upriv_folder| !upriv_folder.host_is_dir()) {
            return FolderState::UprivFolderGone;
        }
        if name.is_some_and(|name| !can_hold_name(&base, &name)) {
            return FolderState::NamesUnsupported;
        }
        let into = if dir.host_is_dir() { &dir } else { &base };
        let state = probe_writable(into);
        match needed {
            Some(bytes) if state.is_ok() => room_for(into, bytes),
            _ => state,
        }
    })
    .unwrap_or(FolderState::NotResponding)
}

/// The `upriv-backups` of `target`, made when it is not there, and its file,
/// for the zip about to be written. `None` when the file could not be read or
/// written: it only helps to find and name the folder later, so nothing here
/// holds up a backup.
pub(super) fn ready_upriv_folder(
    target: &BackupTarget,
    chain: &[BackupTarget],
) -> Option<FolderFile> {
    super::backup::check_backup_dirs(&target.dir).ok()?;
    crate::host_fs::create_dir_all_private(&target.upriv_folder).ok()?;
    // A row Upriv used keeps the ID it found there. The default folder's is
    // only in its file.
    let others: Vec<OtherFolder> = chain
        .iter()
        .filter(|other| other.place != target.place)
        .filter(|other| other.is_default() || other.id().is_some())
        .map(|other| (other.upriv_folder.clone(), other.id().map(str::to_string)))
        .collect();
    let kept = target.place.row().map(Kept::of).unwrap_or_default();
    claim(&target.upriv_folder, ListKind::BackupFolder, kept, &others)
}

/// Point each folder this device recorded in `saved`, the record of the vault
/// at `vault_dir`, or the one of them `only` names, at where it is now: its
/// drive has another letter or mount point, or it already has the name of a
/// rename it was waiting for. Returns the new path of each one that moved, by
/// reference. A folder that is at its
/// recorded path stays there, unless another folder with an ID of its own
/// took that path and the recorded one is found elsewhere.
pub(super) fn follow_moved_folders(
    saved: &mut VaultPersistence,
    vault_dir: &Path,
    only: Option<&str>,
) -> HashMap<String, String> {
    let mut moved = HashMap::new();
    let Some(vault_id) = vault_dir.file_name().and_then(|id| id.to_str()) else {
        return moved;
    };
    for folder in &mut saved.backup_folders {
        if !folder.is_this_devices() || only.is_some_and(|only| folder.reference != only) {
            continue;
        }
        let Some(dir) = folder.candidate() else {
            continue;
        };
        let elsewhere = found_on_another_drive(&dir, folder.id.as_deref());
        let now = elsewhere.as_deref().unwrap_or(&dir);
        let renamed = folder
            .waits_for(vault_id)
            .then(|| renamed_already(now, folder.id.as_deref(), vault_id))
            .flatten();
        if let Some(now) = renamed.or(elsewhere) {
            folder.path = crate::host_fs::path_text(&now);
            moved.insert(folder.reference.clone(), folder.path.clone());
        }
    }
    moved
}

/// Where the vault's folder `dir` is, when its drive has another letter or
/// mount point and `id`, the ID of the folder Upriv made there, finds it.
fn found_on_another_drive(dir: &Path, id: Option<&str>) -> Option<PathBuf> {
    let id = id.filter(|_| !crate::host_fs::is_bridge_path(dir))?;
    let upriv_folder = backup::upriv_folder_of(dir);
    if !away_or_another(upriv_folder, id) {
        return None;
    }
    let sought = Sought {
        path: &crate::host_fs::path_text(upriv_folder),
        system: DeviceSystem::current(),
        id,
    };
    let found = find_moved(&sought, &[], SlowDrives::Later)?;
    Some(match dir.strip_prefix(upriv_folder) {
        Ok(rest) if !rest.as_os_str().is_empty() => found.join(rest),
        _ => found,
    })
}

/// The folder of the vault `vault_id` beside `dir`, the one of an earlier id
/// of it, when `dir` is gone and nothing waits for a rename there: another
/// device renamed it, or this one did and ended before its record said so, or
/// somebody deleted it. The last is told from a drive that is away by the ID
/// of the folder that holds both.
fn renamed_already(dir: &Path, id: Option<&str>, vault_id: &str) -> Option<PathBuf> {
    let upriv_folder = backup::upriv_folder_of(dir).to_path_buf();
    let renamed = upriv_folder.join(vault_id);
    let (from, to) = (dir.to_path_buf(), renamed.clone());
    let recorded = id.map(str::to_string);
    let kind = CheckKind::of("backup_folder_renamed", format!("{from:?} {to:?}"));
    let check = move || {
        let is_gone = entry_kind(&from).is_err_and(|error| error.kind() == ErrorKind::NotFound);
        if !is_gone {
            return false;
        }
        let found = folder_id(&upriv_folder).ok().flatten();
        match (&recorded, &found) {
            (Some(recorded), Some(found)) => recorded == found,
            _ => to.host_is_dir(),
        }
    };
    within_limit(
        backup::upriv_folder_of(dir),
        kind,
        FOLDER_STATUS_CHECK_LIMIT,
        check,
    )
    .unwrap_or(false)
    .then_some(renamed)
}

/// `upriv_folder` is gone, or holds the ID of another folder. One that does not
/// answer, or whose ID does not read, says nothing.
pub(super) fn away_or_another(upriv_folder: &Path, id: &str) -> bool {
    let (at, id) = (upriv_folder.to_path_buf(), id.to_string());
    let kind = CheckKind::of("backup_upriv_folder", id.as_str());
    within_limit(
        upriv_folder,
        kind,
        FOLDER_STATUS_CHECK_LIMIT,
        move || match folder_id(&at) {
            Ok(found) => found.is_some_and(|found| found != id),
            Err(_) => !at.host_exists(),
        },
    )
    .unwrap_or(false)
}

/// The record of the vault at `vault_dir`, with each folder this device wrote
/// to, or the one `only` names, at its path of now ([`follow_moved_folders`]),
/// kept in the record on the disk too.
pub(super) fn load_persistence_following(
    vault_dir: &Path,
    only: Option<&str>,
) -> Result<Option<VaultPersistence>> {
    let Some(mut saved) = load_vault_persistence(vault_dir)? else {
        return Ok(None);
    };
    let moved = follow_moved_folders(&mut saved, vault_dir, only);
    if !moved.is_empty() {
        let _ = update_vault_persistence(vault_dir, &saved.vault_id, |saved| {
            for folder in &mut saved.backup_folders {
                if let Some(path) = moved.get(&folder.reference) {
                    folder.path.clone_from(path);
                }
            }
        });
    }
    Ok(Some(saved))
}

/// Remove what is empty of `dir`, a vault's backup folder in a row: its
/// `rotating/` and `saves/`, itself, then the folder Upriv made in the row,
/// unless one of the `named` folders. A folder that holds anything of the
/// person's stays, and so does a link.
pub(super) fn remove_if_empty(dir: &Path, named: &NamedFolders) {
    let is_folder = |path: &Path| {
        crate::host_fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().host_is_dir())
    };
    let upriv_folder = backup::upriv_folder_of(dir);
    if is_folder(dir) {
        remove_empty_zips_dirs(dir);
        let _ = crate::host_fs::remove_dir(dir);
    }
    if is_folder(upriv_folder) && !named.hold(upriv_folder) {
        remove_if_only_file(upriv_folder, NewerFile::Keep);
    }
}

/// Whether the zips in `dir` can be read now: a listing of a folder that is
/// not in use, within `limit`.
pub(super) fn check_readable(dir: &Path, limit: Duration) -> FolderState {
    let target = dir.to_path_buf();
    within_limit(
        dir,
        "backup_readable",
        limit,
        move || match crate::host_fs::entry_kind(&target) {
            Ok(crate::host_fs::EntryKind::Dir) => FolderState::Ok,
            Ok(_) => FolderState::Missing,
            Err(error) => FolderState::of_io(&error),
        },
    )
    .unwrap_or(FolderState::NotResponding)
}

/// Size of the next zip of the vault `vault_id`.
pub(super) fn zip_bytes_of(vault_dir: &Path, vault_id: &str) -> Option<u64> {
    super::zip_io::store_zip_bytes(
        &vault_dir.join(crate::paths::STORE_DIR_NAME),
        &super::zip_io::StoreEnvelope::backup(vault_id),
    )
    .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(target: &BackupTarget, needed: Option<u64>) -> FolderState {
        check_target(target, needed, FOLDER_STATUS_CHECK_LIMIT, &|| false)
    }

    fn row_target(row: &Path, vault_dir: &Path) -> BackupTarget {
        BackupTarget::of(
            BackupPlace::AppRow(PlacedRow::unplaced(Row {
                number: 1,
                name: String::new(),
                path: row.display().to_string(),
                id: None,
            })),
            vault_dir,
            "notes",
        )
    }

    #[test]
    fn a_writable_row_is_ok_and_keeps_no_probe_file() {
        let tmp = tempfile::tempdir().unwrap();
        let target = row_target(tmp.path(), tmp.path());
        assert_eq!(check(&target, None), FolderState::Ok);
        assert_eq!(crate::host_fs::read_dir(tmp.path()).unwrap().count(), 0);
        assert!(!target.dir.host_exists());
    }

    #[test]
    fn a_row_that_is_gone_is_missing_and_never_made() {
        let tmp = tempfile::tempdir().unwrap();
        let gone = tmp.path().join("unplugged");
        let target = row_target(&gone, tmp.path());
        assert_eq!(check(&target, None), FolderState::Missing);
        assert!(!gone.host_exists());
    }

    /// A phone's picked folder that was deleted, or whose drive is away: every
    /// operation in it fails.
    #[cfg(unix)]
    #[test]
    fn a_picked_folder_that_does_not_answer_is_missing() {
        use std::sync::{atomic::Ordering, Arc};
        const TREE: &str = "content://test/tree/backup-row-away";
        let dir = tempfile::tempdir().unwrap();
        let bridge = Arc::new(crate::host_fs::test_bridge::TempBridge::new(dir.path()));
        let row = crate::host_fs::mount_tree(TREE, bridge.clone());
        let target = row_target(&row, dir.path());
        assert_eq!(check(&target, None), FolderState::Ok);
        bridge.unreachable.store(true, Ordering::Relaxed);
        assert_eq!(check(&target, None), FolderState::Missing);
        crate::host_fs::unmount_tree(TREE);
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_of_backups_that_cannot_be_read_says_why() {
        use std::os::unix::fs::PermissionsExt;
        if crate::test_support::running_as_root() {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let target = row_target(tmp.path(), tmp.path());
        crate::host_fs::create_dir_all(&target.dir).unwrap();
        let mode = |mode| {
            let permissions = std::fs::Permissions::from_mode(mode);
            std::fs::set_permissions(&target.upriv_folder, permissions).unwrap();
        };
        mode(0);
        let state = check(&target, None);
        mode(0o700);
        assert_eq!(state, FolderState::NoPermission);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_in_the_place_of_a_folder_upriv_makes_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let target = row_target(tmp.path(), tmp.path());
        std::os::unix::fs::symlink(elsewhere.path(), &target.upriv_folder).unwrap();
        assert_eq!(check(&target, None), FolderState::Refused);
    }

    #[test]
    fn a_zip_larger_than_the_free_space_has_no_room() {
        let tmp = tempfile::tempdir().unwrap();
        let target = row_target(tmp.path(), tmp.path());
        assert_eq!(check(&target, Some(u64::MAX)), FolderState::NoRoom);
    }

    /// One row takes the zips of several vaults, asked about at the same time.
    #[test]
    fn a_vault_with_no_room_in_a_row_says_nothing_for_another() {
        let tmp = tempfile::tempdir().unwrap();
        let target = row_target(tmp.path(), tmp.path());
        std::thread::scope(|scope| {
            for (needed, state) in [(u64::MAX, FolderState::NoRoom), (1, FolderState::Ok)] {
                let target = &target;
                scope.spawn(move || {
                    for _ in 0..50 {
                        assert_eq!(check(target, Some(needed)), state);
                    }
                });
            }
        });
    }

    #[test]
    fn a_folder_asked_about_by_two_ids_answers_each() {
        let tmp = tempfile::tempdir().unwrap();
        let id = claim(tmp.path(), ListKind::BackupFolder, Kept::default(), &[])
            .unwrap()
            .id;
        let other = "0".repeat(32);
        std::thread::scope(|scope| {
            for (asked, another) in [(id.as_str(), false), (other.as_str(), true)] {
                let folder = tmp.path();
                scope.spawn(move || {
                    for _ in 0..200 {
                        assert_eq!(away_or_another(folder, asked), another);
                    }
                });
            }
        });
    }

    #[test]
    fn the_cleanup_removes_only_an_empty_folder_and_never_one_a_row_names() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let drive = crate::test_support::exact_tempdir();
        let upriv_folder = drive.path().join("upriv-backups");
        let dir = upriv_folder.join("notes");
        for saved in [false, true] {
            crate::folder_list::backup_dirs::make_zips_dir(&dir, saved).unwrap();
        }
        claim(&upriv_folder, ListKind::BackupFolder, Kept::default(), &[]).unwrap();
        crate::host_fs::write(dir.join("other.txt"), b"not ours").unwrap();
        let named = NamedFolders::no_backups();
        remove_if_empty(&dir, &named);
        assert!(dir.host_exists(), "a folder that holds anything stays");
        crate::host_fs::remove_file(dir.join("other.txt")).unwrap();

        crate::settings::app_settings::update_app_settings(root.root(), |settings| {
            let rows = crate::folder_list::DeviceGroup::with_rows(&[drive.path()]);
            settings.backup_folders.devices.set_here(rows);
        })
        .unwrap();
        remove_if_empty(&dir, &NamedFolders::backups(&root, "other"));
        assert!(!dir.host_exists());
        assert!(upriv_folder.host_exists(), "a row still leads to it");

        remove_if_empty(&dir, &named);
        assert!(!upriv_folder.host_exists());
        assert!(drive.path().host_exists());
    }

    #[test]
    fn a_row_the_rules_refuse_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let inside = tmp.path().join("upriv-unlocked").join("Notes");
        let target = row_target(&inside, tmp.path());
        assert_eq!(check(&target, None), FolderState::Refused);
    }

    /// `row_target` of a link to `folder`, which is made, in a data folder.
    #[cfg(unix)]
    fn linked_target(root: &DataFolder, folder: &Path) -> (tempfile::TempDir, BackupTarget) {
        let links = tempfile::tempdir().unwrap();
        crate::host_fs::create_dir_all(folder).unwrap();
        let link = links.path().join("link");
        std::os::unix::fs::symlink(folder, &link).unwrap();
        let target = row_target(&link, &root.vault_dir("notes").unwrap());
        (links, target)
    }

    #[cfg(unix)]
    #[test]
    fn a_row_that_is_a_link_takes_backups_where_it_leads() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let drive = tempfile::tempdir().unwrap();
        let (_links, target) = linked_target(&root, &drive.path().join("Backups"));
        assert_eq!(check(&target, None), FolderState::Ok);
        ready_upriv_folder(&target, &[]).unwrap();
        assert!(drive.path().join("Backups/upriv-backups").is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_where_no_backup_goes_is_refused() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let drive = tempfile::tempdir().unwrap();
        for folder in [
            root.vaults_dir(),
            drive.path().join("upriv-unlocked/notes"),
            drive.path().join("upriv-backups/notes"),
            // What Default folder names.
            root.root().to_path_buf(),
            root.root().join("upriv-backups"),
        ] {
            let (links, target) = linked_target(&root, &folder);
            assert_eq!(check(&target, None), FolderState::Refused, "{folder:?}");
            // Nor by a folder above it.
            let above = links.path().join("above");
            std::os::unix::fs::symlink(folder.parent().unwrap(), &above).unwrap();
            let row = above.join(folder.file_name().unwrap());
            let target = row_target(&row, &root.vault_dir("notes").unwrap());
            assert_eq!(check(&target, None), FolderState::Refused, "{row:?}");
        }
    }
}
