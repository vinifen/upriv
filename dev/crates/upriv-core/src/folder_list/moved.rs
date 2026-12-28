//! Finding a folder again when its drive has another letter or mount point:
//! the folder Upriv made in a row, looked for by its ID file at the same
//! place on every other mounted drive.
//!
//! The saved path always comes first; this runs only once nothing of Upriv's
//! answers there. A drive that answers at once is looked at right away. A
//! network share or a cloud drive may take long, so it is looked at in the
//! background and what it holds is found the next time. Two folders with one
//! ID (a copy of the whole folder on another drive) tell nothing: neither is
//! taken.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use super::folder_id::{folder_id, IdFile};
use crate::device::DeviceSystem;
use crate::folder_probe::{within_limit, CheckKind, FOLDER_STATUS_CHECK_LIMIT};
use crate::host_fs::exact_path;
use crate::session::lock_table;
use crate::volumes::MountedVolume;

/// The folder a record names, with the ID it had.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Sought<'a> {
    /// The path as `system` writes it.
    pub path: &'a str,
    pub system: DeviceSystem,
    pub id: &'a str,
    pub file: IdFile,
}

/// Whether the search waits for the drives that may be slow.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SlowDrives {
    /// They are looked at behind the answer, for the next search.
    Later,
    Wait,
}

/// Where each folder was found last, so a slow drive is asked once and the
/// next search starts there.
static FOUND: LazyLock<Mutex<HashMap<(IdFile, String), PathBuf>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Where `sought` is now, other than its saved path. `taken` are folders that
/// belong to another choice, which this one never answers with.
pub(crate) fn find_moved(
    sought: &Sought<'_>,
    taken: &[PathBuf],
    slow: SlowDrives,
) -> Option<PathBuf> {
    find_in(&volumes(), sought, taken, slow)
}

fn find_in(
    volumes: &[MountedVolume],
    sought: &Sought<'_>,
    taken: &[PathBuf],
    slow: SlowDrives,
) -> Option<PathBuf> {
    let key = (sought.file, sought.id.to_string());
    let known = lock_table(&FOUND).get(&key).cloned();
    if let Some(known) = known {
        if !taken.contains(&known) && holds_id(&known, sought.file, sought.id) {
            return Some(known);
        }
        lock_table(&FOUND).remove(&key);
    }
    let parts = parts_of(sought.system, sought.path);
    let (quick, may_wait): (Vec<_>, Vec<_>) = volumes.iter().partition(|volume| !volume.slow);
    let look = |volumes: &[&MountedVolume], limit: Duration| {
        let mut found: Vec<PathBuf> = Vec::new();
        for volume in volumes {
            found.extend(look_on(&volume.root, &parts, sought, limit));
        }
        only_one(found, sought, taken)
    };
    let found = match look(&quick, FOLDER_STATUS_CHECK_LIMIT) {
        Search::Nothing if slow == SlowDrives::Wait => look(&may_wait, FOLDER_STATUS_CHECK_LIMIT),
        Search::Nothing => look(&may_wait, Duration::ZERO),
        found => found,
    };
    match found {
        Search::One(found) => {
            lock_table(&FOUND).insert(key, found.clone());
            Some(found)
        }
        Search::Nothing | Search::Several => {
            lock_table(&FOUND).remove(&key);
            None
        }
    }
}

enum Search {
    Nothing,
    One(PathBuf),
    Several,
}

/// One drive can show a folder at two mount points, which is one folder.
fn only_one(mut found: Vec<PathBuf>, sought: &Sought<'_>, taken: &[PathBuf]) -> Search {
    let saved = exact_path(Path::new(sought.path));
    found.retain(|path| !taken.contains(path) && *path != saved);
    let Some(first) = found.first().cloned() else {
        return Search::Nothing;
    };
    let identity = crate::host_fs::folder_identity(&first).ok();
    let one = found[1..]
        .iter()
        .all(|other| identity.is_some() && crate::host_fs::folder_identity(other).ok() == identity);
    if one {
        Search::One(first)
    } else {
        Search::Several
    }
}

/// The folders on the drive at `root` that hold the ID, at any end of the
/// saved path: which part of that path was the drive is not known. What a
/// drive answers after `limit` waits for the next search.
fn look_on(root: &Path, parts: &[String], sought: &Sought<'_>, limit: Duration) -> Vec<PathBuf> {
    let candidates: Vec<PathBuf> = (0..parts.len())
        .map(|from| exact_path(root).join(parts[from..].iter().collect::<PathBuf>()))
        .collect();
    let (id, file) = (sought.id.to_string(), sought.file);
    let saved = exact_path(Path::new(sought.path));
    // Another ID, or another saved path, is another search of the same drive.
    let kind = CheckKind::of(search_kind(file), format!("{id} {}", sought.path));
    within_limit(root, kind, limit, move || {
        let found: Vec<PathBuf> = candidates
            .into_iter()
            .filter(|candidate| *candidate != saved)
            .filter(|candidate| folder_id(candidate, file).ok().flatten().as_ref() == Some(&id))
            .collect();
        if let [only] = found.as_slice() {
            // A slow drive answers after its caller went on: the next search
            // starts here.
            lock_table(&FOUND).insert((file, id), only.clone());
        }
        found
    })
    .unwrap_or_default()
}

fn search_kind(file: IdFile) -> &'static str {
    match file {
        IdFile::Unlocked => "moved_unlocked",
        IdFile::Backups => "moved_backups",
        IdFile::DataFolder => "moved_data_folder",
    }
}

fn holds_id(folder: &Path, file: IdFile, id: &str) -> bool {
    let (at, id) = (folder.to_path_buf(), id.to_string());
    let kind = CheckKind::of("moved_known", id.as_str());
    within_limit(folder, kind, FOLDER_STATUS_CHECK_LIMIT, move || {
        folder_id(&at, file).ok().flatten() == Some(id)
    })
    .unwrap_or(false)
}

/// The folder names of `path` from the top, without a drive letter.
fn parts_of(system: DeviceSystem, path: &str) -> Vec<String> {
    path.split(|c| c == '/' || (system == DeviceSystem::Windows && c == '\\'))
        .filter(|part| !matches!(*part, "" | "." | ".." | "?"))
        .filter(|part| !(system == DeviceSystem::Windows && part.ends_with(':')))
        .map(str::to_string)
        .collect()
}

fn volumes() -> Vec<MountedVolume> {
    let volumes = crate::volumes::mounted_volumes();
    #[cfg(test)]
    let volumes = {
        let mut volumes = volumes;
        volumes.extend(tests::PRETEND.lock().unwrap().iter().cloned());
        volumes
    };
    volumes
}

#[cfg(test)]
pub(crate) mod tests {
    use super::super::folder_id::ensure_folder_id;
    use super::*;
    use crate::host_fs::path_text;
    use crate::test_support::exact_tempdir;

    /// Folders the tests of this run treat as mounted drives.
    pub(super) static PRETEND: Mutex<Vec<MountedVolume>> = Mutex::new(Vec::new());

    /// Treat `root` as a mounted drive from now on.
    pub(crate) fn pretend_drive(root: &Path) {
        PRETEND.lock().unwrap().push(drive(root, false));
    }

    fn drive(root: &Path, slow: bool) -> MountedVolume {
        MountedVolume {
            root: root.to_path_buf(),
            slow,
        }
    }

    fn sought<'a>(path: &'a str, id: &'a str) -> Sought<'a> {
        Sought {
            path,
            system: DeviceSystem::current(),
            id,
            file: IdFile::Backups,
        }
    }

    fn folder_with_id(at: &Path) -> String {
        std::fs::create_dir_all(at).unwrap();
        ensure_folder_id(at, IdFile::Backups).unwrap()
    }

    #[test]
    fn a_folder_is_found_at_the_same_place_on_another_drive() {
        let tmp = exact_tempdir();
        let (old, new) = (tmp.path().join("old"), tmp.path().join("new"));
        let id = folder_with_id(&new.join("Backups/upriv-backups"));
        std::fs::create_dir_all(&old).unwrap();
        let saved = &path_text(&old.join("Backups/upriv-backups"));
        let drives = [drive(&old, false), drive(&new, false)];
        let found = find_in(&drives, &sought(saved, &id), &[], SlowDrives::Later);
        assert_eq!(found, Some(new.join("Backups/upriv-backups")));

        let other = "0".repeat(32);
        assert_eq!(
            find_in(&drives, &sought(saved, &other), &[], SlowDrives::Later),
            None,
            "a folder with another ID is another folder"
        );
        assert_eq!(
            find_in(
                &drives,
                &sought(saved, &id),
                &[new.join("Backups/upriv-backups")],
                SlowDrives::Later
            ),
            None,
            "the folder is another choice's"
        );
        std::fs::remove_dir_all(&new).unwrap();
        assert_eq!(
            find_in(&drives, &sought(saved, &id), &[], SlowDrives::Later),
            None,
            "a drive that went again"
        );
    }

    /// Rows of one list are searched for at the same time, on the same drives.
    #[test]
    fn searches_of_one_drive_at_once_each_find_their_own_folder() {
        let tmp = exact_tempdir();
        let drives = [drive(tmp.path(), false)];
        let folders: Vec<_> = (0..8)
            .map(|n| {
                let folder = tmp.path().join(format!("{n}/upriv-backups"));
                let id = folder_with_id(&folder);
                (folder, format!("/gone/{n}/upriv-backups"), id)
            })
            .collect();
        for _ in 0..25 {
            lock_table(&FOUND).clear();
            std::thread::scope(|scope| {
                for (folder, saved, id) in &folders {
                    let drives = &drives;
                    scope.spawn(move || {
                        let sought = sought(saved, id);
                        let found = find_in(drives, &sought, &[], SlowDrives::Later);
                        assert_eq!(found.as_ref(), Some(folder));
                    });
                }
            });
        }
    }

    #[test]
    fn two_folders_with_one_id_are_not_guessed_between() {
        let tmp = exact_tempdir();
        let (one, two) = (tmp.path().join("one"), tmp.path().join("two"));
        let id = folder_with_id(&one.join("upriv-backups"));
        std::fs::create_dir_all(two.join("upriv-backups")).unwrap();
        std::fs::copy(
            one.join("upriv-backups/.upriv-backups-id"),
            two.join("upriv-backups/.upriv-backups-id"),
        )
        .unwrap();
        let drives = [drive(&one, false), drive(&two, false)];
        let sought = sought("/gone/upriv-backups", &id);
        assert_eq!(find_in(&drives, &sought, &[], SlowDrives::Later), None);
        std::fs::remove_dir_all(&two).unwrap();
        assert_eq!(
            find_in(&drives, &sought, &[], SlowDrives::Later),
            Some(one.join("upriv-backups"))
        );
    }

    #[cfg(unix)]
    #[test]
    fn one_folder_at_two_mount_points_is_one_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let one = tmp.path().join("one");
        let id = folder_with_id(&one.join("upriv-backups"));
        std::os::unix::fs::symlink(&one, tmp.path().join("two")).unwrap();
        let drives = [drive(&one, false), drive(&tmp.path().join("two"), false)];
        assert_eq!(
            find_in(
                &drives,
                &sought("/gone/upriv-backups", &id),
                &[],
                SlowDrives::Later
            ),
            Some(one.join("upriv-backups"))
        );
    }

    #[test]
    fn a_slow_drive_is_looked_at_behind_the_answer_or_waited_for() {
        let tmp = exact_tempdir();
        let folder = tmp.path().join("nas/upriv-backups");
        let id = folder_with_id(&folder);
        let drives = [drive(&tmp.path().join("nas"), true)];
        let sought = sought("/gone/upriv-backups", &id);
        assert_eq!(
            find_in(&drives, &sought, &[], SlowDrives::Wait),
            Some(folder.clone())
        );
        lock_table(&FOUND).clear();
        // The first search may answer before the drive does; a later one has it.
        let found = (0..200).any(|_| {
            std::thread::sleep(Duration::from_millis(5));
            find_in(&drives, &sought, &[], SlowDrives::Later) == Some(folder.clone())
        });
        assert!(found);
    }

    #[test]
    fn a_path_of_another_system_is_read_as_that_system_writes_it() {
        assert_eq!(
            parts_of(DeviceSystem::Windows, r"E:\HD\upriv-backups"),
            ["HD", "upriv-backups"]
        );
        assert_eq!(
            parts_of(DeviceSystem::Linux, "/media/~/HD/upriv-backups"),
            ["media", "~", "HD", "upriv-backups"]
        );
    }
}
