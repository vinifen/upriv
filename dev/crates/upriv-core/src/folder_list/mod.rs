//! Saved lists of folders, kept per device: the unlocked folders, the backup
//! folders, and the data folder. Each list keeps one group per device under
//! its feature's table; on the current device Upriv uses the first choice of
//! the list that works.

pub mod backup;
pub(crate) mod backup_dirs;
pub mod chain;
pub mod data_folder;
pub mod folder_file;
pub mod model;
pub(crate) mod moved;
pub mod path_rules;
pub mod session;
pub mod unlocked;

use std::path::{Path, PathBuf};

pub use chain::{first_that_works, ChoiceName, Skipped, StandIn, Switch, Try, Walk};
pub use folder_file::FOLDER_FILE_NAME;
pub use model::{
    apply_changes, Choice, DeviceGroup, DeviceGroups, FixedChoice, GroupChange, ListChanges,
    ListedRow, PlacedRow, Row, ROW_NAME_MAX_CHARS,
};
pub use path_rules::{
    address_folder_name, is_within, path_issue, same_path, ListKind, PathIssue,
    BACKUPS_FOLDER_NAME, UNLOCKED_FOLDER_NAME,
};

/// The folder a row names on this device: its path, taken as it is
/// ([`crate::host_fs::exact_path`]), or on a phone the root of the
/// storage-access tree its path names, served while that tree is mounted.
pub fn row_folder(path: &str) -> PathBuf {
    let path = path.trim();
    if crate::paths::is_content_uri(path) {
        crate::host_fs::tree_root(path)
    } else {
        crate::host_fs::exact_path(Path::new(path))
    }
}

/// Why no path of a `kind` list goes where `folder` really is, once its links
/// are followed. This asks its drive, so within a limit.
pub(crate) fn real_path_issue(kind: ListKind, folder: &Path) -> Option<PathIssue> {
    let real = crate::host_fs::real_place(folder);
    if real == folder {
        return None;
    }
    let system = crate::device::DeviceSystem::current();
    path_issue(system, kind, &crate::host_fs::path_text(&real))
}

/// The folder `name` Upriv makes in the row at `path`, or the row itself when
/// it already is one. A phone's address tells the name of the folder picked,
/// which its root here does not.
fn upriv_folder_in(path: &str, name: &str) -> PathBuf {
    let base = row_folder(path);
    let is_one = match path_rules::address_folder_name(path) {
        Some(picked) => picked == name,
        None => names_folder(&base, name),
    };
    if is_one {
        base
    } else {
        base.join(name)
    }
}

/// Whether a folder's name is `name`, the way the current system compares
/// names: Windows and macOS ignore case.
pub(crate) fn names_folder(folder: &Path, name: &str) -> bool {
    let Some(last) = folder.file_name().and_then(|last| last.to_str()) else {
        return false;
    };
    if cfg!(any(windows, target_os = "macos", target_os = "ios")) {
        last.eq_ignore_ascii_case(name)
    } else {
        last == name
    }
}
