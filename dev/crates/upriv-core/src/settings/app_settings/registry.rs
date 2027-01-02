//! Device labels belong to the data folder. Only saved groups reserve numbers.
use super::{load_save::lock_app_settings_write, toml::write_app_settings_toml, AppSettings};
use crate::device::{this_device, DeviceId, DeviceSystem};
use crate::error::{Result, UprivError};
use crate::folder_list::{DeviceGroup, DeviceGroups, FixedChoice, ROW_NAME_MAX_CHARS};
use crate::host_fs::{self, HostFsQuery};
use crate::paths::DataFolder;
use crate::settings::{
    list_saves::{device_vault_settings, device_vaults},
    tolerant::{parse_toml_fixes, FileRead, Fixes},
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

/// One `[devices.<id>]`: the number its system reserves while the device has
/// a saved group, and its nickname. A rename names the label it read and is
/// refused once that label changed.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Label {
    pub system: DeviceSystem,
    pub number: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

pub type DeviceRegistry = BTreeMap<DeviceId, Label>;
type Members = BTreeMap<DeviceId, DeviceSystem>;

fn valid_name(name: &str) -> bool {
    !name.chars().any(char::is_control) && name.trim().chars().count() <= ROW_NAME_MAX_CHARS
}

pub(super) fn prepare(tree: &mut toml::Table, fixes: &mut Fixes) {
    let Some(table) = tree.get_mut("devices").and_then(toml::Value::as_table_mut) else {
        return;
    };
    table.retain(|id, value| {
        if DeviceId::parse(id).is_none() {
            fixes.dropped("devices.*");
            return false;
        }
        let Some(entry) = value.as_table_mut() else {
            fixes.dropped("devices.*");
            return false;
        };
        if entry
            .get("system")
            .and_then(|v| v.clone().try_into::<DeviceSystem>().ok())
            .is_none()
        {
            fixes.dropped("devices.*.system");
            return false;
        }
        // Zero is the unallocated value written by repair. Treat it as
        // settled input so the complete scan can assign a positive number.
        if !entry
            .get("number")
            .and_then(toml::Value::as_integer)
            .is_some_and(|n| (0..=i64::from(u32::MAX)).contains(&n))
        {
            entry.insert("number".into(), 0.into());
            fixes.fixed("devices.*.number");
        }
        if let Some(name) = entry.get("name") {
            let cleaned = name
                .as_str()
                .filter(|s| valid_name(s))
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if cleaned.is_none() {
                entry.remove("name");
                fixes.dropped("devices.*.name")
            } else if cleaned != name.as_str() {
                entry.insert("name".into(), cleaned.unwrap_or_default().into());
                fixes.fixed("devices.*.name");
            }
        }
        true
    });
}

fn collect<F: FixedChoice>(members: &mut Members, groups: &DeviceGroups<F>) -> Option<()> {
    for (id, g) in &groups.0 {
        if members
            .insert(id.clone(), g.system)
            .is_some_and(|v| v != g.system)
        {
            return None;
        }
    }
    Some(())
}

/// The saved groups found in the active data folder. A vault that was
/// skipped may hold more, so an incomplete scan never frees a reservation.
#[derive(Debug, PartialEq, Eq)]
struct Scan {
    found: Members,
    complete: bool,
}

/// None when one ID belongs to two systems. No recovery, quarantine, or
/// vault lock while the settings lock is held.
fn members(root: &DataFolder, settings: &AppSettings) -> Option<Scan> {
    let mut found = Members::new();
    collect(&mut found, &settings.unlocked_folders.devices)?;
    collect(&mut found, &settings.backup_folders.devices)?;
    let mut complete = true;
    match device_vaults(root) {
        Ok(vaults) => {
            for (id, dir) in vaults {
                match device_vault_settings(&dir, &id) {
                    Some(vault_settings) => {
                        collect(&mut found, &vault_settings.unlocked_folder.devices)?;
                        collect(&mut found, &vault_settings.backup.devices)?;
                    }
                    None => complete = false,
                }
            }
        }
        Err(_) => complete = false,
    }
    Some(Scan { found, complete })
}

/// A complete scan releases every label without a group. An incomplete one
/// only adds labels for the groups it found and keeps every other label,
/// its system included, until a complete scan settles it.
fn settle(labels: &mut DeviceRegistry, scan: &Scan) {
    if scan.complete {
        labels.retain(|id, _| scan.found.contains_key(id));
    }
    for (id, &system) in &scan.found {
        let fresh = || Label {
            system,
            number: 0,
            name: None,
        };
        match labels.get_mut(id) {
            None => {
                labels.insert(id.clone(), fresh());
            }
            Some(row) if scan.complete && row.system != system => *row = fresh(),
            Some(_) => {}
        }
    }
    // Ascending full IDs: the lowest keeps a duplicated number.
    let mut used = HashSet::new();
    for row in labels.values_mut() {
        if row.number != 0 && !used.insert((row.system, row.number)) {
            row.number = 0
        }
    }
    for row in labels.values_mut().filter(|row| row.number == 0) {
        if let Some(n) = (1..=u32::MAX).find(|n| used.insert((row.system, *n))) {
            row.number = n
        }
    }
}

/// Reconciliation must never quarantine settings or treat a failed read
/// as an empty group list.
fn registry_settings(root: &DataFolder) -> Result<AppSettings> {
    let path = root.root().join(crate::paths::APP_SETTINGS_REL);
    let invalid = || std::io::Error::from(std::io::ErrorKind::InvalidData);
    let meta = host_fs::symlink_metadata(&path)?;
    if meta.file_type().is_symlink() || !meta.host_is_file() {
        return Err(invalid().into());
    }
    let bytes = host_fs::read(&path)?;
    let (FileRead::Read(settings), fixes) =
        parse_toml_fixes::<super::toml::AppSettingsToml>(&bytes)?
    else {
        return Err(invalid().into());
    };
    if !fixes.is_empty() {
        return Err(invalid().into());
    }
    Ok(settings.into_settings())
}

/// False while a label may still have to be released, or the labels could
/// not be written. Entry and the next membership change retry from the live
/// groups without persisting a history of removals.
pub(crate) fn reconcile_devices(root: &DataFolder) -> bool {
    let _guard = lock_app_settings_write();
    let Ok(mut settings) = registry_settings(root) else {
        return false;
    };
    let Some(scan) = members(root, &settings) else {
        return false;
    };
    let before = settings.devices.clone();
    settle(&mut settings.devices, &scan);
    let settled = scan.complete
        || settings
            .devices
            .keys()
            .all(|id| scan.found.contains_key(id));
    if settings.devices == before {
        return settled;
    }
    let mut original = settings.clone();
    original.devices = before;
    let written = members(root, &settings).as_ref() == Some(&scan)
        && registry_settings(root).ok().as_ref() == Some(&original)
        && write_app_settings_toml(root.root(), &settings).is_ok();
    settled && written
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Feature {
    BackupFolders,
    UnlockedFolders,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceEdit {
    activation: String,
    id: DeviceId,
    expected: Option<Label>,
    name: String,
    feature: Option<Feature>,
}

pub fn rename_device(root: &DataFolder, edit: DeviceEdit) -> Result<DeviceRegistry> {
    let refused = || UprivError::FolderListInvalid {
        detail: "device list changed or unavailable".into(),
    };
    let here = this_device();
    if here.id.is_none() {
        return Err(UprivError::DeviceUnknown);
    }
    if !valid_name(&edit.name) {
        return Err(refused());
    }
    let _guard = lock_app_settings_write();
    let active = || crate::vault::activation(root.root()).as_ref() == Some(&edit.activation);
    if !active() {
        return Err(refused());
    }
    let mut settings = registry_settings(root)?;
    if settings.devices.get(&edit.id) != edit.expected.as_ref() {
        return Err(refused());
    }
    let before = settings.clone();
    let mut scan = members(root, &settings).ok_or_else(refused)?;
    let name = edit.name.trim();
    if !scan.found.contains_key(&edit.id) {
        // A skipped vault may hold this device's group: neither rename a
        // label that may be on its way out nor add a second reference.
        if !scan.complete || here.id.as_ref() != Some(&edit.id) || edit.expected.is_some() {
            return Err(refused());
        }
        if name.is_empty() {
            return Ok(settings.devices);
        }
        match edit.feature.ok_or_else(refused)? {
            Feature::BackupFolders => {
                settings
                    .backup_folders
                    .devices
                    .0
                    .insert(edit.id.clone(), DeviceGroup::for_device(here));
            }
            Feature::UnlockedFolders => {
                if !crate::session::open_session_ids_under(&root.vaults_dir()).is_empty() {
                    return Err(UprivError::VaultBusy);
                }
                settings
                    .unlocked_folders
                    .devices
                    .0
                    .insert(edit.id.clone(), DeviceGroup::for_device(here));
            }
        }
        scan.found.insert(edit.id.clone(), here.system);
    }
    settle(&mut settings.devices, &scan);
    let entry = settings.devices.get_mut(&edit.id).ok_or_else(refused)?;
    entry.name = (!name.is_empty()).then(|| name.to_owned());
    if before != settings {
        if !active()
            || registry_settings(root)? != before
            || members(root, &settings).as_ref() != Some(&scan)
        {
            return Err(refused());
        }
        write_app_settings_toml(root.root(), &settings)?;
    }
    Ok(settings.devices)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_label_goes_only_on_a_complete_scan_and_its_number_is_free_again() {
        let (tmp, root) = crate::test_support::data_folder_with(&[]);
        let id = this_device().id.clone().unwrap();
        let mut settings = super::super::load_save::read_app_settings_at(root.root()).unwrap();
        settings
            .backup_folders
            .devices
            .0
            .insert(id.clone(), DeviceGroup::for_device(this_device()));
        write_app_settings_toml(root.root(), &settings).unwrap();
        reconcile_devices(&root);
        let mut settings = registry_settings(&root).unwrap();
        let original = settings.devices[&id].clone();
        settings.devices.get_mut(&id).unwrap().number = 0;
        write_app_settings_toml(root.root(), &settings).unwrap();
        reconcile_devices(&root);
        let mut settings = registry_settings(&root).unwrap();
        assert_eq!(settings.devices[&id], original);
        settings.backup_folders.devices.0.clear();
        write_app_settings_toml(root.root(), &settings).unwrap();
        let unavailable = root.vaults_dir().join("incomplete");
        std::fs::create_dir_all(&unavailable).unwrap();
        assert!(!reconcile_devices(&root));
        assert_eq!(registry_settings(&root).unwrap().devices[&id], original);
        std::fs::rename(unavailable, tmp.path().join("aside")).unwrap();
        assert!(reconcile_devices(&root));
        let mut settings = registry_settings(&root).unwrap();
        assert!(settings.devices.is_empty());
        settings
            .backup_folders
            .devices
            .0
            .insert(id.clone(), DeviceGroup::for_device(this_device()));
        write_app_settings_toml(root.root(), &settings).unwrap();
        reconcile_devices(&root);
        let settings = registry_settings(&root).unwrap();
        assert_eq!(settings.devices[&id].number, original.number);
    }

    #[test]
    fn a_key_upriv_does_not_know_in_a_label_is_dropped_and_reported() {
        let id = DeviceId::parse(&format!("{:032x}", 7)).unwrap();
        let text = format!(
            "[devices.{}]\nsystem = \"linux\"\nnumber = 2\nfuture_field = \"x\"\nname = \"Desk\"\n",
            id.as_str()
        );
        let (FileRead::Read(read), fixes) =
            parse_toml_fixes::<super::super::toml::AppSettingsToml>(text.as_bytes()).unwrap()
        else {
            panic!("settings did not read");
        };
        assert!(!fixes.is_empty());
        assert_eq!(
            read.into_settings().devices[&id],
            Label {
                system: DeviceSystem::Linux,
                number: 2,
                name: Some("Desk".into()),
            }
        );
    }

    #[test]
    fn duplicate_numbers_reserve_all_winners_before_assigning_gaps() {
        let ids: Vec<_> = (1..=4)
            .map(|i| DeviceId::parse(&format!("{i:032x}")).unwrap())
            .collect();
        let system = DeviceSystem::Windows;
        let mut scan = Scan {
            found: ids.iter().map(|id| (id.clone(), system)).collect(),
            complete: true,
        };
        let mut labels: DeviceRegistry = ids
            .iter()
            .zip([1, 1, 2, 4])
            .map(|(id, number)| {
                (
                    id.clone(),
                    Label {
                        system,
                        number,
                        name: Some("Notebook".into()),
                    },
                )
            })
            .collect();
        settle(&mut labels, &scan);
        assert_eq!(
            labels.values().map(|row| row.number).collect::<Vec<_>>(),
            [1, 3, 2, 4]
        );
        scan.found.remove(&ids[2]);
        settle(&mut labels, &scan);
        assert_eq!(labels[&ids[3]].number, 4);
        assert!(!labels.contains_key(&ids[2]));
    }

    #[test]
    fn an_incomplete_scan_numbers_new_groups_and_releases_nothing() {
        let id = |i: u32| DeviceId::parse(&format!("{i:032x}")).unwrap();
        let label = |system, number| Label {
            system,
            number,
            name: Some("Desk".into()),
        };
        let mut labels: DeviceRegistry = [
            (id(1), label(DeviceSystem::Windows, 1)),
            (id(2), label(DeviceSystem::Windows, 2)),
        ]
        .into();
        let kept = labels.clone();
        let scan = Scan {
            found: [(id(2), DeviceSystem::Linux), (id(3), DeviceSystem::Windows)].into(),
            complete: false,
        };
        settle(&mut labels, &scan);
        assert_eq!(labels[&id(1)], kept[&id(1)]);
        assert_eq!(labels[&id(2)], kept[&id(2)]);
        assert_eq!(labels[&id(3)].number, 3);
        assert_eq!(labels[&id(3)].name, None);
    }

    #[test]
    fn a_group_saved_while_its_vault_opens_is_numbered_at_once() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        crate::settings::save_app_settings_at(
            root.root(),
            &Default::default(),
            &Default::default(),
        )
        .unwrap();
        let dir = root.vault_dir("notes").unwrap();
        std::fs::create_dir_all(dir.join(crate::paths::STORE_DIR_NAME)).unwrap();
        let here = this_device();
        let id = here.id.clone().unwrap();
        let mut settings = crate::test_support::quiet_settings("notes", "Notes");
        settings
            .backup
            .devices
            .0
            .insert(id.clone(), DeviceGroup::for_device(here));
        crate::settings::save_vault_settings(&dir, &settings).unwrap();
        let _opening = crate::session::PreparingGuard::enter(&dir);
        assert!(reconcile_devices(&root));
        assert_eq!(registry_settings(&root).unwrap().devices[&id].number, 1);
    }

    #[test]
    fn a_skipped_vault_holds_back_only_the_release_and_a_first_group() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let here = this_device();
        let id = here.id.clone().unwrap();
        let other = DeviceId::from_machine_id(b"laptop");
        let mut settings = super::super::load_save::read_app_settings_at(root.root()).unwrap();
        let mut laptop = DeviceGroup::for_device(here);
        // Each system counts its own devices.
        laptop.system = match here.system {
            DeviceSystem::Windows => DeviceSystem::Linux,
            _ => DeviceSystem::Windows,
        };
        settings
            .backup_folders
            .devices
            .0
            .insert(other.clone(), laptop);
        write_app_settings_toml(root.root(), &settings).unwrap();
        assert!(reconcile_devices(&root));
        std::fs::create_dir_all(root.vaults_dir().join("incomplete")).unwrap();
        let _turn = crate::session::lock_table(&crate::paths::ENV_LOCK);
        crate::vault::forget_data_folder_in_use();
        assert!(crate::vault::data_folder_entered(root.root()));
        let activation = crate::vault::activation(root.root()).unwrap();
        let edit = |id: &DeviceId, expected: Option<Label>, feature| DeviceEdit {
            activation: activation.clone(),
            id: id.clone(),
            expected,
            name: "Desk".into(),
            feature,
        };
        let expected = registry_settings(&root).unwrap().devices[&other].clone();
        let renamed = rename_device(&root, edit(&other, Some(expected), None)).unwrap();
        assert_eq!(renamed[&other].name.as_deref(), Some("Desk"));
        assert!(rename_device(&root, edit(&id, None, Some(Feature::BackupFolders))).is_err());
        let mut settings = registry_settings(&root).unwrap();
        settings.backup_folders.devices.0.clear();
        settings
            .unlocked_folders
            .devices
            .0
            .insert(id.clone(), DeviceGroup::for_device(here));
        write_app_settings_toml(root.root(), &settings).unwrap();
        assert!(!reconcile_devices(&root));
        let settled = registry_settings(&root).unwrap().devices;
        assert_eq!(settled[&other].name.as_deref(), Some("Desk"));
        assert_eq!(settled[&id].number, 1);
        crate::vault::forget_data_folder_in_use();
    }
}
