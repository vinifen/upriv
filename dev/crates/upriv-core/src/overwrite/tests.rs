use super::*;
use std::fs;
use tempfile::tempdir;

#[test]
fn original_handles_show_the_whole_write_after_unlink() {
    let dir = tempdir().unwrap();
    let folder = dir.path().join("originals");
    let nested = folder.join("nested");
    fs::create_dir_all(&nested).unwrap();
    let separate = dir.path().join("separate");
    let untouched = dir.path().join("untouched");
    fs::write(&untouched, b"keep").unwrap();
    let mut handles = Vec::new();
    for (path, len) in [
        (separate.clone(), 1_048_599),
        (folder.join(".hidden"), 65_535),
        (nested.join("photo"), 131_073),
        (nested.join("empty"), 0),
    ] {
        fs::write(&path, vec![0xa5; len]).unwrap();
        // Windows defers unlink while another handle is open, which would
        // prevent the containing folders from being removed.
        if !cfg!(windows) || path == separate {
            handles.push((File::open(path).unwrap(), len));
        }
    }
    let paths = vec![folder.clone(), separate.clone()];
    let preview = run("originals-preview", paths.clone(), None).unwrap();
    assert_eq!(preview.files, 4);
    assert_eq!(preview.bytes, 1_245_207);
    assert!(fs::read(&separate).unwrap().iter().all(|b| *b == 0xa5));
    let result = run("originals-erase", paths, Some(preview.confirmation)).unwrap();
    assert_eq!(
        (result.failures.len(), result.removed, result.stopped),
        (0, 4, false)
    );
    assert!(!folder.exists());
    for (mut handle, len) in handles {
        let mut bytes = Vec::new();
        handle.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes.len(), len);
        assert!(!bytes.windows(16).any(|part| part == [0xa5; 16]));
    }
    assert!(!separate.exists());
    assert_eq!(fs::read(untouched).unwrap(), b"keep");
}

#[test]
fn changed_selection_refuses_before_any_write() {
    let dir = tempdir().unwrap();
    let first = dir.path().join("first");
    let folder = dir.path().join("folder");
    fs::create_dir(&folder).unwrap();
    fs::write(&first, b"original").unwrap();
    let paths = vec![first.clone(), folder.clone()];
    let preview = run("change-preview", paths.clone(), None).unwrap();
    fs::write(folder.join("new"), b"new").unwrap();
    assert!(run("change-erase", paths, Some(preview.confirmation)).is_err());
    assert_eq!(fs::read(first).unwrap(), b"original");
}

/// Check, confirm, and run the pass over `paths`.
fn erase(name: &str, paths: Vec<PathBuf>) -> (Report, Report) {
    let preview = run(&format!("{name}-check"), paths.clone(), None).unwrap();
    let confirmed = Some(preview.confirmation.clone());
    let report = run(&format!("{name}-erase"), paths, confirmed).unwrap();
    (preview, report)
}

fn stays(report: &Report) -> Vec<(&str, Reason)> {
    let rows = report.failures.iter();
    rows.map(|row| (row.relative.as_str(), row.reason))
        .collect()
}

#[test]
fn an_item_chosen_twice_goes_once() {
    let dir = tempdir().unwrap();
    let folder = dir.path().join("folder");
    fs::create_dir(&folder).unwrap();
    let file = folder.join("file");
    fs::write(&file, b"four").unwrap();
    let (preview, report) = erase("twice", vec![file, folder.clone()]);
    assert_eq!((preview.files, preview.bytes), (1, 4));
    assert_eq!((report.removed, report.failures.len()), (1, 0));
    assert!(!folder.exists());
}

#[test]
fn the_home_folder_stays_whole() {
    let home = std::env::home_dir().unwrap();
    let top = home.ancestors().last().unwrap().to_path_buf();
    let report = run("home", vec![home, top], None).unwrap();
    assert_eq!(stays(&report), [("", Reason::Home), ("", Reason::Home)]);
    assert_eq!(report.entries, 0);
}

#[test]
fn what_is_gone_is_named_and_the_rest_goes() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("file");
    fs::write(&file, b"here").unwrap();
    let paths = vec![dir.path().join("gone"), file.clone()];
    let (preview, report) = erase("gone", paths);
    assert_eq!(stays(&preview), [("", Reason::Missing)]);
    assert_eq!(preview.failures[0].root, 0);
    assert_eq!(report.removed, 1);
    assert!(!file.exists());
}

#[test]
fn a_file_dated_before_1970_goes() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("file");
    fs::write(&file, b"old").unwrap();
    let date = std::time::UNIX_EPOCH - std::time::Duration::from_secs(86_400);
    let open = File::options().write(true).open(&file).unwrap();
    open.set_modified(date).unwrap();
    drop(open);
    let (_, report) = erase("dated", vec![file.clone()]);
    assert_eq!((report.removed, report.failures.len()), (1, 0));
    assert!(!file.exists());
}

#[test]
fn a_deep_tree_goes() {
    let dir = tempdir().unwrap();
    let top = dir.path().join("d");
    let deep = (0..300).fold(top.clone(), |path, _| path.join("d"));
    fs::create_dir_all(&deep).unwrap();
    fs::write(deep.join("file"), b"deep").unwrap();
    let (_, report) = erase("deep", vec![top.clone()]);
    assert_eq!((report.removed, report.failures.len()), (1, 0));
    assert!(!top.exists());
}

#[cfg(unix)]
mod unix_items {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn set_mode(path: &Path, mode: u32) {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    fn a_link_goes_and_what_it_points_to_stays() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("target");
        fs::create_dir(&target).unwrap();
        fs::write(target.join("keep"), b"keep").unwrap();
        let folder = dir.path().join("folder");
        fs::create_dir(&folder).unwrap();
        symlink(&target, folder.join("to-folder")).unwrap();
        symlink("nowhere", folder.join("broken")).unwrap();
        let _socket = std::os::unix::net::UnixListener::bind(folder.join("socket")).unwrap();
        let link = dir.path().join("link");
        symlink(target.join("keep"), &link).unwrap();
        let (preview, report) = erase("links", vec![folder.clone(), link.clone()]);
        assert_eq!((preview.files, preview.names), (0, 4));
        assert!(report.failures.is_empty());
        assert!(!folder.exists() && link.symlink_metadata().is_err());
        assert_eq!(fs::read(target.join("keep")).unwrap(), b"keep");
    }

    #[test]
    fn a_file_reached_through_a_linked_folder_goes() {
        let dir = tempdir().unwrap();
        let real = dir.path().join("real");
        fs::create_dir(&real).unwrap();
        fs::write(real.join("file"), b"data").unwrap();
        let link = dir.path().join("link");
        symlink(&real, &link).unwrap();
        let (_, report) = erase("through", vec![link.join("file")]);
        assert_eq!((report.removed, report.failures.len()), (1, 0));
        assert!(!real.join("file").exists() && link.exists());
    }

    #[test]
    fn a_file_with_other_names_loses_its_content_in_all_of_them() {
        let dir = tempdir().unwrap();
        let folder = dir.path().join("folder");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("a"), b"secret").unwrap();
        fs::hard_link(folder.join("a"), folder.join("b")).unwrap();
        let (preview, report) = erase("inside", vec![folder.clone()]);
        assert_eq!((preview.files, preview.names, preview.linked), (1, 0, 0));
        assert_eq!((report.removed, report.failures.len()), (1, 0));
        assert!(!folder.exists());

        let (file, outside) = (dir.path().join("file"), dir.path().join("outside"));
        fs::write(&file, b"secret").unwrap();
        fs::hard_link(&file, &outside).unwrap();
        let (preview, report) = erase("outside", vec![file.clone()]);
        assert_eq!((preview.linked, report.removed), (1, 1));
        assert!(!file.exists());
        assert_ne!(fs::read(outside).unwrap(), b"secret");
    }

    #[test]
    fn a_file_marked_read_only_goes_and_a_check_leaves_its_mark() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("object");
        fs::write(&file, b"object").unwrap();
        set_mode(&file, 0o444);
        let mut held = File::open(&file).unwrap();
        let preview = run("marked", vec![file.clone()], None).unwrap();
        assert!(preview.failures.is_empty());
        assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o444);
        let (_, report) = erase("marked", vec![file.clone()]);
        assert_eq!((report.removed, report.failures.len()), (1, 0));
        assert!(!file.exists());
        let mut left = Vec::new();
        held.read_to_end(&mut left).unwrap();
        assert_ne!(left, b"object");
    }

    #[test]
    fn what_the_system_refuses_is_named_and_the_rest_goes() {
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let dir = tempdir().unwrap();
        let folder = dir.path().join("folder");
        let locked = folder.join("nested/locked");
        fs::create_dir_all(&locked).unwrap();
        fs::write(locked.join("file"), b"keep").unwrap();
        fs::write(folder.join("nested/file"), b"goes").unwrap();
        fs::write(folder.join("unread"), b"keep").unwrap();
        set_mode(&locked, 0o555);
        set_mode(&folder.join("unread"), 0);
        let (preview, report) = erase("refused", vec![folder.clone()]);
        let named = [
            ("nested/locked", Reason::Permission),
            ("unread", Reason::Permission),
        ];
        assert_eq!(stays(&preview), named);
        assert!(preview.failures[0].folder && !preview.failures[1].folder);
        // The folders around them stay too, and are not named again.
        assert_eq!(stays(&report), named);
        assert_eq!(report.removed, 1);
        assert_eq!(fs::read(locked.join("file")).unwrap(), b"keep");
        assert!(!folder.join("nested/file").exists());
        set_mode(&locked, 0o755);
    }

    #[test]
    fn a_name_in_a_folder_that_takes_no_changes_keeps_its_content() {
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let dir = tempdir().unwrap();
        let folder = dir.path().join("folder");
        fs::create_dir(&folder).unwrap();
        let file = folder.join("file");
        fs::write(&file, b"keep").unwrap();
        set_mode(&folder, 0o555);
        let (_, report) = erase("fixed-name", vec![file.clone()]);
        assert_eq!(stays(&report), [("", Reason::Permission)]);
        assert_eq!(fs::read(&file).unwrap(), b"keep");
        set_mode(&folder, 0o755);
    }

    #[test]
    fn only_the_parts_of_a_file_that_hold_data_are_written() {
        use std::os::unix::fs::MetadataExt;
        let dir = tempdir().unwrap();
        let file = dir.path().join("disk");
        let held = File::create_new(&file).unwrap();
        const LEN: u64 = 512 * 1024 * 1024;
        held.set_len(LEN).unwrap();
        std::os::unix::fs::FileExt::write_all_at(&held, b"secret", LEN / 2).unwrap();
        held.sync_all().unwrap();
        let room = held.metadata().unwrap().blocks();
        let read = File::open(&file).unwrap();
        let (preview, report) = erase("sparse", vec![file.clone()]);
        assert_eq!((preview.bytes, report.removed), (LEN, 1));
        assert!(report.failures.is_empty() && !file.exists());
        let mut left = [0; 6];
        std::os::unix::fs::FileExt::read_exact_at(&read, &mut left, LEN / 2).unwrap();
        assert_ne!(&left, b"secret");
        assert!(read.metadata().unwrap().blocks() <= room);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_name_that_is_no_text_goes() {
        use std::os::unix::ffi::OsStrExt;
        let dir = tempdir().unwrap();
        let folder = dir.path().join("folder");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join(OsStr::from_bytes(b"\xff.txt")), b"data").unwrap();
        let (_, report) = erase("bytes", vec![folder.clone()]);
        assert_eq!((report.removed, report.failures.len()), (1, 0));
        assert!(!folder.exists());
    }
}

#[test]
fn stop_does_not_unlink_the_file() {
    let dir = tempdir().unwrap();
    fs::write(dir.path().join("keep"), b"keep").unwrap();
    let path = platform::locate(&dir.path().join("keep")).unwrap();
    let mut plan = Plan::default();
    plan.add(&Job::untracked(), 0, &path).unwrap();
    let job = Job::stopped_by(std::sync::Arc::new(std::sync::atomic::AtomicBool::new(
        true,
    )));
    assert!(plan.entries[0].erase(&job, &mut None).is_err());
    assert_eq!(fs::read(path).unwrap(), b"keep");
}

#[test]
fn changed_bytes_with_restored_mtime_invalidate_the_entire_selection() {
    let dir = tempdir().unwrap();
    let first = dir.path().join("first");
    let second = dir.path().join("second");
    fs::write(&first, b"keep").unwrap();
    fs::write(&second, b"before").unwrap();
    let paths = vec![first.clone(), second.clone()];
    let preview = run("hash-preview", paths.clone(), None).unwrap();
    let modified = fs::metadata(&second).unwrap().modified().unwrap();
    fs::write(&second, b"after!").unwrap();
    File::options()
        .write(true)
        .open(&second)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    assert_eq!(fs::metadata(&second).unwrap().modified().unwrap(), modified);
    assert!(run("hash-write", paths, Some(preview.confirmation)).is_err());
    assert_eq!(fs::read(first).unwrap(), b"keep");
    assert_eq!(fs::read(second).unwrap(), b"after!");
}

#[test]
fn later_file_changed_during_the_pass_is_kept() {
    let dir = tempdir().unwrap();
    fs::write(dir.path().join("file"), b"one").unwrap();
    let path = platform::locate(&dir.path().join("file")).unwrap();
    let mut plan = Plan::default();
    let job = Job::untracked();
    plan.add(&job, 0, &path).unwrap();
    let modified = fs::metadata(&path).unwrap().modified().unwrap();
    fs::write(&path, b"two").unwrap();
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    assert!(plan.entries[0].erase(&job, &mut None).is_err());
    assert_eq!(fs::read(path).unwrap(), b"two");
}

/// A data folder beside a file of the person's, in the shape Upriv makes.
fn make_data_folder(root: &Path) {
    let store = root.join(".upriv/vaults/photos/store/header");
    fs::create_dir_all(&store).unwrap();
    fs::write(store.join("vault.header"), b"header").unwrap();
    fs::write(
        root.join(".upriv/app_settings.toml"),
        b"format_version = 99",
    )
    .unwrap();
    let saves = root.join("upriv-backups/photos/saves");
    fs::create_dir_all(&saves).unwrap();
    fs::write(saves.join("backup.zip"), b"zip").unwrap();
    fs::write(root.join(".upriv-data-folders.toml"), b"list").unwrap();
    fs::write(root.join("README.md"), b"text").unwrap();
}

#[test]
fn a_folder_that_holds_a_data_folder_goes_with_it_and_says_so() {
    let _slot = crate::test_support::data_folder_job_lock();
    let dir = tempdir().unwrap();
    let copy = dir.path().join("copy");
    make_data_folder(&copy);
    let (preview, report) = erase("copy", vec![copy.clone()]);
    let places: Vec<_> = preview
        .upriv
        .iter()
        .map(|at| at.relative.as_str())
        .collect();
    assert_eq!(places, [".upriv", "upriv-backups"]);
    assert_eq!((report.removed, report.failures.len()), (5, 0));
    assert!(!copy.exists());
}

#[test]
fn a_single_file_of_a_vault_goes_and_says_so() {
    let _slot = crate::test_support::data_folder_job_lock();
    let dir = tempdir().unwrap();
    make_data_folder(dir.path());
    let header = dir
        .path()
        .join(".upriv/vaults/photos/store/header/vault.header");
    let (preview, report) = erase("header", vec![header.clone()]);
    assert_eq!(preview.upriv.len(), 1);
    assert_eq!(report.removed, 1);
    assert!(!header.exists());
}

#[test]
fn the_data_folder_in_use_stays_and_the_rest_goes() {
    let _turn = crate::session::lock_table(&crate::paths::ENV_LOCK);
    let _slot = crate::test_support::data_folder_job_lock();
    let dir = tempdir().unwrap();
    let active = dir.path().join("active");
    make_data_folder(&active);
    crate::vault::data_folder_entered(&active);
    let settings = active.join(".upriv/app_settings.toml");
    let (preview, report) = erase("active", vec![active.clone(), settings.clone()]);
    let again = run("active-again", vec![active.clone()], None).unwrap();
    crate::vault::forget_data_folder_in_use();
    assert_eq!((again.entries, again.failures.len()), (0, 1));
    let held = Reason::InUseByUpriv;
    assert_eq!(stays(&preview), [(".upriv", held), ("", held)]);
    assert_eq!(stays(&report), stays(&preview));
    assert_eq!(report.removed, 3);
    assert_eq!(fs::read(settings).unwrap(), b"format_version = 99");
    assert!(!active.join("upriv-backups").exists());
}

#[test]
fn a_data_folder_another_upriv_has_open_stays() {
    let _slot = crate::test_support::data_folder_job_lock();
    let dir = tempdir().unwrap();
    let copy = dir.path().join("copy");
    make_data_folder(&copy);
    let lock = copy.join(".upriv/runtime/photos.lock");
    let held = crate::lockfile::held_by_another_process(&lock);
    let paths = vec![copy.clone(), copy.join(".upriv/app_settings.toml")];
    let preview = run("elsewhere", paths, None).unwrap();
    let in_use = Reason::InUseByUpriv;
    assert_eq!(stays(&preview), [(".upriv", in_use), ("", in_use)]);
    drop(held);
    let (_, report) = erase("elsewhere-free", vec![copy.clone()]);
    assert!(report.failures.is_empty() && !copy.exists());
}

#[test]
fn while_a_data_folder_is_copied_only_the_upriv_folder_stays() {
    let _slot = crate::test_support::data_folder_job_lock();
    let dir = tempdir().unwrap();
    let copy = dir.path().join("copy");
    make_data_folder(&copy);
    let _export = DataFolderJobGuard::enter(dir.path(), DataFolderJob::Export).unwrap();
    let preview = run("copied", vec![copy], None).unwrap();
    assert_eq!(stays(&preview), [(".upriv", Reason::InUseByUpriv)]);
}

#[test]
fn a_folder_with_an_upriv_backups_in_it_says_so() {
    let dir = tempdir().unwrap();
    for (drive, name, holds) in [
        ("a", "Upriv-Backups", true),
        ("b", "upriv-backups", true),
        ("c", "my-upriv-backups", false),
        ("d", "upriv-photos-backups", false),
    ] {
        let drive = dir.path().join(drive);
        fs::create_dir_all(drive.join(name).join("photos")).unwrap();
        fs::write(drive.join(name).join("photos/backup.zip"), b"zip").unwrap();
        let preview = run(&format!("holds-{name}"), vec![drive], None).unwrap();
        assert_eq!(preview.upriv.len(), usize::from(holds), "{name}");
    }
}

#[test]
fn an_item_met_again_under_another_path_is_looked_at_once_the_pass_ends() {
    let dir = tempdir().unwrap();
    fs::write(dir.path().join("file"), b"data").unwrap();
    let path = platform::locate(&dir.path().join("file")).unwrap();
    let mut plan = Plan::default();
    let job = Job::untracked();
    plan.add(&job, 0, &path).unwrap();
    plan.paths.clear();
    plan.add(&job, 1, &path).unwrap();
    assert_eq!((plan.entries.len(), plan.files), (1, 1));
    assert_eq!(plan.twins, [(1, path, false)]);
}

#[test]
fn a_phones_documents_are_one_place_under_both_their_names() {
    let place = "primary/documents/upriv/.upriv";
    for id in [
        "primary%3ADocuments%2FUpriv%2F.upriv",
        "home%3AUpriv%2F.upriv",
    ] {
        assert_eq!(document_place(id), Path::new(place));
    }
    assert!(document_place("home%3AUpriv").starts_with(document_place("home%3A")));
    assert_eq!(
        document_place("1A2B-3C4D%3Ahome"),
        Path::new("1a2b-3c4d/home")
    );
}

#[test]
fn a_backup_a_copy_reads_stays() {
    let _slot = crate::test_support::data_folder_job_lock();
    let dir = tempdir().unwrap();
    let zip = dir.path().join("backup.zip");
    fs::write(&zip, b"zip").unwrap();
    let held = crate::session::BackupReadGuard::enter(dir.path(), vec![zip.clone()]).unwrap();
    let report = run("held-zip", vec![zip.clone()], None).unwrap();
    assert_eq!(stays(&report), [("", Reason::InUseByUpriv)]);
    drop(held);
    let (_, report) = erase("free-zip", vec![zip.clone()]);
    assert_eq!(report.removed, 1);
    assert!(!zip.exists());
}
