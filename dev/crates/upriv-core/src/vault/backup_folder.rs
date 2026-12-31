//! Where a vault's backups go on this device, and whether a folder can take
//! one now.
//!
//! A folder can be a drive that is unplugged, full, read-only, or a network
//! share that stopped answering. Each check has its own limit
//! ([`crate::folder_probe`]), so one stuck drive never holds up the rest.
//! Upriv uses the first folder of the list that works, asked again at each
//! backup: a drive that was away takes the next backup once it is back.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::device::{this_device, DeviceSystem};
use crate::error::Result;
use crate::folder_list::backup::{self, AppBackupFolders, BackupPlace, VaultBackupChoice};
use crate::folder_list::backup_dirs::remove_empty_zips_dirs;
use crate::folder_list::folder_id::{claim_folder_id, folder_id, remove_if_only_id, IdFile};
use crate::folder_list::moved::{find_moved, SlowDrives, Sought};
use crate::folder_list::{DeviceGroups, ListKind, Row};
use crate::folder_probe::{
    probe_writable, room_for, within_limit, within_limit_unless, CheckKind, FolderState,
    FOLDER_STATUS_CHECK_LIMIT,
};
use crate::host_fs::HostFsQuery;
use crate::paths::DataFolder;
use crate::settings::{load_app_settings_at, load_vault_settings};

use super::persistence::{load_vault_persistence, update_vault_persistence, VaultPersistence};

/// The lists that decide where a vault's backups go. A file that cannot be
/// read means the data folder, the one place that always exists.
struct BackupLists {
    app: AppBackupFolders,
    vault: DeviceGroups<VaultBackupChoice>,
}

fn backup_lists(root: &DataFolder, vault_dir: &Path) -> BackupLists {
    BackupLists {
        app: load_app_settings_at(root.root())
            .map(|loaded| loaded.settings.backup_folders)
            .unwrap_or_default(),
        vault: load_vault_settings(vault_dir)
            .map(|settings| settings.backup.devices)
            .unwrap_or_default(),
    }
}

/// The id that names this vault's folder in a row: the vault id at its first
/// backup outside the data folder. A rename keeps it while a backup is
/// recorded outside the data folder.
pub(crate) fn backup_folder_id(vault_dir: &Path, vault_id: &str) -> String {
    load_vault_persistence(vault_dir)
        .ok()
        .flatten()
        .and_then(|saved| saved.backup_folder_id)
        .unwrap_or_else(|| vault_id.to_string())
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
    /// The folder Upriv makes in a row, with its ID file.
    upriv_folder: Option<PathBuf>,
    /// The row's drive has another letter or mount point: `base`, `dir`, and
    /// `upriv_folder` are where it is now.
    pub moved: bool,
}

impl BackupTarget {
    pub(super) fn of(place: BackupPlace, vault_dir: &Path, folder_id: &str) -> Self {
        match (place.upriv_folder(folder_id), place.row_folder()) {
            (Some(upriv_folder), Some(base)) => Self {
                dir: place.dir_in(upriv_folder.clone(), folder_id),
                upriv_folder: Some(upriv_folder),
                base,
                place,
                moved: false,
            },
            _ => {
                let dir = crate::paths::default_backup_folder(vault_dir);
                Self {
                    // The folder that holds `.upriv`, where `upriv-backups/`
                    // is made.
                    base: dir.ancestors().nth(2).unwrap_or(&dir).to_path_buf(),
                    dir,
                    upriv_folder: None,
                    place,
                    moved: false,
                }
            }
        }
    }

    /// An app row for every vault: the whole folder Upriv makes in it.
    pub(super) fn of_every_vault(row: Row) -> Self {
        let place = BackupPlace::AppRow(row);
        let upriv_folder = place.upriv_folder("");
        let base = place.row_folder().unwrap_or_default();
        Self {
            dir: upriv_folder.clone().unwrap_or_else(|| base.clone()),
            upriv_folder,
            base,
            place,
            moved: false,
        }
    }

    pub(super) fn is_default(&self) -> bool {
        self.place == BackupPlace::Default
    }

    /// The ID of the row's folder, as the row keeps it.
    pub(super) fn id(&self) -> Option<&str> {
        self.place.row()?.id.as_deref()
    }

    /// This target at `upriv_folder`, the folder Upriv made in the row, found
    /// on another drive letter or mount point.
    fn moved_to(&self, upriv_folder: PathBuf) -> Self {
        let own = self.upriv_folder.as_deref() == Some(self.dir.as_path());
        let name = self.dir.file_name().filter(|_| !own);
        // The row's folder is what holds it, or the folder itself.
        let itself = self.upriv_folder.as_deref() == Some(self.base.as_path());
        let base = upriv_folder.parent().filter(|_| !itself);
        Self {
            dir: name.map_or_else(|| upriv_folder.clone(), |name| upriv_folder.join(name)),
            base: base.unwrap_or(&upriv_folder).to_path_buf(),
            upriv_folder: Some(upriv_folder),
            place: self.place.clone(),
            moved: true,
        }
    }

    /// Where the folder of this target is, when it is not at its saved path
    /// and the ID its row kept finds it on another drive. `chain` holds the
    /// choices whose folders it is not taken for.
    fn found_elsewhere(&self, chain: &[BackupTarget]) -> Option<Self> {
        let (upriv_folder, id) = (self.upriv_folder.as_deref()?, self.id()?);
        if crate::host_fs::is_bridge_path(upriv_folder) {
            return None;
        }
        let taken: Vec<PathBuf> = chain
            .iter()
            .filter(|other| other.place != self.place)
            .filter_map(|other| other.upriv_folder.clone())
            .collect();
        let sought = Sought {
            path: &crate::host_fs::path_text(upriv_folder),
            system: DeviceSystem::current(),
            id,
            file: IdFile::Backups,
        };
        find_moved(&sought, &taken, SlowDrives::Later).map(|found| self.moved_to(found))
    }
}

/// The folders this vault's backups may go to on this device, first to last.
pub(super) fn targets(root: &DataFolder, vault_id: &str, vault_dir: &Path) -> Vec<BackupTarget> {
    let mut lists = backup_lists(root, vault_dir);
    crate::folder_list::session::prioritize(root.root(), None, &mut lists.app.devices);
    crate::folder_list::session::prioritize(root.root(), Some(vault_id), &mut lists.vault);
    targets_of(&lists.app, &lists.vault, vault_id, vault_dir)
}

pub(super) fn targets_of(
    app: &AppBackupFolders,
    vault: &DeviceGroups<VaultBackupChoice>,
    vault_id: &str,
    vault_dir: &Path,
) -> Vec<BackupTarget> {
    let id = backup_folder_id(vault_dir, vault_id);
    backup::chain(app, vault, this_device())
        .into_iter()
        .map(|place| BackupTarget::of(place, vault_dir, &id))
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

/// Each folder this vault's backups may go to, where it is now, and whether
/// it can take a zip.
pub(super) fn reachable_targets(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
) -> Vec<(BackupTarget, FolderState)> {
    let chain = targets(root, vault_id, vault_dir);
    (0..chain.len())
        .map(|at| reach(&chain, at, None, FOLDER_STATUS_CHECK_LIMIT, &|| false))
        .collect()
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
    let made_before = target
        .upriv_folder
        .clone()
        .filter(|_| target.id().is_some());
    let (base, dir) = (target.base.clone(), target.dir.clone());
    // One row takes the zips of several vaults, each of its own size.
    let kind = CheckKind::of(
        "backup_target",
        format!("{dir:?} {made_before:?} {needed:?}"),
    );
    within_limit_unless(&target.base, kind, limit, stopped, move || {
        // A writable probe itself creates a file, so validate the chain first.
        if super::backup::check_backup_dirs(&dir).is_err() {
            return FolderState::Refused;
        }
        if !base.host_is_dir() {
            return FolderState::Missing;
        }
        if made_before.is_some_and(|upriv_folder| !upriv_folder.host_is_dir()) {
            return FolderState::UprivFolderGone;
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

/// The folder Upriv makes in the row of `target`, made when it is not there,
/// and its ID, for the zip about to be written. `None` for the default folder,
/// and when the ID could not be read or written: it only helps to find the
/// folder later, so nothing here holds up a backup.
pub(super) fn ready_upriv_folder(target: &BackupTarget, chain: &[BackupTarget]) -> Option<String> {
    let upriv_folder = target.upriv_folder.as_deref()?;
    if crate::host_fs::is_bridge_path(upriv_folder) {
        return None;
    }
    super::backup::check_backup_dirs(&target.dir).ok()?;
    crate::host_fs::create_dir_all_private(upriv_folder).ok()?;
    let others: Vec<(PathBuf, String)> = chain
        .iter()
        .filter(|other| other.place != target.place)
        .filter_map(|other| Some((other.upriv_folder.clone()?, other.id()?.to_string())))
        .collect();
    claim_folder_id(upriv_folder, IdFile::Backups, target.id(), &others)
}

/// Point each folder this device recorded in `saved` at where it is now, when
/// its drive has another letter or mount point. Returns the new path of each
/// one that moved, by reference. A folder that is at its recorded path stays
/// there, unless another folder with an ID of its own took that path and the
/// recorded one is found elsewhere.
pub(super) fn follow_moved_folders(saved: &mut VaultPersistence) -> HashMap<String, String> {
    let mut moved = HashMap::new();
    for folder in &mut saved.backup_folders {
        let (Some(dir), Some(id)) = (folder.candidate(), folder.id.clone()) else {
            continue;
        };
        if folder.device != this_device().record_key() || crate::host_fs::is_bridge_path(&dir) {
            continue;
        }
        let upriv_folder = backup::upriv_folder_of(&dir);
        if !away_or_another(upriv_folder, &id) {
            continue;
        }
        let sought = Sought {
            path: &crate::host_fs::path_text(upriv_folder),
            system: DeviceSystem::current(),
            id: &id,
            file: IdFile::Backups,
        };
        if let Some(found) = find_moved(&sought, &[], SlowDrives::Later) {
            let now = match dir.strip_prefix(upriv_folder) {
                Ok(rest) if !rest.as_os_str().is_empty() => found.join(rest),
                _ => found,
            };
            folder.path = crate::host_fs::path_text(&now);
            moved.insert(folder.reference.clone(), folder.path.clone());
        }
    }
    moved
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
        move || match folder_id(&at, IdFile::Backups) {
            Ok(found) => found.is_some_and(|found| found != id),
            Err(_) => !at.host_exists(),
        },
    )
    .unwrap_or(false)
}

/// The vault's record, with each folder this device wrote to at its path of
/// now, kept in the record on the disk too.
pub(super) fn load_persistence_following(vault_dir: &Path) -> Result<Option<VaultPersistence>> {
    let Some(mut saved) = load_vault_persistence(vault_dir)? else {
        return Ok(None);
    };
    let moved = follow_moved_folders(&mut saved);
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
/// unless a row of this device still names it. A folder that holds anything
/// of the person's stays, and so does a link.
pub(super) fn remove_if_empty(dir: &Path, named: &[PathBuf]) {
    let is_folder = |path: &Path| {
        crate::host_fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().host_is_dir())
    };
    let upriv_folder = backup::upriv_folder_of(dir);
    if is_folder(dir) {
        remove_empty_zips_dirs(dir);
        if upriv_folder != dir {
            let _ = crate::host_fs::remove_dir(dir);
        }
    }
    if is_folder(upriv_folder) && !named.iter().any(|named| named == upriv_folder) {
        remove_if_only_id(upriv_folder, IdFile::Backups);
    }
}

/// Remove the folder Upriv made in each of this device's `rows` for a vault
/// with the folder id `folder_id`, when it holds no zip and nothing of the
/// person's: under its new id the vault leads to another one.
pub(super) fn remove_idle_upriv_folders(rows: &DeviceGroups<VaultBackupChoice>, folder_id: &str) {
    for row in rows.rows_here(this_device()) {
        let place = BackupPlace::VaultRow(row.clone());
        let Some(upriv_folder) = place.upriv_folder(folder_id).filter(|_| row.id.is_some()) else {
            continue;
        };
        let at = upriv_folder.clone();
        within_limit(
            &upriv_folder,
            "idle_upriv_folder",
            FOLDER_STATUS_CHECK_LIMIT,
            move || place.remove_idle_upriv_folder(&at),
        );
    }
}

/// The folders Upriv made, or makes, in the app's backup rows of this device.
pub(crate) fn app_upriv_folders(root: &DataFolder) -> Vec<PathBuf> {
    let app = load_app_settings_at(root.root())
        .map(|loaded| loaded.settings.backup_folders)
        .unwrap_or_default();
    let rows = app.devices.rows_here(this_device()).iter().cloned();
    // An app row's folder is the same for every vault.
    rows.filter_map(|row| BackupPlace::AppRow(row).upriv_folder(""))
        .collect()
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
            BackupPlace::AppRow(Row {
                number: 1,
                name: String::new(),
                path: row.display().to_string(),
                id: None,
            }),
            vault_dir,
            "notes",
        )
    }

    #[test]
    fn a_writable_row_is_ok_and_keeps_no_probe_file() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("vault");
        let target = row_target(tmp.path(), &vault_dir);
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
        let id = claim_folder_id(tmp.path(), IdFile::Backups, None, &[]).unwrap();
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
        let tmp = tempfile::tempdir().unwrap();
        let upriv_folder = tmp.path().join("upriv-backups");
        let dir = upriv_folder.join("notes");
        for saved in [false, true] {
            crate::folder_list::backup_dirs::make_zips_dir(&dir, saved).unwrap();
        }
        claim_folder_id(&upriv_folder, IdFile::Backups, None, &[]).unwrap();
        crate::host_fs::write(dir.join("other.txt"), b"not ours").unwrap();
        remove_if_empty(&dir, &[]);
        assert!(dir.host_exists(), "a folder that holds anything stays");
        crate::host_fs::remove_file(dir.join("other.txt")).unwrap();

        remove_if_empty(&dir, std::slice::from_ref(&upriv_folder));
        assert!(!dir.host_exists());
        assert!(upriv_folder.host_exists(), "a row still leads to it");

        remove_if_empty(&dir, &[]);
        assert!(!upriv_folder.host_exists());
        assert!(tmp.path().host_exists());
    }

    #[test]
    fn a_row_the_rules_refuse_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let inside = tmp.path().join("upriv-unlocked").join("Notes");
        let target = row_target(&inside, tmp.path());
        assert_eq!(check(&target, None), FolderState::Refused);
    }
}
