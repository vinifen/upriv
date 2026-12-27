//! The backup folder lists: the app's (`[backups]` in `settings.toml`) and
//! each vault's (`[backup]` in its `config.toml`), and the folder a vault's
//! zips go to in each choice.
//!
//! The default path keeps them in `upriv-backups/<id>/` beside its `.upriv`.
//! An app row keeps them in `{row}/upriv-backups/{folder id}/`, a vault row in
//! `{row}/upriv-{folder id}-backups/`; each holds `rotating/` and `saves/`,
//! where the zips are ([`super::backup_dirs`]).
//! `{folder id}` is the vault id at the first backup there, kept in
//! `persistence.json`, so a rename keeps finding it. The folder Upriv makes
//! in a row holds its ID file ([`super::folder_id`]).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::backup_dirs::{remove_empty_backup_folders, remove_empty_zips_dirs};
use super::chain::ChoiceName;
use super::folder_id::{remove_if_only_id, IdFile};
use super::model::{Choice, DeviceGroups, FixedChoice, ListedRow, Row};
use super::path_rules::{ListKind, SHARED_BACKUPS_CONTAINER};
use crate::device::ThisDevice;

/// The app list's fixed choice.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppBackupChoice {
    DefaultPath,
}

impl FixedChoice for AppBackupChoice {
    const LIST: ListKind = ListKind::Backup;
    const ALL: &'static [Self] = &[Self::DefaultPath];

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
    /// The folder Upriv makes in a row, which holds its ID file. A row that
    /// already is that folder is used as it is. `None` for the default path.
    pub fn container(&self, folder_id: &str) -> Option<PathBuf> {
        let (row, name) = match self {
            Self::DefaultPath => return None,
            Self::AppRow(row) => (row, SHARED_BACKUPS_CONTAINER.to_string()),
            Self::VaultRow(row) => (row, own_backups_name(folder_id)),
        };
        let base = super::row_folder(&row.path);
        Some(if super::names_folder(&base, &name) {
            base
        } else {
            base.join(name)
        })
    }

    /// The folder that holds `rotating/` and `saves/`, for the folder Upriv
    /// makes in a row at `container`.
    pub fn dir_in(&self, container: PathBuf, folder_id: &str) -> PathBuf {
        match self {
            Self::AppRow(_) => container.join(folder_id),
            Self::DefaultPath | Self::VaultRow(_) => container,
        }
    }

    /// Remove `container`, the folder Upriv made in this row, once no zip and
    /// nothing of the person's is in it. A folder that holds either stays.
    pub(crate) fn remove_idle_container(&self, container: &Path) {
        match self {
            Self::VaultRow(_) => remove_empty_zips_dirs(container),
            Self::AppRow(_) => remove_empty_backup_folders(container),
            Self::DefaultPath => return,
        }
        remove_if_only_id(container, IdFile::Backups);
    }

    pub fn row(&self) -> Option<&Row> {
        self.listed().map(ListedRow::row)
    }

    pub fn listed(&self) -> Option<ListedRow<'_>> {
        match self {
            Self::DefaultPath => None,
            Self::AppRow(row) => Some(ListedRow::App(row)),
            Self::VaultRow(row) => Some(ListedRow::Vault(row)),
        }
    }

    /// Names the choice across the app's list and a vault's
    /// ([`ListedRow::key`]).
    pub fn key(&self) -> String {
        self.listed().map_or_else(
            || AppBackupChoice::DefaultPath.as_str().to_string(),
            ListedRow::key,
        )
    }

    /// The folder the person added, which must exist: a drive that is not
    /// there is never made. `None` for the default path.
    pub fn row_folder(&self) -> Option<PathBuf> {
        self.row().map(|row| super::row_folder(&row.path))
    }

    /// The choice as the UI names it. Each list numbers its own rows, so an
    /// app row and a vault row can have the same name.
    pub fn choice_name(&self) -> ChoiceName {
        self.row().map_or(
            ChoiceName::Fixed {
                choice: AppBackupChoice::DefaultPath.as_str(),
            },
            ChoiceName::of_row,
        )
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

/// The folder with the ID file, for a folder `dir` that holds a vault's zips
/// outside the data folder ([`is_backup_folder`]): itself when it is a
/// vault's own, else the `upriv-backups` around it.
pub(crate) fn container_of(dir: &Path) -> &Path {
    dir.parent()
        .filter(|parent| super::names_folder(parent, SHARED_BACKUPS_CONTAINER))
        .unwrap_or(dir)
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

/// The folders a vault's backups may go to on this device, first to last,
/// each once: the vault's own order, with the app's in the place of As System
/// settings. Never empty: the default path always has a place.
pub fn chain(
    app: &AppBackupFolders,
    vault: &DeviceGroups<VaultBackupChoice>,
    device: &ThisDevice,
) -> Vec<BackupPlace> {
    let mut chain = Vec::new();
    let mut push = |place: BackupPlace| {
        if !chain.contains(&place) {
            chain.push(place);
        }
    };
    for choice in vault.order_here(device) {
        match choice {
            Choice::Row(number) => {
                if let Some(row) = vault.row_here(device, number) {
                    push(BackupPlace::VaultRow(row.clone()));
                }
            }
            Choice::Fixed(VaultBackupChoice::Inherit) => {
                for choice in app.devices.order_here(device) {
                    match choice {
                        Choice::Row(number) => {
                            if let Some(row) = app.devices.row_here(device, number) {
                                push(BackupPlace::AppRow(row.clone()));
                            }
                        }
                        Choice::Fixed(AppBackupChoice::DefaultPath) => {
                            push(BackupPlace::DefaultPath);
                        }
                    }
                }
            }
            Choice::Fixed(VaultBackupChoice::DefaultPath) => push(BackupPlace::DefaultPath),
        }
    }
    chain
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
            id: None,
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
                    rows: Some(vec![row(1, path)]),
                    ..GroupChange::default()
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
        order: Vec<Choice<AppBackupChoice>>,
    ) -> AppBackupFolders {
        let mut app = AppBackupFolders::default();
        app.devices.0.insert(
            here.id.clone().unwrap(),
            DeviceGroup {
                rows,
                order,
                next_number: 9,
                ..DeviceGroup::for_device(here)
            },
        );
        app
    }

    fn vault_with(
        here: &ThisDevice,
        rows: Vec<Row>,
        order: Vec<Choice<VaultBackupChoice>>,
    ) -> DeviceGroups<VaultBackupChoice> {
        let mut vault = DeviceGroups::default();
        vault.0.insert(
            here.id.clone().unwrap(),
            DeviceGroup {
                rows,
                order,
                next_number: 9,
                ..DeviceGroup::for_device(here)
            },
        );
        vault
    }

    const DEFAULT_PATH: Choice<AppBackupChoice> = Choice::Fixed(AppBackupChoice::DefaultPath);
    const INHERIT: Choice<VaultBackupChoice> = Choice::Fixed(VaultBackupChoice::Inherit);
    const OWN_DEFAULT_PATH: Choice<VaultBackupChoice> =
        Choice::Fixed(VaultBackupChoice::DefaultPath);

    #[test]
    fn session_priority_preserves_the_remaining_order_and_is_scoped_to_the_list() {
        use crate::folder_list::session::{preference, prioritize, Member, Preference};
        let here = crate::device::this_device();
        let root = tempfile::tempdir().unwrap();
        let mut app = app_with(
            here,
            vec![row(1, "/one"), row(2, "/two")],
            vec![
                Choice::Row(1),
                Choice::Fixed(AppBackupChoice::DefaultPath),
                Choice::Row(2),
            ],
        );
        let original = app.devices.order_here(here);
        let mut pick = Preference {
            choice: Member::Row(2),
            order: vec![
                Member::Row(1),
                Member::Fixed("default_path".into()),
                Member::Row(2),
            ],
            path: Some("/two".into()),
        };
        preference(root.path(), ListKind::Backup, None, Some(pick.clone()));
        prioritize(root.path(), Some("vault"), &mut app.devices);
        assert_eq!(app.devices.order_here(here), original);
        let mut runtime = app.clone();
        prioritize(root.path(), None, &mut runtime.devices);
        assert_eq!(
            runtime.devices.order_here(here),
            [original[2], original[0], original[1]]
        );
        pick.choice = Member::Row(1);
        preference(root.path(), ListKind::Backup, None, Some(pick));
        prioritize(root.path(), None, &mut app.devices);
        assert_eq!(app.devices.order_here(here), original);
    }

    #[test]
    fn a_device_with_no_group_backs_up_into_the_data_folder() {
        assert_eq!(
            chain(
                &AppBackupFolders::default(),
                &DeviceGroups::default(),
                &device(b"desk"),
            ),
            [BackupPlace::DefaultPath]
        );
    }

    #[test]
    fn the_folder_of_each_choice_holds_the_zips() {
        let dir = |place: BackupPlace, id: &str| {
            let container = place.container(id).unwrap();
            place.dir_in(container, id)
        };
        assert_eq!(BackupPlace::DefaultPath.container("notes"), None);
        assert_eq!(
            dir(BackupPlace::AppRow(row(1, "/mnt/b")), "notes"),
            PathBuf::from("/mnt/b/upriv-backups/notes")
        );
        assert_eq!(
            dir(BackupPlace::AppRow(row(1, "/mnt/b/upriv-backups")), "notes"),
            PathBuf::from("/mnt/b/upriv-backups/notes")
        );
        assert_eq!(
            dir(BackupPlace::VaultRow(row(1, "/mnt/b")), "old-id"),
            PathBuf::from("/mnt/b/upriv-old-id-backups")
        );
        assert_eq!(
            dir(
                BackupPlace::VaultRow(row(1, "/mnt/b/upriv-notes-backups")),
                "notes"
            ),
            PathBuf::from("/mnt/b/upriv-notes-backups")
        );
    }

    #[test]
    fn a_backup_folder_is_one_a_row_choice_makes_for_any_vault() {
        for place in [
            BackupPlace::AppRow(row(1, "/mnt/b")),
            BackupPlace::AppRow(row(1, "/mnt/b/upriv-backups")),
            BackupPlace::VaultRow(row(1, "/mnt/b")),
            BackupPlace::VaultRow(row(1, "/mnt/b/upriv-old-id-backups")),
        ] {
            let container = place.container("old-id").unwrap();
            assert!(
                is_backup_folder(&place.dir_in(container, "old-id")),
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
    fn the_chain_is_the_vaults_order_with_the_apps_in_the_place_of_inherit() {
        let here = device(b"desk");
        let app = app_with(
            &here,
            vec![row(2, "/mnt/b"), row(1, "/mnt/a")],
            vec![Choice::Row(2), DEFAULT_PATH, Choice::Row(1)],
        );
        let own = || vec![row(1, "/mnt/v")];
        let vault_row = || BackupPlace::VaultRow(row(1, "/mnt/v"));
        let app_row = |number, path| BackupPlace::AppRow(row(number, path));
        let through_app = || {
            vec![
                app_row(2, "/mnt/b"),
                BackupPlace::DefaultPath,
                app_row(1, "/mnt/a"),
            ]
        };

        let first = vault_with(
            &here,
            own(),
            vec![Choice::Row(1), INHERIT, OWN_DEFAULT_PATH],
        );
        let mut expected = vec![vault_row()];
        expected.extend(through_app());
        assert_eq!(chain(&app, &first, &here), expected);

        let last = vault_with(
            &here,
            own(),
            vec![INHERIT, Choice::Row(1), OWN_DEFAULT_PATH],
        );
        let mut expected = through_app();
        expected.push(vault_row());
        assert_eq!(chain(&app, &last, &here), expected);

        let default_first = vault_with(
            &here,
            own(),
            vec![OWN_DEFAULT_PATH, Choice::Row(1), INHERIT],
        );
        assert_eq!(
            chain(&app, &default_first, &here),
            [
                BackupPlace::DefaultPath,
                vault_row(),
                app_row(2, "/mnt/b"),
                app_row(1, "/mnt/a"),
            ]
        );
    }

    #[test]
    fn the_lists_round_trip() {
        let here = device(b"desk");
        let app = app_with(
            &here,
            vec![row(1, "/mnt/a")],
            vec![Choice::Row(1), DEFAULT_PATH],
        );
        let text = toml::to_string(&app).unwrap();
        assert!(text.contains("order = [1, \"default_path\"]"), "{text}");
        assert_eq!(toml::from_str::<AppBackupFolders>(&text).unwrap(), app);
    }

    #[test]
    fn a_choice_is_named_apart_in_each_list() {
        assert_eq!(BackupPlace::DefaultPath.key(), "default_path");
        for (place, key) in [
            (BackupPlace::AppRow(row(2, "/a")), "app-2"),
            (BackupPlace::VaultRow(row(2, "/a")), "vault-2"),
        ] {
            assert_eq!(place.key(), key);
            assert!(ListedRow::is_key(key));
        }
        for other in [
            "app-",
            "app-02",
            "app-x",
            "vault",
            "data",
            "f1",
            "default_path",
        ] {
            assert!(!ListedRow::is_key(other), "{other}");
        }
    }
}
