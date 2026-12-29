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

#[test]
fn protected_and_overlapping_roots_are_rejected() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("file");
    fs::write(&path, b"keep").unwrap();
    assert!(run("overlap", vec![dir.path().into(), path.clone()], None).is_err());
    fs::create_dir(dir.path().join(".upriv")).unwrap();
    assert!(run("protected", vec![dir.path().into()], None).is_err());
    assert!(run("root", vec![PathBuf::from("/")], None).is_err());
    assert_eq!(fs::read(path).unwrap(), b"keep");
}

#[cfg(unix)]
#[test]
fn refuses_links_including_an_ancestor() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("secret");
    fs::write(&file, b"keep").unwrap();
    let link = dir.path().join("link");
    std::os::unix::fs::symlink(dir.path(), &link).unwrap();
    assert!(run("parent-link", vec![link.join("secret")], None).is_err());
    assert!(run("symlink", vec![link], None).is_err());
    fs::hard_link(&file, dir.path().join("other")).unwrap();
    assert!(run("hardlink", vec![file.clone()], None).is_err());
    assert_eq!(fs::read(file).unwrap(), b"keep");
}

#[test]
fn stop_does_not_unlink_the_file() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("keep");
    fs::write(&path, b"keep").unwrap();
    let mut plan = Plan::default();
    plan.visit(&Job::untracked(), 0, path.clone(), 0).unwrap();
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
    let path = dir.path().join("file");
    fs::write(&path, b"one").unwrap();
    let mut plan = Plan::default();
    let job = Job::untracked();
    plan.visit(&job, 0, path.clone(), 0).unwrap();
    fs::write(&path, b"two").unwrap();
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(plan.entries[0].stamp.modified.unwrap())
        .unwrap();
    assert!(plan.entries[0].erase(&job, &mut None).is_err());
    assert_eq!(fs::read(path).unwrap(), b"two");
}

#[test]
fn only_the_explicit_inactive_upriv_tree_can_be_erased() {
    let _slot = crate::test_support::data_folder_job_lock();
    let dir = tempdir().unwrap();
    let active = dir.path().join("active");
    let current = active.join(".upriv");
    let copy = dir.path().join("copy/.upriv");
    fs::create_dir_all(&current).unwrap();
    fs::create_dir_all(copy.join("vaults/photos/store")).unwrap();
    let header = copy.join("vaults/photos/store/vault.header");
    fs::write(&header, b"test header").unwrap();
    fs::write(current.join("settings.toml"), b"keep").unwrap();
    assert!(desktop::ensure_inactive(&current, &active).is_err());
    desktop::ensure_inactive(&copy, &active).unwrap();
    for path in [copy.parent().unwrap(), &copy.join("vaults"), &header] {
        assert!(run("implicit-tree", vec![path.into()], None).is_err());
    }
    let paths = vec![copy.clone()];
    let preview = run("explicit-tree", paths.clone(), None).unwrap();
    assert_eq!(preview.files, 1);
    assert_eq!(fs::read(&header).unwrap(), b"test header");
    let report = run("erase-tree", paths, Some(preview.confirmation)).unwrap();
    assert!(report.failures.is_empty());
    assert_eq!(report.removed, 1);
    assert!(!copy.exists());
    assert!(copy.parent().unwrap().exists());
    assert_eq!(fs::read(current.join("settings.toml")).unwrap(), b"keep");
}
