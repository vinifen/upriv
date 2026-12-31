//! Saving the folder lists of `app_settings.toml` and a vault's `vault_settings.toml`.
//!
//! A save carries what changed, per list and device group, never whole
//! lists: core reads the file again under its lock and applies only those
//! parts, so what another window saved meanwhile in another part stays.
//!
//! A removal of another device's group in an app list applies to
//! that device's group of the same feature in every vault too. Each file is
//! written on its own, atomically: one that fails keeps its previous
//! content, which is valid on its own, and the save names it.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::device::{this_device, DeviceId, ThisDevice};
use crate::error::{Result, UprivError};
use crate::folder_list::backup::{
    app_fixed_backup_folders, AppBackupChoice, BackupPlace, VaultBackupChoice,
};
use crate::folder_list::unlocked::{
    app_fixed_folders, AppUnlockedChoice, UnlockedPlace, UnlockedRow, VaultUnlockedChoice,
};
use crate::folder_list::{
    apply_changes, DeviceGroups, FixedChoice, ListChanges, ListKind, ListedRow, Row,
};
use crate::folder_probe::{within_limit, FOLDER_STATUS_CHECK_LIMIT};
use crate::host_fs::{self, HostFsQuery};
use crate::paths::DataFolder;

use super::app_settings::{update_app_settings, AppSettings};
use super::vault_settings::VaultSettings;

/// What an app settings save changes in the app's lists.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppListChanges {
    #[serde(default)]
    pub unlocked_folders: ListChanges<AppUnlockedChoice>,
    #[serde(default)]
    pub backup_folders: ListChanges<AppBackupChoice>,
}

/// What a vault settings save changes in the vault's lists.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VaultListChanges {
    #[serde(default)]
    pub unlocked_folder: ListChanges<VaultUnlockedChoice>,
    #[serde(default)]
    pub backup: ListChanges<VaultBackupChoice>,
}

/// What a save did beyond its own file.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListsSaved {
    /// A later full scan must verify the names and number reservations.
    pub device_registry_pending: bool,
    /// Vaults whose `vault_settings.toml` kept its previous content: a device group
    /// removed in App settings did not change there.
    pub unchanged_vaults: Vec<String>,
    /// `upriv-unlocked` folders of removed rows that stayed, because they hold
    /// files or could not be reached. The row is gone either way.
    pub kept_folders: Vec<String>,
}

/// The rows of this device's group that a change deletes or points elsewhere.
fn rows_leaving<F: FixedChoice>(
    groups: &DeviceGroups<F>,
    changes: &ListChanges<F>,
    device: &ThisDevice,
) -> Vec<Row> {
    let Some(id) = device.id.as_ref() else {
        return Vec::new();
    };
    let Some(after) = changes
        .groups
        .get(id)
        .and_then(|change| change.rows.as_ref())
    else {
        return Vec::new();
    };
    groups
        .rows_here(device)
        .iter()
        .filter(|before| {
            !after.iter().any(|row| {
                row.number == before.number
                    && crate::paths::stored::expand_here(row.path.trim()).as_ref()
                        == Some(&before.path)
            })
        })
        .cloned()
        .collect()
}

/// The rows of this device a save removed or pointed elsewhere.
#[derive(Debug, Default)]
pub(crate) struct LeavingRows {
    unlocked: Vec<UnlockedPlace>,
    backups: Vec<BackupPlace>,
}

impl LeavingRows {
    /// This device's rows of the vault with `settings`, which a delete takes.
    pub(crate) fn of_vault(settings: &VaultSettings) -> Self {
        let device = this_device();
        let unlocked = settings.unlocked_folder.devices.rows_here(device).iter();
        let backups = settings.backup.devices.rows_here(device).iter();
        Self {
            unlocked: unlocked
                .map(|row| UnlockedPlace::VaultRow(UnlockedRow::new(row.clone(), None)))
                .collect(),
            backups: backups.cloned().map(BackupPlace::VaultRow).collect(),
        }
    }
}

/// Apply the app's list changes to `settings`, whose lists are taken from
/// `saved` (the file as it is now). Returns the rows this device lost, for
/// [`release_rows`].
pub(crate) fn apply_app_lists(
    root: &DataFolder,
    saved: &AppSettings,
    settings: &mut AppSettings,
    changes: &AppListChanges,
) -> Result<LeavingRows> {
    let device = this_device();
    settings.unlocked_folders.devices = saved.unlocked_folders.devices.clone();
    settings.backup_folders.devices = saved.backup_folders.devices.clone();
    if changes.unlocked_folders.touches_here(device)
        && !crate::session::open_session_ids_under(&root.vaults_dir()).is_empty()
    {
        return Err(UprivError::VaultSettingsBusy {
            target: "unlocked_folders".into(),
        });
    }
    let unlocked = &saved.unlocked_folders.devices;
    let leaving = LeavingRows {
        unlocked: rows_leaving(unlocked, &changes.unlocked_folders, device)
            .into_iter()
            .map(|row| UnlockedPlace::AppRow(UnlockedRow::new(row, None)))
            .collect(),
        backups: rows_leaving(
            &saved.backup_folders.devices,
            &changes.backup_folders,
            device,
        )
        .into_iter()
        .map(BackupPlace::AppRow)
        .collect(),
    };
    crate::vault::refuse_folders_in_use(root, &leaving.unlocked)?;
    apply_changes(
        &mut settings.unlocked_folders.devices,
        &changes.unlocked_folders,
        device,
        &app_fixed_folders(root.root()),
    )?;
    apply_changes(
        &mut settings.backup_folders.devices,
        &changes.backup_folders,
        device,
        &app_fixed_backup_folders(root.root()),
    )?;
    Ok(leaving)
}

/// Apply a vault's list changes to `after`, whose lists are taken from
/// `before` (the file as it is now). Returns the rows this device lost, for
/// [`release_rows`].
pub(crate) fn apply_vault_lists(
    root: &DataFolder,
    before: &VaultSettings,
    after: &mut VaultSettings,
    changes: &VaultListChanges,
) -> Result<LeavingRows> {
    let device = this_device();
    after.unlocked_folder.devices = before.unlocked_folder.devices.clone();
    after.backup.devices = before.backup.devices.clone();
    let unlocked = &before.unlocked_folder.devices;
    let leaving = LeavingRows {
        unlocked: rows_leaving(unlocked, &changes.unlocked_folder, device)
            .into_iter()
            .map(|row| UnlockedPlace::VaultRow(UnlockedRow::new(row, None)))
            .collect(),
        backups: rows_leaving(&before.backup.devices, &changes.backup, device)
            .into_iter()
            .map(BackupPlace::VaultRow)
            .collect(),
    };
    crate::vault::refuse_folders_in_use(root, &leaving.unlocked)?;
    apply_changes(
        &mut after.unlocked_folder.devices,
        &changes.unlocked_folder,
        device,
        &[],
    )?;
    apply_changes(&mut after.backup.devices, &changes.backup, device, &[])?;
    Ok(leaving)
}

/// The other devices whose groups a save removes, carried to every vault.
fn removed_devices<F: FixedChoice>(changes: &ListChanges<F>, device: &ThisDevice) -> Vec<DeviceId> {
    changes
        .groups
        .iter()
        .filter(|(id, change)| device.id.as_ref() != Some(*id) && change.remove)
        .map(|(id, _)| id.clone())
        .collect()
}

/// True when `groups` changed.
fn remove_groups<F: FixedChoice>(groups: &mut DeviceGroups<F>, removed: &[DeviceId]) -> bool {
    let mut changed = false;
    for device in removed {
        changed |= groups.0.remove(device).is_some();
    }
    changed
}

/// All candidate vaults, including hidden ones. A partial inventory cannot
/// authorize releasing names or carrying removals.
pub(super) fn device_vaults(root: &DataFolder) -> Result<Vec<(String, PathBuf)>> {
    let mut vaults = Vec::new();
    let dir = root.vaults_dir();
    let invalid = || std::io::Error::from(std::io::ErrorKind::InvalidData);
    let meta = host_fs::symlink_metadata(&dir)?;
    if meta.file_type().is_symlink() || !meta.host_is_dir() {
        return Err(invalid().into());
    }
    for item in host_fs::read_dir(dir)? {
        let item = item?;
        let kind = item.file_type()?;
        if kind.is_symlink() {
            return Err(invalid().into());
        }
        if kind.host_is_dir() {
            let path = crate::paths::listing::by_composed_name(item.path());
            let id = path
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or_else(invalid)?;
            if root.vault_dir(id)? != path {
                return Err(invalid().into());
            }
            vaults.push((id.to_owned(), path));
        }
    }

    Ok(vaults)
}

/// A membership decision must never use salvaged or incomplete groups. A
/// vault being created holds its marker; an open, an export, or a change
/// replaces `vault_settings.toml` atomically, so its groups read whole.
pub(super) fn device_vault_settings(dir: &Path, id: &str) -> Option<VaultSettings> {
    use super::tolerant::{parse_toml_fixes, FileRead};
    let meta = host_fs::symlink_metadata(dir).ok()?;
    if meta.file_type().is_symlink() || !meta.host_is_dir() || !crate::vault::readable_store(dir) {
        return None;
    }
    let path = super::vault_settings_path(dir);
    let meta = host_fs::symlink_metadata(&path).ok()?;
    if meta.file_type().is_symlink() || !meta.host_is_file() {
        return None;
    }
    let bytes = host_fs::read(&path).ok()?;
    let (FileRead::Read(settings), fixes) = parse_toml_fixes::<VaultSettings>(&bytes).ok()? else {
        return None;
    };
    (fixes.is_empty() && settings.vault.id == id).then_some(settings)
}

/// Enumerate before committing the app edit. An inaccessible vault tree
/// cannot stand in for an empty tree. Use directory names, never IDs
/// from another vault's settings.
pub(crate) struct DeviceRemovals {
    unlocked: Vec<DeviceId>,
    backups: Vec<DeviceId>,
    vaults: Vec<(String, PathBuf)>,
}

impl DeviceRemovals {
    pub(crate) fn prepare(root: &DataFolder, changes: &AppListChanges) -> Result<Self> {
        let device = this_device();
        let unlocked = removed_devices(&changes.unlocked_folders, device);
        let backups = removed_devices(&changes.backup_folders, device);
        let vaults = if unlocked.is_empty() && backups.is_empty() {
            Vec::new()
        } else {
            device_vaults(root)?
        };
        Ok(Self {
            unlocked,
            backups,
            vaults,
        })
    }

    pub(crate) fn carry(self) -> Vec<String> {
        let Self {
            unlocked,
            backups,
            vaults,
        } = self;
        let mut unchanged = Vec::new();
        for (id, vault_dir) in vaults {
            let carried = crate::session::with_vault_dir_lock(&vault_dir, || {
                let mut settings = device_vault_settings(&vault_dir, &id)
                    .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::InvalidData))?;
                let lists_changed = remove_groups(&mut settings.unlocked_folder.devices, &unlocked)
                    | remove_groups(&mut settings.backup.devices, &backups);
                if lists_changed {
                    super::save_vault_settings(&vault_dir, &settings)?;
                }
                if !backups.is_empty() {
                    crate::vault::forget_device_records(&vault_dir, &id, &backups)?;
                }
                Ok(())
            });
            if carried.is_err() {
                unchanged.push(id);
            }
        }
        unchanged
    }
}

/// Update a vault's `vault_settings.toml` from a fresh read. The caller holds the
/// vault's directory lock.
pub(crate) fn update_vault_settings_locked(
    vault_dir: &Path,
    change: impl FnOnce(&mut VaultSettings),
) -> Result<()> {
    let mut settings = super::load_vault_settings(vault_dir)?;
    change(&mut settings);
    super::save_vault_settings(vault_dir, &settings)
}

/// Keep `id`, the ID of the folder Upriv just used in `row`, a row of this
/// device in the `list` of the app or of the vault at `vault_dir`, so the
/// folder is found again on another drive letter or mount point. The caller
/// holds the vault's directory lock. A row that could not take it takes it
/// at its next use.
pub(crate) fn keep_row_id(
    root: &DataFolder,
    vault_dir: &Path,
    list: ListKind,
    row: ListedRow<'_>,
    id: &str,
) {
    let (device, used) = (this_device(), row.row());
    if used.id.as_deref() == Some(id) {
        return;
    }
    let keep = |kept: Option<&mut Row>| {
        if let Some(kept) = kept.filter(|kept| kept.path == used.path) {
            kept.id = Some(id.to_string());
        }
    };
    let unlocked = list == ListKind::UnlockedFolder;
    let _ = match row {
        ListedRow::Vault(_) => update_vault_settings_locked(vault_dir, |settings| {
            keep(if unlocked {
                let devices = &mut settings.unlocked_folder.devices;
                devices.row_here_mut(device, used.number)
            } else {
                settings.backup.devices.row_here_mut(device, used.number)
            });
        }),
        ListedRow::App(_) => update_app_settings(root.root(), |settings| {
            keep(if unlocked {
                let devices = &mut settings.unlocked_folders.devices;
                devices.row_here_mut(device, used.number)
            } else {
                settings
                    .backup_folders
                    .devices
                    .row_here_mut(device, used.number)
            });
        }),
    };
}

/// Remove the folders Upriv made in the removed rows, each when it holds no
/// backup and nothing of the person's, and no row of this device still leads
/// to it. Returns the `upriv-unlocked` folders that stayed. A backups folder
/// that stays holds the backups the person keeps. `folder_id` names the
/// vault's folder in a row of its own.
pub(crate) fn release_rows(
    root: &DataFolder,
    leaving: &LeavingRows,
    folder_id: &str,
) -> Vec<String> {
    let still_named = crate::vault::app_backup_upriv_folders(root);
    for place in &leaving.backups {
        let Some(upriv_folder) = place.upriv_folder(folder_id) else {
            continue;
        };
        if !still_named.contains(&upriv_folder) {
            let (key, place) = (upriv_folder.clone(), place.clone());
            within_limit(&key, "release", FOLDER_STATUS_CHECK_LIMIT, move || {
                place.remove_idle_upriv_folder(&upriv_folder)
            });
        }
    }
    let mut kept = Vec::new();
    for place in &leaving.unlocked {
        let upriv_folder: PathBuf = place.upriv_folder(root.root());
        if !crate::vault::row_leads_to(root, &upriv_folder)
            && !crate::vault::release_unlocked_upriv_folder(root, &upriv_folder)
        {
            kept.push(crate::host_fs::path_text(&upriv_folder));
        }
    }
    kept
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::folder_list::model::tests::device;
    use crate::folder_list::{DeviceGroup, GroupChange};

    #[test]
    fn a_missing_vault_tree_blocks_only_removals() {
        let temp = tempfile::tempdir().unwrap();
        let root = DataFolder::new(temp.path());
        let mut changes = AppListChanges::default();
        assert!(DeviceRemovals::prepare(&root, &changes).is_ok());
        changes.backup_folders.groups.insert(
            device(b"laptop").id.unwrap(),
            GroupChange {
                remove: true,
                ..GroupChange::default()
            },
        );
        assert!(DeviceRemovals::prepare(&root, &changes).is_err());
        std::fs::create_dir_all(root.vaults_dir()).unwrap();
        assert!(DeviceRemovals::prepare(&root, &changes)
            .unwrap()
            .carry()
            .is_empty());
    }

    #[test]
    fn a_removal_of_another_device_is_carried() {
        let here = device(b"desk");
        let other = device(b"laptop");
        let remove = GroupChange {
            remove: true,
            ..GroupChange::default()
        };
        let mut changes = ListChanges::<AppUnlockedChoice>::default();
        changes
            .groups
            .insert(other.id.clone().unwrap(), remove.clone());
        changes.groups.insert(here.id.clone().unwrap(), remove);
        // This device's group goes only row by row.
        let removed = removed_devices(&changes, &here);
        assert_eq!(removed, vec![other.id.clone().unwrap()]);

        let mut groups = DeviceGroups::<VaultUnlockedChoice>::default();
        groups.0.insert(
            other.id.clone().unwrap(),
            DeviceGroup {
                rows: vec![Row {
                    number: 1,
                    name: String::new(),
                    path: "/a".into(),
                    id: None,
                }],
                ..DeviceGroup::for_device(&other)
            },
        );
        assert!(remove_groups(&mut groups, &removed));
        assert!(groups.0.is_empty());
        assert!(!remove_groups(&mut groups, &removed));
    }

    #[test]
    fn the_rows_leaving_are_the_deleted_and_the_moved_ones() {
        let here = device(b"desk");
        let row = |number: u32, path: &str| Row {
            number,
            name: String::new(),
            path: path.into(),
            id: None,
        };
        let mut groups = DeviceGroups::<AppUnlockedChoice>::default();
        groups.0.insert(
            here.id.clone().unwrap(),
            DeviceGroup {
                rows: vec![row(1, "/a"), row(2, "/b"), row(3, "/c")],
                next_number: 4,
                ..DeviceGroup::for_device(&here)
            },
        );
        let mut changes = ListChanges::default();
        changes.groups.insert(
            here.id.clone().unwrap(),
            GroupChange {
                rows: Some(vec![row(1, "/a"), row(3, "/elsewhere")]),
                ..GroupChange::default()
            },
        );
        let leaving = rows_leaving(&groups, &changes, &here);
        assert_eq!(leaving, vec![row(2, "/b"), row(3, "/c")]);
    }
}
