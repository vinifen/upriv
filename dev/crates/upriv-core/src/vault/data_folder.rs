//! The data folder list as Setup, the Gate, and the Data folder window use
//! it: the list, the status of one of its folders, the apply that saves an
//! edit and opens a folder of it, the search for a data folder that answers
//! when the one to open does not (at launch, or once the one in use was lost
//! while Upriv ran), and the look at those above the one in use that did not
//! answer, which tells the person when one is back.
//!
//! The order of the list is the person's: a search opens the first data
//! folder that answers and changes nothing in it.
//!
//! The status and the apply run the rule ([`crate::paths::land`]) on the
//! folder the person picked: a row saves the folder it lands on, and Default
//! lands at each open. A search hands over only to a data folder that
//! already exists: it checks saved rows as they are, never makes one, and
//! never takes a folder whose `.upriv` is no folder. An apply makes one only
//! for the choice it opens: in the folder the rule landed on, making that
//! folder when it is the Upriv folder still to make. After the data folder
//! in use was lost, a search switches only once no vault of it is open and
//! no close or open of one runs, and it reports the vaults that ended with
//! it.

use crate::host_fs::{path_text, HostFsQuery};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::Duration;

use serde::Serialize;

use crate::device::{this_device, DeviceSystem, ThisDevice};
use crate::error::{Result, UprivError};
use crate::folder_list::data_folder::{
    chain, data_folder_list_in_use, first_place, list_path, load_data_folder_list,
    lock_data_folder_list, place_of, save_data_folder_list, DataFolderChoice, DataFolderList,
    DataFolderPlace, DataFolderSwitch, LastUsed,
};
use crate::folder_list::folder_file::{claim, FolderFile, Kept, OtherFolder};
use crate::folder_list::moved::{find_moved, SlowDrives, Sought};
use crate::folder_list::{
    address_folder_name, apply_changes, first_that_works, path_issue, real_path_issue, row_folder,
    Choice, ChoiceName, ListChanges, ListKind, PlacedRow, Row, Skipped, Switch, Try, Walk,
};
use crate::folder_probe::{
    folder_answers, probe_writable, within_limit, CheckKind, FolderState,
    FOLDER_STATUS_CHECK_LIMIT, FOLDER_SWITCH_CHECK_LIMIT,
};
use crate::paths::listing::folders_through;
use crate::paths::opened::{opened_choice, set_opened_choice, stop_waiting_for, OpenedChoice};
use crate::paths::{
    app_home_dir, content_of, data_folder_of_row, default_data_folder, explicit_data_folder,
    folder_name, inspect_data_folder_at, is_content_uri, land, open_or_initialize_data_folder,
    setup_default_data_folder_anchor, take_back_new_data_folder, DataFolder, DataFolderContent,
    DataFolderSource, InitialAppSettings, LandError, LandMode, Landing, APP_SETTINGS_REL,
};
use crate::session::{same_data_folder_upriv, Job, JobKind, STOP_POLL};
use crate::settings::load_vault_settings;
use crate::settings::tolerant::{read_toml_readonly, FileRead};

use super::folder_names::{name_folders, FolderNameStatus, NamedFolder, UnchangedName};
use super::lost_sessions::{active_data_folder_root, end_lost_sessions, lost_work_runs};
use super::persistence::load_vault_persistence;

/// `data_folder_list`: every device's group, the choice in use, and where
/// this device's Default is.
#[derive(Debug, Clone)]
pub struct DataFolderView {
    /// The list this device goes by: empty for one a newer Upriv wrote.
    pub list: DataFolderList,
    /// The choice this run opened.
    pub in_use: Option<ChoiceName>,
    pub session_only: bool,
    /// Default's folder on a computer. `None` on a phone, where Default is
    /// Documents/Upriv.
    pub default_folder: Option<PathBuf>,
    /// The data folder the environment sets (`UPRIV_DATA_FOLDER`), which wins
    /// over the list.
    pub explicit: Option<PathBuf>,
}

pub fn data_folder_view() -> Result<DataFolderView> {
    let home = app_home_dir()?;
    let list = data_folder_list_in_use(&home)?;
    let opened = opened_choice(&home).filter(|_| explicit_data_folder().is_none());
    let session_only = opened.as_ref().is_some_and(|o| {
        o.preferred.as_ref().is_some_and(|p| p.is(&o.place))
            && !first_place(&list, this_device()).is(&o.place)
    });
    let in_use = opened.map(|opened| opened.place.in_list(&list, this_device()).choice_name());
    let default_folder = match DeviceSystem::current() {
        DeviceSystem::Android => None,
        _ => Some(default_data_folder()?),
    };
    Ok(DataFolderView {
        list,
        in_use,
        session_only,
        default_folder,
        explicit: explicit_data_folder(),
    })
}

/// What a valid data folder holds.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataFolderDetails {
    /// Its vaults, hidden ones not counted.
    pub vaults: u32,
    /// About what its vaults hold, as each recorded it, plus its backup zips.
    pub size_bytes: u64,
}

/// The status of one folder of the list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataFolderStatus {
    pub state: FolderState,
    pub content: Option<DataFolderContent>,
    pub details: Option<DataFolderDetails>,
    /// Where the folder lives (`local`, `removable`, `network`, `cloud`) when it answers.
    pub class: Option<super::plain::PlainFolderClass>,
    /// Where the rule landed in the picked folder, whenever it ran.
    pub lands: Option<DataFolderLanding>,
    /// Where the row's data folder is, when its drive has another letter or
    /// mount point than its saved path.
    pub found_at: Option<String>,
    /// The name of a row's data folder.
    pub name: FolderNameStatus,
}

impl DataFolderStatus {
    fn failed(state: FolderState) -> Self {
        Self {
            state,
            content: None,
            details: None,
            class: None,
            lands: None,
            found_at: None,
            name: FolderNameStatus::default(),
        }
    }
}

/// Where the rule landed for one choice of the list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataFolderLanding {
    /// The Upriv folder of the picked folder that the choice opens, as the
    /// picked folder lists it. `None` when it opens the picked folder itself,
    /// and always for Default, whose landed folder the list already shows.
    pub inside: Option<String>,
    /// The folder does not exist yet: choosing it makes it.
    pub new_folder: bool,
    /// The other data folders the picked folder holds beside the one used.
    pub others: u32,
}

/// The check behind a status and a search: whether the folder answers and
/// takes a write, then what it holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DataFolderCheck {
    state: FolderState,
    content: Option<DataFolderContent>,
    class: Option<super::plain::PlainFolderClass>,
}

impl DataFolderCheck {
    fn failed(state: FolderState) -> Self {
        Self {
            state,
            content: None,
            class: None,
        }
    }
}

/// A landing and the check of the folder it landed on, as one piece of work
/// within one limit.
#[derive(Debug, Clone)]
struct LandedCheck {
    check: DataFolderCheck,
    /// `None` when the rule found no folder.
    landing: Option<Landing>,
}

/// `folder_status` of the data folder list: Default when `row_path` is
/// `None`, else a row's path. The rule runs on the picked folder, and the
/// folder it lands on is checked, within one limit; what a data folder
/// there holds is read within another. A saved row that opened a data folder
/// before and holds none is looked for on the other drives.
pub fn data_folder_status(row_path: Option<&str>) -> Result<DataFolderStatus> {
    let (picked, name, default) = match row_path {
        // A phone's Default is Documents/Upriv, which the platform mounts.
        None if DeviceSystem::current() == DeviceSystem::Android => {
            let folder = default_data_folder()?;
            let check = check_within(&folder, true, FOLDER_STATUS_CHECK_LIMIT);
            return Ok(status_of(&folder, check, None, None));
        }
        None => {
            let anchor = setup_default_data_folder_anchor()?;
            let name = folder_name(&anchor).map(str::to_owned);
            (anchor, name, true)
        }
        Some(path) => {
            let resolved = crate::paths::stored::expand_here(path.trim());
            let path = resolved.as_deref().unwrap_or_default();
            if path_issue(DeviceSystem::current(), ListKind::DataFolder, path).is_some() {
                return Ok(DataFolderStatus::failed(FolderState::Refused));
            }
            (row_folder(path), picked_name(path), false)
        }
    };
    let at = picked.clone();
    let landed = within_limit(
        &picked,
        "data_folder_landing",
        FOLDER_STATUS_CHECK_LIMIT,
        move || land_and_check(&at, name.as_deref()),
    )
    .unwrap_or(LandedCheck {
        check: DataFolderCheck::failed(FolderState::NotResponding),
        landing: None,
    });
    let none_there =
        landed.check.state.is_away() || landed.check.content == Some(DataFolderContent::Empty);
    let row = row_path.map(opened_before);
    let used = row.as_ref().map(Option::is_some);
    if let Some(row) = row.flatten().filter(|_| none_there) {
        if let Some(found) = found_elsewhere(&row, SlowDrives::Later) {
            let check = check_within(&found, false, FOLDER_STATUS_CHECK_LIMIT);
            return Ok(DataFolderStatus {
                found_at: Some(path_text(&found)),
                ..status_of(&found, check, None, used)
            });
        }
        if landed.check.state.is_ok() {
            let gone = DataFolderCheck::failed(FolderState::UprivFolderGone);
            return Ok(status_of(&picked, gone, None, used));
        }
    }
    let Some(landing) = landed.landing else {
        return Ok(status_of(&picked, landed.check, None, used));
    };
    let lands = DataFolderLanding {
        inside: if default {
            None
        } else {
            landing.inside.clone()
        },
        new_folder: landing.new_folder,
        others: landing.others,
    };
    Ok(status_of(&landing.folder, landed.check, Some(lands), used))
}

/// The status of `folder` after its check, with what a data folder there
/// holds, read within its own limit. `used` says whether a row opened a data
/// folder before; `None` for Default, which has no name of the person's.
fn status_of(
    folder: &Path,
    check: DataFolderCheck,
    lands: Option<DataFolderLanding>,
    used: Option<bool>,
) -> DataFolderStatus {
    let name = used.map(|used| {
        let marker = NamedFolder {
            upriv_folder: folder.join(".upriv"),
            state: check.state,
            used,
        };
        marker.status(None)
    });
    let details = if check.content == Some(DataFolderContent::Valid) {
        let at = folder.to_path_buf();
        within_limit(
            folder,
            "data_folder_details",
            FOLDER_STATUS_CHECK_LIMIT,
            move || details_of(&at),
        )
    } else {
        None
    };
    DataFolderStatus {
        state: check.state,
        content: check.content,
        details,
        class: check.class,
        lands,
        found_at: None,
        name: name.unwrap_or_default(),
    }
}

/// This device's saved row at `path`, once a data folder was opened there.
fn opened_before(path: &str) -> Option<Row> {
    let path = crate::paths::stored::expand_here(path.trim())?;
    let list = data_folder_list_in_use(&app_home_dir().ok()?).ok()?;
    list.devices
        .rows_here(this_device())
        .iter()
        .find(|row| row.path == path && row.id.is_some())
        .cloned()
}

/// Where the data folder of `row` is, when it is not at its saved path and
/// the ID its `.upriv` had finds it on another drive.
fn found_elsewhere(row: &Row, slow: SlowDrives) -> Option<PathBuf> {
    let id = row.id.as_deref()?;
    if is_content_uri(row.path.trim()) {
        return None;
    }
    let marker = row_folder(&row.path).join(".upriv");
    let sought = Sought {
        path: &path_text(&marker),
        system: DeviceSystem::current(),
        id,
    };
    let list = data_folder_list_in_use(&app_home_dir().ok()?).ok()?;
    let taken: Vec<PathBuf> = other_markers(&list, Choice::Row(row.number))
        .into_iter()
        .map(|(marker, _)| marker)
        .collect();
    find_moved(&sought, &taken, slow)?
        .parent()
        .map(Path::to_path_buf)
}

/// Run the rule on `picked`, then check the folder it landed on: one that
/// is still to make reads as empty while its parent answers.
fn land_and_check(picked: &Path, name: Option<&str>) -> LandedCheck {
    if crate::host_fs::is_unmounted_saf_root(picked) {
        return LandedCheck {
            check: DataFolderCheck::failed(FolderState::Missing),
            landing: None,
        };
    }
    match land_where_allowed(picked, name) {
        Ok(landing) => LandedCheck {
            check: check_folder(&landing.folder, landing.new_folder),
            landing: Some(landing),
        },
        Err(state) => LandedCheck {
            check: DataFolderCheck::failed(state),
            landing: None,
        },
    }
}

/// Run the rule on `picked`. A link on the way to where it landed may lead
/// where no data folder goes.
fn land_where_allowed(
    picked: &Path,
    name: Option<&str>,
) -> std::result::Result<Landing, FolderState> {
    let landing = land(picked, name, LandMode::Full).map_err(|error| land_error_state(&error))?;
    match real_path_issue(ListKind::DataFolder, &landing.folder) {
        Some(_) => Err(FolderState::Refused),
        None => Ok(landing),
    }
}

fn land_error_state(error: &LandError) -> FolderState {
    match error {
        LandError::Refused => FolderState::Refused,
        LandError::Io(error) => FolderState::of_io(error),
    }
}

/// The name of the folder a row's path picks: the last folder of a phone's
/// address, else the path's last component.
fn picked_name(path: &str) -> Option<String> {
    if is_content_uri(path) {
        address_folder_name(path)
    } else {
        folder_name(Path::new(path)).map(str::to_owned)
    }
}

fn check_within(folder: &Path, may_make: bool, limit: Duration) -> DataFolderCheck {
    let at = folder.to_path_buf();
    let kind = CheckKind::of("data_folder", if may_make { "may_make" } else { "there" });
    within_limit(folder, kind, limit, move || check_folder(&at, may_make))
        .unwrap_or(DataFolderCheck::failed(FolderState::NotResponding))
}

/// `may_make`: the folder may not exist yet, since choosing it makes it.
fn check_folder(folder: &Path, may_make: bool) -> DataFolderCheck {
    if crate::host_fs::is_unmounted_saf_root(folder) {
        // The platform could not mount the tree: its drive is away or its
        // grant is gone.
        return DataFolderCheck::failed(FolderState::Missing);
    }
    let state = probe_writable(folder);
    let parent_answers = || folder.parent().is_some_and(|parent| parent.host_is_dir());
    if state == FolderState::Missing && may_make && parent_answers() {
        return DataFolderCheck {
            state: FolderState::Ok,
            content: Some(DataFolderContent::Empty),
            class: Some(super::plain::classify_folder(folder)),
        };
    }
    if !state.is_ok() {
        return DataFolderCheck::failed(state);
    }
    DataFolderCheck {
        state,
        content: Some(inspect_data_folder_at(folder)),
        class: Some(super::plain::classify_folder(folder)),
    }
}

/// Read from the files each vault keeps beside its store and from a listing
/// of its backups: no store file is opened.
fn details_of(folder: &Path) -> DataFolderDetails {
    let mut details = DataFolderDetails::default();
    let vaults = folders_through(&DataFolder::new(folder).vaults_dir()).unwrap_or_default();
    for vault_dir in vaults {
        let Ok(settings) = load_vault_settings(&vault_dir) else {
            continue;
        };
        if !settings.vault.hidden {
            details.vaults += 1;
        }
        let files = load_vault_persistence(&vault_dir)
            .ok()
            .flatten()
            .and_then(|persistence| persistence.files_bytes)
            .unwrap_or(0);
        let backups = crate::paths::default_backup_folder(&vault_dir);
        let (_, zips) = super::folder_status::count_zips(&backups, false);
        details.size_bytes = details
            .size_bytes
            .saturating_add(files)
            .saturating_add(zips);
    }
    details
}

/// A data folder of this device's list that a whole-folder job acts on:
/// Delete data folder, its probe, and Export.
pub(crate) struct DataFolderTarget {
    /// The folder that holds `.upriv`.
    pub(crate) folder: PathBuf,
    /// The data folder in use.
    pub(crate) in_use: bool,
    /// A delete of it started (`.upriv/deleting.json`).
    pub(crate) marked: bool,
    pub(crate) row_number: Option<u32>,
    pub(crate) row_path: Option<String>,
}

/// The data folder of this device's row `row`, or Default with `None`. Read
/// under the list's lock and never writes it. The environment's data folder
/// refuses (`data_folder_explicit`); so does a folder that holds no data
/// folder. On a phone, Default while a row is the data folder in use is
/// `busy`: its storage-access root is that row's.
pub(crate) fn data_folder_target(
    row: Option<u32>,
    busy: fn() -> UprivError,
) -> Result<DataFolderTarget> {
    if explicit_data_folder().is_some() {
        return Err(UprivError::DataFolderExplicit);
    }
    let device = this_device();
    if device.id.is_none() {
        return Err(UprivError::DeviceUnknown);
    }
    let home = app_home_dir()?;
    let (raw_folder, is_opened, active_root, row_number, row_path) = {
        let _lock = lock_data_folder_list();
        // A probe must never quarantine the list.
        let list = match read_toml_readonly(&list_path(&home))? {
            FileRead::Read(list) => list,
            FileRead::Missing => Default::default(),
            FileRead::Unparsed(_) => {
                return Err(UprivError::FolderListInvalid {
                    detail: "unreadable data folder list".into(),
                })
            }
        };
        let opened =
            opened_choice(&home).map_or_else(|| first_place(&list, device), |opened| opened.place);
        let active_root = active_data_folder_root();
        match row {
            None => {
                // On Android, `/upriv-saf-root` holds whichever choice is
                // mounted in use: never let Default touch `/upriv-saf-root`
                // while a Row is active there.
                if DeviceSystem::current() == DeviceSystem::Android
                    && active_root.is_some()
                    && matches!(opened, DataFolderPlace::Row(_))
                {
                    return Err(busy());
                }
                let is_opened = matches!(opened, DataFolderPlace::Default);
                let folder = match (is_opened, &active_root) {
                    (true, Some(active)) => active.clone(),
                    _ => default_data_folder()?,
                };
                (folder, is_opened, active_root, None, None)
            }
            Some(number) => {
                let found = list
                    .devices
                    .rows_here(device)
                    .iter()
                    .find(|item| item.number == number)
                    .cloned()
                    .ok_or_else(|| UprivError::FolderListInvalid {
                        detail: format!("unknown data folder row {number}"),
                    })?;
                let is_opened = opened.choice() == Choice::Row(number);
                let folder = match (is_opened, &active_root) {
                    (true, Some(active)) => active.clone(),
                    _ => {
                        let expanded = crate::paths::stored::expand_here(found.path.trim());
                        let path = expanded.as_deref().unwrap_or_default();
                        if path_issue(DeviceSystem::current(), ListKind::DataFolder, path).is_some()
                        {
                            return Err(UprivError::DataFolderUnavailable(FolderState::Refused));
                        }
                        folder_of_saved(&Row {
                            path: path.to_string(),
                            ..found.clone()
                        })?
                    }
                };
                (
                    folder,
                    is_opened,
                    active_root,
                    Some(number),
                    Some(found.path),
                )
            }
        }
    };

    if crate::host_fs::is_unmounted_saf_root(&raw_folder) {
        return Err(UprivError::DataFolderNotFound(
            raw_folder.join(APP_SETTINGS_REL),
        ));
    }

    // Canonicalize the holding folder (matching `DataFolder::discover`) without
    // resolving `.upriv` itself so a symlinked `.upriv` stays a link.
    let folder = crate::host_fs::canonicalize(&raw_folder).unwrap_or(raw_folder);

    let marked = match content_of(&folder) {
        Ok(DataFolderContent::Valid) => false,
        Ok(DataFolderContent::Deleting) => true,
        Ok(DataFolderContent::Empty) => {
            return Err(UprivError::DataFolderNotFound(
                folder.join(APP_SETTINGS_REL),
            ));
        }
        Ok(DataFolderContent::Unrecognized) => {
            return Err(UprivError::DataFolderUnrecognized(folder.join(".upriv")));
        }
        Ok(DataFolderContent::Unreadable) => {
            return Err(UprivError::Io(std::io::Error::other(
                "data folder is unreadable",
            )));
        }
        Err(UprivError::Io(ref error)) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(UprivError::DataFolderNotFound(
                folder.join(APP_SETTINGS_REL),
            ));
        }
        Err(error) => return Err(error),
    };

    let in_use = match active_root {
        Some(active) => {
            if is_opened {
                true
            } else if DeviceSystem::current() != DeviceSystem::Android {
                same_data_folder_upriv(&folder, &active)
            } else {
                false
            }
        }
        None => false,
    };

    Ok(DataFolderTarget {
        folder,
        in_use,
        marked,
        row_number,
        row_path,
    })
}

/// Where the data folder of `row`, a saved row that is not in use, is: where
/// its path lands, or where the ID its `.upriv` had finds it once nothing
/// is left there.
fn folder_of_saved(row: &Row) -> Result<PathBuf> {
    let landing = land_row(&row.path);
    if !holds_one(&landing)? {
        if let Some(found) = found_elsewhere(row, SlowDrives::Later) {
            return Ok(found);
        }
    }
    landing
        .map(|landing| landing.folder)
        .map_err(UprivError::DataFolderUnavailable)
}

/// Whether an `.upriv` is where a row landed, also one that does not read.
fn holds_one(landing: &std::result::Result<Landing, FolderState>) -> Result<bool> {
    match landing {
        Ok(landing) => Ok(inspect_within(&landing.folder)? != DataFolderContent::Empty),
        Err(_) => Ok(false),
    }
}

/// What `folder` holds ([`inspect_data_folder_at`]), for an apply: a drive
/// that hangs is a folder that does not answer, and holds neither the apply
/// nor the list's lock.
fn inspect_within(folder: &Path) -> Result<DataFolderContent> {
    let at = folder.to_path_buf();
    within_limit(
        folder,
        "data_folder_content",
        FOLDER_SWITCH_CHECK_LIMIT,
        move || inspect_data_folder_at(at),
    )
    .ok_or(UprivError::DataFolderUnavailable(
        FolderState::NotResponding,
    ))
}

/// What a `data_folder_apply` asks for.
#[derive(Debug, Clone)]
pub struct DataFolderApply {
    /// The person's edits of the list.
    pub changes: ListChanges<DataFolderChoice>,
    /// Open this choice, wherever it is in the list. The order stays as the
    /// person left it, so the next launch starts from the top again. `None`
    /// opens the first choice when there is no data folder in use yet, when
    /// another choice is first after the edits, or when the one in use left
    /// the list; else the one in use stays.
    pub open: Option<Choice<DataFolderChoice>>,
    /// What a new data folder's settings start with, and a data folder's
    /// whose `app_settings.toml` is missing. Settings that read are kept.
    pub initial_settings: InitialAppSettings,
}

/// What an apply did.
#[derive(Debug)]
pub struct DataFolderApplied {
    /// The data folder in use afterwards.
    pub root: DataFolder,
    pub source: DataFolderSource,
    /// The data folder in use changed, or there was none: the caller moves
    /// the log to it.
    pub switched: bool,
    /// What the folder held before a switch opened it, or made a data
    /// folder there.
    pub prior: DataFolderContent,
    pub created: bool,
    /// The first choice does not answer now, so the data folder in use stays
    /// until a launch finds it back.
    pub first_away: Option<Skipped>,
    /// The folders that did not take the name the person gave them.
    pub unchanged_names: Vec<UnchangedName>,
}

impl DataFolderApplied {
    /// The data folder in use stays.
    fn kept(root: DataFolder, source: DataFolderSource) -> Self {
        Self {
            root,
            source,
            switched: false,
            prior: DataFolderContent::Valid,
            created: false,
            first_away: None,
            unchanged_names: Vec::new(),
        }
    }
}

/// Save the person's edits of the list and open a folder of it
/// ([`DataFolderApply::open`]), making a data folder there when it has none.
/// The list is written only once that folder opened, and what the apply made
/// goes again when the apply fails. A first choice that is away does not hold
/// the edits while a data folder is in use: they are saved, and that one
/// stays open.
///
/// Every new or edited row of this device saves the folder the rule lands
/// on, so the list's duplicate check compares landed folders. The row to
/// open is landed when the apply opens it, saves the folder it lands on, and
/// that folder is made then, when it is the Upriv folder still to make:
/// nothing is made before the list's change passes its checks. A row that
/// held a data folder and holds none is a drive that is away or was cleared:
/// no data folder is made in its place until the person takes the row off
/// and adds the folder again.
///
/// The list is edited only while no vault is busy (`root_idle`): the caller
/// ends the vaults still open in a lost data folder
/// ([`crate::end_lost_sessions`]), then refuses with
/// [`UprivError::DataFolderSwitchBusy`] while any other work runs.
///
/// A data folder the person named takes its name first, once the change is
/// known to be a valid one; one still to make takes it when it is opened.
///
/// A list a newer Upriv wrote is never written: with no changes the apply
/// opens Default, as for a device with no group, and with changes it answers
/// [`UprivError::FileTooNew`] before anything is made.
pub fn apply_data_folder(request: &DataFolderApply) -> Result<DataFolderApplied> {
    let device = this_device();
    let home = app_home_dir()?;
    let _list = lock_data_folder_list();
    let (before, newer) = match load_data_folder_list(&home) {
        Err(UprivError::FileTooNew { .. }) if request.changes.groups.is_empty() => {
            (DataFolderList::default(), true)
        }
        read => (read?, false),
    };
    let save = |list: &DataFolderList| {
        if newer {
            Ok(())
        } else {
            save_data_folder_list(&home, list)
        }
    };
    let mut changes = request.changes.clone();
    let landed = land_edited_rows(&mut changes, &before, device);
    let default = default_data_folder()?;
    let fixed = fixed_folders(&default);
    let with_changes = |changes: &ListChanges<DataFolderChoice>| -> Result<DataFolderList> {
        let mut list = before.clone();
        apply_changes(&mut list.devices, changes, device, &fixed)?;
        Ok(list)
    };
    let mut list = with_changes(&changes)?;
    let mut unchanged_names = Vec::new();
    if changes.names_here(device) {
        unchanged_names = name_folders(&mut changes, |path| Some(named_marker(&before, path)));
        list = with_changes(&changes)?;
    }
    let applied = open_after(request, &home, &before, &list, landed, &default, &save)?;
    Ok(DataFolderApplied {
        unchanged_names,
        ..applied
    })
}

/// The `.upriv` of the row at `path`, whose name the person gave: where it is
/// now, when `before`, the saved list, has a row that used it.
fn named_marker(before: &DataFolderList, path: &str) -> NamedFolder {
    let rows = before.devices.rows_here(this_device());
    let used = rows.iter().find(|row| row.path == path && row.id.is_some());
    let marker = row_folder(path).join(".upriv");
    let (at, expected) = (marker.clone(), used.is_some());
    let state = within_limit(
        &row_folder(path),
        CheckKind::of("data_folder_marker", format!("{expected}")),
        FOLDER_STATUS_CHECK_LIMIT,
        move || match at.parent() {
            _ if !expected || at.host_is_dir() => FolderState::Ok,
            Some(folder) if folder.host_is_dir() => FolderState::UprivFolderGone,
            _ => FolderState::Missing,
        },
    )
    .unwrap_or(FolderState::NotResponding);
    let found = used
        .filter(|_| state.is_away())
        .and_then(|row| found_elsewhere(row, SlowDrives::Later));
    NamedFolder {
        state: if found.is_some() {
            FolderState::Ok
        } else {
            state
        },
        upriv_folder: found.map_or(marker, |folder| folder.join(".upriv")),
        used: used.is_some(),
    }
}

/// Save `list`, the person's list, and open the folder it leads to. `before`
/// is the list as it was saved.
fn open_after(
    request: &DataFolderApply,
    home: &Path,
    before: &DataFolderList,
    list: &DataFolderList,
    mut landed: Landed,
    default: &Path,
    save: &dyn Fn(&DataFolderList) -> Result<()>,
) -> Result<DataFolderApplied> {
    let device = this_device();
    if let Some(explicit) = explicit_data_folder() {
        save(list)?;
        return Ok(DataFolderApplied::kept(
            DataFolder::discover(&explicit)?,
            DataFolderSource::Explicit,
        ));
    }
    let in_use = opened_choice(home).filter(|opened| {
        place_of(list, device, opened.place.choice()).is_some_and(|listed| listed.is(&opened.place))
    });
    let first = first_place(list, device);
    let place = match (request.open, &in_use) {
        (Some(choice), _) => {
            place_of(list, device, choice).ok_or_else(|| UprivError::FolderListInvalid {
                detail: "the choice to open is not in the list".into(),
            })?
        }
        (None, Some(in_use)) if first.is(&first_place(before, device)) => in_use.place.clone(),
        (None, _) => first,
    };
    let stay = |in_use: &OpenedChoice| -> Result<DataFolderApplied> {
        let root = DataFolder::discover(folder_of(in_use, default))?;
        save(list)?;
        Ok(DataFolderApplied::kept(root, source_of(&in_use.place)))
    };
    if let Some(in_use) = in_use.as_ref().filter(|in_use| in_use.place.is(&place)) {
        let kept = stay(in_use);
        if kept.is_ok() && request.open.is_some() {
            let mut selected = in_use.clone();
            selected.preferred = Some(selected.place.clone());
            selected.away.clear();
            set_opened_choice(selected);
        }
        // One lost while Upriv runs opens again only when the person asks
        // for it by name, as the Gate's screens do.
        if kept.is_ok() || request.open.is_none() {
            return kept;
        }
    }
    let opened = open_place(home, request, list, &place, &mut landed, default, save);
    match (opened, in_use) {
        (Err(UprivError::DataFolderUnavailable(reason)), Some(mut in_use))
            if request.open.is_none() && reason.is_away() =>
        {
            let kept = stay(&in_use)?;
            in_use.away.retain(|away| !away.is(&place));
            in_use.away.insert(0, place.clone());
            set_opened_choice(in_use);
            Ok(DataFolderApplied {
                first_away: Some(Skipped {
                    choice: place.choice_name(),
                    reason,
                }),
                ..kept
            })
        }
        (opened, _) => opened,
    }
}

/// Open the data folder of `place`, a choice of `list`, making one when its
/// folder holds none, then save the list.
fn open_place(
    home: &Path,
    request: &DataFolderApply,
    list: &DataFolderList,
    place: &DataFolderPlace,
    landed: &mut Landed,
    default: &Path,
    save: &dyn Fn(&DataFolderList) -> Result<()>,
) -> Result<DataFolderApplied> {
    let device = this_device();
    let mut list = list.clone();
    let mut found_at = None;
    let opening = match place {
        DataFolderPlace::Default => Opening {
            folder: default.to_path_buf(),
            made: None,
        },
        DataFolderPlace::Row(PlacedRow { row, .. }) => {
            if !row.usable(device, ListKind::DataFolder) {
                return Err(UprivError::DataFolderUnavailable(FolderState::Refused));
            }
            let landing = landed
                .remove(&row.number)
                .unwrap_or_else(|| land_row(&row.path));
            let holds_one = holds_one(&landing)?;
            if row.id.is_some() && !holds_one {
                found_at = found_elsewhere(row, SlowDrives::Wait);
            }
            match (&found_at, landing) {
                (Some(found), _) => Opening {
                    folder: found.clone(),
                    made: None,
                },
                (None, Ok(_)) if row.id.is_some() && !holds_one => {
                    return Err(UprivError::DataFolderUnavailable(
                        FolderState::UprivFolderGone,
                    ));
                }
                (None, Ok(landing)) => open_row(&mut list, device, row, landing)?,
                (None, Err(state)) => return Err(UprivError::DataFolderUnavailable(state)),
            }
        }
    };
    // A saved row can land elsewhere since it was saved. On Android the
    // document address may only become available after creating its folder.
    let opened = crate::folder_list::model::refuse_duplicates(
        device.system,
        list.devices.rows_here(device),
        &fixed_folders(default),
    )
    .and_then(|()| {
        let used = LastUsed::of(place, found_at.as_deref());
        open_landed(request, &mut list, place, used, &opening.folder, save)
    });
    let (opened, prior) = match opened {
        Ok(opened) => opened,
        Err(error) => {
            if let Some(made) = &opening.made {
                // Only when empty: whatever else is there stays.
                let _ = crate::host_fs::remove_dir(made);
            }
            return Err(error);
        }
    };
    let saved_place = place.clone().in_list(&list, device);
    set_opened_choice(OpenedChoice {
        preferred: request.open.map(|_| saved_place.clone()),
        home: home.to_path_buf(),
        // The row as the apply saved it.
        place: saved_place,
        found_at,
        away: Vec::new(),
    });
    Ok(DataFolderApplied {
        root: opened.root,
        source: source_of(place),
        switched: true,
        prior,
        created: opened.created,
        first_away: None,
        unchanged_names: Vec::new(),
    })
}

/// The folder the apply opens, and the folder it made to hold it.
struct Opening {
    folder: PathBuf,
    made: Option<PathBuf>,
}

/// Open `folder`, making a data folder there when it holds none, then save
/// the list, with `used` as the one this device used last. A failure leaves
/// the folder as it found it.
fn open_landed(
    request: &DataFolderApply,
    list: &mut DataFolderList,
    place: &DataFolderPlace,
    used: LastUsed,
    folder: &Path,
    save: &dyn Fn(&DataFolderList) -> Result<()>,
) -> Result<(crate::paths::OpenedDataFolder, DataFolderContent)> {
    // Checked before anything is written, and before Upriv leaves the one in
    // use: an entry named `.upriv` that is not a folder is not Upriv's, a
    // marked folder is mid-delete, and one that does not read shows no vaults.
    let prior = inspect_within(folder)?;
    match prior {
        DataFolderContent::Unrecognized => {
            return Err(UprivError::DataFolderUnrecognized(folder.join(".upriv")));
        }
        DataFolderContent::Deleting => {
            return Err(UprivError::DataFolderDeleting(folder.join(".upriv")));
        }
        DataFolderContent::Unreadable => {
            return Err(UprivError::DataFolderUnavailable(FolderState::Unreadable));
        }
        DataFolderContent::Valid | DataFolderContent::Empty => {}
    }
    let opened = open_or_initialize_data_folder(folder, Some(&request.initial_settings)).and_then(
        |opened| {
            let file = claim_marker(list, place, folder);
            note_used(list, place, used, file);
            save(list).map(|()| opened)
        },
    );
    match opened {
        Ok(opened) => Ok((opened, prior)),
        Err(error) => {
            // A failed apply leaves the folder as it found it.
            if prior == DataFolderContent::Empty {
                take_back_new_data_folder(folder);
            }
            Err(error)
        }
    }
}

fn source_of(place: &DataFolderPlace) -> DataFolderSource {
    match place {
        DataFolderPlace::Default => DataFolderSource::Default,
        DataFolderPlace::Row(_) => DataFolderSource::Row,
    }
}

/// The folder of the choice in use: Default's landed folder, or the row's.
fn folder_of(opened: &OpenedChoice, default: &Path) -> PathBuf {
    match (&opened.place, &opened.found_at) {
        (DataFolderPlace::Default, _) => default.to_path_buf(),
        (DataFolderPlace::Row(_), Some(found)) => found.clone(),
        (DataFolderPlace::Row(placed), None) => data_folder_of_row(&placed.row),
    }
}

/// The `.upriv` of every choice of `list` on this device but `choice`, each
/// with the ID its row keeps.
fn other_markers(list: &DataFolderList, choice: Choice<DataFolderChoice>) -> Vec<OtherFolder> {
    chain(list, this_device())
        .into_iter()
        .filter(|other| other.choice() != choice)
        .filter_map(|other| {
            let (folder, id) = match other {
                DataFolderPlace::Default => (default_data_folder().ok()?, None),
                DataFolderPlace::Row(placed) => (row_folder(&placed.row.path), placed.row.id),
            };
            Some((folder.join(".upriv"), id))
        })
        .collect()
}

/// The ID and name of the `.upriv` in `folder`, which this device opens as
/// `place` of `list`.
fn claim_marker(
    list: &DataFolderList,
    place: &DataFolderPlace,
    folder: &Path,
) -> Option<FolderFile> {
    let others = other_markers(list, place.choice());
    let kept = place.row().map(Kept::of).unwrap_or_default();
    claim(&folder.join(".upriv"), ListKind::DataFolder, kept, &others)
}

/// Note in `list` that this device opened `place`: `used`, and `file`, what
/// its `.upriv` holds ([`claim_marker`]), in a row.
fn note_used(
    list: &mut DataFolderList,
    place: &DataFolderPlace,
    used: LastUsed,
    file: Option<FolderFile>,
) {
    let device = this_device();
    list.note_used(device, used);
    let row = place
        .row()
        .and_then(|row| list.devices.row_here_mut(device, row.number));
    if let Some((row, file)) = row.zip(file) {
        row.id = Some(file.id);
        row.name = file.name;
    }
}

/// How each new or edited row of a save landed, by its number.
type Landed = BTreeMap<u32, std::result::Result<Landing, FolderState>>;

/// Land every row of this device's group in `changes` whose path is new or
/// edited, and write the folder it lands on as its path. A row the rule
/// finds no folder for keeps its path as typed: its status says why, and an
/// apply that opens it fails with that. Returns each landed row's landing,
/// by number.
fn land_edited_rows(
    changes: &mut ListChanges<DataFolderChoice>,
    before: &DataFolderList,
    device: &ThisDevice,
) -> Landed {
    let mut landed = BTreeMap::new();
    let Some(rows) = device
        .id
        .as_ref()
        .and_then(|id| changes.groups.get_mut(id))
        .and_then(|change| change.rows.as_mut())
    else {
        return landed;
    };
    for row in rows {
        let Some(path) = crate::paths::stored::expand_here(row.path.trim()) else {
            continue;
        };
        let saved = before.devices.row_here(device, row.number);
        if saved.is_some_and(|saved| saved.path == path)
            || path_issue(device.system, ListKind::DataFolder, &path).is_some()
        {
            continue;
        }
        let landing = land_row(&path);
        if let Ok(landing) = &landing {
            if let Some(folder) = landed_path(landing) {
                row.path = folder;
            }
        }
        landed.insert(row.number, landing);
    }
    landed
}

/// Run the rule on a row's picked folder, within the limit of a check that
/// decides which folder is used.
fn land_row(path: &str) -> std::result::Result<Landing, FolderState> {
    let path = path.trim();
    let picked = row_folder(path);
    if crate::host_fs::is_unmounted_saf_root(&picked) {
        return Err(FolderState::Missing);
    }
    let (at, name) = (picked.clone(), picked_name(path));
    within_limit(
        &picked,
        "data_folder_row",
        FOLDER_SWITCH_CHECK_LIMIT,
        move || land_where_allowed(&at, name.as_deref()),
    )
    .unwrap_or(Err(FolderState::NotResponding))
}

/// The path a row saves for where it landed: `None` when it keeps its own,
/// because the rule landed on the picked folder, or because a phone's
/// Upriv folder is still to make and has no address yet.
fn landed_path(landing: &Landing) -> Option<String> {
    landing.inside.as_ref()?;
    if crate::host_fs::is_bridge_path(&landing.folder) {
        if landing.new_folder {
            return None;
        }
        return crate::host_fs::document_address(&landing.folder).ok();
    }
    Some(path_text(&landing.folder))
}

/// Get the row ready to open from where it landed, and save the
/// folder it opens as the row's path, so a launch opens it as it is. A
/// computer opens the landed folder, making it when it is still to make. A
/// phone makes its Upriv folder through the picked tree, saves that
/// folder's address as the row's path, and binds the data folder to it: the
/// phone bound the data folder to the picked address before the apply. When
/// the pick did not answer it, the data folder is still another one, and
/// this row counts as away.
fn open_row(
    list: &mut DataFolderList,
    device: &ThisDevice,
    row: &Row,
    landing: Landing,
) -> Result<Opening> {
    // Upriv makes a folder only when it is the Upriv folder of one that
    // answers.
    let answers = if landing.new_folder {
        landing.folder.parent().map(folder_answers)
    } else {
        Some(folder_answers(&landing.folder))
    };
    let state = answers.unwrap_or(FolderState::Missing);
    if !state.is_ok() {
        return Err(UprivError::DataFolderUnavailable(state));
    }
    if !crate::host_fs::is_bridge_path(&landing.folder) {
        if let Some(path) = landed_path(&landing) {
            save_row_path(list, device, row.number, path);
        }
        let made = landing.new_folder.then(|| landing.folder.clone());
        return Ok(Opening {
            folder: landing.folder,
            made,
        });
    }
    let folder = PathBuf::from(crate::host_fs::SAF_DATA_FOLDER);
    let identity = crate::host_fs::folder_identity;
    let bound = identity(&folder).ok();
    if bound.is_none() || bound != identity(&row_folder(&row.path)).ok() {
        return Err(UprivError::DataFolderUnavailable(FolderState::Missing));
    }
    if landing.inside.is_none() {
        return Ok(Opening { folder, made: None });
    }
    let made = if landing.new_folder {
        crate::host_fs::create_dir_private(&landing.folder)?;
        Some(landing.folder.clone())
    } else {
        None
    };
    let bound = crate::host_fs::document_address(&landing.folder).and_then(|address| {
        crate::host_fs::rebind_data_folder(&address)?;
        Ok(address)
    });
    match bound {
        Ok(address) => {
            save_row_path(list, device, row.number, address);
            Ok(Opening { folder, made })
        }
        Err(error) => {
            if let Some(made) = &made {
                let _ = crate::host_fs::remove_dir(made);
            }
            Err(error.into())
        }
    }
}

fn save_row_path(list: &mut DataFolderList, device: &ThisDevice, number: u32, path: String) {
    if let Some(row) = list.devices.row_here_mut(device, number) {
        row.path = path;
    }
}

/// The folders of this device's fixed choices, which no row may name.
fn fixed_folders(default: &Path) -> Vec<String> {
    match DeviceSystem::current() {
        // A phone's Default is a tree the platform mounts, not a path.
        DeviceSystem::Android => Vec::new(),
        _ => vec![path_text(default)],
    }
}

/// What a `data_folder_search` found.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataFolderSearch {
    /// The choice whose data folder answers. This run stays on it: the next
    /// resolve opens it.
    pub found: Option<ChoiceName>,
    /// Set when it is not the one this device used last.
    pub switch: Option<DataFolderSwitch>,
    /// The vaults that ended with the lost data folder.
    pub ended: Vec<String>,
}

/// Look for a data folder that answers, as the job `job_id`, after the one to
/// open did not (at launch, or once the one in use was lost). Every folder of
/// the list is checked at once, each within its own limit, and the first of
/// the list that answers is taken, once no vault work holds the data folder
/// it leaves. A row whose data folder is not at its saved path is looked for
/// on the other drives.
pub fn search_data_folder(job_id: &str) -> Result<DataFolderSearch> {
    Job::run(job_id, JobKind::DataFolderSearch, None, search)
}

/// Where a data folder answers: at its saved path (`None`), or where its
/// drive is now.
type Answer = std::result::Result<Option<PathBuf>, FolderState>;

fn search(job: &Job) -> Result<DataFolderSearch> {
    let mut ended = end_lost_sessions();
    let device = this_device();
    if explicit_data_folder().is_some() || device.id.is_none() {
        return Ok(DataFolderSearch {
            found: None,
            switch: None,
            ended,
        });
    }
    let home = app_home_dir()?;
    let mut places = chain(&data_folder_list_in_use(&home)?, device);
    let preferred = opened_choice(&home).and_then(|opened| opened.preferred);
    if let Some(at) = preferred
        .as_ref()
        .and_then(|pick| places.iter().position(|p| p.is(pick)))
    {
        places[..=at].rotate_right(1);
    }
    let default = default_data_folder()?;
    let (sender, receiver) = mpsc::channel();
    for (index, place) in places.iter().cloned().enumerate() {
        let (sender, default) = (sender.clone(), default.clone());
        std::thread::spawn(move || {
            let answer = look_for(
                &place,
                &default,
                FOLDER_SWITCH_CHECK_LIMIT,
                SlowDrives::Wait,
            );
            let _ = sender.send((index, answer));
        });
    }
    drop(sender);

    let mut answers: Vec<Option<Answer>> = vec![None; places.len()];
    let order: Vec<usize> = (0..places.len()).collect();
    let walk = first_that_works(&order, |index| loop {
        if let Some(answer) = &answers[*index] {
            return match answer {
                Ok(found_at) => Try::Works(found_at.clone()),
                Err(state) => Try::Fails(*state),
            };
        }
        if job.is_stopped() {
            return Try::Stop(UprivError::JobStopped);
        }
        match receiver.recv_timeout(STOP_POLL) {
            Ok((at, answer)) => answers[at] = Some(answer),
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                answers[*index] = Some(Err(FolderState::NotResponding));
            }
        }
    });
    let (at, found_at, skipped) = match walk {
        Walk::Works { at, value, skipped } => (at, value, skipped),
        Walk::Stopped(error) => return Err(error),
        Walk::Unavailable(_) => {
            return Ok(DataFolderSearch {
                found: None,
                switch: None,
                ended,
            })
        }
    };
    let place = places[at].clone();
    let same = opened_choice(&home)
        .is_some_and(|opened| opened.place.is(&place) && opened.found_at == found_at);
    if !same {
        wait_until_root_idle(job, &mut ended)?;
    }
    let skipped = skipped.map(|reason| Skipped {
        choice: places[0].choice_name(),
        reason,
    });
    Ok(DataFolderSearch {
        found: Some(place.choice_name()),
        switch: stay_on(
            OpenedChoice {
                preferred,
                home,
                place,
                found_at,
                away: places[..at].to_vec(),
            },
            skipped,
        ),
        ended,
    })
}

/// Whether `place` holds a data folder that answers within `limit`, at its
/// saved path or where its drive is now.
fn look_for(place: &DataFolderPlace, default: &Path, limit: Duration, slow: SlowDrives) -> Answer {
    let holds_one = |folder: &Path| {
        let check = check_within(folder, false, limit);
        match check.content {
            Some(DataFolderContent::Valid) => Ok(()),
            Some(DataFolderContent::Unreadable) => Err(FolderState::Unreadable),
            Some(_) => Err(FolderState::Missing),
            None => Err(check.state),
        }
    };
    let Some(row) = place.row() else {
        return holds_one(default).map(|()| None);
    };
    if !row.usable(this_device(), ListKind::DataFolder) {
        return Err(FolderState::Refused);
    }
    match holds_one(&row_folder(&row.path)) {
        Ok(()) => Ok(None),
        Err(state) if state.is_away() => match found_elsewhere(row, slow) {
            Some(found) => holds_one(&found).map(|()| Some(found)),
            None => Err(state),
        },
        Err(state) => Err(state),
    }
}

/// `data_folder_resolve` found the data folder of `place` in `folder`: this
/// run stays on it. Set when it is not the one this device used last.
pub fn enter_choice(place: &DataFolderPlace) -> Option<DataFolderSwitch> {
    let home = app_home_dir().ok()?;
    if opened_choice(&home).is_some_and(|opened| opened.place.is(place)) {
        return None;
    }
    let opened = OpenedChoice {
        preferred: None,
        home,
        place: place.clone(),
        found_at: None,
        away: Vec::new(),
    };
    stay_on(opened, None)
}

/// Keep this run on `opened`, and note it in the list as the one this device
/// used last. `skipped` is the first choice, when it does not answer. A place
/// it was found in is told once: a copy of the folder has the same ID, so the
/// person hears which one is open.
fn stay_on(opened: OpenedChoice, skipped: Option<Skipped>) -> Option<DataFolderSwitch> {
    let used = LastUsed::of(&opened.place, opened.found_at.as_deref());
    // Before the lock: no change of the list waits for the folder's drive.
    let file = data_folder_list_in_use(&opened.home).ok().and_then(|list| {
        let folder = folder_of(&opened, &default_data_folder().ok()?);
        claim_marker(&list, &opened.place, &folder)
    });
    let last = {
        let _list = lock_data_folder_list();
        // A list a newer Upriv wrote, or one the disk does not read, says
        // nothing and stays as it is.
        load_data_folder_list(&opened.home).ok().and_then(|list| {
            let mut after = list.clone();
            note_used(&mut after, &opened.place, used.clone(), file);
            if after != list {
                let _ = save_data_folder_list(&opened.home, &after);
            }
            let (place, last) = list.last_used_here(this_device())?;
            Some((place, last.clone()))
        })
    };
    let (another, known_place) = match &last {
        Some((_, last)) => (last.choice != used.choice, last.found_at == used.found_at),
        None => (skipped.is_some(), false),
    };
    let news = another || (used.found_at.is_some() && !known_place);
    let switch = news.then(|| DataFolderSwitch {
        switch: Switch {
            list: ListKind::DataFolder,
            vault: None,
            to: opened.place.choice_name(),
            skipped,
            found_at: opened.found_at.as_deref().map(path_text),
        },
        last: last
            .filter(|(_, last)| last.choice != used.choice)
            .map(|(place, _)| place.choice_name()),
    });
    if let Some(switch) = &switch {
        switch.switch.log();
    }
    set_opened_choice(opened);
    switch
}

/// Whether a data folder above the one in use did not answer when that one
/// was opened, so [`returned_data_folder`] has something to look at.
pub fn waits_for_data_folder() -> bool {
    app_home_dir()
        .ok()
        .and_then(|home| opened_choice(&home))
        .is_some_and(|opened| !opened.away.is_empty())
}

/// What a `data_folder_returned` found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DataFolderReturned {
    /// A data folder above the one in use answers again. Each is told once.
    pub choice: Option<ChoiceName>,
    /// Another one is still away: worth asking again.
    pub waiting: bool,
}

/// Look at the data folders above the one in use that did not answer when it
/// was opened. Upriv never changes to one on its own while it runs: the
/// person may open it, or the next launch does.
pub fn returned_data_folder() -> Result<DataFolderReturned> {
    let nothing = DataFolderReturned {
        choice: None,
        waiting: false,
    };
    let home = app_home_dir()?;
    let Some(opened) = opened_choice(&home) else {
        return Ok(nothing);
    };
    let device = this_device();
    let list = data_folder_list_in_use(&home)?;
    let default = default_data_folder()?;
    // On a phone the root of Default serves the data folder in use.
    let phone = DeviceSystem::current() == DeviceSystem::Android;
    for away in &opened.away {
        let listed = place_of(&list, device, away.choice()).filter(|listed| listed.is(away));
        let Some(place) = listed.filter(|place| !phone || place.row().is_some()) else {
            stop_waiting_for(&home, away);
            continue;
        };
        if look_for(
            &place,
            &default,
            FOLDER_STATUS_CHECK_LIMIT,
            SlowDrives::Later,
        )
        .is_ok()
        {
            stop_waiting_for(&home, away);
            return Ok(DataFolderReturned {
                choice: Some(place.choice_name()),
                waiting: waits_for_data_folder(),
            });
        }
    }
    Ok(DataFolderReturned {
        waiting: waits_for_data_folder(),
        ..nothing
    })
}

/// Before a switch: no vault of the lost data folder may stay open, and a
/// close or an open still running on one (it fails on its own), or a
/// removal still queued in a phone's storage-access folder, is waited for as
/// long as the job runs.
fn wait_until_root_idle(job: &Job, ended: &mut Vec<String>) -> Result<()> {
    loop {
        *ended = end_lost_sessions();
        if !lost_work_runs()
            && !crate::session::is_data_folder_delete_running()
            && !super::saf_cleanup_pending(None)
        {
            return Ok(());
        }
        if job.is_stopped() {
            return Err(UprivError::JobStopped);
        }
        std::thread::sleep(STOP_POLL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::folder_list::moved::tests::pretend_drive;
    use crate::folder_list::{folder_file, DeviceGroup, GroupChange, FOLDER_FILE_NAME};
    use crate::paths::{initialize_data_folder, EnvGuard, DATA_FOLDER_README, ENV_LOCK};
    use crate::vault::NameLock;

    /// An app home of its own, with Default in it, for the length of a test.
    struct Home {
        dir: tempfile::TempDir,
        _env: EnvGuard,
        _lock: std::sync::MutexGuard<'static, ()>,
    }

    impl Home {
        fn new() -> Self {
            let lock = crate::session::lock_table(&ENV_LOCK);
            let env = EnvGuard::capture(&[
                "UPRIV_DEFAULT_DATA_FOLDER_ANCHOR",
                "APPIMAGE",
                "UPRIV_DATA_FOLDER",
            ]);
            let dir = tempfile::tempdir().unwrap();
            std::env::set_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", dir.path());
            std::env::remove_var("APPIMAGE");
            std::env::remove_var("UPRIV_DATA_FOLDER");
            crate::logging::reset_data_folder_ready();
            super::super::lost_sessions::forget_data_folder_in_use();
            Self {
                dir,
                _env: env,
                _lock: lock,
            }
        }

        fn path(&self) -> &Path {
            self.dir.path()
        }
    }

    impl Drop for Home {
        fn drop(&mut self) {
            crate::logging::reset_data_folder_ready();
            super::super::lost_sessions::forget_data_folder_in_use();
        }
    }

    fn row(number: u32, path: &Path) -> Row {
        Row {
            number,
            name: String::new(),
            path: path.display().to_string(),
            id: None,
        }
    }

    const DEFAULT: Choice<DataFolderChoice> = Choice::Fixed(DataFolderChoice::Default);

    /// `first`, then the other rows, then Default.
    fn order_of(rows: &[Row], first: Choice<DataFolderChoice>) -> Vec<Choice<DataFolderChoice>> {
        let mut order = vec![first];
        let all = rows.iter().map(|row| Choice::Row(row.number));
        order.extend(all.chain([DEFAULT]).filter(|choice| *choice != first));
        order
    }

    /// This device's rows, with `first` at the top.
    fn changes(rows: Vec<Row>, first: Choice<DataFolderChoice>) -> ListChanges<DataFolderChoice> {
        let mut changes = ListChanges::default();
        changes.groups.insert(
            this_device()
                .id
                .clone()
                .expect("tests need this device's ID"),
            GroupChange {
                next_number: Some(rows.len() as u32 + 1),
                order: Some(order_of(&rows, first)),
                rows: Some(rows),
                ..GroupChange::default()
            },
        );
        changes
    }

    fn request(changes: ListChanges<DataFolderChoice>) -> DataFolderApply {
        DataFolderApply {
            changes,
            open: None,
            initial_settings: InitialAppSettings {
                locale: Some("pt-BR".into()),
            },
        }
    }

    fn save_list(home: &Path, rows: Vec<Row>, first: Choice<DataFolderChoice>) {
        let device = this_device();
        let mut list = DataFolderList::default();
        list.devices.set_here(DeviceGroup {
            next_number: rows.len() as u32 + 1,
            order: order_of(&rows, first),
            rows,
            ..DeviceGroup::for_device(device)
        });
        save_data_folder_list(home, &list).unwrap();
    }

    /// This device's saved rows, top first, without the IDs their first use
    /// gave them.
    fn saved_rows(home: &Path) -> Vec<Row> {
        let list = load_data_folder_list(home).unwrap();
        let rows = list.devices.rows_here(this_device()).iter().cloned();
        rows.map(|row| Row { id: None, ..row }).collect()
    }

    fn search_now() -> DataFolderSearch {
        search_data_folder(&crate::test_support::test_job_id()).unwrap()
    }

    /// Upriv starts again: the choice this run opened is forgotten.
    fn restart() {
        crate::paths::opened::forget_opened_choice();
        crate::logging::reset_data_folder_ready();
    }

    /// What a launch does: the choice it opens, or `None` when it does not
    /// answer, and what the person is told.
    fn launch() -> (Option<ChoiceName>, Option<DataFolderSwitch>) {
        restart();
        match crate::paths::resolve_data_folder(Default::default()).unwrap() {
            crate::paths::ResolveDataFolder::Found { place, .. } => {
                let place = place.expect("a choice of the list");
                let switch = enter_choice(&place);
                crate::logging::log_data_folder_ready("test");
                (Some(place.choice_name()), switch)
            }
            _ => {
                let found = search_now();
                crate::logging::log_data_folder_ready("test");
                (found.found, found.switch)
            }
        }
    }

    /// The data folder a request of this run gets.
    fn root_now() -> PathBuf {
        match crate::paths::resolve_data_folder(Default::default()).unwrap() {
            crate::paths::ResolveDataFolder::Found { root, .. } => root.root().to_path_buf(),
            other => panic!("expected a data folder, got {other:?}"),
        }
    }

    /// The row `number`, with no name, at `place` of the saved order.
    fn row_named(place: u32, number: u32, path: &Path) -> ChoiceName {
        ChoiceName::Row {
            number,
            place,
            name: String::new(),
            path: path_text(path),
        }
    }

    #[test]
    fn default_with_no_data_folder_makes_its_upriv_folder_with_the_first_run_locale() {
        let home = Home::new();
        let status = data_folder_status(None).unwrap();
        assert_eq!(status.content, Some(DataFolderContent::Empty));
        assert_eq!(
            status.lands,
            Some(DataFolderLanding {
                inside: None,
                new_folder: true,
                others: 0
            })
        );
        let applied = apply_data_folder(&request(ListChanges::default())).unwrap();
        assert!(applied.switched && applied.created);
        assert_eq!(applied.source, DataFolderSource::Default);
        assert_eq!(applied.prior, DataFolderContent::Empty);
        let made = home.path().join("Upriv");
        assert_eq!(applied.root.root(), made.canonicalize().unwrap());
        let settings = std::fs::read_to_string(made.join(".upriv/app_settings.toml")).unwrap();
        assert!(settings.contains("locale = \"pt-BR\""), "{settings}");
        assert!(DATA_FOLDER_README.is_in(&made));
        assert!(!home.path().join(".upriv").exists());
        // Default holds nothing a list must keep.
        assert!(!crate::folder_list::data_folder::list_path(home.path()).exists());
    }

    #[test]
    fn default_is_the_data_folder_beside_the_app_before_its_upriv_folder() {
        let home = Home::new();
        let inner = initialize_data_folder(home.path().join("Upriv")).unwrap();
        assert_eq!(
            data_folder_view().unwrap().default_folder,
            Some(crate::host_fs::path_text(inner.root()).into())
        );
        let beside = initialize_data_folder(home.path()).unwrap();
        let status = data_folder_status(None).unwrap();
        assert_eq!(status.content, Some(DataFolderContent::Valid));
        assert_eq!(status.lands.unwrap().others, 1);
        let applied = apply_data_folder(&request(ListChanges::default())).unwrap();
        assert_eq!(applied.root.root(), beside.root());
    }

    #[test]
    fn an_installed_app_home_named_upriv_is_default_itself() {
        let home = Home::new();
        let app_home = home.path().join("share/upriv");
        std::fs::create_dir_all(&app_home).unwrap();
        std::env::set_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", &app_home);
        let applied = apply_data_folder(&request(ListChanges::default())).unwrap();
        assert_eq!(applied.root.root(), app_home.canonicalize().unwrap());
        assert!(app_home.join("README.md").is_file());
        assert!(!app_home.join("Upriv").exists());
    }

    #[test]
    fn the_first_row_opens_and_the_list_is_written_after() {
        let home = Home::new();
        let usb = tempfile::tempdir().unwrap();
        initialize_data_folder(usb.path()).unwrap();
        let applied =
            apply_data_folder(&request(changes(vec![row(1, usb.path())], Choice::Row(1)))).unwrap();
        assert_eq!(applied.source, DataFolderSource::Row);
        assert!(!applied.created);
        assert_eq!(applied.root.root(), usb.path().canonicalize().unwrap());
        assert_eq!(saved_rows(home.path()), [row(1, usb.path())]);
        let list = load_data_folder_list(home.path()).unwrap();
        assert!(list.devices.rows_here(this_device())[0].id.is_some());
        assert_eq!(
            list.last_used_here(this_device()).unwrap().1,
            &LastUsed {
                choice: Choice::Row(1),
                found_at: None
            }
        );
    }

    #[test]
    fn a_row_added_by_an_apply_opens_for_this_run_below_the_first() {
        let home = Home::new();
        let default = apply_data_folder(&request(ListChanges::default())).unwrap();
        let usb = tempfile::tempdir().unwrap();
        initialize_data_folder(usb.path()).unwrap();
        let mut added = request(changes(vec![row(1, usb.path())], DEFAULT));
        added.open = Some(Choice::Row(1));
        let applied = apply_data_folder(&added).unwrap();
        assert!(applied.switched);
        assert_eq!(applied.root.root(), usb.path().canonicalize().unwrap());
        assert_eq!(root_now(), applied.root.root());
        assert!(data_folder_view().unwrap().session_only);
        let list = load_data_folder_list(home.path()).unwrap();
        let first = list.devices.order_here(this_device())[0];
        assert_eq!(first, DEFAULT);
        // The next launch starts from the top of the list again.
        let first = ChoiceName::Fixed { choice: "default" };
        assert_eq!(launch().0, Some(first));
        assert_eq!(root_now(), default.root.root());
    }

    #[cfg(unix)]
    #[test]
    fn a_row_that_is_a_link_opens_where_it_leads_also_at_the_next_launch() {
        for (holds_one, data) in [(false, "folder/Upriv"), (true, "folder")] {
            let _home = Home::new();
            let drive = tempfile::tempdir().unwrap();
            let (folder, link) = (drive.path().join("folder"), drive.path().join("link"));
            std::fs::create_dir(&folder).unwrap();
            if holds_one {
                initialize_data_folder(&folder).unwrap();
            }
            std::os::unix::fs::symlink(&folder, &link).unwrap();
            let status = data_folder_status(link.to_str()).unwrap();
            assert_eq!(status.state, FolderState::Ok);
            let rows = vec![row(1, &link)];
            let applied = apply_data_folder(&request(changes(rows, Choice::Row(1)))).unwrap();
            let data = drive.path().join(data).canonicalize().unwrap();
            assert_eq!(applied.root.root(), data);
            launch();
            assert_eq!(root_now(), data);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_where_no_data_folder_goes_is_refused() {
        let _home = Home::new();
        let default = apply_data_folder(&request(ListChanges::default())).unwrap();
        let drive = tempfile::tempdir().unwrap();
        let link = drive.path().join("link");
        for folder in [
            default.root.vaults_dir(),
            drive.path().join("upriv-backups/notes"),
        ] {
            std::fs::create_dir_all(&folder).unwrap();
            std::os::unix::fs::symlink(&folder, &link).unwrap();
            let status = data_folder_status(link.to_str()).unwrap();
            assert_eq!(status.state, FolderState::Refused, "{folder:?}");
            let rows = vec![row(1, &link)];
            assert!(matches!(
                apply_data_folder(&request(changes(rows, Choice::Row(1)))),
                Err(UprivError::DataFolderUnavailable(FolderState::Refused))
            ));
            assert!(!folder.join("Upriv").exists());
            std::fs::remove_file(&link).unwrap();
        }
    }

    fn named(rows: Vec<Row>, first: Choice<DataFolderChoice>, renamed: u32) -> DataFolderApply {
        let mut changes = changes(rows, first);
        let group = changes.groups.values_mut().next().unwrap();
        group.renamed = vec![renamed];
        request(changes)
    }

    fn listed_names(home: &Path) -> Vec<String> {
        let list = load_data_folder_list(home).unwrap();
        let rows = list.devices.rows_here(this_device());
        rows.iter().map(|row| row.name.clone()).collect()
    }

    fn name_in(folder: &Path) -> String {
        let file = folder_file::read(&folder.join(".upriv")).unwrap();
        file.unwrap().name
    }

    #[test]
    fn a_name_goes_into_the_data_folder_also_when_the_apply_makes_it() {
        let home = Home::new();
        let usb = tempfile::tempdir().unwrap();
        let made = usb.path().join("Upriv");
        let mut row_1 = row(1, usb.path());
        row_1.name = "HD".into();
        let applied = apply_data_folder(&named(vec![row_1.clone()], Choice::Row(1), 1)).unwrap();
        assert!(applied.unchanged_names.is_empty());
        assert_eq!(
            (name_in(&made), listed_names(home.path())),
            ("HD".to_string(), vec!["HD".to_string()])
        );

        row_1.path = made.display().to_string();
        row_1.name = "Black drive".into();
        apply_data_folder(&named(vec![row_1.clone()], Choice::Row(1), 1)).unwrap();
        assert_eq!(name_in(&made), "Black drive");
        // Named on another device: this list's copy never goes back in.
        let marker = made.join(".upriv");
        folder_file::set_name(&marker, ListKind::DataFolder, "White drive").unwrap();
        let status = data_folder_status(Some(&row_1.path)).unwrap();
        assert_eq!(status.name.text.as_deref(), Some("White drive"));
        apply_data_folder(&request(changes(vec![row_1.clone()], DEFAULT))).unwrap();
        assert_eq!(name_in(&made), "White drive");

        std::fs::rename(&made, usb.path().join("away")).unwrap();
        let status = data_folder_status(Some(&row_1.path)).unwrap();
        assert_eq!(status.name.locked, Some(NameLock::Away));
        row_1.name = "Refused".into();
        let applied = apply_data_folder(&named(vec![row_1.clone()], DEFAULT, 1)).unwrap();
        let unchanged = &applied.unchanged_names[0];
        assert_eq!(
            (&unchanged.path, unchanged.reason),
            (&row_1.path, FolderState::Missing)
        );
        assert_eq!(listed_names(home.path()), ["Black drive"]);
        let moved = usb.path().join("away");
        assert_eq!(name_in(&moved), "White drive");
        // The folder found on another drive takes the name there.
        std::fs::create_dir(usb.path().join("E")).unwrap();
        std::fs::rename(&moved, usb.path().join("E/Upriv")).unwrap();
        pretend_drive(&usb.path().join("E"));
        let status = data_folder_status(Some(&row_1.path)).unwrap();
        assert_eq!((status.name.locked, status.state), (None, FolderState::Ok));
        row_1.name = "Found".into();
        apply_data_folder(&named(vec![row_1], DEFAULT, 1)).unwrap();
        assert_eq!(name_in(&usb.path().join("E/Upriv")), "Found");
    }

    #[test]
    fn a_data_folder_opens_whatever_its_folder_file_holds() {
        let home = Home::new();
        let opens_with = |folder: &Path, id: &str| {
            let other = format!("format_version = 1\nid = \"{id}\"\nname = \"HD\"\n");
            let file = folder.join(".upriv").join(FOLDER_FILE_NAME);
            assert!(launch().0.is_some());
            assert!(file.is_file());
            for text in ["id = 7\n", "format_version = 99\n", &other] {
                std::fs::write(&file, text).unwrap();
                assert!(launch().0.is_some(), "{text}");
            }
            assert_eq!(std::fs::read_to_string(&file).unwrap(), other);
        };
        // A portable Upriv finds the one beside it on any machine.
        let default = apply_data_folder(&request(ListChanges::default())).unwrap();
        opens_with(default.root.root(), &"a".repeat(32));

        let usb = tempfile::tempdir().unwrap();
        initialize_data_folder(usb.path()).unwrap();
        save_list(home.path(), vec![row(1, usb.path())], Choice::Row(1));
        let id = "b".repeat(32);
        opens_with(usb.path(), &id);
        let list = load_data_folder_list(home.path()).unwrap();
        let listed = &list.devices.rows_here(this_device())[0];
        assert_eq!(listed.id.as_deref(), Some(id.as_str()));
        assert_eq!(listed.name, "HD");
    }

    #[test]
    fn an_app_home_not_made_yet_is_made_by_the_list_it_keeps() {
        let home = Home::new();
        // An installed Upriv's app home does not exist before its first write.
        let missing = home.path().join("share/upriv");
        std::env::set_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", &missing);
        let usb = tempfile::tempdir().unwrap();
        let applied =
            apply_data_folder(&request(changes(vec![row(1, usb.path())], Choice::Row(1)))).unwrap();
        assert!(applied.switched && applied.created);
        assert!(usb.path().join("Upriv/.upriv/app_settings.toml").is_file());
        assert_eq!(saved_rows(&missing), [row(1, &usb.path().join("Upriv"))]);
    }

    #[test]
    fn a_pick_at_the_top_saves_its_upriv_folder_and_makes_it_with_the_readme() {
        let home = Home::new();
        let downloads = tempfile::tempdir().unwrap();
        let status = data_folder_status(Some(&downloads.path().display().to_string())).unwrap();
        assert_eq!(status.state, FolderState::Ok);
        assert_eq!(status.content, Some(DataFolderContent::Empty));
        assert_eq!(
            status.lands,
            Some(DataFolderLanding {
                inside: Some("Upriv".into()),
                new_folder: true,
                others: 0
            })
        );
        let applied = apply_data_folder(&request(changes(
            vec![row(1, downloads.path())],
            Choice::Row(1),
        )))
        .unwrap();
        let made = downloads.path().join("Upriv");
        assert_eq!(applied.root.root(), made.canonicalize().unwrap());
        assert!(DATA_FOLDER_README.is_in(&made));
        assert_eq!(saved_rows(home.path()), [row(1, &made)]);
    }

    #[test]
    fn a_pick_below_another_saves_its_upriv_folder_and_makes_nothing() {
        let home = Home::new();
        let downloads = tempfile::tempdir().unwrap();
        apply_data_folder(&request(changes(vec![row(1, downloads.path())], DEFAULT))).unwrap();
        assert!(!downloads.path().join("Upriv").exists());
        assert_eq!(
            saved_rows(home.path()),
            [row(1, &downloads.path().join("Upriv"))]
        );
    }

    #[test]
    fn a_pick_holding_a_data_folder_or_named_upriv_saves_itself() {
        let home = Home::new();
        let holding = tempfile::tempdir().unwrap();
        initialize_data_folder(holding.path()).unwrap();
        let named = tempfile::tempdir().unwrap();
        let upriv = named.path().join("upriv");
        std::fs::create_dir(&upriv).unwrap();
        apply_data_folder(&request(changes(
            vec![row(1, holding.path()), row(2, &upriv)],
            Choice::Row(2),
        )))
        .unwrap();
        assert!(upriv.join(".upriv").is_dir());
        assert_eq!(
            saved_rows(home.path()),
            [row(2, &upriv), row(1, holding.path())]
        );
    }

    /// Each way a picked `Documents` may hold a data folder, from a new list:
    /// what its status says, the data folder the apply opens, and the path
    /// its row saves, which the next launch opens as it is.
    #[test]
    fn a_picked_documents_folder_opens_the_data_folder_it_holds_or_its_upriv_folder() {
        // The folder of Documents holding a data folder before the pick (""
        // for Documents itself, `None` for none), and the folder the row
        // saves and opens.
        for (holding, opened) in [
            (None, "Upriv"),
            (Some(""), ""),
            (Some("Upriv"), "Upriv"),
            (Some("UprIV"), "UprIV"),
        ] {
            let home = Home::new();
            let drive = tempfile::tempdir().unwrap();
            let documents = drive.path().join("Documents");
            std::fs::create_dir(&documents).unwrap();
            let folder_of = |name: &str| {
                if name.is_empty() {
                    documents.clone()
                } else {
                    documents.join(name)
                }
            };
            if let Some(name) = holding {
                initialize_data_folder(folder_of(name)).unwrap();
            }
            let status = data_folder_status(Some(&documents.display().to_string())).unwrap();
            let content = if holding.is_some() {
                DataFolderContent::Valid
            } else {
                DataFolderContent::Empty
            };
            assert_eq!(status.content, Some(content), "{holding:?}");
            assert_eq!(
                status.lands,
                Some(DataFolderLanding {
                    inside: (!opened.is_empty()).then(|| opened.to_string()),
                    new_folder: holding.is_none(),
                    others: 0,
                }),
                "{holding:?}"
            );
            let applied =
                apply_data_folder(&request(changes(vec![row(1, &documents)], Choice::Row(1))))
                    .unwrap();
            let folder = folder_of(opened);
            assert_eq!(
                applied.root.root(),
                folder.canonicalize().unwrap(),
                "{holding:?}"
            );
            assert_eq!(saved_rows(home.path()), [row(1, &folder)], "{holding:?}");
        }
    }

    #[test]
    fn an_inner_upriv_with_a_data_folder_wins_inside_a_picked_upriv() {
        let home = Home::new();
        let unzipped = tempfile::tempdir().unwrap();
        let picked = unzipped.path().join("Upriv");
        let inner = initialize_data_folder(picked.join("Upriv")).unwrap();
        let applied =
            apply_data_folder(&request(changes(vec![row(1, &picked)], Choice::Row(1)))).unwrap();
        assert_eq!(applied.root.root(), inner.root());
        assert_eq!(saved_rows(home.path()), [row(1, &picked.join("Upriv"))]);
    }

    #[test]
    fn two_rows_that_land_on_one_folder_are_one_row_and_nothing_is_made() {
        let _home = Home::new();
        let downloads = tempfile::tempdir().unwrap();
        let error = apply_data_folder(&request(changes(
            vec![
                row(1, downloads.path()),
                row(2, &downloads.path().join("Upriv")),
            ],
            Choice::Row(2),
        )))
        .unwrap_err();
        assert!(matches!(error, UprivError::FolderPathDuplicate { .. }));
        assert!(!downloads.path().join("Upriv").exists());
    }

    #[test]
    fn a_failed_apply_takes_back_what_it_made() {
        let home = Home::new();
        let downloads = tempfile::tempdir().unwrap();
        let made = downloads.path().join("Upriv");
        let folder_file = made.join(".upriv").join(FOLDER_FILE_NAME);
        let mut whole = false;
        let list = crate::folder_list::data_folder::list_path(home.path());
        crate::paths::observe_atomic_writes(Some(Box::new(move || {
            if whole && !list.exists() {
                std::fs::write(&list, "format_version = 1\n").unwrap();
            }
            whole = folder_file.is_file();
        })));
        let applied = apply_data_folder(&request(changes(
            vec![row(1, downloads.path())],
            Choice::Row(1),
        )));
        crate::paths::observe_atomic_writes(None);
        assert!(applied.is_err());
        assert!(
            !made.exists(),
            "the Upriv folder it made goes, with its README"
        );
        assert!(downloads.path().is_dir());
    }

    #[test]
    fn a_saved_row_is_used_as_it_is_by_the_search() {
        let home = Home::new();
        let drive = tempfile::tempdir().unwrap();
        // Saved before its `.upriv` was moved into its Upriv folder by hand.
        let moved = initialize_data_folder(drive.path().join("Upriv")).unwrap();
        save_list(home.path(), vec![row(1, drive.path())], Choice::Row(1));
        assert_eq!(search_now().found, None);
        assert_eq!(saved_rows(home.path()), [row(1, drive.path())]);
        assert!(moved.root().join(".upriv").is_dir());
        assert!(!drive.path().join(".upriv").exists());
    }

    #[test]
    fn a_saved_parent_targets_its_inner_data_folder_and_cannot_duplicate_it() {
        let home = Home::new();
        let drive = tempfile::tempdir().unwrap();
        let inner = drive.path().join("Upriv");
        initialize_data_folder(&inner).unwrap();
        let rows = vec![row(1, drive.path()), row(2, &inner)];
        save_list(home.path(), rows.clone(), Choice::Row(2));
        let target = data_folder_target(Some(1), || UprivError::DataFolderDeleteBusy).unwrap();
        assert_eq!(target.folder, crate::host_fs::exact_path(&inner));
        save_list(home.path(), rows.clone(), Choice::Row(1));
        assert!(matches!(
            apply_data_folder(&request(ListChanges::default())),
            Err(UprivError::FolderPathDuplicate { .. })
        ));
        assert_eq!(saved_rows(home.path()), rows);
    }

    #[test]
    fn a_saved_row_opened_in_its_upriv_folder_saves_that_folder() {
        let home = Home::new();
        let drive = tempfile::tempdir().unwrap();
        // Saved before its `.upriv` was moved into its Upriv folder by hand.
        let moved = initialize_data_folder(drive.path().join("Upriv")).unwrap();
        save_list(home.path(), vec![row(1, drive.path())], Choice::Row(1));
        let applied = apply_data_folder(&request(ListChanges::default())).unwrap();
        assert_eq!(applied.root.root(), moved.root());
        // The next launch opens the row as it is.
        assert_eq!(
            saved_rows(home.path()),
            [row(1, &drive.path().join("Upriv"))]
        );
    }

    #[test]
    fn a_data_folder_the_apply_made_goes_when_its_list_cannot_be_written() {
        let home = Home::new();
        let drive = tempfile::tempdir().unwrap();
        // A folder named Upriv that is there: the apply makes only `.upriv`.
        let picked = drive.path().join("upriv");
        std::fs::create_dir(&picked).unwrap();
        let folder_file = picked.join(".upriv").join(FOLDER_FILE_NAME);
        let mut whole = false;
        let list = crate::folder_list::data_folder::list_path(home.path());
        crate::paths::observe_atomic_writes(Some(Box::new(move || {
            // Once the data folder has its folder file, the next write is the
            // list's: a file appearing under its name meanwhile refuses it.
            if whole && !list.exists() {
                std::fs::write(&list, "format_version = 1\n").unwrap();
            }
            whole = folder_file.is_file();
        })));
        let applied = apply_data_folder(&request(changes(vec![row(1, &picked)], Choice::Row(1))));
        crate::paths::observe_atomic_writes(None);
        assert!(applied.is_err());
        assert!(!picked.join(".upriv").exists());
        assert!(!picked.join("README.md").exists());
        assert!(picked.is_dir());
    }

    #[test]
    fn a_row_whose_folder_is_gone_is_refused_and_nothing_is_made() {
        let home = Home::new();
        let gone = home.path().join("unplugged");
        let error =
            apply_data_folder(&request(changes(vec![row(1, &gone)], Choice::Row(1)))).unwrap_err();
        assert!(matches!(
            error,
            UprivError::DataFolderUnavailable(FolderState::Missing)
        ));
        assert!(!gone.exists());
        assert!(!crate::folder_list::data_folder::list_path(home.path()).exists());
    }

    #[test]
    fn a_row_may_not_land_on_defaults_folder() {
        let home = Home::new();
        for picked in [home.path().to_path_buf(), home.path().join("Upriv")] {
            let error = apply_data_folder(&request(changes(vec![row(1, &picked)], Choice::Row(1))))
                .unwrap_err();
            assert!(matches!(error, UprivError::FolderPathDuplicate { .. }));
        }
        assert!(!home.path().join("Upriv").exists());
    }

    #[test]
    fn an_upriv_folder_opens_and_its_missing_settings_take_the_initial_ones() {
        let home = Home::new();
        let bare = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(bare.path().join(".upriv")).unwrap();
        let applied =
            apply_data_folder(&request(changes(vec![row(1, bare.path())], Choice::Row(1))))
                .unwrap();
        assert!(applied.switched && !applied.created);
        assert_eq!(applied.prior, DataFolderContent::Valid);
        let settings =
            std::fs::read_to_string(bare.path().join(".upriv/app_settings.toml")).unwrap();
        assert!(settings.contains("locale = \"pt-BR\""), "{settings}");
        drop(home);
    }

    #[test]
    fn a_folder_holding_an_upriv_file_reads_unrecognized_and_its_apply_writes_nothing() {
        let home = Home::new();
        let other = tempfile::tempdir().unwrap();
        let entry = other.path().join(".upriv");
        std::fs::write(&entry, b"not ours").unwrap();
        assert_eq!(
            data_folder_status(Some(&other.path().display().to_string()))
                .unwrap()
                .content,
            Some(DataFolderContent::Unrecognized)
        );
        let error = apply_data_folder(&request(changes(
            vec![row(1, other.path())],
            Choice::Row(1),
        )))
        .unwrap_err();
        assert!(matches!(error, UprivError::DataFolderUnrecognized(_)));
        assert_eq!(std::fs::read(&entry).unwrap(), b"not ours");
        assert_eq!(
            load_data_folder_list(home.path()).unwrap(),
            DataFolderList::default(),
            "the list is written only once the folder opened"
        );
    }

    #[test]
    fn a_list_that_does_not_parse_is_quarantined_and_the_apply_starts_a_new_one() {
        let home = Home::new();
        std::fs::write(
            crate::folder_list::data_folder::list_path(home.path()),
            "not a list",
        )
        .unwrap();
        assert_eq!(data_folder_view().unwrap().list, DataFolderList::default());
        apply_data_folder(&request(ListChanges::default())).unwrap();
        assert_eq!(
            load_data_folder_list(home.path()).unwrap(),
            DataFolderList::default()
        );
    }

    /// A list a newer Upriv wrote is never written: with no changes the
    /// apply makes the data folder at Default, and a change is refused
    /// before anything is made.
    #[test]
    fn a_list_a_newer_upriv_wrote_opens_default_and_refuses_a_change() {
        let home = Home::new();
        let path = crate::folder_list::data_folder::list_path(home.path());
        let text = "format_version = 2\n";
        std::fs::write(&path, text).unwrap();
        let usb = tempfile::tempdir().unwrap();
        let error = apply_data_folder(&request(changes(vec![row(1, usb.path())], Choice::Row(1))))
            .unwrap_err();
        assert!(matches!(error, UprivError::FileTooNew { .. }));
        assert!(!home.path().join("Upriv").exists());
        assert!(!usb.path().join("Upriv").exists());

        let applied = apply_data_folder(&request(ListChanges::default())).unwrap();
        assert!(applied.created);
        assert_eq!(applied.source, DataFolderSource::Default);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
    }

    #[test]
    fn the_status_of_a_row_says_what_its_folder_holds() {
        let _home = Home::new();
        let usb = tempfile::tempdir().unwrap();
        let empty = data_folder_status(Some(&usb.path().display().to_string())).unwrap();
        assert_eq!(empty.state, FolderState::Ok);
        assert_eq!(empty.content, Some(DataFolderContent::Empty));
        assert!(empty.details.is_none());

        let root = initialize_data_folder(usb.path()).unwrap();
        for spec in [
            crate::test_support::VaultSpec::encrypted("notes", "Notes", 1),
            crate::test_support::VaultSpec::encrypted("work", "Work", 2),
        ] {
            crate::test_support::write_vault_dir(&root.vaults_dir(), &spec);
        }
        crate::settings::set_vault_hidden(root.vault_dir("work").unwrap(), true).unwrap();
        let backups = root.backups_dir("notes").unwrap().join("rotating");
        std::fs::create_dir_all(&backups).unwrap();
        std::fs::write(backups.join("20260101000000-notes.zip"), [0u8; 10]).unwrap();
        let valid = data_folder_status(Some(&usb.path().display().to_string())).unwrap();
        assert_eq!(valid.content, Some(DataFolderContent::Valid));
        assert_eq!(
            valid.lands,
            Some(DataFolderLanding {
                inside: None,
                new_folder: false,
                others: 0
            })
        );
        let details = valid.details.unwrap();
        assert_eq!(details.vaults, 1);
        assert!(details.size_bytes >= 10);
    }

    #[test]
    fn the_status_names_the_upriv_folder_in_use_and_refuses_a_file_in_its_place() {
        let _home = Home::new();
        let drive = tempfile::tempdir().unwrap();
        initialize_data_folder(drive.path().join("Upriv")).unwrap();
        let status = data_folder_status(Some(&drive.path().display().to_string())).unwrap();
        assert_eq!(status.content, Some(DataFolderContent::Valid));
        assert_eq!(status.lands.unwrap().inside.as_deref(), Some("Upriv"));
        let file = tempfile::tempdir().unwrap();
        std::fs::write(file.path().join("Upriv"), b"not a folder").unwrap();
        let refused = data_folder_status(Some(&file.path().display().to_string())).unwrap();
        assert_eq!(refused.state, FolderState::Refused);
        assert!(refused.lands.is_none());
    }

    #[test]
    fn a_missing_folder_is_missing_unless_it_is_an_upriv_folder_to_make() {
        let home = Home::new();
        let gone = home.path().join("gone");
        for missing in [&gone, &gone.join("Upriv")] {
            let status = data_folder_status(Some(&missing.display().to_string())).unwrap();
            assert_eq!(status.state, FolderState::Missing);
        }
        let to_make =
            data_folder_status(Some(&home.path().join("Upriv").display().to_string())).unwrap();
        assert_eq!(to_make.state, FolderState::Ok);
        assert_eq!(to_make.content, Some(DataFolderContent::Empty));
        assert!(to_make.lands.unwrap().new_folder);
        // An installed app home not made yet is named upriv.
        std::env::set_var(
            "UPRIV_DEFAULT_DATA_FOLDER_ANCHOR",
            home.path().join("upriv"),
        );
        let default_status = data_folder_status(None).unwrap();
        assert_eq!(default_status.state, FolderState::Ok);
        assert_eq!(default_status.content, Some(DataFolderContent::Empty));
        let anchor = home.path().join("not-yet");
        std::env::set_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", &anchor);
        assert_eq!(
            data_folder_status(None).unwrap().state,
            FolderState::Missing
        );
    }

    #[test]
    fn a_search_opens_the_first_row_that_answers_and_never_makes_one_or_moves_a_choice() {
        let home = Home::new();
        let gone = home.path().join("unplugged");
        let empty = tempfile::tempdir().unwrap();
        let usb = tempfile::tempdir().unwrap();
        initialize_data_folder(usb.path()).unwrap();
        let rows = vec![row(1, &gone), row(2, empty.path()), row(3, usb.path())];
        save_list(home.path(), rows.clone(), Choice::Row(1));
        let found = search_now();
        assert_eq!(found.found, Some(row_named(3, 3, usb.path())));
        let switch = found.switch.expect("told");
        assert_eq!(switch.switch.to, row_named(3, 3, usb.path()));
        assert_eq!(
            switch.switch.skipped,
            Some(Skipped {
                choice: row_named(1, 1, &gone),
                reason: FolderState::Missing
            })
        );
        assert_eq!(saved_rows(home.path()), rows);
        assert!(!gone.exists());
        assert!(!empty.path().join(".upriv").exists());
        assert!(!empty.path().join("Upriv").exists());

        // The resolve after it opens what it found.
        assert_eq!(root_now(), usb.path().canonicalize().unwrap());
    }

    /// What Upriv has to read in a data folder before it leaves another.
    #[cfg(unix)]
    const NEEDED: [&str; 3] = [".upriv", ".upriv/app_settings.toml", ".upriv/vaults"];

    /// A data folder whose `relative` nobody may read, until it is dropped.
    #[cfg(unix)]
    struct Locked {
        at: PathBuf,
        mode: u32,
    }

    #[cfg(unix)]
    impl Locked {
        fn new(folder: &Path, relative: &str) -> Self {
            use std::os::unix::fs::PermissionsExt;
            let at = folder.join(relative);
            let mode = std::fs::metadata(&at).unwrap().permissions().mode();
            std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o000)).unwrap();
            Self { at, mode }
        }
    }

    #[cfg(unix)]
    impl Drop for Locked {
        fn drop(&mut self) {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::Permissions::from_mode(self.mode);
            std::fs::set_permissions(&self.at, mode).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_data_folder_that_cannot_be_read_says_so_and_the_one_in_use_stays() {
        for relative in NEEDED {
            let home = Home::new();
            initialize_data_folder(home.path()).unwrap();
            restart();
            apply_data_folder(&request(ListChanges::default())).unwrap();
            let in_use = root_now();
            let list = load_data_folder_list(home.path()).unwrap();

            let usb = tempfile::tempdir().unwrap();
            initialize_data_folder(usb.path()).unwrap();
            let _locked = Locked::new(usb.path(), relative);
            let status = data_folder_status(Some(&usb.path().display().to_string())).unwrap();
            assert_eq!(status.state, FolderState::Ok, "{relative}");
            assert_eq!(
                status.content,
                Some(DataFolderContent::Unreadable),
                "{relative}"
            );

            let rows = vec![row(1, usb.path())];
            let refused = apply_data_folder(&request(changes(rows, Choice::Row(1))));
            assert!(
                matches!(
                    refused,
                    Err(UprivError::DataFolderUnavailable(FolderState::Unreadable))
                ),
                "{relative}: {refused:?}"
            );
            assert_eq!(root_now(), in_use, "{relative}");
            assert_eq!(load_data_folder_list(home.path()).unwrap(), list);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_launch_skips_a_data_folder_that_cannot_be_read() {
        for relative in NEEDED {
            let home = Home::new();
            initialize_data_folder(home.path()).unwrap();
            let usb = tempfile::tempdir().unwrap();
            initialize_data_folder(usb.path()).unwrap();
            let _locked = Locked::new(usb.path(), relative);
            save_list(home.path(), vec![row(1, usb.path())], Choice::Row(1));
            restart();
            match crate::paths::resolve_data_folder(Default::default()).unwrap() {
                crate::paths::ResolveDataFolder::ChoiceFailed { place, reason } => {
                    assert_eq!(place.choice(), Choice::Row(1), "{relative}");
                    assert_eq!(reason, FolderState::Unreadable, "{relative}");
                }
                other => panic!("{relative}: expected the row to fail, got {other:?}"),
            }
            let found = search_now();
            assert_eq!(
                found.found,
                Some(ChoiceName::Fixed { choice: "default" }),
                "{relative}"
            );
            let skipped = found.switch.and_then(|told| told.switch.skipped);
            assert_eq!(
                skipped.map(|skipped| skipped.reason),
                Some(FolderState::Unreadable),
                "{relative}"
            );
        }
    }

    /// Default fails as a row does, so the person gets the list and the
    /// search. A request of this run does not ask whether the data folder in
    /// use reads: only an opening does.
    #[cfg(unix)]
    #[test]
    fn default_that_cannot_be_read_fails_at_launch_and_no_request_asks() {
        for relative in NEEDED {
            let home = Home::new();
            initialize_data_folder(home.path()).unwrap();
            restart();
            let _locked = Locked::new(home.path(), relative);
            let resolved = crate::paths::resolve_data_folder(Default::default()).unwrap();
            assert!(
                matches!(
                    resolved,
                    crate::paths::ResolveDataFolder::ChoiceFailed {
                        place: DataFolderPlace::Default,
                        reason: FolderState::Unreadable,
                    }
                ),
                "{relative}: {resolved:?}"
            );
            let asked = crate::paths::chosen_data_folder().unwrap();
            assert_eq!(asked.is_some(), relative != ".upriv", "{relative}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_data_folder_the_environment_sets_that_cannot_be_read_is_an_error() {
        let _home = Home::new();
        let set = tempfile::tempdir().unwrap();
        initialize_data_folder(set.path()).unwrap();
        let _locked = Locked::new(set.path(), ".upriv/vaults");
        std::env::set_var("UPRIV_DATA_FOLDER", set.path());
        assert!(matches!(
            crate::paths::resolve_data_folder(Default::default()),
            Err(UprivError::DataFolderUnavailable(FolderState::Unreadable))
        ));
    }

    #[test]
    fn a_search_that_finds_nothing_changes_nothing() {
        let home = Home::new();
        let gone = home.path().join("unplugged");
        save_list(home.path(), vec![row(1, &gone)], Choice::Row(1));
        let list = load_data_folder_list(home.path()).unwrap();
        let found = search_now();
        assert!(found.found.is_none() && found.switch.is_none());
        assert_eq!(load_data_folder_list(home.path()).unwrap(), list);
    }

    #[test]
    fn a_search_goes_down_to_default_and_up_from_it() {
        let home = Home::new();
        let gone = home.path().join("unplugged");
        initialize_data_folder(home.path()).unwrap();
        save_list(home.path(), vec![row(1, &gone)], Choice::Row(1));
        let default = ChoiceName::Fixed { choice: "default" };
        assert_eq!(search_now().found, Some(default.clone()));

        // Default first, with no data folder: a row that answers is next.
        std::fs::remove_dir_all(home.path().join(".upriv")).unwrap();
        let usb = tempfile::tempdir().unwrap();
        initialize_data_folder(usb.path()).unwrap();
        save_list(home.path(), vec![row(1, usb.path())], DEFAULT);
        let switch = search_now().switch.expect("told");
        assert_eq!(switch.switch.to, row_named(2, 1, usb.path()));
        assert_eq!(switch.switch.skipped.unwrap().choice, default);
        assert!(!home.path().join(".upriv").exists());
        assert!(!home.path().join("Upriv").exists());
    }

    /// The order is the person's alone: a launch opens the first data folder
    /// that answers, says so only when it is not the one used last, and goes
    /// back to the first once it is there, whatever else is.
    #[test]
    fn each_launch_starts_from_the_top_and_says_when_the_data_folder_changed() {
        let home = Home::new();
        let drives = tempfile::tempdir().unwrap();
        let (first, second) = (drives.path().join("first"), drives.path().join("second"));
        for folder in [&first, &second] {
            std::fs::create_dir(folder).unwrap();
            initialize_data_folder(folder).unwrap();
        }
        let rows = vec![row(1, &first), row(2, &second)];
        save_list(home.path(), rows.clone(), Choice::Row(1));
        assert_eq!(launch(), (Some(row_named(1, 1, &first)), None));
        assert_eq!(launch(), (Some(row_named(1, 1, &first)), None));
        assert!(!waits_for_data_folder());

        let away = drives.path().join("away");
        std::fs::rename(&first, &away).unwrap();
        let (opened, told) = launch();
        assert_eq!(opened, Some(row_named(2, 2, &second)));
        let told = told.expect("another data folder");
        assert_eq!(told.last, Some(row_named(1, 1, &first)));
        assert_eq!(told.switch.skipped.unwrap().reason, FolderState::Missing);
        assert_eq!(
            launch(),
            (Some(row_named(2, 2, &second)), None),
            "told once"
        );

        // It comes back while Upriv runs: nothing changes on its own, and the
        // person is told once.
        let nothing_yet = DataFolderReturned {
            choice: None,
            waiting: true,
        };
        assert_eq!(returned_data_folder().unwrap(), nothing_yet);
        std::fs::rename(&away, &first).unwrap();
        assert_eq!(
            returned_data_folder().unwrap(),
            DataFolderReturned {
                choice: Some(row_named(1, 1, &first)),
                waiting: false
            }
        );
        assert_eq!(returned_data_folder().unwrap().choice, None);
        assert_eq!(
            data_folder_view().unwrap().in_use,
            Some(row_named(2, 2, &second))
        );

        let (opened, told) = launch();
        assert_eq!(opened, Some(row_named(1, 1, &first)));
        let told = told.expect("back on the first");
        assert_eq!(told.last, Some(row_named(2, 2, &second)));
        assert_eq!(told.switch.skipped, None);
        assert_eq!(saved_rows(home.path()), rows);
    }

    #[test]
    fn a_session_choice_is_retried_after_falling_back_to_the_saved_first() {
        let home = Home::new();
        let drives = tempfile::tempdir().unwrap();
        let first = drives.path().join("first");
        let second = drives.path().join("second");
        for folder in [&first, &second] {
            std::fs::create_dir(folder).unwrap();
            initialize_data_folder(folder).unwrap();
        }
        save_list(
            home.path(),
            vec![row(1, &first), row(2, &second)],
            Choice::Row(1),
        );
        launch();
        apply_data_folder(&DataFolderApply {
            open: Some(Choice::Row(2)),
            ..request(ListChanges::default())
        })
        .unwrap();
        let away = drives.path().join("away");
        std::fs::rename(&second, &away).unwrap();
        assert_eq!(search_now().found, Some(row_named(1, 1, &first)));
        assert!(!data_folder_view().unwrap().session_only);
        std::fs::rename(&away, &second).unwrap();
        assert_eq!(
            returned_data_folder().unwrap().choice,
            Some(row_named(2, 2, &second))
        );
        assert_eq!(search_now().found, Some(row_named(2, 2, &second)));
        assert_eq!(launch().0, Some(row_named(1, 1, &first)));
    }

    #[test]
    fn open_opens_a_choice_below_for_this_run_and_the_next_launch_starts_from_the_top() {
        let home = Home::new();
        let (first, second) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        initialize_data_folder(first.path()).unwrap();
        initialize_data_folder(second.path()).unwrap();
        let rows = vec![row(1, first.path()), row(2, second.path())];
        save_list(home.path(), rows.clone(), Choice::Row(1));
        launch();

        let applied = apply_data_folder(&DataFolderApply {
            open: Some(Choice::Row(2)),
            ..request(ListChanges::default())
        })
        .unwrap();
        assert!(applied.switched);
        assert_eq!(applied.root.root(), second.path().canonicalize().unwrap());
        assert_eq!(saved_rows(home.path()), rows);
        assert!(!waits_for_data_folder(), "the person left the first");
        assert!(data_folder_view().unwrap().session_only);

        // Another edit of the list keeps the one in use.
        let mut edited = rows.clone();
        edited[0].name = "HD".into();
        let applied = apply_data_folder(&named(edited, Choice::Row(1), 1)).unwrap();
        assert!(!applied.switched);
        assert_eq!(
            data_folder_view().unwrap().in_use,
            Some(row_named(2, 2, second.path()))
        );

        let (opened, told) = launch();
        let first = ChoiceName::Row {
            number: 1,
            place: 1,
            name: "HD".into(),
            path: path_text(first.path()),
        };
        assert_eq!(opened, Some(first));
        assert_eq!(told.unwrap().last, Some(row_named(2, 2, second.path())));
    }

    /// The data folder in use is lost: an edit of the list says so and writes
    /// nothing. Asked for by name it opens only where it is, and the same folder
    /// added again takes a new one.
    #[test]
    fn a_lost_data_folder_opens_again_only_when_it_is_asked_for() {
        let home = Home::new();
        let usb = tempfile::tempdir().unwrap();
        initialize_data_folder(usb.path()).unwrap();
        let rows = vec![row(1, usb.path())];
        save_list(home.path(), rows.clone(), Choice::Row(1));
        launch();
        std::fs::remove_dir_all(usb.path().join(".upriv")).unwrap();

        let mut named = rows.clone();
        named[0].name = "HD".into();
        let edit = apply_data_folder(&request(changes(named, Choice::Row(1))));
        assert!(matches!(edit, Err(UprivError::DataFolderNotFound(_))));
        assert_eq!(saved_rows(home.path()), rows);

        let mut again = request(changes(rows, Choice::Row(1)));
        again.open = Some(Choice::Row(1));
        let gone = apply_data_folder(&again).unwrap_err();
        assert!(matches!(
            gone,
            UprivError::DataFolderUnavailable(FolderState::UprivFolderGone)
        ));
        let again = DataFolderApply {
            open: Some(Choice::Row(2)),
            ..request(changes(vec![row(2, usb.path())], Choice::Row(2)))
        };
        let applied = apply_data_folder(&again).unwrap();
        assert!(applied.switched && applied.created);
        assert!(usb.path().join("Upriv/.upriv").is_dir());
    }

    /// Use always on a folder that is away keeps the edit: the data folder in
    /// use stays, and the launch that finds the first one opens it.
    #[test]
    fn a_first_choice_that_is_away_saves_the_edit_and_the_one_in_use_stays() {
        let home = Home::new();
        let usb = tempfile::tempdir().unwrap();
        initialize_data_folder(usb.path()).unwrap();
        save_list(home.path(), vec![row(1, usb.path())], Choice::Row(1));
        launch();
        let gone = home.path().join("unplugged");
        let rows = vec![row(1, usb.path()), row(2, &gone)];
        let edit = request(changes(rows.clone(), Choice::Row(2)));
        let applied = apply_data_folder(&edit).unwrap();
        assert!(!applied.switched);
        assert_eq!(applied.root.root(), usb.path().canonicalize().unwrap());
        assert_eq!(
            applied.first_away,
            Some(Skipped {
                choice: row_named(1, 2, &gone),
                reason: FolderState::Missing
            })
        );
        assert_eq!(saved_rows(home.path()), [row(2, &gone), row(1, usb.path())]);
        assert!(waits_for_data_folder());

        // Asked to open it now, it says why it cannot.
        let error = apply_data_folder(&DataFolderApply {
            open: Some(Choice::Row(2)),
            ..request(ListChanges::default())
        })
        .unwrap_err();
        assert!(matches!(
            error,
            UprivError::DataFolderUnavailable(FolderState::Missing)
        ));

        std::fs::create_dir(&gone).unwrap();
        initialize_data_folder(&gone).unwrap();
        assert_eq!(launch().0, Some(row_named(1, 2, &gone)));
    }

    /// A row that opened a data folder keeps its ID: once the drive has
    /// another letter or mount point, the launch finds it there, and says so
    /// once for each place. The saved path comes first, whatever data folder
    /// it holds.
    #[test]
    fn a_data_folder_is_found_again_on_another_drive_letter() {
        let home = Home::new();
        let drives = tempfile::tempdir().unwrap();
        let (old, new) = (drives.path().join("old"), drives.path().join("new"));
        let saved = old.join("Data");
        std::fs::create_dir_all(&saved).unwrap();
        initialize_data_folder(&saved).unwrap();
        save_list(home.path(), vec![row(1, &saved)], Choice::Row(1));
        assert_eq!(launch(), (Some(row_named(1, 1, &saved)), None));

        std::fs::rename(&old, &new).unwrap();
        pretend_drive(&new);
        let place = new.join("Data").display().to_string();
        let found_there = DataFolderSwitch {
            switch: Switch {
                list: ListKind::DataFolder,
                vault: None,
                to: row_named(1, 1, &saved),
                skipped: None,
                found_at: Some(place),
            },
            last: None,
        };
        assert_eq!(launch(), (Some(row_named(1, 1, &saved)), Some(found_there)));
        assert_eq!(root_now(), new.join("Data").canonicalize().unwrap());
        assert_eq!(
            launch(),
            (Some(row_named(1, 1, &saved)), None),
            "the same place"
        );
        assert_eq!(root_now(), new.join("Data").canonicalize().unwrap());
        let status = data_folder_status(Some(&saved.display().to_string())).unwrap();
        assert_eq!(status.state, FolderState::Ok);
        assert_eq!(status.content, Some(DataFolderContent::Valid));
        assert_eq!(
            status.found_at,
            Some(new.join("Data").display().to_string())
        );
        assert_eq!(saved_rows(home.path()), [row(1, &saved)]);

        // An apply finds it there too, and makes nothing at the saved path.
        restart();
        std::fs::create_dir_all(&saved).unwrap();
        let applied = apply_data_folder(&request(ListChanges::default())).unwrap();
        let found = new.join("Data").canonicalize().unwrap();
        assert_eq!(applied.root.root(), found);
        assert!(!saved.join(".upriv").exists());
        assert!(!saved.join("Upriv").exists());

        // Another data folder at the saved path is the one the person chose.
        initialize_data_folder(&saved).unwrap();
        assert_eq!(launch(), (Some(row_named(1, 1, &saved)), None));
        assert_eq!(root_now(), saved.canonicalize().unwrap());

        // The place is told again once the row was open at its own path.
        std::fs::remove_dir_all(&old).unwrap();
        assert!(launch().1.is_some());
        assert_eq!(root_now(), new.join("Data").canonicalize().unwrap());
    }

    /// Export and Delete act on the data folder the window shows, wherever its
    /// drive is now.
    #[test]
    fn a_data_folder_not_in_use_is_reached_where_its_drive_is_now() {
        let home = Home::new();
        let drives = tempfile::tempdir().unwrap();
        let (old, new) = (drives.path().join("old"), drives.path().join("new"));
        let (saved, other) = (old.join("Data"), drives.path().join("other"));
        for folder in [&saved, &other] {
            std::fs::create_dir_all(folder).unwrap();
            initialize_data_folder(folder).unwrap();
        }
        save_list(
            home.path(),
            vec![row(1, &saved), row(2, &other)],
            Choice::Row(1),
        );
        launch();
        apply_data_folder(&DataFolderApply {
            open: Some(Choice::Row(2)),
            ..request(ListChanges::default())
        })
        .unwrap();
        let target = || data_folder_target(Some(1), || UprivError::DataFolderDeleteBusy);
        assert_eq!(target().unwrap().folder, saved.canonicalize().unwrap());

        std::fs::rename(&old, &new).unwrap();
        assert!(matches!(
            target(),
            Err(UprivError::DataFolderUnavailable(FolderState::Missing))
        ));
        pretend_drive(&new);
        let found = new.join("Data").canonicalize().unwrap();
        // Also past the empty folder an unplugged drive leaves behind.
        for _ in 0..2 {
            let target = target().unwrap();
            assert_eq!(target.folder, found);
            assert!(!target.in_use);
            assert_eq!(target.row_path.as_deref(), saved.to_str());
            std::fs::create_dir_all(&saved).unwrap();
        }
        // Another data folder at the saved path is the row's.
        initialize_data_folder(&saved).unwrap();
        assert_eq!(target().unwrap().folder, saved.canonicalize().unwrap());
    }

    /// The empty folder an unplugged drive leaves behind is not the drive: a
    /// row that held a data folder gets none made until the person takes it off
    /// and adds the folder again, in one save too.
    #[test]
    fn a_row_that_held_a_data_folder_gets_no_new_one_until_it_is_added_again() {
        let home = Home::new();
        let drive = tempfile::tempdir().unwrap();
        let saved = drive.path().join("Upriv");
        std::fs::create_dir(&saved).unwrap();
        initialize_data_folder(&saved).unwrap();
        save_list(home.path(), vec![row(1, &saved)], Choice::Row(1));
        launch();
        std::fs::remove_dir_all(saved.join(".upriv")).unwrap();

        let status = data_folder_status(Some(&saved.display().to_string())).unwrap();
        assert_eq!(status.state, FolderState::UprivFolderGone);
        restart();
        let error = apply_data_folder(&request(ListChanges::default())).unwrap_err();
        assert!(matches!(
            error,
            UprivError::DataFolderUnavailable(FolderState::UprivFolderGone)
        ));
        assert!(!saved.join(".upriv").exists());

        let again = changes(vec![row(2, &saved)], Choice::Row(2));
        let applied = apply_data_folder(&request(again)).unwrap();
        assert!(applied.created);
        assert!(saved.join(".upriv").is_dir());
    }

    #[test]
    fn a_search_after_a_loss_names_the_vaults_that_ended_and_switches() {
        let home = Home::new();
        let lost = tempfile::tempdir().unwrap();
        let usb = tempfile::tempdir().unwrap();
        initialize_data_folder(usb.path()).unwrap();
        let root = initialize_data_folder(lost.path()).unwrap();
        let settings = toml::from_str(
            "[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\norder = 1\n\
             [storage]\nmode = \"encrypted\"\n",
        )
        .unwrap();
        crate::vault::create_vault(
            &root,
            settings,
            b"pass-word-ok",
            crate::test_support::FAST_KDF,
        )
        .unwrap();
        crate::vault::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        save_list(
            home.path(),
            vec![row(1, lost.path()), row(2, usb.path())],
            Choice::Row(1),
        );
        crate::vault::data_folder_entered(root.root());

        // The drive that held the data folder in use goes away, and the
        // resolve after it finds that choice failing.
        drop(lost);
        assert_eq!(
            crate::vault::leave_lost_data_folder(),
            vec!["Notes".to_string()]
        );
        assert!(!crate::session::is_vault_open_at(&vault_dir));
        let found = search_data_folder(&crate::test_support::test_job_id()).unwrap();

        // The search names it too, for the toast of the switch.
        assert_eq!(found.ended, vec!["Notes".to_string()]);
        assert_eq!(
            found.switch.expect("told").switch.to,
            row_named(2, 2, usb.path())
        );
    }

    /// A phone's picked tree over `dir`, also mounted as the data folder the
    /// way the phone binds it before an apply.
    #[cfg(unix)]
    struct PhonePick {
        dir: tempfile::TempDir,
        address: String,
        _lock: std::sync::MutexGuard<'static, ()>,
    }

    #[cfg(unix)]
    impl PhonePick {
        const ADDRESS: &'static str =
            "content://com.android.externalstorage.documents/tree/primary%3ADownload";

        fn new() -> Self {
            use crate::host_fs::test_bridge::{TempBridge, MOUNT_LOCK};
            let lock = crate::session::lock_table(&MOUNT_LOCK);
            let dir = tempfile::tempdir().unwrap();
            crate::host_fs::mount_tree(
                Self::ADDRESS,
                std::sync::Arc::new(TempBridge::new(dir.path())),
            );
            crate::host_fs::mount_bridge(std::sync::Arc::new(TempBridge::new(dir.path())));
            Self {
                dir,
                address: Self::ADDRESS.into(),
                _lock: lock,
            }
        }

        fn row(&self) -> Row {
            Row {
                number: 1,
                name: String::new(),
                path: self.address.clone(),
                id: None,
            }
        }

        fn list(&self) -> DataFolderList {
            let mut list = DataFolderList::default();
            list.devices.set_here(DeviceGroup {
                next_number: 2,
                rows: vec![self.row()],
                order: vec![Choice::Row(1), DEFAULT],
                ..DeviceGroup::for_device(this_device())
            });
            list
        }
    }

    #[cfg(unix)]
    impl Drop for PhonePick {
        fn drop(&mut self) {
            crate::host_fs::unmount_tree(&self.address);
            crate::host_fs::unmount();
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_phone_pick_with_no_upriv_folder_keeps_its_address_until_it_opens() {
        let pick = PhonePick::new();
        let landing = land_row(&pick.address).unwrap();
        assert!(landing.new_folder);
        assert_eq!(landing.inside.as_deref(), Some("Upriv"));
        assert_eq!(landed_path(&landing), None);
        assert!(!pick.dir.path().join("Upriv").exists());

        let mut list = pick.list();
        let opening = open_row(&mut list, this_device(), &pick.row(), landing).unwrap();
        assert_eq!(opening.folder, Path::new(crate::host_fs::SAF_DATA_FOLDER));
        assert!(pick.dir.path().join("Upriv").is_dir());
        assert_eq!(
            list.devices.rows_here(this_device())[0].path,
            "content://test/Upriv"
        );
        // The data folder is bound to the Upriv folder it made.
        let opened = open_or_initialize_data_folder(&opening.folder, None).unwrap();
        assert!(opened.created);
        assert!(pick.dir.path().join("Upriv/.upriv").is_dir());
        assert!(pick.dir.path().join("Upriv/README.md").is_file());
    }

    #[cfg(unix)]
    #[test]
    fn a_phone_pick_whose_upriv_folder_is_there_saves_its_address() {
        let pick = PhonePick::new();
        std::fs::create_dir(pick.dir.path().join("Upriv")).unwrap();
        let landing = land_row(&pick.address).unwrap();
        assert!(!landing.new_folder);
        assert_eq!(
            landed_path(&landing).as_deref(),
            Some("content://test/Upriv")
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_phone_pick_is_away_while_the_data_folder_is_bound_to_another_folder() {
        use crate::host_fs::test_bridge::TempBridge;
        let pick = PhonePick::new();
        let mut list = pick.list();
        let mut open = || {
            let landing = land_row(&pick.address).unwrap();
            open_row(&mut list, this_device(), &pick.row(), landing).map(|_| ())
        };
        crate::host_fs::unmount();
        let nothing_bound = open();
        // Another data folder, which stays as it is.
        let other = TempBridge::at(pick.dir.path(), "other");
        std::fs::create_dir(pick.dir.path().join("other")).unwrap();
        crate::host_fs::mount_bridge(std::sync::Arc::new(other));
        for refused in [nothing_bound, open()] {
            assert!(
                matches!(
                    refused,
                    Err(UprivError::DataFolderUnavailable(FolderState::Missing))
                ),
                "{refused:?}"
            );
        }
        assert!(!pick.dir.path().join("Upriv").exists());
        assert_eq!(list.devices.rows_here(this_device())[0].path, pick.address);
    }

    #[test]
    fn a_stopped_search_ends_as_stopped() {
        let home = Home::new();
        save_list(
            home.path(),
            vec![row(1, &home.path().join("x"))],
            Choice::Row(1),
        );
        let job = crate::test_support::test_job_id();
        crate::session::stop_job(&job).unwrap();
        assert!(matches!(
            search_data_folder(&job),
            Err(UprivError::JobStopped)
        ));
    }

    /// Export data folder copies the choice it names. A row not in use goes
    /// while a vault of the data folder in use is open, and the one in use
    /// waits for it. Default goes once another choice is in use. A row that
    /// holds no data folder fails, and the environment's data folder refuses.
    #[test]
    fn export_copies_the_chosen_data_folder_and_holds_only_it() {
        use crate::test_support::{data_folder_job_lock, quiet_settings, test_job_id, FAST_KDF};
        use crate::vault::{
            close_vault, create_vault, export_data_folder, open_vault, DataFolderExportInclude,
        };
        const PASSWORD: &[u8] = b"pass-word-ok";

        let home = Home::new();
        let _job_slot = data_folder_job_lock();
        let in_use = initialize_data_folder(home.path().join("Upriv")).unwrap();
        create_vault(&in_use, quiet_settings("home", "Home"), PASSWORD, FAST_KDF).unwrap();
        let away = tempfile::tempdir().unwrap();
        let other = initialize_data_folder(away.path()).unwrap();
        create_vault(&other, quiet_settings("away", "Away"), PASSWORD, FAST_KDF).unwrap();
        let empty = tempfile::tempdir().unwrap();
        let rows = vec![row(1, away.path()), row(2, empty.path())];
        save_list(home.path(), rows.clone(), DEFAULT);
        super::super::lost_sessions::data_folder_entered(in_use.root());
        open_vault(&in_use, "home", PASSWORD).unwrap();
        let dest = tempfile::tempdir().unwrap();
        let include = DataFolderExportInclude::default();

        let copy = export_data_folder(Some(1), dest.path(), "away", include, &test_job_id());
        assert!(copy.unwrap().path.is_file());
        assert!(matches!(
            export_data_folder(None, dest.path(), "home", include, &test_job_id()),
            Err(UprivError::DataFolderExportBusy)
        ));
        close_vault(&in_use, "home").unwrap();

        // Default not in use: its copy holds only its own vaults.
        super::super::lost_sessions::forget_data_folder_in_use();
        save_list(home.path(), rows, Choice::Row(1));
        let copy = export_data_folder(None, dest.path(), "home", include, &test_job_id());
        assert!(copy.unwrap().path.is_file());
        assert!(matches!(
            export_data_folder(Some(2), dest.path(), "empty", include, &test_job_id()),
            Err(UprivError::DataFolderNotFound(_))
        ));
        std::env::set_var("UPRIV_DATA_FOLDER", in_use.root());
        assert!(matches!(
            export_data_folder(None, dest.path(), "explicit", include, &test_job_id()),
            Err(UprivError::DataFolderExplicit)
        ));
    }

    #[test]
    fn data_folder_status_flags_cloud_synced_directories() {
        let tmp = tempfile::tempdir().unwrap();
        let synced = tmp.path().join("Dropbox").join("UprivData");
        std::fs::create_dir_all(&synced).unwrap();
        let status = data_folder_status(Some(&synced.display().to_string())).unwrap();
        assert_eq!(status.state, FolderState::Ok);
        assert_eq!(
            status.class,
            Some(super::super::plain::PlainFolderClass::Cloud)
        );

        let marker_dir = tmp.path().join("SyncedLocal");
        std::fs::create_dir_all(marker_dir.join(".stfolder")).unwrap();
        let marked = data_folder_status(Some(&marker_dir.display().to_string())).unwrap();
        assert_eq!(marked.state, FolderState::Ok);
        assert_eq!(
            marked.class,
            Some(super::super::plain::PlainFolderClass::Cloud)
        );
    }
}
