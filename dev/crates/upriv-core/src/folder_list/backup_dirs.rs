//! What the folder of a vault's backups holds, in the default folder and in
//! every row: two folders, side by side.
//!
//! - `rotating/` takes the zip of each close, and rotation deletes the oldest
//!   ones there. Upriv makes it with a README that says so.
//! - `saves/` takes what is kept until the person deletes it. Nothing there
//!   is ever deleted on its own, so a zip moved there by hand is kept too.
//!
//! No zip sits beside the two.

use std::path::{Path, PathBuf};

use crate::host_fs::{entry_kind, EntryKind};
use crate::paths::listing::folders_in;
use crate::paths::{vault_id_is_valid, README_NAME, ROTATING_README};

const ROTATING_DIR: &str = "rotating";
const SAVES_DIR: &str = "saves";

/// The name of the folder that holds the pinned backups, or of the one whose zips
/// rotate. Backup keys name it too.
pub(crate) fn zips_dir_name(pinned: bool) -> &'static str {
    if pinned {
        SAVES_DIR
    } else {
        ROTATING_DIR
    }
}

/// `saves/` of the backup folder `backups`, or its `rotating/`.
pub(crate) fn zips_dir(backups: &Path, pinned: bool) -> PathBuf {
    backups.join(zips_dir_name(pinned))
}

/// Both folders of `backups`, each with whether it is `saves/`.
pub(crate) fn zips_dirs(backups: &Path) -> [(PathBuf, bool); 2] {
    [false, true].map(|pinned| (zips_dir(backups, pinned), pinned))
}

/// The backup folder that holds `zip`, a file of its `rotating/` or `saves/`.
pub(crate) fn backups_of(zip: &Path) -> Option<&Path> {
    zip.parent()?.parent()
}

/// Make `saves/` or `rotating/` in `backups`, and what is missing above it,
/// entered only by their owner. A `rotating/` this makes gets its README.
pub(crate) fn make_zips_dir(backups: &Path, pinned: bool) -> std::io::Result<PathBuf> {
    let dir = zips_dir(backups, pinned);
    let missing = entry_kind(&dir).is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound);
    crate::host_fs::create_dir_all_private(&dir)?;
    if missing && !pinned {
        ROTATING_README.write_in(&dir);
    }
    Ok(dir)
}

/// Remove `rotating/` and `saves/` of `backups`, each once nothing but the
/// README Upriv wrote is left in it. Anything else keeps its folder, a link
/// stays, and nothing behind one is touched.
pub(crate) fn remove_empty_zips_dirs(backups: &Path) {
    if !is_folder(backups) {
        return;
    }
    let (rotating, saves) = (zips_dir(backups, false), zips_dir(backups, true));
    if is_folder(&rotating) {
        ROTATING_README.remove_folder(&rotating);
    }
    if is_folder(&saves) {
        let _ = crate::host_fs::remove_dir(&saves);
    }
}

/// Remove each vault's backup folder in `upriv_folder`, a folder that keeps one
/// per vault, once its `rotating/` and `saves/` are gone and nothing else is
/// in it.
pub(crate) fn remove_empty_backup_folders(upriv_folder: &Path) {
    if !is_folder(upriv_folder) {
        return;
    }
    for backups in folders_in(upriv_folder).unwrap_or_default() {
        let name = backups.file_name().and_then(|name| name.to_str());
        if name.is_some_and(vault_id_is_valid) {
            remove_empty_backup_folder(&backups);
        }
    }
}

/// Remove `backups`, the backup folder of one vault, once its `rotating/` and
/// `saves/` are gone and nothing else is in it.
pub(crate) fn remove_empty_backup_folder(backups: &Path) {
    remove_empty_zips_dirs(backups);
    let _ = crate::host_fs::remove_dir(backups);
}

/// Whether [`remove_empty_backup_folder`] would remove `backups`: a folder
/// with nothing in it but an empty `rotating/`, with the README Upriv wrote or
/// without it, and an empty `saves/`. One that cannot be read is no such
/// folder.
pub(crate) fn holds_nothing_of_the_persons(backups: &Path) -> bool {
    is_folder(backups)
        && every_entry(backups, |dir, name| {
            let pinned = match name {
                ROTATING_DIR => false,
                SAVES_DIR => true,
                _ => return false,
            };
            is_folder(dir)
                && every_entry(dir, |_, name| {
                    !pinned && name == README_NAME && ROTATING_README.is_in(dir)
                })
        })
}

/// Whether `holds` is true of every entry of `dir`, by its path and name.
fn every_entry(dir: &Path, holds: impl Fn(&Path, &str) -> bool) -> bool {
    crate::host_fs::read_dir(dir).is_ok_and(|mut entries| {
        entries.all(|entry| {
            entry.is_ok_and(|entry| {
                let name = entry.file_name();
                name.to_str().is_some_and(|name| holds(&entry.path(), name))
            })
        })
    })
}

/// A real folder, never a link to one.
fn is_folder(dir: &Path) -> bool {
    matches!(entry_kind(dir), Ok(EntryKind::Dir))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_zip_is_in_one_of_two_folders_side_by_side() {
        let backups = Path::new("/d/upriv-backups/notes");
        assert_eq!(
            zips_dirs(backups),
            [
                (backups.join("rotating"), false),
                (backups.join("saves"), true)
            ]
        );
        for (dir, _) in zips_dirs(backups) {
            assert_eq!(backups_of(&dir.join("a.zip")), Some(backups));
        }
    }

    #[test]
    fn the_readme_comes_with_the_rotating_folder_upriv_makes_and_never_again() {
        let tmp = tempfile::tempdir().unwrap();
        let backups = tmp.path().join("upriv-backups/notes");
        let saves = make_zips_dir(&backups, true).unwrap();
        assert_eq!(std::fs::read_dir(&saves).unwrap().count(), 0);
        let rotating = make_zips_dir(&backups, false).unwrap();
        assert!(ROTATING_README.is_in(&rotating));

        ROTATING_README.remove_from(&rotating).unwrap();
        make_zips_dir(&backups, false).unwrap();
        assert_eq!(std::fs::read_dir(&rotating).unwrap().count(), 0);
    }

    #[test]
    fn a_folder_holds_nothing_of_the_persons_only_when_it_would_be_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let backups = tmp.path().join("notes");
        assert!(!holds_nothing_of_the_persons(&backups));
        std::fs::create_dir(&backups).unwrap();
        assert!(holds_nothing_of_the_persons(&backups));
        let rotating = make_zips_dir(&backups, false).unwrap();
        let saves = make_zips_dir(&backups, true).unwrap();
        assert!(ROTATING_README.is_in(&rotating));
        assert!(holds_nothing_of_the_persons(&backups));
        for mine in [
            backups.join("notes.txt"),
            rotating.join("a.zip"),
            saves.join(README_NAME),
        ] {
            std::fs::write(&mine, b"mine").unwrap();
            assert!(!holds_nothing_of_the_persons(&backups), "{mine:?}");
            remove_empty_backup_folder(&backups);
            assert!(mine.is_file());
            std::fs::remove_file(&mine).unwrap();
            make_zips_dir(&backups, false).unwrap();
            make_zips_dir(&backups, true).unwrap();
        }
        remove_empty_backup_folder(&backups);
        assert!(!backups.exists());
    }

    #[test]
    fn a_folder_holding_anything_of_the_persons_stays() {
        let tmp = tempfile::tempdir().unwrap();
        let backups = tmp.path().join("notes");
        for pinned in [false, true] {
            for (dir, _) in zips_dirs(&backups) {
                make_zips_dir(&backups, dir.ends_with(SAVES_DIR)).unwrap();
            }
            let mine = zips_dir(&backups, pinned).join("mine.txt");
            std::fs::write(&mine, b"mine").unwrap();
            remove_empty_zips_dirs(&backups);
            assert_eq!(std::fs::read(&mine).unwrap(), b"mine");
            assert!(!zips_dir(&backups, !pinned).exists());
            std::fs::remove_file(&mine).unwrap();
            remove_empty_zips_dirs(&backups);
            assert_eq!(std::fs::read_dir(&backups).unwrap().count(), 0);
        }
    }

    #[test]
    fn upriv_backups_keeps_only_the_vault_folders_that_hold_something() {
        let tmp = tempfile::tempdir().unwrap();
        for id in ["empty", "kept", "Not a vault"] {
            for pinned in [false, true] {
                make_zips_dir(&tmp.path().join(id), pinned).unwrap();
            }
        }
        std::fs::write(tmp.path().join("kept/saves/a.zip"), b"zip").unwrap();
        remove_empty_backup_folders(tmp.path());
        assert!(!tmp.path().join("empty").exists());
        assert!(tmp.path().join("kept/saves/a.zip").is_file());
        assert!(tmp.path().join("Not a vault/rotating").is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_in_the_place_of_a_folder_is_never_followed() {
        let tmp = tempfile::tempdir().unwrap();
        let (backups, theirs) = (tmp.path().join("notes"), tmp.path().join("theirs"));
        for dir in [&backups, &theirs] {
            std::fs::create_dir(dir).unwrap();
        }
        ROTATING_README.write_in(&theirs);
        for (dir, _) in zips_dirs(&backups) {
            std::os::unix::fs::symlink(&theirs, dir).unwrap();
        }
        remove_empty_zips_dirs(&backups);
        assert!(ROTATING_README.is_in(&theirs));
        assert!(zips_dirs(&backups).iter().all(|(dir, _)| dir.is_symlink()));

        // Nor is one in the place of a folder above them.
        let kept = make_zips_dir(&theirs.join("notes"), false).unwrap();
        let link = tmp.path().join("upriv-backups");
        std::os::unix::fs::symlink(&theirs, &link).unwrap();
        remove_empty_backup_folders(&link);
        std::os::unix::fs::symlink(theirs.join("notes"), tmp.path().join("work")).unwrap();
        remove_empty_zips_dirs(&tmp.path().join("work"));
        assert!(ROTATING_README.is_in(&kept));
    }
}
