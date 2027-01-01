//! The backups of a renamed vault, in a folder outside the data folder.

use super::*;
use crate::error::FolderWait;
use crate::session::BackupsFollowGuard;
use crate::vault::rename_vault;

/// The folder of the vault `id` in the row at `row`.
fn folder(row: &Path, id: &str) -> PathBuf {
    row.join("upriv-backups").join(id)
}

fn record(root: &DataFolder, id: &str) -> VaultPersistence {
    let vault_dir = root.vault_dir(id).unwrap();
    load_vault_persistence(vault_dir).unwrap().unwrap()
}

/// The paths of the backup folders the vault `id` has on record.
fn recorded(root: &DataFolder, id: &str) -> Vec<String> {
    let folders = record(root, id).backup_folders;
    folders.into_iter().map(|folder| folder.path).collect()
}

/// Unlock the vault `id`, write `text` into its `/a.txt` when there is one,
/// and lock it.
fn lock(root: &DataFolder, id: &str, text: Option<&[u8]>) -> crate::vault::CloseVaultOutcome {
    open_vault(root, id, PASSWORD).unwrap();
    if let Some(text) = text {
        crate::vault::fs_write_file(root, id, "/a.txt", text).unwrap();
    }
    close_vault(root, id).unwrap()
}

/// The job after a rename of `notes` to `id`: the folders that wait.
fn follow(root: &DataFolder, id: &str) -> Vec<String> {
    follow_taking(root, id, false).waiting
}

fn follow_taking(root: &DataFolder, id: &str, take_others: bool) -> FollowedRename {
    follow_vault_rename(root, id, "notes", take_others, &test_job_id()).unwrap()
}

/// The backups of the vault `id` the app says stayed: the folder, and how
/// many.
fn told_to_stay(id: &str) -> Vec<(Option<String>, Option<usize>)> {
    crate::settings::file_notices::take_file_notices()
        .into_iter()
        .filter(|notice| notice.vault_id.as_deref() == Some(id))
        .map(|notice| (notice.folder, notice.count))
        .collect()
}

/// Every entry below `dir`, sorted.
fn tree(dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut folders = vec![dir.to_path_buf()];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(folder).unwrap().flatten() {
            if entry.file_type().unwrap().is_dir() {
                folders.push(entry.path());
            }
            found.push(entry.path());
        }
    }
    found.sort();
    found
}

/// The sections of the Backups window outside the data folder: the path, the
/// file name of each zip there, and whether it is on record.
fn outside(root: &DataFolder, id: &str) -> Vec<(PathBuf, Vec<(String, bool)>)> {
    let sections = backup_listing(root, id).unwrap().sections;
    let outside = sections.into_iter().filter(|section| {
        section.kind != SectionKind::Default && !section.path.starts_with(root.root())
    });
    outside
        .map(|section| {
            let zips = section.entries.into_iter();
            let mut zips: Vec<_> = zips.map(|zip| (zip.file_name, zip.on_record)).collect();
            zips.sort();
            (section.path, zips)
        })
        .collect()
}

#[test]
fn the_folder_on_another_drive_takes_the_new_name_with_its_history() {
    let drive = exact_tempdir();
    let (_tmp, root) = vault_with_rows(&[drive.path()], 2);
    lock_with(&root, b"one");
    lock_with(&root, b"two");
    let (old, new) = (folder(drive.path(), "notes"), folder(drive.path(), "work"));
    let zips = rotating_zips(&old);
    assert_eq!(zips.len(), 2);

    let renamed = rename_vault(&root, "notes", "Work").unwrap();
    assert_eq!(renamed.backups_waiting, [path_text(&old)]);
    assert_eq!(rotating_zips(&old), zips, "the rename itself leaves them");
    assert_eq!(follow(&root, "work"), Vec::<String>::new());
    assert!(!old.host_exists());
    assert_eq!(rotating_zips(&new), zips);
    assert_eq!(recorded(&root, "work"), [path_text(&new)]);

    // The vault as it is has a backup there, and rotation knows both zips.
    assert_no_backup(&lock(&root, "work", None));
    lock(&root, "work", Some(b"three"));
    let left = rotating_zips(&new);
    assert_eq!(left.len(), 2);
    assert!(!left.contains(&zips[0]) && left.contains(&zips[1]));
}

#[test]
fn a_drive_that_was_away_follows_the_last_name_at_the_next_backup() {
    let tmp = exact_tempdir();
    let (row, away) = (tmp.path().join("usb"), tmp.path().join("away"));
    std::fs::create_dir(&row).unwrap();
    let (_tmp, root) = vault_with_rows(&[&row], 5);
    lock_with(&root, b"one");
    std::fs::rename(&row, &away).unwrap();
    let old = path_text(&folder(&row, "notes"));

    rename_vault(&root, "notes", "Work").unwrap();
    assert_eq!(follow(&root, "work"), std::slice::from_ref(&old));
    rename_vault(&root, "work", "Diary").unwrap();
    assert_eq!(follow(&root, "diary"), std::slice::from_ref(&old));
    assert_eq!(recorded(&root, "diary"), [old]);

    std::fs::rename(&away, &row).unwrap();
    assert_no_backup(&lock(&root, "diary", None));
    lock(&root, "diary", Some(b"two"));
    let upriv_folder = row.join("upriv-backups");
    assert_eq!(rotating_zips(&upriv_folder.join("diary")).len(), 2);
    assert!(!upriv_folder.join("notes").exists());
    assert!(!upriv_folder.join("work").exists());
    let now = path_text(&upriv_folder.join("diary"));
    assert_eq!(recorded(&root, "diary"), [now]);
}

#[test]
fn back_up_now_moves_the_folder_first_and_the_window_only_reads() {
    let drive = exact_tempdir();
    let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
    lock_with(&root, b"one");
    rename_vault(&root, "notes", "Work").unwrap();
    let old = folder(drive.path(), "notes");
    let before = tree(drive.path());

    let listed = outside(&root, "work");
    assert_eq!(listed.len(), 1, "one section, no second folder");
    assert_eq!((&listed[0].0, listed[0].1.len()), (&old, 1));
    backup_preview(&root, "work").unwrap();
    backup_destinations(&root, "work").unwrap();
    assert_eq!(tree(drive.path()), before);
    assert_eq!(recorded(&root, "work"), [path_text(&old)]);

    let saved = save_backup_now(&root, "work", &test_job_id()).unwrap();
    let new = folder(drive.path(), "work");
    assert!(saved.entry.path.starts_with(&new));
    assert!(!old.host_exists());
    assert_eq!(list_backups(&root, "work").unwrap().len(), 2);
}

/// A folder that answers and cannot take the name goes on as the vault's,
/// with no second one beside it, until a later backup renames it.
#[cfg(unix)]
#[test]
fn a_folder_that_cannot_be_renamed_keeps_the_backups_until_it_can() {
    use std::os::unix::fs::PermissionsExt;
    if crate::test_support::running_as_root() {
        return;
    }
    let drive = exact_tempdir();
    let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
    lock_with(&root, b"one");
    let (old, new) = (folder(drive.path(), "notes"), folder(drive.path(), "work"));
    let mode = |mode| {
        let at = drive.path().join("upriv-backups");
        std::fs::set_permissions(at, std::fs::Permissions::from_mode(mode)).unwrap();
    };

    mode(0o500);
    rename_vault(&root, "notes", "Work").unwrap();
    let waiting = follow(&root, "work");
    lock(&root, "work", Some(b"two"));
    let zips = rotating_zips(&old).len();
    mode(0o700);
    assert_eq!(waiting, [path_text(&old)]);
    assert_eq!(zips, 2, "the backup goes to the folder as it is");
    assert!(!new.host_exists());

    lock(&root, "work", Some(b"three"));
    assert_eq!(rotating_zips(&new).len(), 3);
    assert!(!old.host_exists());
}

#[test]
fn a_folder_already_there_takes_the_zips_and_keeps_its_own() {
    let drive = exact_tempdir();
    let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
    lock_with(&root, b"one");
    lock_with(&root, b"two");
    rename_vault(&root, "notes", "Work").unwrap();
    let (old, new) = (folder(drive.path(), "notes"), folder(drive.path(), "work"));
    let zips = rotating_zips(&old);
    let theirs = make_zips_dir(&new, false).unwrap().join(&zips[0]);
    std::fs::write(&theirs, b"theirs").unwrap();

    assert_eq!(follow(&root, "work"), Vec::<String>::new());
    assert_eq!(std::fs::read(&theirs).unwrap(), b"theirs");
    assert_eq!(rotating_zips(&new).len(), 3);
    assert!(!old.host_exists());
    let written = record(&root, "work").backups_written;
    let names: Vec<_> = written.into_iter().map(|zip| zip.name).collect();
    assert_eq!(names.len(), 2);
    assert_ne!(names[0], zips[0], "the record has the name it took");
    assert_eq!(names[1], zips[1]);
    let listed = outside(&root, "work");
    assert!(listed[0].1.iter().all(|(_, on_record)| *on_record));
    assert_eq!(listed[0].1.len(), 2);
}

#[test]
fn another_vaults_zips_stay_in_the_folder_of_the_old_name() {
    let drive = exact_tempdir();
    let (_a, other) = vault_with_rows(&[], 5);
    let theirs = close_backup(&other).path;
    let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
    lock_with(&root, b"one");
    let (old, new) = (folder(drive.path(), "notes"), folder(drive.path(), "work"));
    std::fs::copy(&theirs, old.join("rotating/Theirs.zip")).unwrap();

    rename_vault(&root, "notes", "Work").unwrap();
    assert_eq!(follow(&root, "work"), Vec::<String>::new());
    assert_eq!(rotating_zips(&old), ["Theirs.zip"]);
    assert_eq!(rotating_zips(&new).len(), 1);
    assert_no_backup(&lock(&root, "work", None));
}

#[cfg(unix)]
#[test]
fn a_folder_not_listed_in_full_stays_as_it_is() {
    use std::os::unix::fs::PermissionsExt;
    if crate::test_support::running_as_root() {
        return;
    }
    let drive = exact_tempdir();
    let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
    lock_with(&root, b"one");
    let old = folder(drive.path(), "notes");
    let saves = make_zips_dir(&old, true).unwrap();
    let mode = |mode| std::fs::set_permissions(&saves, std::fs::Permissions::from_mode(mode));
    rename_vault(&root, "notes", "Work").unwrap();
    mode(0o000).unwrap();
    let waiting = follow(&root, "work");
    mode(0o700).unwrap();
    assert_eq!(waiting, [path_text(&old)]);
    assert_eq!(rotating_zips(&old).len(), 1);
    assert!(!folder(drive.path(), "work").host_exists());
}

/// A stop between two zips puts back the ones that went. The same check ends
/// it for the job's Stop, a backup's, and Close now.
#[test]
fn a_stop_puts_every_zip_back() {
    let drive = exact_tempdir();
    let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
    lock_with(&root, b"one");
    lock_with(&root, b"two");
    rename_vault(&root, "notes", "Work").unwrap();
    let (old, new) = (folder(drive.path(), "notes"), folder(drive.path(), "work"));
    let zips = rotating_zips(&old);
    let theirs = make_zips_dir(&new, true).unwrap().join("Theirs.zip");
    std::fs::write(&theirs, b"theirs").unwrap();
    let before = record(&root, "work");

    let vault_dir = root.vault_dir("work").unwrap();
    let went = std::cell::Cell::new(false);
    let stopped = || {
        went.set(went.get() || rotating_zips(&new).len() == 1);
        went.get()
    };
    super::super::follow_before_backup(&vault_dir, "work", &stopped);
    assert!(went.get(), "one zip had moved");
    assert_eq!(rotating_zips(&old), zips);
    assert!(rotating_zips(&new).is_empty());
    assert_eq!(std::fs::read(&theirs).unwrap(), b"theirs");
    assert_eq!(record(&root, "work"), before);

    assert_eq!(follow(&root, "work"), Vec::<String>::new());
    assert_eq!(rotating_zips(&new), zips);
}

/// Upriv ended with the folder renamed and the record not written yet.
#[test]
fn a_folder_already_renamed_is_found_by_the_next_look() {
    let drive = exact_tempdir();
    let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
    lock_with(&root, b"one");
    rename_vault(&root, "notes", "Work").unwrap();
    let (old, new) = (folder(drive.path(), "notes"), folder(drive.path(), "work"));
    std::fs::rename(&old, &new).unwrap();

    let listed = outside(&root, "work");
    assert_eq!((&listed[0].0, listed.len()), (&new, 1));
    assert_eq!(listed[0].1.len(), 1);
    assert_eq!(recorded(&root, "work"), [path_text(&new)]);
    assert_eq!(record(&root, "work").backups_written.len(), 1);
    assert_no_backup(&lock(&root, "work", None));
    assert!(!old.host_exists());
}

/// Upriv ended with only some of the zips moved. The window keeps the record
/// of those too, and the next move takes the rest.
#[test]
fn zips_that_moved_before_their_record_are_not_forgotten() {
    let drive = exact_tempdir();
    let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
    lock_with(&root, b"one");
    lock_with(&root, b"two");
    rename_vault(&root, "notes", "Work").unwrap();
    let (old, new) = (folder(drive.path(), "notes"), folder(drive.path(), "work"));
    let zips = rotating_zips(&old);
    let there = make_zips_dir(&new, false).unwrap().join(&zips[1]);
    std::fs::rename(old.join("rotating").join(&zips[1]), there).unwrap();

    outside(&root, "work");
    assert_eq!(record(&root, "work").backups_written.len(), 2);
    assert_no_backup(&lock(&root, "work", None));
    assert_eq!(rotating_zips(&new), zips);
    assert!(!old.host_exists());
    let listed = outside(&root, "work");
    assert_eq!(listed[0].1.len(), 2);
    assert!(listed[0].1.iter().all(|(_, on_record)| *on_record));
}

/// The record of a data folder used on two computers names one drive twice.
#[test]
fn the_record_of_another_device_follows_too() {
    let drive = exact_tempdir();
    let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
    lock_with(&root, b"one");
    let vault_dir = root.vault_dir("notes").unwrap();
    let written_there = |id: &str| format!("E:\\{id}\\upriv-backups\\{id}");
    update_vault_persistence(&vault_dir, "notes", |saved| {
        let mut theirs = saved.backup_folders[0].clone();
        theirs.reference = "theirs".into();
        theirs.device = "another-device".into();
        theirs.system = DeviceSystem::Windows;
        theirs.path = written_there("notes");
        let mut zip = saved.backups_written[0].clone();
        zip.folder = theirs.reference.clone();
        saved.backup_folders.push(theirs);
        saved.backups_written.push(zip);
    })
    .unwrap();

    rename_vault(&root, "notes", "Work").unwrap();
    assert_eq!(recorded(&root, "work")[1], written_there("notes"));
    assert_eq!(follow(&root, "work"), Vec::<String>::new());
    let new = path_text(&folder(drive.path(), "work"));
    assert_eq!(
        recorded(&root, "work"),
        [new, "E:\\notes\\upriv-backups\\work".to_string()]
    );
}

/// One vault in two data folders that back up to one drive.
#[test]
fn zips_not_on_record_here_go_only_when_the_person_takes_them() {
    for take in [false, true] {
        let drive = exact_tempdir();
        let (tmp, root) = vault_with_rows(&[drive.path()], 1);
        let copy = exact_tempdir();
        for path in tree(tmp.path()) {
            let to = copy.path().join(path.strip_prefix(tmp.path()).unwrap());
            if path.is_dir() {
                std::fs::create_dir_all(to).unwrap();
            } else {
                std::fs::create_dir_all(to.parent().unwrap()).unwrap();
                std::fs::copy(&path, to).unwrap();
            }
        }
        let other = DataFolder::discover(copy.path()).unwrap();
        lock_with(&root, b"ours");
        lock_with(&other, b"theirs");
        let (old, new) = (folder(drive.path(), "notes"), folder(drive.path(), "work"));
        let zips = rotating_zips(&old);
        assert_eq!(zips.len(), 2, "neither rotates the other's");
        let marks = |root, id| {
            let listed = outside(root, id).remove(0).1;
            let marks: Vec<bool> = listed.into_iter().map(|(_, on_record)| on_record).collect();
            marks
        };
        assert_eq!(marks(&root, "notes").iter().filter(|on| **on).count(), 1);
        assert_eq!(marks(&other, "notes").iter().filter(|on| **on).count(), 1);

        rename_vault(&root, "notes", "Work").unwrap();
        assert!(follow_taking(&root, "work", take).waiting.is_empty());
        let stayed = told_to_stay("work");
        if take {
            assert_eq!(rotating_zips(&new), zips);
            assert!(!old.host_exists());
            assert!(stayed.is_empty());
            assert_eq!(marks(&root, "work").len(), 2);
            // Never rotated from here, though the vault keeps one.
            lock(&root, "work", Some(b"more"));
            assert_eq!(rotating_zips(&new).len(), 2);
        } else {
            assert_eq!(rotating_zips(&new).len(), 1);
            assert_eq!(rotating_zips(&old).len(), 1);
            assert_eq!(stayed, [(Some(path_text(&old)), Some(1))]);
            assert_eq!(marks(&other, "notes"), [true]);
        }
    }
}

/// A vault made from a backup of itself finds its earlier backups in the folder
/// in use, with no record of any.
#[test]
fn a_vault_with_no_backup_of_its_own_leaves_or_takes_its_earlier_ones() {
    for take in [false, true] {
        let drive = exact_tempdir();
        let (_lost, before) = vault_with_rows(&[drive.path()], 5);
        lock_with(&before, b"one");
        let (old, new) = (folder(drive.path(), "notes"), folder(drive.path(), "work"));
        let zips = rotating_zips(&old);
        let source = zips_dir(&old, false).join(&zips[0]);
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        backup_rows(&mut settings, &[drive.path()]);
        let source = source.to_str().unwrap();
        crate::vault::import_store(&root, settings, source, None, false, &test_job_id()).unwrap();
        assert_eq!(outside(&root, "notes")[0].1, [(zips[0].clone(), false)]);

        let renamed = rename_vault(&root, "notes", "Work").unwrap();
        assert!(renamed.backups_waiting.is_empty());
        assert!(follow_taking(&root, "work", take).waiting.is_empty());
        let (there, stayed) = if take { (new, vec![]) } else { (old, vec![1]) };
        assert_eq!(rotating_zips(&there), zips);
        let told: Vec<_> = told_to_stay("work")
            .into_iter()
            .filter_map(|told| told.1)
            .collect();
        assert_eq!(told, stayed);
        assert!(load_vault_persistence(root.vault_dir("work").unwrap())
            .unwrap()
            .is_none_or(|saved| saved.backup_folders.is_empty()));
    }
}

#[test]
fn delete_vault_reaches_the_backups_in_a_folder_that_waits() {
    let drive = exact_tempdir();
    let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
    lock_with(&root, b"one");
    rename_vault(&root, "notes", "Work").unwrap();
    let choice = crate::settings::vault_settings::VaultDeletingSection {
        outside_backups: true,
        overwrite: DeleteMode::Keys,
        identity: None,
    };
    crate::vault::delete_vault(&root, "work", choice, false, &test_job_id()).unwrap();
    assert!(!folder(drive.path(), "notes").host_exists());
    assert!(!folder(drive.path(), "work").host_exists());
}

#[test]
fn a_folder_waits_while_a_copy_reads_a_backup_and_a_copy_waits_for_the_move() {
    let drive = exact_tempdir();
    let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
    lock_with(&root, b"one");
    rename_vault(&root, "notes", "Work").unwrap();
    let vault_dir = root.vault_dir("work").unwrap();
    let old = folder(drive.path(), "notes");
    let zip = zips_dir(&old, false).join(&rotating_zips(&old)[0]);
    let reading = BackupReadGuard::enter(&vault_dir, vec![zip.clone()]).unwrap();
    assert_eq!(follow(&root, "work"), [path_text(&old)]);
    assert_eq!(rotating_zips(&old).len(), 1);
    drop(reading);

    let moving = BackupsFollowGuard::enter(&vault_dir).unwrap().unwrap();
    assert!(BackupsFollowGuard::enter(&vault_dir).unwrap().is_none());
    assert!(matches!(
        BackupReadGuard::enter(&vault_dir, vec![zip]),
        Err(UprivError::BackupInUse)
    ));
    let refused = rename_vault(&root, "work", "Diary");
    assert!(matches!(refused, Err(UprivError::VaultSettingsBusy { .. })));

    // A job that waits for another move stops at once.
    let id = test_job_id();
    let waiting = std::thread::scope(|scope| {
        let job = scope.spawn(|| follow_vault_rename(&root, "work", "notes", false, &id));
        while crate::session::job_status(&id).is_none() {
            std::thread::yield_now();
        }
        crate::session::stop_job(&id).unwrap();
        job.join().unwrap().unwrap().waiting
    });
    assert_eq!(waiting, [path_text(&old)]);
    drop(moving);
    assert_eq!(follow(&root, "work"), Vec::<String>::new());
}

/// The name of a vault stays another vault's while a folder of its backups
/// has it.
mod taken_name {
    use super::*;
    use crate::error::{NameHolder, TakenName};
    use crate::vault::taken_names;

    fn create(root: &DataFolder, name: &str) -> Result<()> {
        let id = crate::paths::vault_id_of(name);
        create_vault(root, sample_settings(&id, name), PASSWORD, FAST_KDF)
    }

    /// Notes was renamed to Work, and its folder in `row` still waits.
    fn held_by_notes(row: &Path, why: FolderWait) -> TakenName {
        TakenName {
            id: "notes".into(),
            by: NameHolder::WaitingBackups {
                vault: "Work".into(),
                folder: path_text(&folder(row, "notes")),
                why,
            },
        }
    }

    #[track_caller]
    fn assert_refused<T: std::fmt::Debug>(result: Result<T>, by: &TakenName) {
        match result {
            Err(UprivError::VaultNameTaken(taken)) => assert_eq!(&*taken, by),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_drive_that_is_away_holds_the_name_until_it_is_back_or_forgotten() {
        let tmp = exact_tempdir();
        let (row, away) = (tmp.path().join("usb"), tmp.path().join("away"));
        std::fs::create_dir(&row).unwrap();
        let (_tmp, root) = vault_with_rows(&[&row], 5);
        lock_with(&root, b"one");
        create(&root, "Other").unwrap();
        let out = exact_tempdir();
        let include = crate::StoreExportInclude::default();
        let export =
            crate::vault::export_store_zip(&root, "other", include, out.path(), &test_job_id());
        let zip = export.unwrap().path;
        std::fs::rename(&row, &away).unwrap();
        rename_vault(&root, "notes", "Work").unwrap();

        let holder = held_by_notes(&row, FolderWait::Away);
        assert_refused(create(&root, "Notes"), &holder);
        assert_refused(rename_vault(&root, "other", "NOTES"), &holder);
        let import = |settings| {
            let source = zip.to_str().unwrap();
            crate::vault::import_store(&root, settings, source, None, false, &test_job_id())
        };
        assert_refused(import(sample_settings("notes", "Notes")), &holder);
        assert!(taken_names(&root, &[]).unwrap().contains(&holder));

        // The vault itself goes back, and nothing waits.
        rename_vault(&root, "work", "Notes").unwrap();
        assert!(follow(&root, "notes").is_empty());
        rename_vault(&root, "notes", "Work").unwrap();

        // Forget frees the name. The vault's next backup makes its own folder.
        let reference = record(&root, "work").backup_folders[0].reference.clone();
        forget_backup_folder(&root, "work", &reference).unwrap();
        create(&root, "Notes").unwrap();
        std::fs::rename(&away, &row).unwrap();
        lock(&root, "work", Some(b"two"));
        assert_eq!(rotating_zips(&folder(&row, "work")).len(), 1);
        assert_eq!(rotating_zips(&folder(&row, "notes")).len(), 1);
    }

    #[test]
    fn a_folder_that_answers_lets_the_name_go_at_once() {
        let drive = exact_tempdir();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        lock_with(&root, b"one");
        rename_vault(&root, "notes", "Work").unwrap();
        create(&root, "Notes").unwrap();
        assert!(!folder(drive.path(), "notes").host_exists());
        assert_eq!(rotating_zips(&folder(drive.path(), "work")).len(), 1);
    }

    #[test]
    fn the_refusal_says_what_keeps_the_folder_as_it_is() {
        let drive = exact_tempdir();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        lock_with(&root, b"one");
        rename_vault(&root, "notes", "Work").unwrap();
        let vault_dir = root.vault_dir("work").unwrap();
        let old = folder(drive.path(), "notes");
        let zip = zips_dir(&old, false).join(&rotating_zips(&old)[0]);
        let reading = BackupReadGuard::enter(&vault_dir, vec![zip]).unwrap();
        let holder = held_by_notes(drive.path(), FolderWait::NotRenamed);
        assert_refused(create(&root, "Notes"), &holder);
        drop(reading);

        // Only the device that wrote there renames it.
        update_vault_persistence(&vault_dir, "work", |saved| {
            saved.backup_folders[0].device = "another-device".into();
            saved.backup_folders[0].system = DeviceSystem::Windows;
            saved.backup_folders[0].path = "E:\\upriv-backups\\notes".into();
        })
        .unwrap();
        let holder = TakenName {
            id: "notes".into(),
            by: NameHolder::WaitingBackups {
                vault: "Work".into(),
                folder: "E:\\upriv-backups\\notes".into(),
                why: FolderWait::OtherDevice {
                    id: "another-device".into(),
                    system: DeviceSystem::Windows,
                },
            },
        };
        assert_refused(create(&root, "Notes"), &holder);
    }
}
