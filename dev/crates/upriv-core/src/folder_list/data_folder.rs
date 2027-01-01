//! The data folder list: `.upriv-data-folders.toml` in the app home.
//!
//! It holds only the list, one group per device, so a data folder carried
//! between machines finds each machine's own order again. A device with no
//! group uses Default: the folder beside the app for a portable copy, the
//! per-user app folder for an installed one, Documents/Upriv on a phone. The
//! file exists only while it holds a group.
//!
//! A launch opens the first choice whose folder answers. The file also keeps
//! which one each device used last, so a launch that opens another one says so
//! ([`DataFolderSwitch`]): two data folders hold different vaults.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use super::chain::{ChoiceName, Switch};
use super::model::{prepare_groups, Choice, DeviceGroups, FixedChoice, PlacedRow, Row};
use super::path_rules::ListKind;
use crate::device::{DeviceId, ThisDevice};
use crate::error::{Result, UprivError};
use crate::host_fs::path_text;
use crate::paths::stored::stored_here;
use crate::settings::tolerant::{
    read_toml_or_quarantine, settings_file_text, FileKind, FileShape, Fixes, SETTINGS_FILE_WARNING,
};

/// The file in the app home.
pub const DATA_FOLDER_LIST_FILE: &str = ".upriv-data-folders.toml";

/// Held across a read, change, and write of the list, so two requests never
/// write over each other's change. Upriv runs one instance per machine, so
/// this process is the only writer.
static LIST_LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn lock_data_folder_list() -> MutexGuard<'static, ()> {
    crate::session::lock_table(&LIST_LOCK)
}

/// The first line of the list.
const TITLE: &str = "# Upriv data folder list. Not a vault; holds no secrets.";

/// The `format_version` of the data folder list.
pub(crate) const DATA_FOLDER_LIST_FORMAT_VERSION: u32 = 1;

impl FileShape for DataFolderList {
    const FILE: FileKind = FileKind::DataFolderList;
    const FORMAT_VERSION: u32 = DATA_FOLDER_LIST_FORMAT_VERSION;
    const DATA_MAPS: &'static [&'static str] = &["devices", LAST_USED];

    fn prepare(tree: &mut toml::Table, fixes: &mut Fixes) {
        prepare_groups(tree, "devices", fixes);
    }

    fn sanitize(&mut self, fixes: &mut Fixes) {
        self.devices.sanitize("devices", fixes);
        if self.forget_unknown_last_used() {
            fixes.fixed(&format!("{LAST_USED}.*"));
        }
    }
}

const LAST_USED: &str = "last_used";

/// The list's fixed choice.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DataFolderChoice {
    Default,
}

impl FixedChoice for DataFolderChoice {
    const LIST: ListKind = ListKind::DataFolder;
    const ALL: &'static [Self] = &[Self::Default];

    fn as_str(self) -> &'static str {
        "default"
    }
}

/// The file.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DataFolderList {
    #[serde(default, skip_serializing_if = "DeviceGroups::is_empty")]
    pub devices: DeviceGroups<DataFolderChoice>,
    /// The data folder each device with a group opened last.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub last_used: BTreeMap<DeviceId, LastUsed>,
}

/// The data folder a device opened last.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LastUsed {
    pub choice: Choice<DataFolderChoice>,
    /// Where a row's data folder was found, when its drive had another letter
    /// or mount point than the row's path. Only compared, never opened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub found_at: Option<String>,
}

impl LastUsed {
    pub(crate) fn of(place: &DataFolderPlace, found_at: Option<&Path>) -> Self {
        Self {
            choice: place.choice(),
            found_at: found_at.and_then(|found| stored_here(&path_text(found)).ok()),
        }
    }
}

impl DataFolderList {
    /// What this device opened last, while the list still holds that choice.
    pub fn last_used_here(&self, device: &ThisDevice) -> Option<(DataFolderPlace, &LastUsed)> {
        let last = self.last_used.get(device.id.as_ref()?)?;
        Some((place_of(self, device, last.choice)?, last))
    }

    /// Record what this device opened last. A device with no group has only
    /// Default, and records nothing.
    pub(crate) fn note_used(&mut self, device: &ThisDevice, used: LastUsed) {
        if let Some(id) = device
            .id
            .as_ref()
            .filter(|id| self.devices.group(id).is_some())
        {
            self.last_used.insert(id.clone(), used);
        }
    }

    /// Forget each device's last choice once its group is gone or no longer
    /// holds that row. True when one went.
    fn forget_unknown_last_used(&mut self) -> bool {
        let before = self.last_used.len();
        let devices = &self.devices;
        self.last_used.retain(|id, last| {
            devices.group(id).is_some_and(|group| match last.choice {
                Choice::Row(number) => group.row(number).is_some(),
                Choice::Fixed(_) => true,
            })
        });
        self.last_used.len() != before
    }
}

/// The data folder opened is not the one this device used last, or was found
/// in a place where this device did not open it last time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataFolderSwitch {
    #[serde(flatten)]
    pub switch: Switch,
    /// The choice used last, when it is another one. `None` when the list does
    /// not say.
    pub last: Option<ChoiceName>,
}

/// A choice of the list on this device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DataFolderPlace {
    Default,
    Row(PlacedRow),
}

impl DataFolderPlace {
    pub fn choice(&self) -> Choice<DataFolderChoice> {
        match self {
            Self::Default => Choice::Fixed(DataFolderChoice::Default),
            Self::Row(PlacedRow { row, .. }) => Choice::Row(row.number),
        }
    }

    /// The choice as the UI names it.
    pub fn choice_name(&self) -> ChoiceName {
        match self {
            Self::Default => ChoiceName::Fixed {
                choice: DataFolderChoice::Default.as_str(),
            },
            Self::Row(row) => ChoiceName::of_row(row),
        }
    }

    pub fn row(&self) -> Option<&Row> {
        match self {
            Self::Default => None,
            Self::Row(PlacedRow { row, .. }) => Some(row),
        }
    }

    /// This choice as `list` holds it now, or as it is once `list` lost it.
    pub(crate) fn in_list(self, list: &DataFolderList, device: &ThisDevice) -> Self {
        place_of(list, device, self.choice()).unwrap_or(self)
    }

    /// Whether `other` is the same choice at the same path, whatever its name.
    pub(crate) fn is(&self, other: &Self) -> bool {
        self.choice() == other.choice()
            && self.row().map(|row| &row.path) == other.row().map(|row| &row.path)
    }
}

/// The place `choice` names in this device's group.
pub fn place_of(
    list: &DataFolderList,
    device: &ThisDevice,
    choice: Choice<DataFolderChoice>,
) -> Option<DataFolderPlace> {
    match choice {
        Choice::Fixed(DataFolderChoice::Default) => Some(DataFolderPlace::Default),
        Choice::Row(number) => list
            .devices
            .placed_here(device, number)
            .map(DataFolderPlace::Row),
    }
}

/// The places this device may open, first to last. Default always has a
/// place in it.
pub fn chain(list: &DataFolderList, device: &ThisDevice) -> Vec<DataFolderPlace> {
    list.devices
        .order_here(device)
        .into_iter()
        .filter_map(|choice| place_of(list, device, choice))
        .collect()
}

/// The place this device opens when its folder answers.
pub fn first_place(list: &DataFolderList, device: &ThisDevice) -> DataFolderPlace {
    chain(list, device)
        .into_iter()
        .next()
        .unwrap_or(DataFolderPlace::Default)
}

pub fn list_path(home: &Path) -> PathBuf {
    home.join(DATA_FOLDER_LIST_FILE)
}

/// Read the list. A missing file or one that cannot be salvaged gives the
/// empty list, so this device uses Default. A list
/// a newer Upriv wrote is [`UprivError::FileTooNew`]: what writes the list
/// reads it here.
pub fn load_data_folder_list(home: &Path) -> Result<DataFolderList> {
    Ok(read_toml_or_quarantine::<DataFolderList>(&list_path(home), None)?.unwrap_or_default())
}

/// The list this device goes by: [`load_data_folder_list`], with a list a
/// newer Upriv wrote read as the empty list, so this device uses Default.
/// Nothing writes that list ([`load_data_folder_list`] refuses it).
pub fn data_folder_list_in_use(home: &Path) -> Result<DataFolderList> {
    match load_data_folder_list(home) {
        Err(UprivError::FileTooNew { .. }) => Ok(DataFolderList::default()),
        read => read,
    }
}

/// Write the list atomically; an empty list
/// removes the file. Upriv runs one instance per machine, so it is the only
/// writer.
pub(crate) fn save_data_folder_list(home: &Path, list: &DataFolderList) -> Result<()> {
    let bytes = crate::settings::tolerant::toml_before_save(
        &list_path(home),
        FileKind::DataFolderList,
        DATA_FOLDER_LIST_FORMAT_VERSION,
    )?;
    write_list(home, list, bytes.as_deref())
}

fn write_list(home: &Path, list: &DataFolderList, original: Option<&[u8]>) -> Result<()> {
    let path = list_path(home);
    let mut list = list.clone();
    list.devices.store_paths()?;
    list.forget_unknown_last_used();
    if list.devices.is_empty() {
        if let Some(bytes) = original {
            return crate::paths::remove_corrected(&path, bytes);
        }
        return Ok(());
    }
    let body = toml::to_string_pretty(&list).map_err(|error| {
        UprivError::Io(std::io::Error::other(format!(
            "serialize the data folder list: {error}"
        )))
    })?;
    let text = settings_file_text(
        TITLE,
        SETTINGS_FILE_WARNING,
        DATA_FOLDER_LIST_FORMAT_VERSION,
        &body,
    );
    // An installed Upriv's app home does not exist until the first write under it.
    crate::host_fs::create_dir_all(home)?;
    crate::paths::write_if_unchanged(&path, original, &text)
}

pub(crate) fn clean_list(home: &Path) {
    let _guard = lock_data_folder_list();
    crate::settings::tolerant::clean_toml(&list_path(home), None, |list, bytes| {
        write_list(home, &list, Some(bytes))
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::folder_list::model::tests::device;
    use crate::folder_list::model::DeviceGroup;

    const DEFAULT: Choice<DataFolderChoice> = Choice::Fixed(DataFolderChoice::Default);

    fn row(number: u32, path: &str) -> Row {
        Row {
            number,
            name: String::new(),
            path: path.into(),
            id: None,
        }
    }

    /// The row `number`, at `place` of the list.
    fn placed(place: u32, number: u32, path: &str) -> DataFolderPlace {
        let row = row(number, path);
        DataFolderPlace::Row(PlacedRow { row, place })
    }

    #[test]
    fn a_device_with_no_group_uses_default() {
        let here = device(b"desk");
        let list = DataFolderList::default();
        assert_eq!(first_place(&list, &here), DataFolderPlace::Default);
        assert_eq!(chain(&list, &here), vec![DataFolderPlace::Default]);
    }

    #[test]
    fn the_file_round_trips_and_goes_when_empty() {
        let home = tempfile::tempdir().unwrap();
        let here = device(b"desk");
        let mut list = DataFolderList::default();
        list.devices.0.insert(
            here.id.clone().unwrap(),
            DeviceGroup {
                rows: vec![row(1, "/media/usb")],
                order: vec![Choice::Row(1), DEFAULT],
                next_number: 2,
                ..DeviceGroup::for_device(&here)
            },
        );
        list.note_used(&here, LastUsed::of(&DataFolderPlace::Default, None));
        save_data_folder_list(home.path(), &list).unwrap();
        let raw = std::fs::read_to_string(list_path(home.path())).unwrap();
        assert!(raw.starts_with("# Upriv data folder list."));
        assert_eq!(load_data_folder_list(home.path()).unwrap(), list);
        assert_eq!(first_place(&list, &here), placed(1, 1, "/media/usb"));

        save_data_folder_list(home.path(), &DataFolderList::default()).unwrap();
        assert!(!list_path(home.path()).exists());
        assert_eq!(
            load_data_folder_list(home.path()).unwrap(),
            DataFolderList::default()
        );
    }

    #[test]
    fn default_always_has_a_place() {
        let home = tempfile::tempdir().unwrap();
        let here = device(b"desk");
        let id = here.id.clone().unwrap();
        std::fs::write(
            list_path(home.path()),
            format!("[devices.{}]\nsystem = \"linux\"\n", id.as_str()),
        )
        .unwrap();
        let list = load_data_folder_list(home.path()).unwrap();
        assert_eq!(chain(&list, &here), vec![DataFolderPlace::Default]);
    }

    #[test]
    fn the_order_says_which_place_comes_first() {
        let here = device(b"desk");
        let mut list = DataFolderList::default();
        list.devices.0.insert(
            here.id.clone().unwrap(),
            DeviceGroup {
                rows: vec![row(1, "/media/a"), row(2, "/media/b")],
                order: vec![Choice::Row(2), DEFAULT, Choice::Row(1)],
                next_number: 3,
                ..DeviceGroup::for_device(&here)
            },
        );
        assert_eq!(
            chain(&list, &here),
            vec![
                placed(1, 2, "/media/b"),
                DataFolderPlace::Default,
                placed(3, 1, "/media/a"),
            ]
        );
    }

    #[test]
    fn the_last_used_choice_goes_with_its_row() {
        let home = tempfile::tempdir().unwrap();
        let here = device(b"desk");
        let id = here.id.clone().unwrap();
        let mut list = DataFolderList::default();
        list.note_used(&here, LastUsed::of(&DataFolderPlace::Default, None));
        assert!(list.last_used.is_empty(), "a device with no group");

        list.devices.0.insert(
            id.clone(),
            DeviceGroup {
                rows: vec![row(1, "/media/a")],
                order: vec![Choice::Row(1), DEFAULT],
                next_number: 2,
                ..DeviceGroup::for_device(&here)
            },
        );
        let usb = placed(1, 1, "/media/a");
        for found_at in [None, Some(Path::new("/media/b"))] {
            let used = LastUsed::of(&usb, found_at);
            assert_eq!(used.found_at.is_some(), found_at.is_some());
            list.note_used(&here, used.clone());
            save_data_folder_list(home.path(), &list).unwrap();
            let read = load_data_folder_list(home.path()).unwrap();
            assert_eq!(read.last_used_here(&here), Some((usb.clone(), &used)));
        }

        let group = list.devices.0.get_mut(&id).unwrap();
        group.rows.clear();
        group.order = vec![DEFAULT];
        save_data_folder_list(home.path(), &list).unwrap();
        let read = load_data_folder_list(home.path()).unwrap();
        assert_eq!(read.last_used_here(&here), None);
        assert!(read.last_used.is_empty());
    }

    #[test]
    fn a_place_names_itself_as_the_ui_shows_it() {
        assert_eq!(
            DataFolderPlace::Default.choice_name(),
            ChoiceName::Fixed { choice: "default" }
        );
        let mut row = row(2, "/media/usb");
        row.name = "USB".into();
        let usb = DataFolderPlace::Row(PlacedRow { row, place: 1 });
        assert_eq!(
            usb.choice_name(),
            ChoiceName::Row {
                number: 2,
                place: 1,
                name: "USB".into(),
                path: "/media/usb".into(),
            }
        );
    }

    #[test]
    fn a_file_that_is_not_a_list_is_quarantined_and_reads_as_the_empty_list() {
        let home = tempfile::tempdir().unwrap();
        std::fs::write(list_path(home.path()), "not a list").unwrap();
        assert_eq!(
            load_data_folder_list(home.path()).unwrap(),
            DataFolderList::default()
        );
        assert!(!list_path(home.path()).exists());
        let aside: Vec<_> = std::fs::read_dir(home.path())
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(".upriv-data-folders.toml.corrupt."))
            .collect();
        assert_eq!(aside.len(), 1);
    }

    /// A list a newer Upriv wrote is refused to what writes it, read as the
    /// empty list for this device, and left as it is.
    #[test]
    fn a_list_a_newer_upriv_wrote_is_used_as_empty_and_stays() {
        let home = tempfile::tempdir().unwrap();
        let path = list_path(home.path());
        let text = "format_version = 2\n[devices]\n";
        std::fs::write(&path, text).unwrap();
        assert!(matches!(
            load_data_folder_list(home.path()),
            Err(UprivError::FileTooNew {
                format_version: 2,
                ..
            })
        ));
        assert_eq!(
            data_folder_list_in_use(home.path()).unwrap(),
            DataFolderList::default()
        );
        assert!(matches!(
            save_data_folder_list(home.path(), &DataFolderList::default()),
            Err(UprivError::FileTooNew { .. })
        ));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
    }

    #[test]
    fn a_saved_list_starts_with_its_title_the_warning_and_its_format_version() {
        let home = tempfile::tempdir().unwrap();
        let here = device(b"desk");
        let mut list = DataFolderList::default();
        list.devices.0.insert(
            here.id.clone().unwrap(),
            crate::folder_list::model::DeviceGroup::for_device(&here),
        );
        save_data_folder_list(home.path(), &list).unwrap();
        let text = std::fs::read_to_string(list_path(home.path())).unwrap();
        assert!(
            text.starts_with(&format!(
                "{TITLE}\n{SETTINGS_FILE_WARNING}\nformat_version = 1\n"
            )),
            "{text}"
        );
        assert_eq!(
            load_data_folder_list(home.path()).unwrap().devices,
            list.devices
        );
    }
}
