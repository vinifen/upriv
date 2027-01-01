//! The backup folder lists: the app's (`[backup_folders]` in `app_settings.toml`) and
//! each vault's (`[backup]` in its `vault_settings.toml`), and the folder a vault's
//! zips go to in each choice.
//!
//! Each choice keeps them in `upriv-backups/{vault id}/`: beside the data
//! folder's `.upriv` for the default folder, inside the row for a row, whichever
//! list holds it. That folder holds `rotating/` and `saves/`, where the zips
//! are ([`super::backup_dirs`]). Each `upriv-backups` holds its
//! `.upriv-folder.toml` ([`super::folder_file`]).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

use super::chain::ChoiceName;
use super::model::{Choice, DeviceGroups, FixedChoice, ListedRow, PlacedRow, Row};
use super::path_rules::{same_path, ListKind, BACKUPS_FOLDER_NAME};
use crate::device::{DeviceSystem, ThisDevice};
use crate::host_fs::{is_tree_root, path_text};

/// The app list's fixed choice.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppBackupChoice {
    Default,
}

impl FixedChoice for AppBackupChoice {
    const LIST: ListKind = ListKind::BackupFolder;
    const ALL: &'static [Self] = &[Self::Default];

    fn as_str(self) -> &'static str {
        "default"
    }
}

/// A vault list's fixed choices, top to bottom.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultBackupChoice {
    /// As App settings: the app's list.
    Inherit,
    Default,
}

impl FixedChoice for VaultBackupChoice {
    const LIST: ListKind = ListKind::BackupFolder;
    const ALL: &'static [Self] = &[Self::Inherit, Self::Default];

    fn as_str(self) -> &'static str {
        match self {
            Self::Inherit => "inherit",
            Self::Default => "default",
        }
    }
}

/// `[backup_folders]` in `app_settings.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AppBackupFolders {
    #[serde(default, skip_serializing_if = "DeviceGroups::is_empty")]
    pub devices: DeviceGroups<AppBackupChoice>,
}

/// Where a vault's backups go on this device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackupPlace {
    Default,
    AppRow(PlacedRow),
    VaultRow(PlacedRow),
}

impl BackupPlace {
    /// The `upriv-backups` of a row. `None` for the default folder, whose
    /// place the data folder gives.
    pub fn upriv_folder(&self) -> Option<PathBuf> {
        self.row().map(upriv_folder_of_row)
    }

    /// Whether both keep the zips in one folder. `beside` is the
    /// `upriv-backups` of the default folder.
    fn is_the_folder_of(&self, other: &Self, beside: &Path) -> bool {
        let system = DeviceSystem::current();
        let folder = |place: &Self| place.upriv_folder().unwrap_or_else(|| beside.into());
        let same = |a: &str, b: &str| same_path(system, a, b);
        let (a, b) = (folder(self), folder(other));
        // A phone's row is told by its address: each has a root of its own here.
        let rows = self.row().zip(other.row());
        a == b
            || same(&path_text(&a), &path_text(&b))
            || rows.is_some_and(|(a, b)| same(&a.path, &b.path))
    }

    pub fn row(&self) -> Option<&Row> {
        self.listed().map(ListedRow::row)
    }

    pub fn listed(&self) -> Option<ListedRow<'_>> {
        match self {
            Self::Default => None,
            Self::AppRow(row) => Some(ListedRow::App(row)),
            Self::VaultRow(row) => Some(ListedRow::Vault(row)),
        }
    }

    /// Names the choice across the app's list and a vault's
    /// ([`ListedRow::key`]).
    pub fn key(&self) -> String {
        self.listed().map_or_else(
            || AppBackupChoice::Default.as_str().to_string(),
            ListedRow::key,
        )
    }

    /// The folder the person added, which must exist: a drive that is not
    /// there is never made. `None` for the default folder.
    pub fn row_folder(&self) -> Option<PathBuf> {
        self.row().map(|row| super::row_folder(&row.path))
    }

    /// The choice as the UI names it. Each list numbers its own rows, so an
    /// app row and a vault row can have the same name.
    pub fn choice_name(&self) -> ChoiceName {
        self.listed().map_or(
            ChoiceName::Fixed {
                choice: AppBackupChoice::Default.as_str(),
            },
            ListedRow::choice_name,
        )
    }
}

/// The `upriv-backups` in the row's folder, or the row itself when it already
/// is one.
pub(crate) fn upriv_folder_of_row(row: &Row) -> PathBuf {
    super::upriv_folder_in(&row.path, BACKUPS_FOLDER_NAME)
}

/// The folders Default folder names here, in both lists: a row may not repeat
/// the data folder, nor its `upriv-backups/`.
pub fn fixed_backup_folders(data_folder: &Path) -> Vec<String> {
    [
        data_folder.to_path_buf(),
        data_folder.join(BACKUPS_FOLDER_NAME),
    ]
    .iter()
    .map(|path| path_text(path))
    .collect()
}

/// The `upriv-backups` around `dir`, a folder that holds a vault's zips
/// ([`is_backup_folder`]).
pub(crate) fn upriv_folder_of(dir: &Path) -> &Path {
    dir.parent().unwrap_or(dir)
}

/// Whether `dir` is a folder Upriv keeps a vault's zips in outside the data
/// folder, for any vault: `{vault id}` inside an `upriv-backups`, or inside a
/// folder picked on a phone, whose root here does not tell its name. Names
/// compare the way [`super::names_folder`] compares them.
pub(crate) fn is_backup_folder(dir: &Path) -> bool {
    let Some(last) = dir.file_name().and_then(|last| last.to_str()) else {
        return false;
    };
    let last: String = if cfg!(any(windows, target_os = "macos", target_os = "ios")) {
        last.to_lowercase().nfc().collect()
    } else {
        last.nfc().collect()
    };
    crate::paths::vault_id_is_valid(&last)
        && dir.parent().is_some_and(|parent| {
            super::names_folder(parent, BACKUPS_FOLDER_NAME) || is_tree_root(parent)
        })
}

/// The folders a vault's backups may go to on this device, first to last: the
/// vault's own order, with the app's in the place of As App settings. Two
/// choices that keep the zips in one folder are one, the first. `beside` is
/// the default folder's `upriv-backups`, which always has a place.
pub fn chain(
    beside: &Path,
    app: &AppBackupFolders,
    vault: &DeviceGroups<VaultBackupChoice>,
    device: &ThisDevice,
) -> Vec<BackupPlace> {
    let mut chain: Vec<BackupPlace> = Vec::new();
    let mut push = |place: BackupPlace| {
        if !chain
            .iter()
            .any(|kept| kept.is_the_folder_of(&place, beside))
        {
            chain.push(place);
        }
    };
    for choice in vault.order_here(device) {
        match choice {
            Choice::Row(number) => {
                if let Some(row) = vault.placed_here(device, number) {
                    push(BackupPlace::VaultRow(row));
                }
            }
            Choice::Fixed(VaultBackupChoice::Inherit) => {
                for choice in app.devices.order_here(device) {
                    match choice {
                        Choice::Row(number) => {
                            if let Some(row) = app.devices.placed_here(device, number) {
                                push(BackupPlace::AppRow(row));
                            }
                        }
                        Choice::Fixed(AppBackupChoice::Default) => {
                            push(BackupPlace::Default);
                        }
                    }
                }
            }
            Choice::Fixed(VaultBackupChoice::Default) => push(BackupPlace::Default),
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

    /// The row `number`, at `place` of its list.
    fn placed(place: u32, number: u32, path: &str) -> PlacedRow {
        let row = row(number, path);
        PlacedRow { row, place }
    }

    #[cfg(unix)]
    #[test]
    fn a_row_may_not_be_the_data_folder_nor_its_backups() {
        use crate::folder_list::{apply_changes, GroupChange, ListChanges};
        let here = device(b"desk");
        let fixed = fixed_backup_folders(Path::new("/data"));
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

    /// The `upriv-backups` of the data folder.
    const BESIDE: &str = "/data/upriv-backups";
    const DEFAULT_CHOICE: Choice<AppBackupChoice> = Choice::Fixed(AppBackupChoice::Default);
    const INHERIT: Choice<VaultBackupChoice> = Choice::Fixed(VaultBackupChoice::Inherit);
    const OWN_DEFAULT_PATH: Choice<VaultBackupChoice> = Choice::Fixed(VaultBackupChoice::Default);

    #[test]
    fn session_priority_preserves_the_remaining_order_and_is_scoped_to_the_list() {
        use crate::folder_list::session::{prioritize, set_list_pick, Member, Pick};
        let here = crate::device::this_device();
        let root = tempfile::tempdir().unwrap();
        let mut app = app_with(
            here,
            vec![row(1, "/one"), row(2, "/two")],
            vec![
                Choice::Row(1),
                Choice::Fixed(AppBackupChoice::Default),
                Choice::Row(2),
            ],
        );
        let original = app.devices.order_here(here);
        let set = |pick| set_list_pick(root.path(), ListKind::BackupFolder, None, pick);
        set(Some(Pick {
            choice: Member::Row(2),
            path: Some("/two".into()),
        }));
        prioritize(root.path(), Some("vault"), &mut app.devices);
        assert_eq!(app.devices.order_here(here), original);
        let mut runtime = app.clone();
        prioritize(root.path(), None, &mut runtime.devices);
        assert_eq!(
            runtime.devices.order_here(here),
            [original[2], original[0], original[1]]
        );
        // Each row keeps the place the saved order gives it.
        let own = DeviceGroups::default();
        assert_eq!(
            chain(Path::new(BESIDE), &runtime, &own, here),
            [
                BackupPlace::AppRow(placed(3, 2, "/two")),
                BackupPlace::AppRow(placed(1, 1, "/one")),
                BackupPlace::Default,
            ]
        );
        set(None);
        prioritize(root.path(), None, &mut app.devices);
        assert_eq!(app.devices.order_here(here), original);
    }

    #[test]
    fn a_device_with_no_group_backs_up_into_the_data_folder() {
        assert_eq!(
            chain(
                Path::new(BESIDE),
                &AppBackupFolders::default(),
                &DeviceGroups::default(),
                &device(b"desk"),
            ),
            [BackupPlace::Default]
        );
    }

    #[test]
    fn both_lists_keep_a_vaults_zips_in_the_same_folder_of_a_row() {
        assert_eq!(BackupPlace::Default.upriv_folder(), None);
        for path in ["/mnt/b", "/mnt/b/upriv-backups"] {
            for place in [
                BackupPlace::AppRow(placed(1, 1, path)),
                BackupPlace::VaultRow(placed(1, 1, path)),
            ] {
                let upriv_folder = place.upriv_folder().unwrap();
                assert_eq!(upriv_folder, Path::new("/mnt/b/upriv-backups"));
                assert!(is_backup_folder(&upriv_folder.join("notes")));
                assert_eq!(upriv_folder_of(&upriv_folder.join("notes")), upriv_folder);
            }
        }
        for dir in [
            "/home/alice",
            "/home/alice/.ssh",
            "/mnt/b/upriv-backups",
            "/mnt/b/upriv-notes-backups",
            "/mnt/b/upriv-backups/Notes Trip",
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
            vec![Choice::Row(2), DEFAULT_CHOICE, Choice::Row(1)],
        );
        let own = || vec![row(1, "/mnt/v")];
        let vault_row = |place| BackupPlace::VaultRow(placed(place, 1, "/mnt/v"));
        let app_row = |place, number, path| BackupPlace::AppRow(placed(place, number, path));
        let through_app = || {
            vec![
                app_row(1, 2, "/mnt/b"),
                BackupPlace::Default,
                app_row(3, 1, "/mnt/a"),
            ]
        };

        let first = vault_with(
            &here,
            own(),
            vec![Choice::Row(1), INHERIT, OWN_DEFAULT_PATH],
        );
        let mut expected = vec![vault_row(1)];
        expected.extend(through_app());
        assert_eq!(chain(Path::new(BESIDE), &app, &first, &here), expected);

        let last = vault_with(
            &here,
            own(),
            vec![INHERIT, Choice::Row(1), OWN_DEFAULT_PATH],
        );
        let mut expected = through_app();
        expected.push(vault_row(2));
        assert_eq!(chain(Path::new(BESIDE), &app, &last, &here), expected);

        let default_first = vault_with(
            &here,
            own(),
            vec![OWN_DEFAULT_PATH, Choice::Row(1), INHERIT],
        );
        assert_eq!(
            chain(Path::new(BESIDE), &app, &default_first, &here),
            [
                BackupPlace::Default,
                vault_row(2),
                app_row(1, 2, "/mnt/b"),
                app_row(3, 1, "/mnt/a"),
            ]
        );
    }

    /// A phone's folder is reached at a root that does not tell its name: the
    /// address does.
    #[test]
    fn an_upriv_backups_picked_on_a_phone_is_used_as_it_is() {
        let tree = |id: &str| {
            format!("content://com.android.externalstorage.documents/tree/1A2B-3C4D%3A{id}")
        };
        for (id, holder) in [
            ("upriv-backups", true),
            ("Copies%2Fupriv-backups", true),
            ("Copies", false),
        ] {
            let root = crate::host_fs::tree_root(&tree(id));
            let upriv_folder = BackupPlace::VaultRow(placed(1, 1, &tree(id)))
                .upriv_folder()
                .unwrap();
            let expected = if holder {
                root
            } else {
                root.join("upriv-backups")
            };
            assert_eq!(upriv_folder, expected, "{id}");
            assert!(is_backup_folder(&upriv_folder.join("notes")), "{id}");
        }
    }

    #[test]
    fn two_choices_that_lead_to_one_folder_are_one() {
        let here = device(b"desk");
        let app = app_with(
            &here,
            vec![
                row(1, "/mnt/b"),
                row(2, "/mnt/b/upriv-backups"),
                row(3, "/data"),
            ],
            vec![
                Choice::Row(3),
                Choice::Row(2),
                Choice::Row(1),
                DEFAULT_CHOICE,
            ],
        );
        let vault = vault_with(
            &here,
            vec![row(1, "/mnt/b/")],
            vec![INHERIT, Choice::Row(1), OWN_DEFAULT_PATH],
        );
        assert_eq!(
            chain(Path::new(BESIDE), &app, &vault, &here),
            [
                BackupPlace::AppRow(placed(1, 3, "/data")),
                BackupPlace::AppRow(placed(2, 2, "/mnt/b/upriv-backups")),
            ]
        );
        let first = vault_with(
            &here,
            vec![row(1, "/mnt/b/")],
            vec![Choice::Row(1), OWN_DEFAULT_PATH, INHERIT],
        );
        assert_eq!(
            chain(Path::new(BESIDE), &app, &first, &here),
            [
                BackupPlace::VaultRow(placed(1, 1, "/mnt/b/")),
                BackupPlace::Default,
            ]
        );
    }

    #[test]
    fn the_lists_round_trip() {
        let here = device(b"desk");
        let app = app_with(
            &here,
            vec![row(1, "/mnt/a")],
            vec![Choice::Row(1), DEFAULT_CHOICE],
        );
        let text = toml::to_string(&app).unwrap();
        assert!(text.contains("order = [1, \"default\"]"), "{text}");
        assert_eq!(toml::from_str::<AppBackupFolders>(&text).unwrap(), app);
    }

    #[test]
    fn a_choice_is_named_apart_in_each_list() {
        assert_eq!(BackupPlace::Default.key(), "default");
        for (place, key) in [
            (BackupPlace::AppRow(placed(1, 2, "/a")), "app-2"),
            (BackupPlace::VaultRow(placed(1, 2, "/a")), "vault-2"),
        ] {
            assert_eq!(place.key(), key);
            assert!(ListedRow::is_key(key));
        }
        for other in ["app-", "app-02", "app-x", "vault", "data", "f1", "default"] {
            assert!(!ListedRow::is_key(other), "{other}");
        }
    }
}
