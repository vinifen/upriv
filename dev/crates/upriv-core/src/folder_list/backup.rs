//! The backup folder lists: the app's (`[backups]` in `settings.toml`) and
//! each vault's (`[backup]` in its `config.toml`), and the folder a vault's
//! zips go to in each choice.
//!
//! The default path keeps them in `upriv-backups/<id>/` beside its `.upriv`.
//! An app row keeps them in `{row}/upriv-backups/{folder id}/`, a vault row in
//! `{row}/upriv-{folder id}-backups/`; each holds the zips and `saves/`.
//! `{folder id}` is the vault id at the first backup there, kept in
//! `persistence.json`, so a rename keeps finding it.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::chain::{ChoiceName, Level, ListName, Switch};
use super::model::{DeviceGroups, FixedChoice, Row, Selection};
use super::path_rules::{ListKind, SHARED_BACKUPS_CONTAINER};
use crate::device::ThisDevice;
use crate::folder_probe::FolderState;

/// The app list's fixed choice.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppBackupChoice {
    DefaultPath,
}

impl FixedChoice for AppBackupChoice {
    const LIST: ListKind = ListKind::Backup;
    const ALL: &'static [Self] = &[Self::DefaultPath];
    const DEFAULT: Selection<Self> = Selection::Fixed(Self::DefaultPath);
    const ALLOWS_NOTHING: bool = false;

    fn as_str(self) -> &'static str {
        "default_path"
    }
}

/// A vault list's fixed choices, top to bottom.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultBackupChoice {
    /// As System settings: the app's list.
    Inherit,
    DefaultPath,
}

impl FixedChoice for VaultBackupChoice {
    const LIST: ListKind = ListKind::Backup;
    const ALL: &'static [Self] = &[Self::Inherit, Self::DefaultPath];
    const DEFAULT: Selection<Self> = Selection::Fixed(Self::Inherit);
    const ALLOWS_NOTHING: bool = false;

    fn as_str(self) -> &'static str {
        match self {
            Self::Inherit => "inherit",
            Self::DefaultPath => "default_path",
        }
    }
}

/// `[backups]` in `settings.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AppBackupFolders {
    #[serde(default, skip_serializing_if = "DeviceGroups::is_empty")]
    pub devices: DeviceGroups<AppBackupChoice>,
}

/// Where a vault's backups go on this device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackupPlace {
    DefaultPath,
    AppRow(Row),
    VaultRow(Row),
}

impl BackupPlace {
    /// The folder that holds the zips and `saves/`. A row that already is
    /// that folder is used as it is.
    pub fn dir(&self, vault_dir: &Path, folder_id: &str) -> PathBuf {
        match self {
            Self::DefaultPath => crate::paths::default_backup_path(vault_dir),
            Self::AppRow(row) => {
                let base = super::row_folder(&row.path);
                if super::names_folder(&base, SHARED_BACKUPS_CONTAINER) {
                    base.join(folder_id)
                } else {
                    base.join(SHARED_BACKUPS_CONTAINER).join(folder_id)
                }
            }
            Self::VaultRow(row) => {
                let base = super::row_folder(&row.path);
                let own = own_backups_name(folder_id);
                if super::names_folder(&base, &own) {
                    base
                } else {
                    base.join(own)
                }
            }
        }
    }

    /// The folder the person added, which must exist: a drive that is not
    /// there is never made. `None` for the default path.
    pub fn row_folder(&self) -> Option<PathBuf> {
        match self {
            Self::DefaultPath => None,
            Self::AppRow(row) | Self::VaultRow(row) => Some(super::row_folder(&row.path)),
        }
    }

    pub fn row_path(&self) -> Option<&str> {
        match self {
            Self::DefaultPath => None,
            Self::AppRow(row) | Self::VaultRow(row) => Some(row.path.as_str()),
        }
    }

    /// The choice as the UI names it. Each list numbers its own rows, so an
    /// app row and a vault row can have the same name.
    pub fn choice_name(&self) -> ChoiceName {
        match self {
            Self::DefaultPath => ChoiceName::Fixed {
                choice: AppBackupChoice::DefaultPath.as_str(),
            },
            Self::AppRow(row) | Self::VaultRow(row) => ChoiceName::Row {
                number: row.number,
                name: row.name.clone(),
            },
        }
    }
}

/// The folders the app list's fixed choice names here: a row may not repeat
/// the data folder, whose `upriv-backups/` holds each vault's zips, nor that
/// folder, where an app row would write beside them.
pub fn app_fixed_backup_folders(data_folder: &Path) -> Vec<String> {
    [
        data_folder.to_path_buf(),
        data_folder.join(SHARED_BACKUPS_CONTAINER),
    ]
    .iter()
    .map(|path| path.to_string_lossy().into_owned())
    .collect()
}

/// `upriv-<folder id>-backups`.
pub fn own_backups_name(folder_id: &str) -> String {
    format!("upriv-{folder_id}-backups")
}

/// Whether `dir` is a folder Upriv keeps a vault's zips in outside the data
/// folder, for any vault: `upriv-<folder id>-backups` (a vault's row), or
/// `<folder id>` inside `upriv-backups` (the app's row). Names compare the
/// way [`super::names_folder`] compares them.
pub(crate) fn is_backup_folder(dir: &Path) -> bool {
    let Some(last) = dir.file_name().and_then(|last| last.to_str()) else {
        return false;
    };
    let last = if cfg!(any(windows, target_os = "macos", target_os = "ios")) {
        last.to_ascii_lowercase()
    } else {
        last.to_string()
    };
    let own = last
        .strip_prefix("upriv-")
        .and_then(|rest| rest.strip_suffix("-backups"));
    if own.is_some_and(crate::paths::slug_id_is_valid) {
        return true;
    }
    crate::paths::slug_id_is_valid(&last)
        && dir
            .parent()
            .is_some_and(|parent| super::names_folder(parent, SHARED_BACKUPS_CONTAINER))
}

fn app_selected(app: &AppBackupFolders, device: &ThisDevice) -> Option<BackupPlace> {
    match app.devices.selection_here(device) {
        Selection::Row(number) => app
            .devices
            .row_here(device, number)
            .filter(|r| r.usable(device, ListKind::Backup))
            .cloned()
            .map(BackupPlace::AppRow),
        Selection::Fixed(AppBackupChoice::DefaultPath) | Selection::Nothing => {
            Some(BackupPlace::DefaultPath)
        }
    }
}

/// The folder this device's selection names for a vault's backups.
pub(crate) fn checked_selection(
    app: &AppBackupFolders,
    vault: &DeviceGroups<VaultBackupChoice>,
    device: &ThisDevice,
) -> Option<BackupPlace> {
    match vault.selection_here(device) {
        Selection::Row(number) => vault
            .row_here(device, number)
            .filter(|r| r.usable(device, ListKind::Backup))
            .cloned()
            .map(BackupPlace::VaultRow),
        Selection::Fixed(VaultBackupChoice::DefaultPath) => Some(BackupPlace::DefaultPath),
        Selection::Fixed(VaultBackupChoice::Inherit) | Selection::Nothing => {
            app_selected(app, device)
        }
    }
}

/// Automatic backup writers can fall back when a configured row is invalid.
pub fn selected_place(
    app: &AppBackupFolders,
    vault: &DeviceGroups<VaultBackupChoice>,
    device: &ThisDevice,
) -> BackupPlace {
    checked_selection(app, vault, device).unwrap_or(BackupPlace::DefaultPath)
}

/// The order failover tries for a vault: its own rows, then the app's
/// selection, then the app's rows, then the default path.
pub fn chain(
    app: &AppBackupFolders,
    vault: &DeviceGroups<VaultBackupChoice>,
    device: &ThisDevice,
) -> Vec<BackupPlace> {
    let mut chain: Vec<BackupPlace> = vault
        .rows_here(device)
        .iter()
        .filter(|r| r.usable(device, ListKind::Backup))
        .cloned()
        .map(BackupPlace::VaultRow)
        .collect();
    let mut push = |place: BackupPlace| {
        if !chain.contains(&place) {
            chain.push(place);
        }
    };
    push(app_selected(app, device).unwrap_or(BackupPlace::DefaultPath));
    for row in app
        .devices
        .rows_here(device)
        .iter()
        .filter(|r| r.usable(device, ListKind::Backup))
    {
        push(BackupPlace::AppRow(row.clone()));
    }
    push(BackupPlace::DefaultPath);
    chain
}

/// The selections that taking `place` changes on this device.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct BackupSelections {
    pub vault: Option<Selection<VaultBackupChoice>>,
    pub app: Option<Selection<AppBackupChoice>>,
}

/// A vault row is the vault's own. Anything else is reached through the
/// app's chain: the vault uses the app's, and the app takes the place. A
/// vault that chose the default path keeps it.
pub fn selections_taking(
    app: &AppBackupFolders,
    vault: &DeviceGroups<VaultBackupChoice>,
    device: &ThisDevice,
    place: &BackupPlace,
) -> BackupSelections {
    let vault_now = vault.selection_here(device);
    let app_now = app.devices.selection_here(device);
    let (vault_to, app_to) = match place {
        BackupPlace::VaultRow(row) => (Selection::Row(row.number), None),
        BackupPlace::AppRow(row) => (
            Selection::Fixed(VaultBackupChoice::Inherit),
            Some(Selection::Row(row.number)),
        ),
        BackupPlace::DefaultPath
            if vault_now == Selection::Fixed(VaultBackupChoice::DefaultPath) =>
        {
            (vault_now, None)
        }
        BackupPlace::DefaultPath => (
            Selection::Fixed(VaultBackupChoice::Inherit),
            Some(Selection::Fixed(AppBackupChoice::DefaultPath)),
        ),
    };
    BackupSelections {
        vault: (vault_now != vault_to).then_some(vault_to),
        app: app_to.filter(|to| app_now != *to),
    }
}

/// The switches `taking` records, named from the lists as they were.
pub fn switches(
    app: &AppBackupFolders,
    vault: &DeviceGroups<VaultBackupChoice>,
    device: &ThisDevice,
    vault_id: &str,
    taking: BackupSelections,
    reason: FolderState,
) -> Vec<Switch> {
    let mut out = Vec::new();
    if let Some(to) = taking.vault {
        out.push(Switch {
            list: ListName::Backup,
            level: Level::Vault,
            vault: Some(vault_id.to_string()),
            from: vault.choice_name(device, vault.selection_here(device)),
            to: vault.choice_name(device, to),
            reason,
            saved: false,
        });
    }
    if let Some(to) = taking.app {
        out.push(Switch {
            list: ListName::Backup,
            level: Level::App,
            vault: None,
            from: app
                .devices
                .choice_name(device, app.devices.selection_here(device)),
            to: app.devices.choice_name(device, to),
            reason,
            saved: false,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::folder_list::model::tests::device;
    use crate::folder_list::model::DeviceGroup;

    fn row(number: u32, path: &str) -> Row {
        Row {
            number,
            name: String::new(),
            path: path.into(),
        }
    }

    #[cfg(unix)]
    #[test]
    fn an_app_row_may_not_be_the_data_folder_nor_its_backups() {
        use crate::folder_list::{apply_changes, GroupChange, ListChanges};
        let here = device(b"desk");
        let fixed = app_fixed_backup_folders(Path::new("/data"));
        for path in ["/data", "/data/upriv-backups/", "/data/other"] {
            let mut changes = ListChanges::<AppBackupChoice>::default();
            changes.groups.insert(
                here.id.clone().unwrap(),
                GroupChange {
                    membership: None,
                    remove: false,
                    rows: Some(vec![row(1, path)]),
                    next_number: None,
                    selected: None,
                },
            );
            let mut groups = DeviceGroups::default();
            let applied = apply_changes(&mut groups, &changes, &here, &fixed);
            assert_eq!(
                matches!(applied, Err(crate::UprivError::FolderPathDuplicate { .. })),
                path != "/data/other",
                "{path}"
            );
        }
    }

    fn app_with(
        here: &ThisDevice,
        rows: Vec<Row>,
        selected: Selection<AppBackupChoice>,
    ) -> AppBackupFolders {
        let mut app = AppBackupFolders::default();
        app.devices.0.insert(
            here.id.clone().unwrap(),
            DeviceGroup {
                rows,
                selected,
                next_number: 9,
                ..DeviceGroup::for_device(here)
            },
        );
        app
    }

    fn vault_with(
        here: &ThisDevice,
        rows: Vec<Row>,
        selected: Selection<VaultBackupChoice>,
    ) -> DeviceGroups<VaultBackupChoice> {
        let mut vault = DeviceGroups::default();
        vault.0.insert(
            here.id.clone().unwrap(),
            DeviceGroup {
                rows,
                selected,
                next_number: 9,
                ..DeviceGroup::for_device(here)
            },
        );
        vault
    }

    #[test]
    fn a_device_with_no_group_backs_up_into_the_data_folder() {
        let here = device(b"desk");
        let place = selected_place(
            &AppBackupFolders::default(),
            &DeviceGroups::default(),
            &here,
        );
        assert_eq!(place, BackupPlace::DefaultPath);
    }

    #[test]
    fn the_folder_of_each_choice_holds_the_zips() {
        let vault_dir = Path::new("/data/.upriv/vaults/notes");
        assert_eq!(
            BackupPlace::DefaultPath.dir(vault_dir, "notes"),
            PathBuf::from("/data/upriv-backups/notes")
        );
        assert_eq!(
            BackupPlace::AppRow(row(1, "/mnt/b")).dir(vault_dir, "notes"),
            PathBuf::from("/mnt/b/upriv-backups/notes")
        );
        assert_eq!(
            BackupPlace::AppRow(row(1, "/mnt/b/upriv-backups")).dir(vault_dir, "notes"),
            PathBuf::from("/mnt/b/upriv-backups/notes")
        );
        assert_eq!(
            BackupPlace::VaultRow(row(1, "/mnt/b")).dir(vault_dir, "old-id"),
            PathBuf::from("/mnt/b/upriv-old-id-backups")
        );
        assert_eq!(
            BackupPlace::VaultRow(row(1, "/mnt/b/upriv-notes-backups")).dir(vault_dir, "notes"),
            PathBuf::from("/mnt/b/upriv-notes-backups")
        );
    }

    #[test]
    fn a_backup_folder_is_one_a_row_choice_makes_for_any_vault() {
        let vault_dir = Path::new("/data/.upriv/vaults/notes");
        for place in [
            BackupPlace::AppRow(row(1, "/mnt/b")),
            BackupPlace::AppRow(row(1, "/mnt/b/upriv-backups")),
            BackupPlace::VaultRow(row(1, "/mnt/b")),
            BackupPlace::VaultRow(row(1, "/mnt/b/upriv-old-id-backups")),
        ] {
            assert!(
                is_backup_folder(&place.dir(vault_dir, "old-id")),
                "{place:?}"
            );
        }
        for dir in [
            "/home/alice",
            "/home/alice/.ssh",
            "/mnt/b/upriv-backups",
            "/mnt/b/upriv--backups",
            "/mnt/b/upriv-Notes Trip-backups",
            "/mnt/b/other/notes",
            "/",
            "",
        ] {
            assert!(!is_backup_folder(Path::new(dir)), "{dir}");
        }
    }

    #[test]
    fn the_chain_ends_at_the_data_folder() {
        let here = device(b"desk");
        let app = app_with(
            &here,
            vec![row(1, "/mnt/a"), row(2, "/mnt/b")],
            Selection::Row(2),
        );
        let vault = vault_with(&here, vec![row(1, "/mnt/v")], Selection::Row(1));
        assert_eq!(
            chain(&app, &vault, &here),
            vec![
                BackupPlace::VaultRow(row(1, "/mnt/v")),
                BackupPlace::AppRow(row(2, "/mnt/b")),
                BackupPlace::AppRow(row(1, "/mnt/a")),
                BackupPlace::DefaultPath,
            ]
        );
    }

    #[test]
    fn reaching_the_data_folder_through_the_app_moves_the_app() {
        let here = device(b"desk");
        let app = app_with(&here, vec![row(1, "/mnt/a")], Selection::Row(1));
        let vault = vault_with(&here, vec![row(1, "/mnt/v")], Selection::Row(1));
        let taking = selections_taking(&app, &vault, &here, &BackupPlace::DefaultPath);
        assert_eq!(
            taking,
            BackupSelections {
                vault: Some(Selection::Fixed(VaultBackupChoice::Inherit)),
                app: Some(Selection::Fixed(AppBackupChoice::DefaultPath)),
            }
        );
        let own = vault_with(
            &here,
            Vec::new(),
            Selection::Fixed(VaultBackupChoice::DefaultPath),
        );
        assert_eq!(
            selections_taking(&app, &own, &here, &BackupPlace::DefaultPath),
            BackupSelections::default()
        );
        let switched = switches(&app, &vault, &here, "notes", taking, FolderState::NoRoom);
        assert_eq!(switched.len(), 2);
    }

    #[test]
    fn the_lists_round_trip_and_refuse_nothing_selected() {
        let here = device(b"desk");
        let app = app_with(&here, vec![row(1, "/mnt/a")], Selection::Row(1));
        let text = toml::to_string(&app).unwrap();
        assert_eq!(toml::from_str::<AppBackupFolders>(&text).unwrap(), app);
        assert!(serde_json::from_str::<Selection<VaultBackupChoice>>("\"none\"").is_err());
        assert_eq!(
            serde_json::from_str::<Selection<VaultBackupChoice>>("\"default_path\"").unwrap(),
            Selection::Fixed(VaultBackupChoice::DefaultPath)
        );
    }
}
