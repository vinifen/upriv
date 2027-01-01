//! Where an open plaintext vault writes its files, and whether that place may
//! hold them.
//!
//! The folder is the vault's unlocked folder on this device:
//! `{row}/upriv-unlocked/{vault id}` for a row of its chain, or
//! `{data folder}/upriv-unlocked/{vault id}` beside the data folder. The
//! settings name it; nothing sealed in the vault confirms it, so the unlock
//! window shows it before the password ([`plain_destination`]).

use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};

use super::marker;
use super::volume;
use crate::device::this_device;
use crate::error::{PlainDestinationReason, Result, UprivError};
use crate::folder_list::unlocked::{self, UnlockedPlace};
use crate::folder_list::{first_that_works, Try, Walk};
use crate::folder_probe::{FolderState, FOLDER_SWITCH_CHECK_LIMIT};
use crate::paths::{
    is_inside_upriv_of, path_is_under_reserved_upriv_tree, DataFolder, STORE_DIR_NAME,
};
use crate::settings::VaultSettings;
use crate::store::vault_identity;
use crate::vault::unlocked_destination::UnlockedDestination;
use crate::vault::unlocked_folder::reach_place;

/// A vault's folder in one place of its chain.
#[derive(Debug, Clone)]
pub(super) struct Destination {
    pub place: UnlockedPlace,
    pub folder: PathBuf,
}

impl Destination {
    pub(super) fn new(root: &DataFolder, place: UnlockedPlace, vault_id: &str) -> Self {
        let folder = place.vault_folder(root.root(), vault_id);
        Self { place, folder }
    }

    pub(super) fn in_data_folder(&self) -> bool {
        self.place.in_data_folder()
    }

    /// The `upriv-unlocked` folder that holds this vault's folder.
    pub(super) fn upriv_folder(&self, root: &DataFolder) -> PathBuf {
        self.place.upriv_folder(root.root())
    }
}

/// The places of a vault's folder on this device, first to last.
/// [`UprivError::UnlockedFolderUnset`] when its lists name none.
pub(super) fn places(root: &DataFolder, settings: &VaultSettings) -> Result<Vec<UnlockedPlace>> {
    let (app, selected) = crate::vault::unlocked_folder::session_lists(root, settings)?;
    let chain = unlocked::chain(&app, &selected, this_device());
    if chain.is_empty() {
        return Err(UprivError::UnlockedFolderUnset);
    }
    Ok(chain)
}

/// No place of `chain` can take the folder: its first one is named.
pub(super) fn unavailable(root: &DataFolder, chain: &[UnlockedPlace]) -> UprivError {
    UprivError::UnlockedFolderUnavailable(chain[0].upriv_folder(root.root()))
}

/// The plain-text half of [`crate::vault::unlocked_destination`]: the
/// folder the open would fill, checked the way the open checks it before
/// the password, with nothing made. The walk down the list stops at the
/// first place that answers and whose vault folder is free; a leftover or an
/// occupied folder is the open's error.
pub(crate) fn plain_destination(
    root: &DataFolder,
    vault_id: &str,
    settings: &VaultSettings,
) -> Result<UnlockedDestination> {
    super::require_known_device()?;
    let chain = match places(root, settings) {
        Ok(chain) => chain,
        Err(UprivError::UnlockedFolderUnset) => return Ok(UnlockedDestination::Unset),
        Err(error) => return Err(error),
    };
    let walk = first_that_works(&chain, |place| {
        match try_place(root, vault_id, &chain, place) {
            Try::Works(dest) => Try::Works(dest.folder),
            Try::Fails(state) => Try::Fails(state),
            Try::Stop(error) => Try::Stop(error),
        }
    });
    UnlockedDestination::of(root, &chain, walk)
}

/// The first place that can take the vault's folder now, with nothing made,
/// so an open can check sealed trust before extracting files.
pub(crate) fn preview_place(
    root: &DataFolder,
    vault_id: &str,
    settings: &VaultSettings,
) -> Result<(UnlockedPlace, PathBuf, volume::PlainFolderClass)> {
    super::require_known_device()?;
    let chain = places(root, settings)?;
    match first_that_works(&chain, |place| try_place(root, vault_id, &chain, place)) {
        Walk::Works { value: dest, .. } => {
            let class = volume::inspect(&dest.folder).class;
            Ok((dest.place, dest.folder, class))
        }
        Walk::Stopped(error) => Err(error),
        Walk::Unavailable(_) => Err(unavailable(root, &chain)),
    }
}

/// Whether `place`, one of `chain`, can take the vault's folder before
/// anything is written: its folder answers and takes a write, the vault's
/// folder is not around the data folder, and it is missing or empty. A
/// failure of the folder itself moves the walk on; a leftover or an occupied
/// folder stops it.
pub(super) fn try_place(
    root: &DataFolder,
    vault_id: &str,
    chain: &[UnlockedPlace],
    place: &UnlockedPlace,
) -> Try<Destination, UprivError> {
    let (place, state) = reach_place(
        root,
        chain,
        place,
        Some(vault_id),
        FOLDER_SWITCH_CHECK_LIMIT,
    );
    if !state.is_ok() {
        return Try::Fails(state);
    }
    let dest = Destination::new(root, place, vault_id);
    if let Err(error) = check(root, &dest) {
        return Try::Stop(error);
    }
    match inspect_leaf(root, &dest.folder, vault_id) {
        Ok(_) => Try::Works(dest),
        Err(UprivError::Io(error)) => Try::Fails(FolderState::of_io(&error)),
        Err(error) => Try::Stop(error),
    }
}

fn refused(path: &Path, reason: PlainDestinationReason) -> UprivError {
    UprivError::PlainDestinationInvalid {
        path: path.to_path_buf(),
        reason,
    }
}

/// Refuse a place other apps could not use, or one inside `.upriv` or
/// around the data folder.
pub(super) fn check(root: &DataFolder, dest: &Destination) -> Result<()> {
    let folder = &dest.folder;
    if cfg!(target_os = "android") && !crate::host_fs::is_bridge_path(folder) {
        return Err(refused(folder, PlainDestinationReason::PrivateStorage));
    }
    if path_is_under_reserved_upriv_tree(folder)
        || is_inside_upriv_of(folder, root.root())
        || nested_under(&place_parts(root.root()), &place_parts(folder))
    {
        return Err(refused(folder, PlainDestinationReason::Reserved));
    }
    Ok(())
}

/// What is at the folder path before open writes anything.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Leaf {
    /// Open makes the folder, and close removes it.
    Missing,
    /// An empty folder the user made, or one that holds only the temporary
    /// files of an open cut off before its marker was in, which the next open
    /// wipes. Open and close never remove it or change its permissions.
    Empty,
}

/// The folder may be missing or empty ([`Leaf::Empty`]). A folder with this
/// vault's marker is a crash leftover; one with another vault's marker, or
/// where an encrypted one shows its files, belongs to that vault.
pub(super) fn inspect_leaf(root: &DataFolder, folder: &Path, vault_id: &str) -> Result<Leaf> {
    let not_a_folder = || refused(folder, PlainDestinationReason::NotAFolder);
    let occupied = || refused(folder, PlainDestinationReason::Occupied);
    let another_vault = || refused(folder, PlainDestinationReason::AnotherVault);
    match crate::host_fs::entry_kind(folder) {
        Ok(crate::host_fs::EntryKind::Dir) => {}
        Ok(_) => return Err(not_a_folder()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Leaf::Missing),
        Err(error) => return Err(error.into()),
    }
    if !owned_by_current_user(folder) {
        return Err(not_a_folder());
    }
    if crate::mount::is_served(folder) {
        return Err(another_vault());
    }
    if let Some(marker) = marker::read(folder).map_err(|_| occupied())? {
        let store = root.vault_dir(vault_id)?.join(STORE_DIR_NAME);
        return Err(if marker.names(vault_id, vault_identity(&store)) {
            UprivError::PlainLeftover
        } else {
            another_vault()
        });
    }
    if !super::disk::holds_only_temps(folder)? {
        return Err(occupied());
    }
    Ok(Leaf::Empty)
}

#[cfg(unix)]
fn owned_by_current_user(folder: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    if crate::host_fs::is_bridge_path(folder) {
        return true;
    }
    std::fs::symlink_metadata(folder).is_ok_and(|meta| meta.uid() == unsafe { libc::geteuid() })
}

#[cfg(not(unix))]
fn owned_by_current_user(_folder: &Path) -> bool {
    true
}

/// Components of `path` for comparing places: links in the part that exists
/// are resolved, and case is folded where the system ignores it.
fn place_parts(path: &Path) -> Vec<OsString> {
    let resolved = resolve_existing(path);
    resolved
        .components()
        .filter_map(|component| match component {
            Component::Prefix(prefix) => Some(fold(prefix.as_os_str())),
            Component::RootDir => Some(OsString::from("/")),
            Component::Normal(name) => Some(fold(name)),
            Component::CurDir | Component::ParentDir => None,
        })
        .collect()
}

fn fold(part: &std::ffi::OsStr) -> OsString {
    if cfg!(any(windows, target_os = "macos")) {
        OsString::from(part.to_string_lossy().to_lowercase())
    } else {
        part.to_os_string()
    }
}

/// `path` with its longest existing prefix replaced by the real path.
fn resolve_existing(path: &Path) -> PathBuf {
    if crate::host_fs::is_bridge_path(path) {
        return path.to_path_buf();
    }
    let mut existing = path.to_path_buf();
    let mut rest: Vec<OsString> = Vec::new();
    loop {
        if let Ok(real) = std::fs::canonicalize(&existing) {
            return rest.iter().rev().fold(real, |acc, part| acc.join(part));
        }
        match (
            existing.file_name().map(|name| name.to_os_string()),
            existing.parent(),
        ) {
            (Some(name), Some(parent)) => {
                rest.push(name);
                existing = parent.to_path_buf();
            }
            _ => return path.to_path_buf(),
        }
    }
}

/// True when `inner` is `outer` or inside it.
fn nested_under(inner: &[OsString], outer: &[OsString]) -> bool {
    !outer.is_empty() && inner.starts_with(outer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::folder_list::unlocked::UnlockedRow;
    use crate::folder_list::{PlacedRow, Row};
    use crate::test_support::{data_folder_with, exact_tempdir, quiet_settings, FAST_KDF};

    #[test]
    fn a_folder_inside_upriv_or_around_the_data_folder_is_reserved() {
        let (_tmp, root) = data_folder_with(&[]);
        let beside = Destination::new(&root, UnlockedPlace::Beside, "notes");
        check(&root, &beside).unwrap();
        for folder in [
            root.root().join(".upriv").join("notes"),
            root.root().to_path_buf(),
            root.root().parent().unwrap().to_path_buf(),
        ] {
            let dest = Destination {
                folder,
                ..beside.clone()
            };
            let error = check(&root, &dest).unwrap_err();
            assert!(
                matches!(
                    error,
                    UprivError::PlainDestinationInvalid {
                        reason: PlainDestinationReason::Reserved,
                        ..
                    }
                ),
                "{error:?}"
            );
        }
    }

    #[test]
    fn the_leaf_must_be_missing_or_empty() {
        let (tmp, root) = data_folder_with(&[]);
        let settings = quiet_settings("notes", "Notes");
        crate::create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let folder = tmp.path().join("notes");
        let inspect = |folder: &Path| inspect_leaf(&root, folder, "notes");
        assert_eq!(inspect(&folder).unwrap(), Leaf::Missing);

        std::fs::create_dir(&folder).unwrap();
        assert_eq!(inspect(&folder).unwrap(), Leaf::Empty);

        // Its own marker, one of a vault of the same name in another data
        // folder, and one of another name.
        let store = root.vault_dir("notes").unwrap().join(STORE_DIR_NAME);
        let own = vault_identity(&store).unwrap();
        for (id, identity, is_own) in [
            ("notes", own, true),
            ("notes", uuid::Uuid::new_v4(), false),
            ("other", own, false),
        ] {
            let open = marker::Marker::open(id, identity, "t", &[], true);
            marker::write(&folder, &open).unwrap();
            let refused = inspect(&folder).unwrap_err();
            if is_own {
                assert!(matches!(refused, UprivError::PlainLeftover));
            } else {
                assert!(matches!(
                    refused,
                    UprivError::PlainDestinationInvalid {
                        reason: PlainDestinationReason::AnotherVault,
                        ..
                    }
                ));
            }
        }

        marker::remove(&folder).unwrap();
        // What an open cut off before its marker was in leaves.
        let (temp, _) = super::super::disk::create_temp(&folder).unwrap();
        assert_eq!(inspect(&folder).unwrap(), Leaf::Empty);
        std::fs::remove_file(&temp).unwrap();
        std::fs::create_dir(&temp).unwrap();
        assert!(inspect(&folder).is_err());
        std::fs::remove_dir(&temp).unwrap();

        std::fs::write(folder.join("someone-else.txt"), b"x").unwrap();
        assert!(matches!(
            inspect(&folder),
            Err(UprivError::PlainDestinationInvalid {
                reason: PlainDestinationReason::Occupied,
                ..
            })
        ));

        let file = tmp.path().join("file");
        std::fs::write(&file, b"x").unwrap();
        assert!(matches!(
            inspect(&file),
            Err(UprivError::PlainDestinationInvalid {
                reason: PlainDestinationReason::NotAFolder,
                ..
            })
        ));
    }

    #[cfg(unix)]
    #[test]
    fn a_leaf_that_is_a_link_is_not_a_folder() {
        let (tmp, root) = data_folder_with(&[]);
        let real = tmp.path().join("real");
        std::fs::create_dir(&real).unwrap();
        let link = tmp.path().join("notes");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert!(matches!(
            inspect_leaf(&root, &link, "notes"),
            Err(UprivError::PlainDestinationInvalid {
                reason: PlainDestinationReason::NotAFolder,
                ..
            })
        ));
    }

    #[test]
    fn an_unplugged_row_moves_the_walk_on_and_a_free_one_takes_it() {
        let (_tmp, root) = data_folder_with(&[]);
        let drives = exact_tempdir();
        let gone = drives.path().join("unplugged");
        let drive = drives.path().join("drive");
        std::fs::create_dir(&drive).unwrap();
        let place = |path: &Path| {
            let row = Row {
                number: 1,
                name: String::new(),
                path: crate::host_fs::path_text(path),
                id: None,
            };
            UnlockedPlace::AppRow(UnlockedRow::new(PlacedRow::unplaced(row), None))
        };
        let chain = [place(&gone), place(&drive)];
        assert!(matches!(
            try_place(&root, "notes", &chain, &chain[0]),
            Try::Fails(FolderState::Missing)
        ));
        match try_place(&root, "notes", &chain, &chain[1]) {
            Try::Works(dest) => {
                assert_eq!(dest.folder, drive.join("upriv-unlocked").join("notes"));
            }
            _ => panic!("a drive that answers takes the vault"),
        }
    }
}
