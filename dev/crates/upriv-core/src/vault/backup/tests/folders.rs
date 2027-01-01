//! Which folders the Backups window shows, in which order, and each of them
//! asked by itself.

use super::*;

/// Two rows, the first of which goes away after the first backup, so the
/// second takes the next one.
fn first_row_away() -> (
    tempfile::TempDir,
    tempfile::TempDir,
    DataFolder,
    [PathBuf; 2],
) {
    let tmp = exact_tempdir();
    let rows = ["first", "second"].map(|name| tmp.path().join(name));
    for row in &rows {
        std::fs::create_dir(row).unwrap();
    }
    let (keep, root) = vault_with_rows(&[&rows[0], &rows[1]], 5);
    lock_with(&root, b"one");
    std::fs::rename(&rows[0], tmp.path().join("away")).unwrap();
    lock_with(&root, b"two");
    (tmp, keep, root, rows)
}

fn keys(root: &DataFolder) -> Vec<String> {
    let folders = backup_folders(root, "notes").unwrap().folders;
    folders.into_iter().map(|folder| folder.folder).collect()
}

/// The folder a device used last comes first, also while another one of the
/// list stands in for its first, then the default folder, then the others.
#[test]
fn the_folder_used_last_comes_first() {
    let (tmp, _keep, root, rows) = first_row_away();
    let known = backup_folders(&root, "notes").unwrap();
    assert_eq!(keys(&root), ["f2", "data", "f1"]);
    assert_eq!(known.order, ["f1", "f2", "data"]);
    assert_eq!(known.folders[0].path, rows[1].join("upriv-backups/notes"));
    let in_use = backup_folder_in_use(&root, "notes").unwrap();
    assert_eq!(
        (in_use.folder.as_str(), in_use.status),
        ("f2", FolderState::Ok)
    );

    // Back again, it is in use before a backup goes to it.
    std::fs::rename(tmp.path().join("away"), &rows[0]).unwrap();
    assert_eq!(backup_folder_in_use(&root, "notes").unwrap().folder, "f1");
    assert_eq!(keys(&root), ["f2", "data", "f1"]);
    lock_with(&root, b"three");
    assert_eq!(keys(&root), ["f1", "data", "f2"]);

    // An order of the person's own says nothing of the folder used before.
    use_always(&root, DEFAULT_CHOICE);
    assert_eq!(keys(&root), ["data", "f1", "f2"]);
}

/// A folder that does not answer is listed with its status, and asking it
/// changes nothing of what the others answer.
#[test]
fn each_folder_answers_by_itself() {
    let (_tmp, _keep, root, _rows) = first_row_away();
    let away = backup_folder_list(&root, "notes", "f1").unwrap();
    assert_eq!(away.status, FolderState::Missing);
    assert_eq!((away.entries.len(), away.name), (0, None));
    let here = backup_folder_list(&root, "notes", "f2").unwrap();
    assert_eq!((here.status, here.entries.len()), (FolderState::Ok, 1));
    assert!(matches!(
        backup_folder_list(&root, "notes", "f3"),
        Err(UprivError::VaultPathNotFound(_))
    ));
}

/// The folder's own name is the one its file holds; until that is read, a
/// list's copy of it says it, whichever device's list it is.
#[test]
fn a_folder_goes_by_its_name_also_once_it_left_this_devices_list() {
    let drive = exact_tempdir();
    let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
    let vault_dir = root.vault_dir("notes").unwrap();
    close_backup(&root);
    let name_row = |name: &str| {
        let mut settings = load_vault_settings(&vault_dir).unwrap();
        let rows = settings.backup.devices.row_here_mut(this_device(), 1);
        rows.unwrap().name = name.into();
        crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();
    };
    name_row("USB disk");
    let named = |root: &DataFolder| {
        let folders = backup_folders(root, "notes").unwrap().folders;
        let folder = folders.into_iter().find(|folder| folder.folder == "f1");
        folder.expect("the folder on record").name
    };
    assert_eq!(named(&root), "USB disk");

    // Its row is another device's now.
    let mut settings = load_vault_settings(&vault_dir).unwrap();
    let here = this_device().id.clone().unwrap();
    let group = settings.backup.devices.0.remove(&here).unwrap();
    let other = crate::device::DeviceId::parse(&"b".repeat(here.as_str().len())).unwrap();
    settings.backup.devices.0.insert(other, group);
    crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();
    assert_eq!(named(&root), "USB disk");

    let file = drive.path().join("upriv-backups").join(FOLDER_FILE_NAME);
    let text = std::fs::read_to_string(&file).unwrap();
    std::fs::write(&file, text.replace("name = \"\"", "name = \"HD\"")).unwrap();
    let listed = backup_folder_list(&root, "notes", "f1").unwrap();
    assert_eq!(listed.name.as_deref(), Some("HD"));
}

/// A row no backup went to yet is a folder a backup can move to, and its own
/// key names it after the vault's record does too.
#[test]
fn a_rows_key_still_leads_to_its_folder_once_the_record_names_it() {
    let drive = exact_tempdir();
    let (_tmp, root) = vault_with_rows(&[], 5);
    let written = close_backup(&root);
    app_backup_row(&root, drive.path());
    use_always(&root, DEFAULT_CHOICE);
    let row = backup_folders(&root, "notes").unwrap().folders.remove(1);
    assert_eq!((row.folder.as_str(), row.recorded), ("app-1", false));

    let key = [written_key(&written)];
    move_backups(&root, "notes", &key, "app-1", &test_job_id()).unwrap();
    assert_eq!(keys(&root), ["data", "f1"]);
    for folder in ["f1", "app-1"] {
        let listed = backup_folder_list(&root, "notes", folder).unwrap();
        assert_eq!((listed.path, listed.entries.len()), (row.path.clone(), 1));
    }
}

/// The name a move takes is one of this device's lists' folders.
#[test]
fn a_move_goes_only_to_a_folder_of_this_devices_lists() {
    let drive = exact_tempdir();
    let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
    close_backup(&root);
    use_always(&root, DEFAULT_CHOICE);
    let key = [written_key(&close_backup(&root))];
    let vault_dir = root.vault_dir("notes").unwrap();
    let mut settings = load_vault_settings(&vault_dir).unwrap();
    settings.backup.devices.0.clear();
    crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();
    for folder in ["f1", "vault-1", "nowhere"] {
        assert!(matches!(
            move_backups(&root, "notes", &key, folder, &test_job_id()),
            Err(UprivError::BackupUnavailable(FolderState::Refused))
        ));
    }
}
