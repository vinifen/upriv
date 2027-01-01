//! Resolve the data folder on launch: an explicit path, then the first choice
//! of this device's data folder list.
//!
//! `UPRIV_DATA_FOLDER` (or a caller's explicit path) always wins, and nothing
//! is written for it. Otherwise the list in the app home
//! (`.upriv-data-folders.toml`, [`crate::folder_list::data_folder`]) says, in the
//! person's order, what this device uses. A launch opens the first choice;
//! once a choice was opened, this run stays on it ([`super::opened`]):
//! - Default (a device with no group too): where the rule
//!   ([`crate::paths::land`]) lands from the folder beside the app for a
//!   portable copy, or the per-user app folder for an installed one: its
//!   `.upriv` first, then its Upriv folder. No `.upriv` there is the first
//!   run, or, while this device has rows to try, `ChoiceFailed`, as one that
//!   does not read is. Default is worked out at each launch and never saved.
//! - A row: the folder it saved, as it is: the rule ran when it was saved.
//!   One that does not answer is `ChoiceFailed`.
//!
//! On `ChoiceFailed` the UI searches the list from the top
//! ([`crate::search_data_folder`]) while the person may pick. A data folder
//! lost while Upriv runs stays the one opened, so the next resolve lands here
//! too.
//!
//! The app home:
//! - **Portable / AppImage** (writable folder): directory of `$APPIMAGE` / exe
//! - **System install** (e.g. `/opt`, Program Files): user data dir
//!   (`$XDG_DATA_HOME/upriv`, `%LOCALAPPDATA%\Upriv`, …)
//! - **Electron `--dev`:** `UPRIV_DEFAULT_DATA_FOLDER_ANCHOR` (`upriv/dev/`)
//!
//! Electron sets `UPRIV_DEFAULT_DATA_FOLDER_ANCHOR` after a writability probe; when unset,
//! [`app_home_dir`] applies the same fallback.
//!
//! A data folder is a folder holding a `.upriv` folder. An entry named
//! `.upriv` that is not a folder is no data folder, and the resolve reads it
//! as none.

use crate::host_fs::HostFsQuery;
use std::path::{Path, PathBuf};

use crate::device::{this_device, DeviceSystem};
use crate::error::{Result, UprivError};
use crate::folder_list::data_folder::{data_folder_list_in_use, first_place, DataFolderPlace};
use crate::folder_list::{path_issue, ListKind, Row};
use crate::folder_probe::FolderState;
use crate::paths::fs_env::{
    cleanup_stale_write_probes, dir_is_writable, env_appimage_dir, env_default_data_folder_anchor,
    is_inside_macos_app_bundle, same_dir,
};
use crate::paths::opened::{is_given_up, opened_choice, set_found, set_trying};
use crate::paths::{
    content_of, inspect_data_folder_at, is_data_folder_marker, DataFolder, DataFolderContent,
    LandMode,
};

/// Max parent levels walked upward by [`discover_data_folder_upward`].
/// Caps the walk so a misplaced install under `$HOME` does not scan the whole tree
/// (PRD portable layout: root is at the app home, not arbitrarily deep).
const PARENT_WALK_MAX_DEPTH: usize = 8;

/// How the data folder was found this launch (wire: `"explicit"` |
/// `"default"` | `"row"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DataFolderSource {
    /// `UPRIV_DATA_FOLDER`, or an explicit path from the caller.
    Explicit,
    /// Default: beside the app, or the per-user app folder.
    Default,
    /// A row of this device's data folder list.
    Row,
}

impl DataFolderSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Explicit => "explicit",
            Self::Default => "default",
            Self::Row => "row",
        }
    }
}

/// Outcome of launch-time resolution.
#[derive(Debug, Clone)]
pub enum ResolveDataFolder {
    Found {
        root: DataFolder,
        source: DataFolderSource,
        /// The choice of the list. `None` for an explicit path.
        place: Option<DataFolderPlace>,
    },
    /// The first run: Default comes first, holds no `.upriv`, and this device
    /// has no row to try. Setup shows the list, and Continue makes one there.
    NeedsSetup {
        distribution: crate::paths::AppDistribution,
    },
    /// The choice to open, or the one in use, did not answer as a data
    /// folder. The UI shows the list while [`crate::search_data_folder`]
    /// looks for one that does.
    ChoiceFailed {
        place: DataFolderPlace,
        reason: FolderState,
    },
}

/// Inputs for [`resolve_data_folder`].
#[derive(Debug, Clone, Default)]
pub struct ResolveDataFolderOptions {
    /// Highest priority: CLI / env / caller override.
    pub explicit: Option<PathBuf>,
    /// Directory that contains the executable (tests inject a temp dir).
    /// When set, becomes the app home (list + Default) and env override is ignored.
    pub binary_dir: Option<PathBuf>,
    /// What the defaults of a data folder whose `app_settings.toml` is missing
    /// start with.
    pub initial_settings: Option<crate::paths::InitialAppSettings>,
}

/// Directory that owns the binary.
fn binary_dir() -> Result<PathBuf> {
    let exe = std::env::current_exe()?;
    exe.parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| UprivError::Io(std::io::Error::other("executable has no parent directory")))
}

/// App home: owns `.upriv-data-folders.toml` and is the `default_root` create target.
///
/// Order:
/// 1. `UPRIV_DEFAULT_DATA_FOLDER_ANCHOR` (Electron always sets this after a writability probe)
/// 2. Directory of `$APPIMAGE` if writable, else [`resolve_user_data_app_home`]
/// 3. Directory of the running binary if writable, else [`resolve_user_data_app_home`]
///
/// Paths under a macOS `.app/Contents/` bundle always use [`resolve_user_data_app_home`]
/// (never probe or store portable data inside the signed bundle).
///
/// Does not create directories; writers use [`crate::paths::write_bytes_atomic`] /
/// `initialize_data_folder` which create as needed.
pub fn app_home_dir() -> Result<PathBuf> {
    let path = if let Some(path) = env_default_data_folder_anchor() {
        path
    } else if let Some(path) = env_appimage_dir() {
        prefer_writable_app_home(path)?
    } else {
        prefer_writable_app_home(binary_dir()?)?
    };
    if path.host_is_dir() {
        cleanup_stale_write_probes(&path);
    }
    Ok(path)
}

/// Prefer `candidate` when writable; otherwise the per-user data directory.
fn prefer_writable_app_home(candidate: PathBuf) -> Result<PathBuf> {
    if is_inside_macos_app_bundle(&candidate) {
        return resolve_user_data_app_home();
    }
    if dir_is_writable(&candidate) {
        Ok(candidate)
    } else {
        resolve_user_data_app_home()
    }
}

/// User-owned app home for system installs (`/opt`, Program Files, …).
///
/// Pure path resolution — does **not** create the directory: the first
/// write under it does.
pub(crate) fn resolve_user_data_app_home() -> Result<PathBuf> {
    let path = if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA")
            .map(|v| PathBuf::from(v).join("Upriv"))
            .or_else(|| {
                std::env::var_os("USERPROFILE")
                    .map(|v| PathBuf::from(v).join("AppData").join("Local").join("Upriv"))
            })
    } else if cfg!(target_os = "macos") {
        std::env::var_os("HOME").map(|v| {
            PathBuf::from(v)
                .join("Library")
                .join("Application Support")
                .join("Upriv")
        })
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .map(|p| p.join("upriv"))
            .or_else(|| {
                std::env::var_os("HOME")
                    .map(|v| PathBuf::from(v).join(".local").join("share").join("upriv"))
            })
    };
    path.ok_or_else(|| {
        UprivError::Io(std::io::Error::other(
            "cannot resolve user data app home (HOME / XDG_DATA_HOME / LOCALAPPDATA unset)",
        ))
    })
}

pub fn discover_data_folder_upward(start: impl AsRef<Path>) -> Option<PathBuf> {
    let start = start.as_ref().canonicalize().ok()?;
    let mut current = start.clone();
    for depth in 0..PARENT_WALK_MAX_DEPTH {
        if is_data_folder_marker(&current) {
            return current.canonicalize().ok();
        }
        if depth == 0 {
            if let Ok(entries) = crate::host_fs::read_dir(&current) {
                // Deterministic pick when multiple sibling roots exist.
                let mut siblings: Vec<PathBuf> = entries
                    .flatten()
                    .map(|e| e.path())
                    .filter(|path| path.host_is_dir() && is_data_folder_marker(path))
                    .collect();
                siblings.sort();
                if let Some(path) = siblings.into_iter().next() {
                    return path.canonicalize().ok();
                }
            }
        }
        current = current.parent()?.to_path_buf();
    }
    None
}

/// Open a `default_root` candidate: absence → `Ok(None)`; a marked folder is
/// [`UprivError::DataFolderDeleting`]; an I/O error that is not absence (a
/// permission, a drive that does not answer) stays one.
fn open_default_root_candidate(path: &Path) -> Result<Option<DataFolder>> {
    match content_of(path) {
        Ok(DataFolderContent::Deleting) => {
            return Err(UprivError::DataFolderDeleting(path.join(".upriv")));
        }
        Ok(DataFolderContent::Valid) => {}
        Ok(_) => return Ok(None),
        Err(UprivError::Io(ref error)) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(None);
        }
        Err(error) => return Err(error),
    }
    match DataFolder::discover(path) {
        Ok(root) => Ok(Some(root)),
        Err(UprivError::Io(ref error)) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(UprivError::DataFolderNotFound(_)) => Ok(None),
        Err(other) => Err(other),
    }
}

/// Open `path` as a data folder: marked → `DataFolderDeleting`; absence →
/// `DataFolderNotFound`; an I/O error that is not absence stays one.
fn open_or_classify(path: &Path) -> Result<DataFolder> {
    match content_of(path) {
        Ok(DataFolderContent::Deleting) => {
            return Err(UprivError::DataFolderDeleting(path.join(".upriv")));
        }
        Err(UprivError::Io(ref error)) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(UprivError::DataFolderNotFound(
                path.join(crate::paths::APP_SETTINGS_REL),
            ));
        }
        Err(error) => return Err(error),
        Ok(_) => {}
    }
    match DataFolder::discover(path) {
        Err(UprivError::Io(ref error)) if error.kind() == std::io::ErrorKind::NotFound => Err(
            UprivError::DataFolderNotFound(path.join(crate::paths::APP_SETTINGS_REL)),
        ),
        other => other,
    }
}

fn resolve_app_home(options: &ResolveDataFolderOptions) -> Result<PathBuf> {
    if let Some(dir) = &options.binary_dir {
        return Ok(dir.clone());
    }
    app_home_dir()
}

/// The explicit path that wins over the list: the caller's, or `UPRIV_DATA_FOLDER`.
pub fn explicit_data_folder() -> Option<PathBuf> {
    env_data_folder_explicit()
}

/// Resolve the data folder: explicit, then the choice this run opened, or the
/// first of this device's list. One whose vaults or settings cannot be read
/// does not open: its choice failed, and an explicit path is an error. A data
/// folder found whose `app_settings.toml` is missing, or does not parse, gets
/// its defaults written, seeded from `options.initial_settings`; nothing else
/// is written.
pub fn resolve_data_folder(options: ResolveDataFolderOptions) -> Result<ResolveDataFolder> {
    let resolved = resolve_place(&options)?;
    let ResolveDataFolder::Found { root, place, .. } = &resolved else {
        return Ok(resolved);
    };
    if inspect_data_folder_at(root.root()) == DataFolderContent::Unreadable {
        let reason = FolderState::Unreadable;
        return match place {
            Some(place) => Ok(ResolveDataFolder::ChoiceFailed {
                place: place.clone(),
                reason,
            }),
            None => Err(UprivError::DataFolderUnavailable(reason)),
        };
    }
    crate::settings::write_missing_app_settings(root.root(), options.initial_settings.as_ref())?;
    set_found();
    Ok(resolved)
}

fn resolve_place(options: &ResolveDataFolderOptions) -> Result<ResolveDataFolder> {
    let app_home = resolve_app_home(options)?;

    if let Some(explicit) = options.explicit.clone().or_else(env_data_folder_explicit) {
        let root = open_or_classify(&explicit)?;
        return Ok(ResolveDataFolder::Found {
            root,
            source: DataFolderSource::Explicit,
            place: None,
        });
    }

    let list = data_folder_list_in_use(&app_home)?;
    let device = this_device();
    let opened = opened_choice(&app_home);
    let found_at = opened.as_ref().and_then(|opened| opened.found_at.clone());
    let place = opened.map_or_else(
        || first_place(&list, device),
        |opened| opened.place.in_list(&list, device),
    );
    set_trying(&place);
    match place {
        DataFolderPlace::Default => {
            let (anchor, landed) = match options.binary_dir.as_deref() {
                Some(dir) => {
                    let anchor = crate::paths::default_data_folder_anchor_for(Some(dir))?;
                    (anchor.clone(), landed_default(anchor))
                }
                None if DeviceSystem::current() == DeviceSystem::Android => {
                    let root = PathBuf::from(crate::host_fs::SAF_DATA_FOLDER);
                    (root.clone(), root)
                }
                None => {
                    let anchor = setup_default_data_folder_anchor()?;
                    (anchor.clone(), landed_default(anchor))
                }
            };
            match find_default_root(options, &landed, &anchor) {
                Ok(Some(root)) => Ok(ResolveDataFolder::Found {
                    root,
                    source: DataFolderSource::Default,
                    place: Some(DataFolderPlace::Default),
                }),
                Err(UprivError::DataFolderDeleting(_)) => Ok(ResolveDataFolder::ChoiceFailed {
                    place: DataFolderPlace::Default,
                    reason: FolderState::Deleting,
                }),
                Err(UprivError::Io(error)) => Ok(ResolveDataFolder::ChoiceFailed {
                    place: DataFolderPlace::Default,
                    reason: FolderState::of_read(&error),
                }),
                Err(error) => Err(error),
                // A row may hold the data folder Default lost: search before Setup.
                Ok(None) if !list.devices.rows_here(device).is_empty() => {
                    Ok(ResolveDataFolder::ChoiceFailed {
                        place: DataFolderPlace::Default,
                        reason: FolderState::Missing,
                    })
                }
                Ok(None) => Ok(ResolveDataFolder::NeedsSetup {
                    distribution: crate::paths::detect_app_distribution(),
                }),
            }
        }
        DataFolderPlace::Row(placed) => {
            let row = &placed.row;
            let system = list
                .devices
                .here(device)
                .map_or(DeviceSystem::current(), |group| group.system);
            if path_issue(system, ListKind::DataFolder, &row.path).is_some()
                || crate::paths::stored::marker(system, &row.path).is_some()
            {
                return Ok(ResolveDataFolder::ChoiceFailed {
                    place: DataFolderPlace::Row(placed),
                    reason: FolderState::Refused,
                });
            }
            let folder = found_at.unwrap_or_else(|| data_folder_of_row(row));
            if crate::host_fs::is_unmounted_saf_root(&folder) {
                // The platform serves no tree for the row.
                return Ok(ResolveDataFolder::ChoiceFailed {
                    place: DataFolderPlace::Row(placed),
                    reason: FolderState::Missing,
                });
            }
            match open_default_root_candidate(&folder) {
                Ok(Some(root)) => Ok(ResolveDataFolder::Found {
                    root,
                    source: DataFolderSource::Row,
                    place: Some(DataFolderPlace::Row(placed)),
                }),
                Ok(None) => Ok(ResolveDataFolder::ChoiceFailed {
                    place: DataFolderPlace::Row(placed),
                    reason: FolderState::Missing,
                }),
                Err(UprivError::DataFolderDeleting(_)) => Ok(ResolveDataFolder::ChoiceFailed {
                    place: DataFolderPlace::Row(placed),
                    reason: FolderState::Deleting,
                }),
                Err(UprivError::Io(error)) => Ok(ResolveDataFolder::ChoiceFailed {
                    place: DataFolderPlace::Row(placed),
                    reason: FolderState::of_read(&error),
                }),
                Err(error) => Err(error),
            }
        }
    }
}

/// Where the data folder of the row to open is used: its folder on a
/// computer; on a phone the tree the platform mounted for it as the data
/// folder.
pub(crate) fn data_folder_of_row(row: &Row) -> PathBuf {
    if crate::paths::is_content_uri(row.path.trim()) {
        PathBuf::from(crate::host_fs::SAF_DATA_FOLDER)
    } else {
        crate::folder_list::row_folder(&row.path)
    }
}

/// The data folder this device uses now: `None` when its choice holds no
/// data folder yet, and, with no look at any disk, once the person gave its
/// opening up. It writes nothing: every request and every log line looks
/// the data folder up this way, and a log line may come from a read made
/// under the settings lock, so only the Gate's resolve and an apply write a
/// missing `app_settings.toml`.
pub fn chosen_data_folder() -> Result<Option<DataFolder>> {
    if is_given_up() {
        return Ok(None);
    }
    if let Some(explicit) = env_data_folder_explicit() {
        return open_or_classify(&explicit).map(Some);
    }
    match resolve_place(&ResolveDataFolderOptions::default())? {
        ResolveDataFolder::Found { root, .. } => Ok(Some(root)),
        ResolveDataFolder::NeedsSetup { .. } | ResolveDataFolder::ChoiceFailed { .. } => Ok(None),
    }
}

/// Default's folder on this device: where the rule lands from the folder
/// beside the app for a portable copy, or from the per-user app folder for an
/// installed one ([`landed_default`]). On a phone it is Documents/Upriv,
/// which the platform mounts as the data folder.
pub(crate) fn default_data_folder() -> Result<PathBuf> {
    if DeviceSystem::current() == DeviceSystem::Android {
        Ok(PathBuf::from(crate::host_fs::SAF_DATA_FOLDER))
    } else {
        Ok(landed_default(setup_default_data_folder_anchor()?))
    }
}

/// Where the rule lands from Default's anchor, with the fewest reads
/// ([`LandMode::Quick`]): one look when `.upriv` is beside the app, two when
/// it is in its Upriv folder. A rule that finds no folder answers the anchor,
/// which then holds no data folder; the status check says why.
fn landed_default(anchor: PathBuf) -> PathBuf {
    match crate::paths::land(&anchor, crate::paths::folder_name(&anchor), LandMode::Quick) {
        Ok(landing) => landing.folder,
        Err(_) => anchor,
    }
}

/// The folder of the choice this run opened, or of the first one, as the list
/// saves it: for a message, or for a phone's grant.
pub(crate) fn choice_folder() -> Result<PathBuf> {
    let home = app_home_dir()?;
    let place = match opened_choice(&home) {
        Some(opened) => opened.place,
        None => first_place(&data_folder_list_in_use(&home)?, this_device()),
    };
    match place {
        DataFolderPlace::Row(placed) => Ok(PathBuf::from(placed.row.path)),
        DataFolderPlace::Default => default_data_folder(),
    }
}

/// The error of a data folder lost while Upriv ran (case B). It stays the
/// choice this run opened: the UI resolves again, as at launch, and the
/// search finds another data folder or the person picks one.
pub fn data_folder_lost() -> UprivError {
    let path = choice_folder().unwrap_or_default();
    UprivError::DataFolderNotFound(path.join(crate::paths::APP_SETTINGS_REL))
}

/// Default: the folder the rule landed on (`landed`). For a portable copy
/// without Electron's anchor (the CLI and tests), then the walk up from the
/// anchor and from the working directory. On a phone, the Documents/Upriv
/// tree once the platform mounted it.
fn find_default_root(
    options: &ResolveDataFolderOptions,
    landed: &Path,
    anchor: &Path,
) -> Result<Option<DataFolder>> {
    use crate::paths::AppDistribution;

    if options.binary_dir.is_none() && DeviceSystem::current() == DeviceSystem::Android {
        if crate::host_fs::is_unmounted_saf_root(landed) {
            return Ok(None);
        }
        return open_default_root_candidate(landed);
    }

    // Installed packages never walk; Electron always sets `UPRIV_DEFAULT_DATA_FOLDER_ANCHOR`, so
    // portable/dev are also exact-anchor only when that env is present.
    let distribution = crate::paths::detect_app_distribution();
    let only_anchor = options.binary_dir.is_none()
        && (distribution == AppDistribution::Installed
            || env_default_data_folder_anchor().is_some());
    if only_anchor {
        return open_default_root_candidate(landed);
    }
    if let Some(root) = open_default_root_candidate(landed)? {
        return Ok(Some(root));
    }

    let mut starts = vec![anchor.to_path_buf()];
    if options.binary_dir.is_none() {
        if let Ok(cwd) = std::env::current_dir() {
            if !same_dir(&cwd, anchor) {
                starts.push(cwd);
            }
        }
    }

    for start in starts {
        if let Some(root) = open_default_root_candidate(&start)? {
            return Ok(Some(root));
        }
        if let Some(found) = discover_data_folder_upward(&start) {
            if !same_dir(&found, &start) {
                if let Some(root) = open_default_root_candidate(&found)? {
                    return Ok(Some(root));
                }
            }
        }
    }
    Ok(None)
}

fn env_data_folder_explicit() -> Option<PathBuf> {
    std::env::var_os("UPRIV_DATA_FOLDER").and_then(|value| {
        let path = PathBuf::from(value);
        if path.as_os_str().is_empty() || !path.is_absolute() {
            None
        } else {
            Some(path)
        }
    })
}

/// Default's folder on a computer: beside the app, or the per-user app folder.
pub fn setup_default_data_folder_anchor() -> Result<PathBuf> {
    crate::paths::default_data_folder_anchor()
}

#[cfg(test)]
mod starts_order_tests {
    use super::*;
    use crate::paths::{initialize_data_folder, ENV_LOCK};

    /// Regression: `starts` tries default_data_folder_anchor before cwd (do not invert the vec).
    #[test]
    fn default_data_folder_anchor_preferred_over_cwd_root() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env =
            crate::paths::EnvGuard::capture(&["UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", "APPIMAGE"]);
        std::env::remove_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR");

        let appimage_dir = tempfile::tempdir().unwrap();
        let appimage = appimage_dir.path().join("Upriv.AppImage");
        crate::host_fs::write(&appimage, b"fake").unwrap();
        initialize_data_folder(appimage_dir.path()).unwrap();

        let cwd_root = tempfile::tempdir().unwrap();
        initialize_data_folder(cwd_root.path()).unwrap();

        std::env::set_var("APPIMAGE", &appimage);
        let prev_cwd = std::env::current_dir().unwrap();
        std::env::set_current_dir(cwd_root.path()).unwrap();
        let resolved = resolve_data_folder(ResolveDataFolderOptions::default());
        let _ = std::env::set_current_dir(prev_cwd);
        std::env::remove_var("APPIMAGE");

        match resolved.unwrap() {
            ResolveDataFolder::Found { root, source, .. } => {
                assert_eq!(source, DataFolderSource::Default);
                assert_eq!(
                    root.root(),
                    appimage_dir.path().canonicalize().unwrap(),
                    "anchor must win over cwd when both have a valid root"
                );
            }
            other => panic!("expected anchor root, got {other:?}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::folder_list::data_folder::{
        save_data_folder_list, DataFolderChoice, DataFolderList,
    };
    use crate::folder_list::{Choice, DeviceGroup};
    use crate::host_fs::HostFsQuery;
    use crate::paths::initialize_data_folder;
    use crate::paths::ENV_LOCK;

    fn bin_options(bin: &Path) -> ResolveDataFolderOptions {
        ResolveDataFolderOptions {
            binary_dir: Some(bin.to_path_buf()),
            ..ResolveDataFolderOptions::default()
        }
    }

    /// The list in `home` with this device's `rows`, first to last.
    fn list_with(home: &Path, rows: &[&Path]) {
        save_group(home, DeviceGroup::with_rows(rows));
    }

    fn save_group(home: &Path, group: DeviceGroup<DataFolderChoice>) {
        let mut list = DataFolderList::default();
        list.devices.set_here(group);
        save_data_folder_list(home, &list).unwrap();
    }

    #[test]
    fn default_finds_the_data_folder_at_the_anchor() {
        let dir = tempfile::tempdir().unwrap();
        let root = initialize_data_folder(dir.path()).unwrap();
        let nested = dir.path().join("bin");
        crate::host_fs::create_dir_all(&nested).unwrap();

        match resolve_data_folder(bin_options(&nested)).unwrap() {
            ResolveDataFolder::Found {
                root: found,
                source,
                ..
            } => {
                assert_eq!(source, DataFolderSource::Default);
                assert_eq!(found.root(), root.root());
            }
            other => panic!("expected the anchor's data folder, got {other:?}"),
        }
    }

    #[test]
    fn default_with_no_data_folder_is_the_first_run() {
        let bin = tempfile::tempdir().unwrap();
        match resolve_data_folder(bin_options(bin.path())).unwrap() {
            ResolveDataFolder::NeedsSetup { .. } => {}
            other => panic!("expected the first run, got {other:?}"),
        }
    }

    #[test]
    fn default_with_no_data_folder_and_rows_to_try_failed() {
        let bin = tempfile::tempdir().unwrap();
        let usb = tempfile::tempdir().unwrap();
        initialize_data_folder(usb.path()).unwrap();
        let default = Choice::Fixed(DataFolderChoice::Default);
        let group = DeviceGroup::with_rows(&[usb.path()]).with_first(default);
        save_group(bin.path(), group);
        match resolve_data_folder(bin_options(bin.path())).unwrap() {
            ResolveDataFolder::ChoiceFailed { place, reason } => {
                assert_eq!(place, DataFolderPlace::Default);
                assert_eq!(reason, FolderState::Missing);
            }
            other => panic!("expected Default to fail, got {other:?}"),
        }
        assert!(!bin.path().join(".upriv").exists());
    }

    #[test]
    fn a_row_at_the_top_opens_its_data_folder() {
        let bin = tempfile::tempdir().unwrap();
        let usb = tempfile::tempdir().unwrap();
        initialize_data_folder(usb.path()).unwrap();
        initialize_data_folder(bin.path()).unwrap();
        list_with(bin.path(), &[usb.path()]);
        match resolve_data_folder(bin_options(bin.path())).unwrap() {
            ResolveDataFolder::Found { root, source, .. } => {
                assert_eq!(source, DataFolderSource::Row);
                assert_eq!(root.root(), usb.path().canonicalize().unwrap());
            }
            other => panic!("expected the row's data folder, got {other:?}"),
        }
    }

    #[test]
    fn a_row_at_the_top_that_is_gone_failed_and_nothing_is_made() {
        let bin = tempfile::tempdir().unwrap();
        let gone = bin.path().join("unplugged");
        list_with(bin.path(), &[&gone]);
        match resolve_data_folder(bin_options(bin.path())).unwrap() {
            ResolveDataFolder::ChoiceFailed { place, reason } => {
                assert!(matches!(place, DataFolderPlace::Row(placed) if placed.row.number == 1));
                assert_eq!(reason, FolderState::Missing);
            }
            other => panic!("expected the row to fail, got {other:?}"),
        }
        assert!(!gone.exists());
    }

    /// A phone binds the tree at a launch without asking its drive, so what
    /// does not answer there is a folder that is away, never the first run.
    #[test]
    fn a_phone_tree_that_does_not_answer_is_away() {
        use crate::host_fs::test_bridge::{TempBridge, MOUNT_LOCK};

        let _mount = crate::session::lock_table(&MOUNT_LOCK);
        let dir = tempfile::tempdir().unwrap();
        initialize_data_folder(dir.path()).unwrap();
        let bridge = std::sync::Arc::new(TempBridge::new(dir.path()));
        crate::host_fs::mount_bridge(bridge.clone());
        let root = Path::new(crate::host_fs::SAF_DATA_FOLDER);
        let answers = open_default_root_candidate(root);
        bridge
            .unreachable
            .store(true, std::sync::atomic::Ordering::Relaxed);
        let away = open_default_root_candidate(root);
        crate::host_fs::unmount();
        assert!(matches!(answers, Ok(Some(_))), "{answers:?}");
        match away {
            Err(UprivError::Io(error)) => {
                assert_eq!(FolderState::of_read(&error), FolderState::Missing);
            }
            other => panic!("expected a folder that is away, got {other:?}"),
        }
    }

    #[test]
    fn a_row_holding_an_upriv_folder_opens_whatever_it_holds() {
        let bin = tempfile::tempdir().unwrap();
        let bare = tempfile::tempdir().unwrap();
        crate::host_fs::create_dir_all(bare.path().join(".upriv")).unwrap();
        list_with(bin.path(), &[bare.path()]);
        assert!(matches!(
            resolve_data_folder(bin_options(bin.path())).unwrap(),
            ResolveDataFolder::Found {
                source: DataFolderSource::Row,
                ..
            }
        ));
    }

    #[test]
    fn a_row_holding_an_upriv_file_failed_and_the_file_stays() {
        let bin = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let entry = other.path().join(".upriv");
        crate::host_fs::write(&entry, b"not ours").unwrap();
        list_with(bin.path(), &[other.path()]);
        assert!(matches!(
            resolve_data_folder(bin_options(bin.path())).unwrap(),
            ResolveDataFolder::ChoiceFailed {
                reason: FolderState::Missing,
                ..
            }
        ));
        assert_eq!(crate::host_fs::read(&entry).unwrap(), b"not ours");
    }

    #[test]
    fn a_list_that_does_not_parse_is_quarantined_and_default_resolves() {
        let bin = tempfile::tempdir().unwrap();
        let list = bin.path().join(".upriv-data-folders.toml");
        std::fs::write(&list, "not = [a list").unwrap();
        assert!(matches!(
            resolve_data_folder(bin_options(bin.path())).unwrap(),
            ResolveDataFolder::NeedsSetup { .. }
        ));
        assert!(!list.exists());
    }

    #[test]
    fn explicit_invalid_errors() {
        let bin = tempfile::tempdir().unwrap();
        let missing = bin.path().join("no-root-here");
        let err = resolve_data_folder(ResolveDataFolderOptions {
            explicit: Some(missing.clone()),
            ..bin_options(bin.path())
        })
        .unwrap_err();
        assert!(matches!(err, UprivError::DataFolderNotFound(_)));
    }

    #[test]
    fn a_found_folder_whose_settings_do_not_parse_gets_them_again_with_the_initial_ones() {
        let bin = tempfile::tempdir().unwrap();
        let broken = tempfile::tempdir().unwrap();
        crate::host_fs::create_dir_all(broken.path().join(".upriv")).unwrap();
        let settings = broken.path().join(".upriv/app_settings.toml");
        crate::host_fs::write(&settings, "broken").unwrap();

        let resolved = resolve_data_folder(ResolveDataFolderOptions {
            explicit: Some(broken.path().to_path_buf()),
            initial_settings: Some(crate::paths::InitialAppSettings {
                locale: Some("es".into()),
            }),
            ..bin_options(bin.path())
        })
        .unwrap();
        assert!(matches!(
            resolved,
            ResolveDataFolder::Found {
                source: DataFolderSource::Explicit,
                ..
            }
        ));
        let loaded = crate::settings::load_app_settings_at(broken.path()).unwrap();
        assert_eq!(loaded.settings.ui.locale, "es");
        let set_aside = std::fs::read_dir(broken.path().join(".upriv"))
            .unwrap()
            .filter_map(|entry| entry.unwrap().file_name().into_string().ok())
            .filter(|name| name.starts_with("app_settings.toml.corrupt."))
            .count();
        assert_eq!(set_aside, 1);
    }

    #[test]
    fn explicit_wins_over_the_list() {
        let bin = tempfile::tempdir().unwrap();
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        initialize_data_folder(a.path()).unwrap();
        initialize_data_folder(b.path()).unwrap();
        list_with(bin.path(), &[a.path()]);

        let resolved = resolve_data_folder(ResolveDataFolderOptions {
            explicit: Some(b.path().to_path_buf()),
            ..bin_options(bin.path())
        })
        .unwrap();
        match resolved {
            ResolveDataFolder::Found { root, source, .. } => {
                assert_eq!(source, DataFolderSource::Explicit);
                assert_eq!(root.root(), b.path().canonicalize().unwrap());
            }
            _ => panic!("expected explicit"),
        }
    }

    #[test]
    fn app_home_prefers_env_for_the_list_and_default() {
        let _lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env =
            crate::paths::EnvGuard::capture(&["UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", "APPIMAGE"]);
        let anchor = tempfile::tempdir().unwrap();
        std::env::set_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", anchor.path());
        std::env::remove_var("APPIMAGE");
        assert_eq!(app_home_dir().unwrap(), anchor.path());
        assert_eq!(setup_default_data_folder_anchor().unwrap(), anchor.path());
        assert_eq!(
            crate::folder_list::data_folder::list_path(&app_home_dir().unwrap()),
            anchor.path().join(".upriv-data-folders.toml")
        );
    }

    #[test]
    fn app_home_prefers_appimage_dir_over_binary() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env =
            crate::paths::EnvGuard::capture(&["UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", "APPIMAGE"]);
        let appimage_dir = tempfile::tempdir().unwrap();
        let appimage = appimage_dir.path().join("Upriv.AppImage");
        crate::host_fs::write(&appimage, b"fake").unwrap();
        std::env::remove_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR");
        std::env::set_var("APPIMAGE", &appimage);
        assert_eq!(app_home_dir().unwrap(), appimage_dir.path());
        std::env::remove_var("APPIMAGE");
    }

    #[test]
    #[cfg(unix)]
    fn app_home_falls_back_when_appimage_dir_not_writable() {
        use std::os::unix::fs::PermissionsExt;

        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = crate::paths::EnvGuard::capture(&[
            "UPRIV_DEFAULT_DATA_FOLDER_ANCHOR",
            "APPIMAGE",
            "XDG_DATA_HOME",
        ]);
        let install = tempfile::tempdir().unwrap();
        let appimage = install.path().join("Upriv.AppImage");
        crate::host_fs::write(&appimage, b"fake").unwrap();

        let data = tempfile::tempdir().unwrap();
        std::env::remove_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR");
        std::env::set_var("APPIMAGE", &appimage);
        std::env::set_var("XDG_DATA_HOME", data.path());

        crate::host_fs::set_permissions(
            install.path(),
            crate::host_fs::Permissions::from_mode(0o555),
        )
        .unwrap();
        let home = app_home_dir().unwrap();
        assert_eq!(home, data.path().join("upriv"));
        // Resolve is pure: the first write under the home makes it.
        assert!(!home.host_exists());

        crate::host_fs::set_permissions(
            install.path(),
            crate::host_fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        std::env::remove_var("APPIMAGE");
        std::env::remove_var("XDG_DATA_HOME");
    }

    #[test]
    #[cfg(unix)]
    fn app_home_env_wins_even_when_not_writable() {
        use std::os::unix::fs::PermissionsExt;

        // Electron may set UPRIV_DEFAULT_DATA_FOLDER_ANCHOR to an already-resolved home; trust it
        // even if a later probe would fail (no double fallback fight).
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env =
            crate::paths::EnvGuard::capture(&["UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", "APPIMAGE"]);
        let anchor = tempfile::tempdir().unwrap();
        std::env::set_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", anchor.path());
        std::env::remove_var("APPIMAGE");
        crate::host_fs::set_permissions(
            anchor.path(),
            crate::host_fs::Permissions::from_mode(0o555),
        )
        .unwrap();
        assert_eq!(app_home_dir().unwrap(), anchor.path());
        crate::host_fs::set_permissions(
            anchor.path(),
            crate::host_fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        std::env::remove_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR");
    }

    #[test]
    fn an_installed_first_run_needs_setup_and_default_is_the_app_home_named_upriv() {
        use crate::paths::{AppDistribution, ENV_DISTRIBUTION};

        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = crate::paths::EnvGuard::capture(&[
            "HOME",
            "APPIMAGE",
            "UPRIV_DEFAULT_DATA_FOLDER_ANCHOR",
            ENV_DISTRIBUTION,
        ]);
        let home = tempfile::tempdir().unwrap();
        let appdata = home.path().join("upriv");
        crate::host_fs::create_dir_all(&appdata).unwrap();
        std::env::set_var("HOME", home.path());
        std::env::set_var(ENV_DISTRIBUTION, "installed");
        std::env::set_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", &appdata);
        std::env::remove_var("APPIMAGE");

        let resolved = resolve_data_folder(ResolveDataFolderOptions::default()).unwrap();
        match resolved {
            ResolveDataFolder::NeedsSetup { distribution } => {
                assert_eq!(distribution, AppDistribution::Installed);
            }
            other => panic!("expected needs_setup, got {other:?}"),
        }
        assert_eq!(default_data_folder().unwrap(), appdata);
    }

    #[test]
    fn a_portable_default_is_the_upriv_beside_the_app_then_its_upriv_folder() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env =
            crate::paths::EnvGuard::capture(&["UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", "APPIMAGE"]);
        let app = tempfile::tempdir().unwrap();
        std::env::set_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", app.path());
        std::env::remove_var("APPIMAGE");

        // Neither: Default is the Upriv folder to make.
        assert_eq!(default_data_folder().unwrap(), app.path().join("Upriv"));
        assert!(matches!(
            resolve_data_folder(ResolveDataFolderOptions::default()).unwrap(),
            ResolveDataFolder::NeedsSetup { .. }
        ));
        assert!(!app.path().join("Upriv").exists());

        // Its Upriv folder.
        let inner = initialize_data_folder(app.path().join("Upriv")).unwrap();
        match resolve_data_folder(ResolveDataFolderOptions::default()).unwrap() {
            ResolveDataFolder::Found { root, source, .. } => {
                assert_eq!(source, DataFolderSource::Default);
                assert_eq!(root.root(), inner.root());
            }
            other => panic!("expected the Upriv folder's data folder, got {other:?}"),
        }

        // A `.upriv` beside the app comes first.
        let beside = initialize_data_folder(app.path()).unwrap();
        match resolve_data_folder(ResolveDataFolderOptions::default()).unwrap() {
            ResolveDataFolder::Found { root, .. } => assert_eq!(root.root(), beside.root()),
            other => panic!("expected the data folder beside the app, got {other:?}"),
        }
    }

    #[test]
    fn installed_first_run_creates_absent_app_home_on_setup() {
        use crate::paths::{initialize_data_folder, ENV_DISTRIBUTION};

        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _env = crate::paths::EnvGuard::capture(&[
            "APPIMAGE",
            "UPRIV_DEFAULT_DATA_FOLDER_ANCHOR",
            ENV_DISTRIBUTION,
        ]);
        let base = tempfile::tempdir().unwrap();
        let app_home = base.path().join("missing-app-home");
        assert!(!app_home.host_exists());

        std::env::set_var(ENV_DISTRIBUTION, "installed");
        std::env::set_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", &app_home);
        std::env::remove_var("APPIMAGE");

        // Resolve is path-only — Electron does not mkdir; first write creates.
        assert_eq!(app_home_dir().unwrap(), app_home);
        assert_eq!(setup_default_data_folder_anchor().unwrap(), app_home);
        assert!(!app_home.host_exists());

        let root = initialize_data_folder(&app_home).unwrap();
        assert!(app_home.host_is_dir());
        assert!(root
            .root()
            .join(".upriv")
            .join("app_settings.toml")
            .host_is_file());

        std::env::remove_var(ENV_DISTRIBUTION);
        std::env::remove_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR");
    }
}
