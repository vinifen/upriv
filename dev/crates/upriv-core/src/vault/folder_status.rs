//! The status of one row of a folder list, for its settings window: whether
//! the folder answers and takes a write, then what it holds. Each row is
//! checked on its own, within its own limit, so one stuck drive never holds
//! up another row. A saved row is looked for as a use looks for it: at its
//! path, then by the ID of the folder Upriv made there.

use crate::host_fs::{path_text, HostFsQuery};
use std::collections::BTreeSet;
use std::path::Path;

use serde::Serialize;

use crate::device::{this_device, DeviceSystem};
use crate::folder_list::backup::{AppBackupFolders, BackupPlace};
use crate::folder_list::backup_dirs::zips_dirs;
use crate::folder_list::unlocked::{
    self, AppUnlockedFolders, UnlockedPlace, UnlockedRow, VaultUnlockedFolder,
};
use crate::folder_list::{
    path_issue, DeviceGroups, FixedChoice, GroupChange, ListChanges, ListKind, Row,
    BACKUPS_FOLDER_NAME, UNLOCKED_FOLDER_NAME,
};
use crate::folder_probe::{
    holds_unlocked_mount, within_limit, CheckKind, FolderState, FOLDER_STATUS_CHECK_LIMIT,
};
use crate::paths::DataFolder;
use crate::settings::{
    known_vault_ids, load_app_settings_at, load_vault_settings, AppListChanges, VaultListChanges,
    VaultSettings,
};

use super::backup_folder::{backup_folder_id, reach, targets_of, zip_bytes_of, BackupTarget};
use super::folder_names::{name_folders, FolderNameStatus, NamedFolder, UnchangedName};
use super::plain::{classify_folder, PlainFolderClass};
use super::unlocked_folder::reach_place;

/// Which list a row belongs to, for its status.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatusList {
    UnlockedFolder,
    BackupFolder,
}

/// What a row's folder holds, once it answers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderDetails {
    /// Free bytes, when the system says.
    pub free_bytes: Option<u64>,
    /// Unlocked folders: the vaults open there now.
    pub open_vaults: Vec<String>,
    /// Unlocked folders: plain-text folders this device left there.
    pub plain_left: u32,
    /// Unlocked folders: an encrypted vault's unlocked folder cannot live on
    /// this file system (exFAT or FAT on Windows).
    pub no_encrypted_folder: bool,
    /// Backups: how many zips it holds, and their size.
    pub zips: u32,
    pub zip_bytes: u64,
    /// Backups of a vault: the size of its next zip.
    pub next_zip_bytes: Option<u64>,
    /// Backups: a cloud service syncs the folder, so a zip there is safe
    /// from this device's loss only once that service uploaded it.
    pub cloud: bool,
}

/// A row's status: its state, and its details once it answers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderStatus {
    pub state: FolderState,
    /// Where the row's folder is, when its drive has another letter or mount
    /// point than its saved path.
    pub found_at: Option<String>,
    pub name: FolderNameStatus,
    pub details: Option<FolderDetails>,
}

impl FolderStatus {
    fn refused() -> Self {
        Self {
            state: FolderState::Refused,
            found_at: None,
            name: FolderNameStatus::default(),
            details: None,
        }
    }
}

/// `folder_status`: the status of `path` as a row of `list` on this device.
/// `vault_id` names the vault of a vault's list.
pub fn folder_status(
    root: &DataFolder,
    list: StatusList,
    path: &str,
    vault_id: Option<&str>,
) -> FolderStatus {
    let kind = match list {
        StatusList::UnlockedFolder => ListKind::UnlockedFolder,
        StatusList::BackupFolder => ListKind::BackupFolder,
    };
    let expanded = crate::paths::stored::expand_here(path.trim());
    let path = expanded.as_deref().unwrap_or_default();
    if path_issue(DeviceSystem::current(), kind, path).is_some() {
        return FolderStatus::refused();
    }
    match list {
        StatusList::UnlockedFolder => unlocked_status(root, path, vault_id),
        StatusList::BackupFolder => backup_status(root, path, vault_id),
    }
}

/// A row not saved yet.
fn new_row(path: &str) -> Row {
    Row {
        number: 0,
        name: String::new(),
        path: path.to_string(),
        id: None,
    }
}

/// The row at `path` of the unlocked folder list the window shows, where its
/// folder is now.
fn unlocked_row(
    root: &DataFolder,
    path: &str,
    vault_id: Option<&str>,
) -> (UnlockedPlace, FolderState) {
    let chain = match vault_id {
        Some(id) => {
            let vault = vault_settings(root, id).map(|settings| settings.unlocked_folder);
            let app = AppUnlockedFolders::default();
            unlocked::chain(&app, &vault.unwrap_or_default(), this_device())
        }
        None => {
            let app = load_app_settings_at(root.root());
            let app = app.map(|loaded| loaded.settings.unlocked_folders);
            let vault = VaultUnlockedFolder::default();
            unlocked::chain(&app.unwrap_or_default(), &vault, this_device())
        }
    };
    let place = chain
        .iter()
        .find(|place| place.row().is_some_and(|row| row.path == path))
        .cloned()
        .unwrap_or_else(|| UnlockedPlace::AppRow(UnlockedRow::new(new_row(path), None)));
    reach_place(root, &chain, &place, FOLDER_STATUS_CHECK_LIMIT)
}

/// The row at `path` of the backup list the window shows, where its folder is
/// now. `None` for a vault that cannot have a folder.
fn backup_row(
    root: &DataFolder,
    path: &str,
    vault_id: Option<&str>,
) -> Option<(BackupTarget, FolderState)> {
    let app = AppBackupFolders::default();
    let is_row = |target: &BackupTarget| target.place.row().is_some_and(|row| row.path == path);
    let mut chain = match vault_id {
        Some(id) => {
            let vault_dir = root.vault_dir(id).ok()?;
            let vault = vault_settings(root, id).map(|settings| settings.backup.devices);
            let mut chain = targets_of(&app, &vault.unwrap_or_default(), id, &vault_dir);
            if !chain.iter().any(is_row) {
                let place = BackupPlace::VaultRow(new_row(path));
                let folder_id = backup_folder_id(&vault_dir, id);
                chain.push(BackupTarget::of(place, &vault_dir, &folder_id));
            }
            chain
        }
        None => {
            let app = load_app_settings_at(root.root());
            let app = app.map(|loaded| loaded.settings.backup_folders);
            let rows = app.unwrap_or_default().devices;
            let rows = rows.rows_here(this_device()).iter().cloned();
            rows.map(BackupTarget::of_every_vault).collect()
        }
    };
    if !chain.iter().any(is_row) {
        chain.push(BackupTarget::of_every_vault(new_row(path)));
    }
    let at = chain.iter().position(is_row)?;
    Some(reach(&chain, at, None, FOLDER_STATUS_CHECK_LIMIT, &|| {
        false
    }))
}

impl NamedFolder {
    fn unlocked(root: &DataFolder, place: &UnlockedPlace, state: FolderState) -> Self {
        Self {
            upriv_folder: place.upriv_folder(root.root()),
            state,
            used: place.row().is_some_and(|row| row.id.is_some()),
        }
    }

    /// `None` for the default folder.
    fn backups(target: &BackupTarget, state: FolderState) -> Option<Self> {
        Some(Self {
            upriv_folder: target.upriv_folder.clone()?,
            state,
            used: target.id().is_some(),
        })
    }
}

/// Write the names the person gave rows of the app's lists into their
/// folders ([`name_folders`]).
pub(crate) fn name_app_folders(
    root: &DataFolder,
    lists: &mut AppListChanges,
) -> Vec<UnchangedName> {
    name_lists(
        root,
        None,
        &mut lists.unlocked_folders,
        &mut lists.backup_folders,
    )
}

/// [`name_app_folders`] for the lists of a vault.
pub(crate) fn name_vault_folders(
    root: &DataFolder,
    vault_id: &str,
    lists: &mut VaultListChanges,
) -> Vec<UnchangedName> {
    name_lists(
        root,
        Some(vault_id),
        &mut lists.unlocked_folder,
        &mut lists.backup,
    )
}

/// Give the folders of the vault just made the names typed for its rows. A
/// row with no name keeps the one its folder has.
pub(super) fn name_new_vault_folders(root: &DataFolder, vault_id: &str, settings: &VaultSettings) {
    let mut lists = VaultListChanges {
        unlocked_folder: typed_names(&settings.unlocked_folder.devices),
        backup: typed_names(&settings.backup.devices),
    };
    name_vault_folders(root, vault_id, &mut lists);
}

/// This device's rows of `groups`, each one with a name as renamed.
fn typed_names<F: FixedChoice>(groups: &DeviceGroups<F>) -> ListChanges<F> {
    let mut changes = ListChanges::default();
    if let Some(id) = &this_device().id {
        let rows = groups.rows_here(this_device());
        let named = rows.iter().filter(|row| !row.name.trim().is_empty());
        let change = GroupChange {
            renamed: named.map(|row| row.number).collect(),
            rows: Some(rows.to_vec()),
            ..GroupChange::default()
        };
        changes.groups.insert(id.clone(), change);
    }
    changes
}

fn name_lists<U: FixedChoice, B: FixedChoice>(
    root: &DataFolder,
    vault_id: Option<&str>,
    unlocked: &mut ListChanges<U>,
    backups: &mut ListChanges<B>,
) -> Vec<UnchangedName> {
    let mut unchanged = name_folders(unlocked, |path| {
        let (place, state) = unlocked_row(root, path, vault_id);
        Some(NamedFolder::unlocked(root, &place, state))
    });
    unchanged.extend(name_folders(backups, |path| {
        let (target, state) = backup_row(root, path, vault_id)?;
        NamedFolder::backups(&target, state)
    }));
    unchanged
}

fn unlocked_status(root: &DataFolder, path: &str, vault_id: Option<&str>) -> FolderStatus {
    let (place, state) = unlocked_row(root, path, vault_id);
    let base = place.base(root.root());
    let found_at = place.found().map(|_| path_text(&base));
    let on_disk = state.is_ok().then(|| {
        let at = base.clone();
        within_limit(
            &base,
            "unlocked_details",
            FOLDER_STATUS_CHECK_LIMIT,
            move || (crate::host_fs::free_bytes(&at), holds_unlocked_mount(&at)),
        )
    });
    let details = on_disk.flatten().map(|(free_bytes, holds_mount)| {
        let upriv_folder = place.upriv_folder(root.root());
        FolderDetails {
            free_bytes,
            open_vaults: super::unlocked_folder::open_vault_names_under(root, &upriv_folder),
            plain_left: super::plain::records_left_under(root, &upriv_folder),
            no_encrypted_folder: !holds_mount,
            ..FolderDetails::default()
        }
    });
    FolderStatus {
        state,
        found_at,
        name: NamedFolder::unlocked(root, &place, state).status(Some(BACKUPS_FOLDER_NAME)),
        details,
    }
}

fn backup_status(root: &DataFolder, path: &str, vault_id: Option<&str>) -> FolderStatus {
    let Some((target, state)) = backup_row(root, path, vault_id) else {
        return FolderStatus::refused();
    };
    let found_at = target.moved.then(|| path_text(&target.base));
    let next_zip_bytes = vault_id
        .and_then(|id| Some((id, root.vault_dir(id).ok()?)))
        .and_then(|(id, vault_dir)| zip_bytes_of(&vault_dir, id));
    let per_vault = vault_id.is_none();
    let details = state.is_ok().then(|| {
        let (base, dir) = (target.base.clone(), target.dir.clone());
        // Each vault's zips have their own folder in one row's.
        let kind = CheckKind::of("backup_details", dir.to_string_lossy());
        within_limit(&target.base, kind, FOLDER_STATUS_CHECK_LIMIT, move || {
            let (zips, zip_bytes) = count_zips(&dir, per_vault);
            FolderDetails {
                free_bytes: crate::host_fs::free_bytes(&base),
                zips,
                zip_bytes,
                next_zip_bytes,
                cloud: classify_folder(&base) == PlainFolderClass::Cloud,
                ..FolderDetails::default()
            }
        })
    });
    FolderStatus {
        state,
        found_at,
        name: NamedFolder::backups(&target, state)
            .map(|folder| folder.status(Some(UNLOCKED_FOLDER_NAME)))
            .unwrap_or_default(),
        details: details.flatten(),
    }
}

fn vault_settings(root: &DataFolder, id: &str) -> Option<VaultSettings> {
    root.vault_dir(id).and_then(load_vault_settings).ok()
}

/// The zips of the backup folder `dir`, or of each vault's folder in `dir`,
/// the shared Upriv folder of an app row. Counted by name and size, never
/// opened.
pub(super) fn count_zips(dir: &Path, per_vault: bool) -> (u32, u64) {
    let mut found = (0u32, 0u64);
    let mut add = |folder: &Path| {
        for (at, _) in zips_dirs(folder) {
            let Ok(entries) = crate::host_fs::read_dir(&at) else {
                continue;
            };
            for entry in entries.flatten() {
                let is_zip = entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.ends_with(".zip"));
                if !is_zip || !entry.file_type().is_ok_and(|kind| kind.host_is_file()) {
                    continue;
                }
                found.0 += 1;
                found.1 += entry
                    .known_len()
                    .or_else(|| entry.metadata().ok().map(|meta| meta.len()))
                    .unwrap_or(0);
            }
        }
    };
    if per_vault {
        if let Ok(entries) = crate::host_fs::read_dir(dir) {
            for entry in entries.flatten() {
                if entry.file_type().is_ok_and(|kind| kind.host_is_dir()) {
                    add(&entry.path());
                }
            }
        }
    } else {
        add(dir);
    }
    found
}

/// `device_trees`: the storage-access trees this device's rows name, in
/// every list, for a phone to mount: the data folder list's always, so a
/// search reaches them, and the others' while a data folder is in use
/// (`root`). Each once.
pub fn device_trees(root: Option<&DataFolder>) -> Vec<String> {
    let device = this_device();
    let mut trees = BTreeSet::new();
    let mut take = |rows: &[Row]| {
        for row in rows {
            if crate::paths::is_content_uri(row.path.trim()) {
                trees.insert(row.path.trim().to_string());
            }
        }
    };
    if let Ok(list) = crate::paths::app_home_dir()
        .and_then(|home| crate::folder_list::data_folder::data_folder_list_in_use(&home))
    {
        take(list.devices.rows_here(device));
    }
    let Some(root) = root else {
        return trees.into_iter().collect();
    };
    if let Ok(loaded) = load_app_settings_at(root.root()) {
        take(loaded.settings.unlocked_folders.devices.rows_here(device));
        take(loaded.settings.backup_folders.devices.rows_here(device));
    }
    for id in known_vault_ids(root).unwrap_or_default() {
        let Ok(settings) = root.vault_dir(&id).and_then(load_vault_settings) else {
            continue;
        };
        take(settings.unlocked_folder.devices.rows_here(device));
        take(settings.backup.devices.rows_here(device));
    }
    trees.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::folder_list::folder_file::{self, Kept};
    use crate::folder_list::moved::tests::pretend_drive;
    use crate::test_support::{data_folder_with, VaultSpec};

    #[test]
    fn a_folder_that_answers_shows_what_it_holds() {
        let (tmp, root) = data_folder_with(&[]);
        let drive = tmp.path().join("drive");
        let notes = drive.join(BACKUPS_FOLDER_NAME).join("notes");
        for (dir, _) in zips_dirs(&notes) {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(notes.join("rotating/20260101000000-notes.zip"), b"12345").unwrap();
        std::fs::write(notes.join("saves").join("20260101000001-notes.zip"), b"123").unwrap();
        let status = folder_status(
            &root,
            StatusList::BackupFolder,
            &drive.display().to_string(),
            None,
        );
        assert_eq!(status.state, FolderState::Ok);
        let details = status.details.unwrap();
        assert_eq!((details.zips, details.zip_bytes), (2, 8));
        assert!(details.free_bytes.is_some());
    }

    #[test]
    fn a_folder_that_is_gone_has_no_details() {
        let (tmp, root) = data_folder_with(&[]);
        let gone = tmp.path().join("gone").display().to_string();
        let status = folder_status(&root, StatusList::UnlockedFolder, &gone, None);
        assert_eq!(status.state, FolderState::Missing);
        assert!(status.details.is_none());
    }

    /// The window shows where a drive is now, and tells a drive that is away
    /// from a path that answers without the folder Upriv made there.
    #[test]
    fn a_saved_row_says_where_its_folder_is_and_when_it_is_gone() {
        let (tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let (old, new) = (tmp.path().join("old"), tmp.path().join("new"));
        let upriv_folder = old.join("upriv-notes-backups");
        std::fs::create_dir_all(&upriv_folder).unwrap();
        let file =
            folder_file::ensure(&upriv_folder, ListKind::BackupFolder, Kept::default()).unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let mut settings = load_vault_settings(&vault_dir).unwrap();
        crate::test_support::backup_rows(&mut settings, &[&old]);
        settings
            .backup
            .devices
            .row_here_mut(this_device(), 1)
            .unwrap()
            .id = Some(file.id);
        crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();
        let status = || {
            let path = old.display().to_string();
            let status = folder_status(&root, StatusList::BackupFolder, &path, Some("notes"));
            (status.state, status.found_at)
        };
        assert_eq!(status(), (FolderState::Ok, None));

        std::fs::rename(&old, &new).unwrap();
        assert_eq!(status(), (FolderState::Missing, None));
        pretend_drive(&new);
        let found = Some(new.display().to_string());
        assert_eq!(status(), (FolderState::Ok, found));

        std::fs::remove_dir_all(&new).unwrap();
        std::fs::create_dir(&old).unwrap();
        assert_eq!(status(), (FolderState::UprivFolderGone, None));
    }

    #[test]
    fn a_path_the_rules_refuse_is_never_looked_at() {
        let (_tmp, root) = data_folder_with(&[]);
        let status = folder_status(&root, StatusList::BackupFolder, "relative", None);
        assert_eq!(status.state, FolderState::Refused);
    }

    #[test]
    fn the_trees_are_those_this_devices_rows_name() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let vault_dir = root.vault_dir("notes").unwrap();
        let mut settings = load_vault_settings(&vault_dir).unwrap();
        let tree = std::path::Path::new(
            "content://com.android.externalstorage.documents/tree/primary%3ADocuments",
        );
        crate::test_support::backup_rows(&mut settings, &[tree]);
        crate::test_support::unlocked_rows(&mut settings, &[tree, std::path::Path::new("/mnt/a")]);
        crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();
        assert_eq!(device_trees(Some(&root)), vec![tree.display().to_string()]);
    }
}
