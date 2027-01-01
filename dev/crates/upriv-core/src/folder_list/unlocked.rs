//! The unlocked folder lists: the app's (`[unlocked_folders]` in
//! `app_settings.toml`) and each vault's (`[unlocked_folder]` in its
//! `vault_settings.toml`), the folder each vault gets on this device, and the
//! `upriv-unlocked` folder Upriv makes inside a row.
//!
//! A vault's unlocked folder is `{row}/upriv-unlocked/{vault id}`, or
//! `{data folder}/upriv-unlocked/{vault id}` for Beside the data folder.
//! Each `upriv-unlocked` holds its `.upriv-folder.toml`
//! ([`super::folder_file`]) from the first time Upriv uses it.

use crate::host_fs::HostFsQuery;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::chain::ChoiceName;
use super::folder_file::{self, Kept};
use super::model::{Choice, DeviceGroups, FixedChoice, ListedRow, PlacedRow, Row};
use super::path_rules::{ListKind, UNLOCKED_FOLDER_NAME};
use crate::device::ThisDevice;
use crate::error::{Result, UprivError};

/// The app list's fixed choice.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppUnlockedChoice {
    /// `{data folder}/upriv-unlocked`.
    BesideDataFolder,
}

impl FixedChoice for AppUnlockedChoice {
    const LIST: ListKind = ListKind::UnlockedFolder;
    const ALL: &'static [Self] = &[Self::BesideDataFolder];

    /// Upriv puts no vault's files beside the data folder until the person
    /// chooses it.
    fn optional(self) -> bool {
        true
    }

    fn as_str(self) -> &'static str {
        "beside_data_folder"
    }
}

/// A vault list's fixed choice.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultUnlockedChoice {
    /// As App settings: the app's list.
    Inherit,
}

impl FixedChoice for VaultUnlockedChoice {
    const LIST: ListKind = ListKind::UnlockedFolder;
    const ALL: &'static [Self] = &[Self::Inherit];

    fn as_str(self) -> &'static str {
        "inherit"
    }
}

/// `[unlocked_folder] when_encrypted`: whether this encrypted vault gets an
/// unlocked folder, on every device and whichever choice is in use.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EncryptedSwitch {
    /// Follow `[unlocked_folders] when_encrypted`.
    #[default]
    Inherit,
    On,
    Off,
}

/// `[unlocked_folders]` in `app_settings.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AppUnlockedFolders {
    /// Encrypted vaults get an unlocked folder, on every device.
    #[serde(default)]
    pub when_encrypted: bool,
    #[serde(default, skip_serializing_if = "DeviceGroups::is_empty")]
    pub devices: DeviceGroups<AppUnlockedChoice>,
}

fn default_true() -> bool {
    true
}

fn is_true(value: &bool) -> bool {
    *value
}

/// `[unlocked_folder]` in a vault's `vault_settings.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultUnlockedFolder {
    #[serde(default)]
    pub when_encrypted: EncryptedSwitch,
    /// Copy of whether this vault asks before using a new or changed unlocked
    /// folder (`VaultIndex::confirm_changes`). The sealed index decides; only
    /// a save while the vault is open (or confirming the prompt with "don't
    /// ask again") updates this copy. Written only when `false`.
    #[serde(default = "default_true", skip_serializing_if = "is_true")]
    pub confirm_changes: bool,
    #[serde(default, skip_serializing_if = "DeviceGroups::is_empty")]
    pub devices: DeviceGroups<VaultUnlockedChoice>,
}

impl Default for VaultUnlockedFolder {
    fn default() -> Self {
        Self {
            when_encrypted: EncryptedSwitch::default(),
            confirm_changes: true,
            devices: DeviceGroups::default(),
        }
    }
}

/// Whether an encrypted vault gets an unlocked folder.
pub fn encrypted_folder_on(app: &AppUnlockedFolders, vault: &VaultUnlockedFolder) -> bool {
    match vault.when_encrypted {
        EncryptedSwitch::On => true,
        EncryptedSwitch::Off => false,
        EncryptedSwitch::Inherit => app.when_encrypted,
    }
}

/// A row in use as an unlocked folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnlockedRow {
    pub row: PlacedRow,
    /// The lifetime of the row's device group, which a sealed approval is
    /// bound to.
    pub membership: Option<uuid::Uuid>,
    /// Where its `upriv-unlocked` is now, when its drive has another letter
    /// or mount point than its path.
    pub found: Option<PathBuf>,
}

impl UnlockedRow {
    pub fn new(row: PlacedRow, membership: Option<uuid::Uuid>) -> Self {
        Self {
            row,
            membership,
            found: None,
        }
    }
}

/// `upriv-unlocked` in the row's folder, or the row itself when it already is
/// one.
pub(crate) fn upriv_folder_of_row(row: &Row) -> PathBuf {
    super::upriv_folder_in(&row.path, UNLOCKED_FOLDER_NAME)
}

/// Where a vault's unlocked folder is on this device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UnlockedPlace {
    /// Beside the data folder.
    Beside,
    AppRow(UnlockedRow),
    VaultRow(UnlockedRow),
}

impl UnlockedPlace {
    fn unlocked_row(&self) -> Option<&UnlockedRow> {
        match self {
            Self::Beside => None,
            Self::AppRow(row) | Self::VaultRow(row) => Some(row),
        }
    }

    pub fn listed(&self) -> Option<ListedRow<'_>> {
        match self {
            Self::Beside => None,
            Self::AppRow(row) => Some(ListedRow::App(&row.row)),
            Self::VaultRow(row) => Some(ListedRow::Vault(&row.row)),
        }
    }

    pub fn row(&self) -> Option<&Row> {
        self.listed().map(ListedRow::row)
    }

    /// `upriv-unlocked` in the place's folder, where it is now.
    pub fn upriv_folder(&self, data_folder: &Path) -> PathBuf {
        self.unlocked_row().map_or_else(
            || data_folder.join(UNLOCKED_FOLDER_NAME),
            |UnlockedRow { row, found, .. }| {
                found
                    .clone()
                    .unwrap_or_else(|| upriv_folder_of_row(&row.row))
            },
        )
    }

    /// This place with its `upriv-unlocked` found at `upriv_folder`.
    pub(crate) fn found_at(&self, upriv_folder: PathBuf) -> Self {
        let mut place = self.clone();
        match &mut place {
            Self::Beside => {}
            Self::AppRow(row) | Self::VaultRow(row) => row.found = Some(upriv_folder),
        }
        place
    }

    /// Where its `upriv-unlocked` was found, when that is not at its path.
    pub(crate) fn found(&self) -> Option<&Path> {
        self.unlocked_row()?.found.as_deref()
    }

    /// The folder `upriv_folder` sits in: it must exist, since a drive that is
    /// not there is never made.
    pub fn base(&self, data_folder: &Path) -> PathBuf {
        let upriv_folder = self.upriv_folder(data_folder);
        upriv_folder
            .parent()
            .map_or_else(|| upriv_folder.clone(), Path::to_path_buf)
    }

    /// `{upriv folder}/{vault id}`.
    pub fn vault_folder(&self, data_folder: &Path, vault_id: &str) -> PathBuf {
        self.upriv_folder(data_folder).join(vault_id)
    }

    pub fn in_data_folder(&self) -> bool {
        matches!(self, Self::Beside)
    }

    /// Names the choice across the app's list and a vault's
    /// ([`ListedRow::key`]).
    pub fn key(&self) -> String {
        self.listed().map_or_else(
            || AppUnlockedChoice::BesideDataFolder.as_str().to_string(),
            ListedRow::key,
        )
    }

    /// The choice as the UI names it.
    pub fn choice_name(&self) -> ChoiceName {
        self.listed().map_or(
            ChoiceName::Fixed {
                choice: AppUnlockedChoice::BesideDataFolder.as_str(),
            },
            ListedRow::choice_name,
        )
    }
}

/// The unlocked folders of a vault on this device, first to last, each once:
/// the vault's own order, with the app's in the place of As App settings.
/// Empty when neither list names a folder.
pub fn chain(
    app: &AppUnlockedFolders,
    vault: &VaultUnlockedFolder,
    device: &ThisDevice,
) -> Vec<UnlockedPlace> {
    let mut chain = Vec::new();
    for choice in vault.devices.order_here(device) {
        match choice {
            Choice::Row(number) => {
                let row = row_here(&vault.devices, device, number);
                chain.extend(row.map(UnlockedPlace::VaultRow));
            }
            Choice::Fixed(VaultUnlockedChoice::Inherit) => {
                for choice in app.devices.order_here(device) {
                    match choice {
                        Choice::Row(number) => {
                            let row = row_here(&app.devices, device, number);
                            chain.extend(row.map(UnlockedPlace::AppRow));
                        }
                        Choice::Fixed(AppUnlockedChoice::BesideDataFolder) => {
                            chain.push(UnlockedPlace::Beside);
                        }
                    }
                }
            }
        }
    }
    chain
}

fn row_here<F: FixedChoice>(
    groups: &DeviceGroups<F>,
    device: &ThisDevice,
    number: u32,
) -> Option<UnlockedRow> {
    Some(UnlockedRow::new(
        groups.placed_here(device, number)?,
        groups.here(device)?.membership,
    ))
}

/// The first choice of a vault's own list on this device, for its Info
/// window: `inherit` follows the app's.
pub fn vault_choice_name(vault: &VaultUnlockedFolder, device: &ThisDevice) -> ChoiceName {
    let row = match vault.devices.order_here(device)[0] {
        Choice::Row(number) => vault.devices.placed_here(device, number),
        Choice::Fixed(VaultUnlockedChoice::Inherit) => None,
    };
    row.as_ref().map_or(
        ChoiceName::Fixed {
            choice: VaultUnlockedChoice::Inherit.as_str(),
        },
        ChoiceName::of_row,
    )
}

/// The folders a fixed choice of the app list names here: a row may not
/// repeat Beside the data folder.
pub fn app_fixed_folders(data_folder: &Path) -> Vec<String> {
    [
        data_folder.to_path_buf(),
        data_folder.join(UNLOCKED_FOLDER_NAME),
    ]
    .iter()
    .map(|path| crate::host_fs::path_text(path))
    .collect()
}

/// Make `upriv_folder` when it is missing, owner-only, with its folder file,
/// for a row that kept `kept`. The folder that holds it must exist: a drive
/// that is not there is never made.
pub fn ensure_upriv_folder(upriv_folder: &Path, kept: Kept<'_>) -> Result<()> {
    let Some(base) = upriv_folder.parent() else {
        return Err(UprivError::UnlockedFolderUnavailable(
            upriv_folder.to_path_buf(),
        ));
    };
    if !base.host_is_dir() {
        return Err(
            std::io::Error::new(ErrorKind::NotFound, "the folder of the row is not there").into(),
        );
    }
    match crate::host_fs::create_dir_private(upriv_folder) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::AlreadyExists && upriv_folder.host_is_dir() => {}
        Err(error) => return Err(error.into()),
    }
    match folder_file::ensure(upriv_folder, ListKind::UnlockedFolder, kept) {
        // It is used with its ID and name unknown.
        Err(UprivError::FileTooNew { .. }) => Ok(()),
        made => made.map(|_| ()),
    }
}

#[cfg(test)]
mod tests {
    use super::super::folder_file::folder_id;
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
    fn placed(place: u32, number: u32, path: &str) -> UnlockedRow {
        let row = row(number, path);
        UnlockedRow::new(PlacedRow { row, place }, None)
    }

    fn group<F: FixedChoice>(
        here: &ThisDevice,
        rows: Vec<Row>,
        order: Vec<Choice<F>>,
    ) -> DeviceGroups<F> {
        let mut groups = DeviceGroups::default();
        groups.0.insert(
            here.id.clone().unwrap(),
            DeviceGroup {
                rows,
                order,
                next_number: 9,
                membership: None,
                ..DeviceGroup::for_device(here)
            },
        );
        groups
    }

    fn app_with(
        here: &ThisDevice,
        rows: Vec<Row>,
        order: Vec<Choice<AppUnlockedChoice>>,
    ) -> AppUnlockedFolders {
        AppUnlockedFolders {
            devices: group(here, rows, order),
            ..AppUnlockedFolders::default()
        }
    }

    fn vault_with(
        here: &ThisDevice,
        rows: Vec<Row>,
        order: Vec<Choice<VaultUnlockedChoice>>,
    ) -> VaultUnlockedFolder {
        VaultUnlockedFolder {
            devices: group(here, rows, order),
            ..VaultUnlockedFolder::default()
        }
    }

    const BESIDE: Choice<AppUnlockedChoice> = Choice::Fixed(AppUnlockedChoice::BesideDataFolder);
    const INHERIT: Choice<VaultUnlockedChoice> = Choice::Fixed(VaultUnlockedChoice::Inherit);

    #[test]
    fn a_device_with_no_group_has_no_folder() {
        let here = device(b"desk");
        let vault = VaultUnlockedFolder::default();
        assert!(chain(&AppUnlockedFolders::default(), &vault, &here).is_empty());
        assert_eq!(
            vault_choice_name(&vault, &here),
            ChoiceName::Fixed { choice: "inherit" }
        );
    }

    #[test]
    fn the_chain_is_the_vaults_order_with_the_apps_where_it_uses_them() {
        let here = device(b"desk");
        let app = app_with(
            &here,
            vec![row(1, "/mnt/a"), row(2, "/mnt/b")],
            vec![Choice::Row(2), BESIDE, Choice::Row(1)],
        );
        assert_eq!(
            chain(&app, &VaultUnlockedFolder::default(), &here),
            [
                UnlockedPlace::AppRow(placed(1, 2, "/mnt/b")),
                UnlockedPlace::Beside,
                UnlockedPlace::AppRow(placed(3, 1, "/mnt/a")),
            ]
        );
        for (order, first, place) in [
            (vec![Choice::Row(1), INHERIT], "/mnt/v", 1),
            (vec![INHERIT, Choice::Row(1)], "/mnt/b", 2),
        ] {
            let own = UnlockedPlace::VaultRow(placed(place, 1, "/mnt/v"));
            let vault = vault_with(&here, vec![row(1, "/mnt/v")], order);
            let chain = chain(&app, &vault, &here);
            assert_eq!(chain.len(), 4);
            assert_eq!(chain[0].row().unwrap().path, first);
            assert!(chain.contains(&own));
        }
    }

    #[test]
    fn beside_the_data_folder_is_used_only_when_the_list_names_it() {
        let here = device(b"desk");
        let app = app_with(&here, vec![row(1, "/mnt/a")], vec![Choice::Row(1)]);
        let chain = chain(&app, &VaultUnlockedFolder::default(), &here);
        assert_eq!(chain, [UnlockedPlace::AppRow(placed(1, 1, "/mnt/a"))]);
    }

    #[test]
    fn the_encrypted_switch_follows_the_app_unless_the_vault_sets_it() {
        let mut app = AppUnlockedFolders::default();
        let mut vault = VaultUnlockedFolder::default();
        assert!(!encrypted_folder_on(&app, &vault));
        app.when_encrypted = true;
        assert!(encrypted_folder_on(&app, &vault));
        vault.when_encrypted = EncryptedSwitch::Off;
        assert!(!encrypted_folder_on(&app, &vault));
        app.when_encrypted = false;
        vault.when_encrypted = EncryptedSwitch::On;
        assert!(encrypted_folder_on(&app, &vault));
    }

    #[test]
    fn the_folder_of_a_vault_is_inside_upriv_unlocked() {
        let data = Path::new("/data");
        assert_eq!(
            UnlockedPlace::Beside.vault_folder(data, "My Notes"),
            PathBuf::from("/data/upriv-unlocked/My Notes")
        );
        let app_row = |path| UnlockedPlace::AppRow(placed(1, 1, path));
        let place = app_row("/mnt/ssd");
        assert_eq!(
            place.vault_folder(data, "Notes"),
            PathBuf::from("/mnt/ssd/upriv-unlocked/Notes")
        );
        assert_eq!(place.base(data), PathBuf::from("/mnt/ssd"));
        assert_eq!(
            app_row("/mnt/ssd/upriv-unlocked").vault_folder(data, "Notes"),
            PathBuf::from("/mnt/ssd/upriv-unlocked/Notes")
        );
        let moved = place.found_at("/mnt/other/upriv-unlocked".into());
        assert_eq!(
            moved.vault_folder(data, "Notes"),
            PathBuf::from("/mnt/other/upriv-unlocked/Notes")
        );
        assert_eq!(moved.key(), "app-1");
    }

    #[test]
    fn the_lists_round_trip_and_leave_defaults_out() {
        let here = device(b"desk");
        let app = app_with(&here, vec![row(1, "/mnt/a")], vec![Choice::Row(1)]);
        let text = toml::to_string(&app).unwrap();
        let back: AppUnlockedFolders = toml::from_str(&text).unwrap();
        assert_eq!(back, app);
        let empty = toml::to_string(&VaultUnlockedFolder::default()).unwrap();
        assert_eq!(empty.trim(), "when_encrypted = \"inherit\"");
        assert!(toml::from_str::<VaultUnlockedFolder>(
            "when_encrypted = \"inherit\"\nshortcut = true"
        )
        .is_err());
    }

    #[test]
    fn an_upriv_folder_is_made_once_with_its_id() {
        let tmp = tempfile::tempdir().unwrap();
        let upriv_folder = tmp.path().join(UNLOCKED_FOLDER_NAME);
        let made = || {
            ensure_upriv_folder(&upriv_folder, Kept::default()).unwrap();
            folder_id(&upriv_folder).unwrap()
        };
        let id = made();
        assert!(id.is_some());
        assert_eq!(made(), id);

        let unplugged = tmp.path().join("gone").join(UNLOCKED_FOLDER_NAME);
        assert!(ensure_upriv_folder(&unplugged, Kept::default()).is_err());
        assert!(!tmp.path().join("gone").exists());
    }

    #[test]
    fn a_folder_whose_file_a_newer_upriv_wrote_is_used_as_it_is() {
        let tmp = tempfile::tempdir().unwrap();
        let upriv_folder = tmp.path().join(UNLOCKED_FOLDER_NAME);
        std::fs::create_dir(&upriv_folder).unwrap();
        let file = upriv_folder.join(folder_file::FOLDER_FILE_NAME);
        std::fs::write(&file, "format_version = 2\n").unwrap();
        ensure_upriv_folder(&upriv_folder, Kept::default()).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"format_version = 2\n");
    }

    #[cfg(unix)]
    #[test]
    fn an_upriv_folder_is_its_owner_s_alone() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let upriv_folder = tmp.path().join(UNLOCKED_FOLDER_NAME);
        ensure_upriv_folder(&upriv_folder, Kept::default()).unwrap();
        let mode = std::fs::metadata(&upriv_folder)
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o700);
    }
}
