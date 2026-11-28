//! Delete vault, as a job (`vault_delete`, no time limit), with the mode the
//! person chose ([`DeleteMode`]: `none`, `keys`, or `all`) and the delete
//! engine (`super::erase`).
//!
//! 1. The delete is recorded in `config.toml` (`[deleting]`, with the mode
//!    and the outside-backups choice) and flushed. From then the vault's row
//!    is `deleting` and nothing opens or changes it
//!    ([`UprivError::VaultDeleting`]).
//! 2. A leftover plain-text folder is wiped, every byte, whatever the mode.
//! 3. The zips the vault keeps outside the data folder are read from
//!    `persistence.json`, its only record of them, and each folder that holds
//!    one to erase is asked whether it answers.
//! 4. The engine measures what it overwrites, then erases, in this order:
//!    every file of `store/data/` and `held/` (their key copies), the header
//!    and index files, the rest of `store/`, everything in `backups/`, the
//!    zips outside the data folder (those it wrote when the switch is on,
//!    and every zip whose delete did not finish), `persistence.json`,
//!    anything else in the folder, then `config.toml`, then the empty folder.
//!
//! `config.toml` goes last, once every other name is gone: at every point a
//! crash or a quit can stop the delete, the row is there, as `deleting`, and
//! starting the delete again (Continue) goes on from what is left, with the
//! choice it began with. Delete now (`job_hurry`, or `now`) removes what is
//! not overwritten yet with no overwrite. A quit stops a running delete where
//! it is; nothing goes on by itself at launch.

use std::path::{Path, PathBuf};

use crate::config::vault_config::VaultDeletingSection;
use crate::config::{
    load_app_settings_at, load_vault_config, remove_vault_from_groups, save_vault_config,
    update_app_settings, vault_config_path, VaultConfig,
};
use crate::error::{Result, UprivError};
use crate::folder_list::backup::DATA_FOLDER_BACKUPS_DIR;
#[allow(unused_imports)]
use crate::host_fs::HostFsQuery;
use crate::logging::{log_event, LogLevel};
use crate::paths::{VaultRoot, HELD_DIR_NAME, STORE_DIR_NAME};
use crate::session::{
    is_vault_backup_read_at, is_vault_closing_at, is_vault_open_at, is_vault_preparing_at,
    record_unlock_success, with_vault_dir_lock, ClosingGuard, Job, JobKind,
};
use crate::store::{DATA_DIR_NAME, HEADER_DIR_NAME, INDEX_DIR_NAME};

use super::backup::{backup_file_reach, outside_zips, OutsideZips};
use super::erase::{DeleteMode, Eraser, Reach};
use super::persistence::persistence_path;
use super::wipe::WipeOptions;

fn refuse_if_busy(vault_dir: &Path) -> Result<()> {
    if is_vault_open_at(vault_dir)
        || is_vault_closing_at(vault_dir)
        || is_vault_preparing_at(vault_dir)
        || is_vault_backup_read_at(vault_dir)
    {
        return Err(UprivError::VaultConfigBusy {
            target: "action.delete".into(),
        });
    }
    Ok(())
}

/// Refused with [`UprivError::VaultDeleting`] once a delete of the vault at
/// `vault_dir` started: its `config.toml` holds `[deleting]`.
pub(crate) fn refuse_deleting(vault_dir: &Path) -> Result<()> {
    if is_deleting(vault_dir) {
        return Err(UprivError::VaultDeleting);
    }
    Ok(())
}

/// True once a delete of the vault at `vault_dir` started.
pub(crate) fn is_deleting(vault_dir: &Path) -> bool {
    load_vault_config(vault_dir).is_ok_and(|config| config.deleting.is_some())
}

fn clear_last_opened(root: &VaultRoot, vault_id: &str) -> Result<()> {
    let loaded = match load_app_settings_at(root.root()) {
        Ok(loaded) => loaded,
        Err(UprivError::VaultRootNotFound(_)) | Err(UprivError::VaultRootIncomplete { .. }) => {
            return Ok(());
        }
        Err(error) => return Err(error),
    };
    if loaded.settings.app.last_opened_vault.trim() != vault_id {
        return Ok(());
    }
    update_app_settings(root.root(), |settings| {
        if settings.app.last_opened_vault.trim() == vault_id {
            settings.app.last_opened_vault.clear();
        }
    })
}

/// What a delete did with the backups the vault keeps outside the data
/// folder. A zip whose delete did not finish counts as one the person asked
/// to remove.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutsideBackups {
    /// The vault keeps none.
    None,
    /// The person left the zips it wrote, so they stay where they were
    /// created.
    Kept,
    Removed,
    /// A zip the person asked to remove stayed: its folder could not be
    /// reached, or the zip could not be erased.
    Failed,
}

impl OutsideBackups {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Kept => "kept",
            Self::Removed => "removed",
            Self::Failed => "failed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultDeleteOutcome {
    pub outside: OutsideBackups,
    /// The folders whose backups stay: every one holding a zip it wrote when
    /// the person kept them, and those that kept a zip the person asked to
    /// remove.
    pub folders: Vec<PathBuf>,
}

/// Delete the closed vault `vault_id`, as the job `job_id`, by the steps of
/// the module documentation, with `choice`: its mode, and whether the zips
/// it wrote outside the data folder go too (only zips on its own list; a
/// folder that cannot be reached keeps them). A delete that did not finish
/// goes on with the choice it began with. `now` is Delete now from the
/// start.
pub fn delete_vault(
    root: &VaultRoot,
    vault_id: &str,
    choice: VaultDeletingSection,
    now: bool,
    job_id: &str,
) -> Result<VaultDeleteOutcome> {
    let vault_id = vault_id.trim();
    Job::run(job_id, JobKind::VaultDelete, Some(vault_id), |job| {
        delete_as(root, vault_id, choice, now, job)
    })
}

/// Remove a vault an import made and could not finish, with what it holds:
/// the delete of [`delete_vault`] in `keys` mode, run as part of the
/// import's own work.
pub(crate) fn delete_unfinished_import(root: &VaultRoot, vault_id: &str) -> Result<()> {
    let choice = VaultDeletingSection {
        outside_backups: false,
        mode: DeleteMode::Keys,
    };
    delete_as(root, vault_id, choice, false, &Job::untracked()).map(|_| ())
}

fn delete_as(
    root: &VaultRoot,
    vault_id: &str,
    choice: VaultDeletingSection,
    now: bool,
    job: &Job,
) -> Result<VaultDeleteOutcome> {
    let vault_dir = root.vault_dir(vault_id)?;
    if !vault_dir.host_is_dir() {
        return Err(UprivError::VaultNotFound(vault_dir));
    }
    refuse_if_busy(&vault_dir)?;
    // The vault's busy mark: nothing opens it, and the data folder stays.
    let _closing = ClosingGuard::enter(&vault_dir);
    if now {
        job.hurry();
    }
    with_vault_dir_lock(&vault_dir, || {
        if is_vault_open_at(&vault_dir)
            || is_vault_preparing_at(&vault_dir)
            || is_vault_backup_read_at(&vault_dir)
        {
            return Err(UprivError::VaultConfigBusy {
                target: "action.delete".into(),
            });
        }
        super::plain::refuse_if_elsewhere(root, vault_id)?;
        let config = load_vault_config(&vault_dir)?;
        let opts = WipeOptions::from_vault_config(&config);
        release_vault(root, vault_id)?;
        let lock_path = root.runtime_lock_path(vault_id)?;
        // Hold the cross-process lock for the delete. A live flock means
        // another Upriv still has this vault open. Every refusal comes before
        // the delete is recorded, so a refused delete leaves no mark.
        let _lock = crate::lockfile::acquire_vault_lock(lock_path)?;
        let choice = mark_deleting(&vault_dir, config, choice)?;
        super::plain::clear_for_delete(root, vault_id, &vault_dir)?;
        let _ = crate::runtime_state::forget_vault(root, vault_id);
        record_unlock_success(&vault_dir);
        let outside = outside_zips(&vault_dir, choice.outside_backups);
        let kept = erase_vault(&vault_dir, opts, job, choice.mode, &outside)?;
        let outcome = outside_outcome(&outside, choice.outside_backups, kept);
        if outcome.outside != OutsideBackups::None {
            log_event(
                LogLevel::Info,
                "vault_deleted_outside_backups",
                &[("id", vault_id), ("outcome", outcome.outside.as_str())],
            );
        }
        let _ = remove_vault_from_groups(root, vault_id);
        let _ = clear_last_opened(root, vault_id);
        log_event(
            LogLevel::Info,
            "vault_deleted",
            &[
                ("id", vault_id),
                ("mode", choice.mode.as_str()),
                ("now", if job.hurried() { "true" } else { "false" }),
            ],
        );
        Ok(outcome)
    })
}

/// Record the delete in `config.toml` and flush it, unless a delete that did
/// not finish recorded it already. Returns the choice the delete goes on
/// with: the one it began with.
fn mark_deleting(
    vault_dir: &Path,
    mut config: VaultConfig,
    choice: VaultDeletingSection,
) -> Result<VaultDeletingSection> {
    if let Some(recorded) = config.deleting {
        return Ok(recorded);
    }
    config.deleting = Some(choice);
    save_vault_config(vault_dir, &config)?;
    Ok(choice)
}

/// Release what this process still holds of the vault: a recorded mount.
fn release_vault(root: &VaultRoot, vault_id: &str) -> Result<()> {
    if let Some(mount) = crate::runtime_state::load_runtime_state(root)
        .ok()
        .and_then(|state| state.vaults.get(vault_id).cloned())
        .and_then(|entry| entry.mount_point)
    {
        let path = std::path::PathBuf::from(mount);
        if crate::mount::force_unmount(&path).is_ok() {
            let _ = crate::host_fs::remove_dir(&path);
        }
    }
    Ok(())
}

/// What `keys` mode overwrites in each file of the vault folder `vault_dir`:
/// a key copy at the start of each file of `store/data/` and `held/`,
/// whatever its name; the header and index files, `persistence.json`, and
/// `config.toml` whole; the key ranges of each zip in `backups/`; nothing in
/// any other file.
fn vault_reach(vault_dir: &Path) -> impl Fn(&Path) -> Reach {
    let store = vault_dir.join(STORE_DIR_NAME);
    let key_copies = [store.join(DATA_DIR_NAME), vault_dir.join(HELD_DIR_NAME)];
    let whole = [store.join(HEADER_DIR_NAME), store.join(INDEX_DIR_NAME)];
    let whole_files = [persistence_path(vault_dir), vault_config_path(vault_dir)];
    let backups = vault_dir.join(DATA_FOLDER_BACKUPS_DIR);
    move |path: &Path| {
        if key_copies.iter().any(|dir| path.starts_with(dir)) {
            Reach::KeyCopy
        } else if whole.iter().any(|dir| path.starts_with(dir))
            || whole_files.iter().any(|file| path == file)
        {
            Reach::Whole
        } else if path.starts_with(&backups) {
            backup_file_reach(path)
        } else {
            Reach::NoKeys
        }
    }
}

/// Step 4 of the module documentation: measure, then erase in its order.
/// Returns the outside folders that kept a zip.
fn erase_vault(
    vault_dir: &Path,
    opts: WipeOptions,
    job: &Job,
    mode: DeleteMode,
    outside: &OutsideZips,
) -> Result<Vec<PathBuf>> {
    let reach = vault_reach(vault_dir);
    let store = vault_dir.join(STORE_DIR_NAME);
    let config = vault_config_path(vault_dir);
    let mut eraser = Eraser::new(opts, job);
    eraser.measure_tree(vault_dir, &reach, mode);
    outside.measure(&mut eraser, mode);
    eraser.begin();
    for dir in [
        store.join(DATA_DIR_NAME),
        vault_dir.join(HELD_DIR_NAME),
        store.join(HEADER_DIR_NAME),
        store.join(INDEX_DIR_NAME),
        store,
        vault_dir.join(DATA_FOLDER_BACKUPS_DIR),
    ] {
        eraser.tree(&dir, &reach, mode)?;
    }
    let kept = outside.erase(&mut eraser, mode)?;
    eraser.file(&persistence_path(vault_dir), Reach::Whole, mode)?;
    let rest = crate::host_fs::read_dir(vault_dir)?
        .map(|entry| entry.map(|entry| entry.path()))
        .collect::<std::io::Result<Vec<_>>>()?;
    for path in rest.iter().filter(|path| **path != config) {
        eraser.tree(path, &reach, mode)?;
    }
    // `config.toml` goes only once every other name is gone, so a removal
    // that fails keeps the `[deleting]` mark and Continue.
    eraser.settle()?;
    eraser.file(&config, Reach::Whole, mode)?;
    eraser.settle()?;
    crate::host_fs::remove_dir(vault_dir)?;
    Ok(kept)
}

/// What the delete did outside the data folder. A zip whose delete did not
/// finish counts as one the person asked to remove.
fn outside_outcome(
    outside: &OutsideZips,
    with_written: bool,
    kept: Vec<PathBuf>,
) -> VaultDeleteOutcome {
    let written = outside.written_folders();
    let (settled, folders) = if !with_written && !written.is_empty() {
        let mut folders = written;
        for dir in kept {
            if !folders.contains(&dir) {
                folders.push(dir);
            }
        }
        (OutsideBackups::Kept, folders)
    } else if !kept.is_empty() {
        (OutsideBackups::Failed, kept)
    } else if outside.has_targets() {
        (OutsideBackups::Removed, Vec::new())
    } else {
        (OutsideBackups::None, Vec::new())
    };
    VaultDeleteOutcome {
        outside: settled,
        folders,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::vault_config::VaultWipePattern;
    #[allow(unused_imports)]
    use crate::host_fs::HostFsQuery;
    use crate::store::KdfUnlockPreset;
    #[cfg(unix)]
    use crate::store::KEY_COPY_LEN;
    use crate::test_support::{quiet_config, test_job_id, vault_root_with};
    use crate::vault::{close_vault, create_vault, fs_write_file, open_vault};

    const PW: &[u8] = b"pass-word-ok";

    fn choice(mode: DeleteMode) -> VaultDeletingSection {
        VaultDeletingSection {
            outside_backups: false,
            mode,
        }
    }

    /// A data folder with the closed vault `notes` holding two files, one
    /// longer than a key copy, that overwrites with zeros.
    fn notes() -> (tempfile::TempDir, VaultRoot) {
        let (tmp, root) = vault_root_with(&[]);
        let mut config = quiet_config("notes", "Notes");
        config.security.wipe_pattern = VaultWipePattern::Zeros;
        create_vault(&root, config, PW, KdfUnlockPreset::M32).unwrap();
        open_vault(&root, "notes", PW).unwrap();
        fs_write_file(&root, "notes", "/a.txt", &[1; 10_000]).unwrap();
        fs_write_file(&root, "notes", "/b.txt", b"second").unwrap();
        close_vault(&root, "notes").unwrap();
        (tmp, root)
    }

    /// [`notes`] with one backup in its data folder (Back up now writes it
    /// to `saves/`), and that zip's path.
    #[cfg(unix)]
    fn notes_with_backup() -> (tempfile::TempDir, VaultRoot, PathBuf) {
        let (tmp, root) = notes();
        let zip = super::super::backup::save_backup_now(&root, "notes", &test_job_id())
            .unwrap()
            .entry
            .path;
        (tmp, root, zip)
    }

    fn delete(root: &VaultRoot, mode: DeleteMode, now: bool) -> Result<VaultDeleteOutcome> {
        delete_vault(root, "notes", choice(mode), now, &test_job_id())
    }

    /// A second name for each file in `files`, outside the vault, so a test
    /// reads what the delete left in their bytes, with those bytes now.
    #[cfg(unix)]
    fn linked(files: &[PathBuf], into: &Path) -> Vec<(PathBuf, Vec<u8>)> {
        crate::host_fs::create_dir_all(into).unwrap();
        files
            .iter()
            .enumerate()
            .map(|(at, file)| {
                let link = into.join(at.to_string());
                std::fs::hard_link(file, &link).unwrap();
                (link, std::fs::read(file).unwrap())
            })
            .collect()
    }

    #[cfg(unix)]
    fn blobs(root: &VaultRoot) -> Vec<PathBuf> {
        let store = root.vault_store_dir("notes").unwrap();
        crate::store::list_blobs(&store)
            .unwrap()
            .into_iter()
            .map(|(blob, _)| blob)
            .collect()
    }

    #[test]
    fn delete_removes_the_closed_vault_and_its_folder_in_every_mode() {
        for mode in [DeleteMode::None, DeleteMode::Keys, DeleteMode::All] {
            let (_tmp, root) = notes();
            let dir = root.vault_dir("notes").unwrap();
            crate::host_fs::write(dir.join("leftover.bin"), vec![7u8; 4096]).unwrap();
            let outcome = delete(&root, mode, false).unwrap();
            assert_eq!(outcome.outside, OutsideBackups::None);
            assert!(!dir.host_exists(), "{mode:?}");
            assert!(crate::vault::list_vaults(&root).unwrap().is_empty());
        }
    }

    #[cfg(unix)]
    #[test]
    fn keys_overwrites_each_key_copy_and_the_key_ranges_of_each_backup() {
        let (tmp, root, zip) = notes_with_backup();
        let ranges = super::super::zip_io::store_zip_key_ranges(&zip).unwrap();
        let blob_links = linked(&blobs(&root), &tmp.path().join("blobs"));
        let zip_link = linked(&[zip], &tmp.path().join("zips")).remove(0);
        delete(&root, DeleteMode::Keys, false).unwrap();

        for (link, before) in &blob_links {
            assert!(crate::store::read_prefix(link).is_none());
            let after = std::fs::read(link).unwrap();
            let key_copy = KEY_COPY_LEN as usize;
            assert!(after[..key_copy].iter().all(|byte| *byte == 0));
            assert_eq!(
                after[key_copy..],
                before[key_copy..],
                "the ciphertext stays"
            );
        }
        let (link, mut expected) = zip_link;
        for (start, len) in ranges {
            expected[start as usize..(start + len) as usize].fill(0);
        }
        assert_eq!(std::fs::read(link).unwrap(), expected);
    }

    #[cfg(unix)]
    #[test]
    fn all_overwrites_every_byte_and_none_leaves_every_byte() {
        let (tmp, root, zip) = notes_with_backup();
        let mut files = blobs(&root);
        files.push(zip);
        let links = linked(&files, &tmp.path().join("links"));
        delete(&root, DeleteMode::All, false).unwrap();
        for (link, _) in &links {
            assert!(std::fs::read(link).unwrap().iter().all(|byte| *byte == 0));
        }

        let (tmp, root, zip) = notes_with_backup();
        let mut files = blobs(&root);
        files.push(zip);
        let links = linked(&files, &tmp.path().join("links"));
        delete(&root, DeleteMode::None, false).unwrap();
        for (link, before) in &links {
            assert_eq!(&std::fs::read(link).unwrap(), before);
        }
    }

    #[cfg(unix)]
    #[test]
    fn delete_now_overwrites_nothing() {
        let (tmp, root) = notes();
        let links = linked(&blobs(&root), &tmp.path().join("links"));
        delete(&root, DeleteMode::Keys, true).unwrap();
        assert!(!root.vault_dir("notes").unwrap().host_exists());
        // Only the overwrite is left out: the bytes stay until the disk
        // reuses the space.
        for (link, before) in &links {
            assert_eq!(&std::fs::read(link).unwrap(), before);
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_delete_of_an_unfinished_import_overwrites_the_keys() {
        let (tmp, root) = notes();
        let links = linked(&blobs(&root), &tmp.path().join("links"));
        delete_unfinished_import(&root, "notes").unwrap();
        assert!(!root.vault_dir("notes").unwrap().host_exists());
        for (link, before) in &links {
            let after = std::fs::read(link).unwrap();
            assert!(crate::store::read_prefix(link).is_none());
            assert_eq!(
                after[KEY_COPY_LEN as usize..],
                before[KEY_COPY_LEN as usize..]
            );
        }
    }

    /// Cut the delete `notes` short right after it records itself.
    fn cut_short(root: &VaultRoot, mode: DeleteMode) {
        let job = test_job_id();
        let stop = job.clone();
        let mut calls = 0;
        // The first write a delete makes is its record in `config.toml`; the
        // stop then ends it before the first file.
        crate::paths::observe_atomic_writes(Some(Box::new(move || {
            calls += 1;
            if calls == 2 {
                let _ = crate::session::cancel_job(&stop);
            }
        })));
        let stopped = delete_vault(root, "notes", choice(mode), false, &job);
        crate::paths::observe_atomic_writes(None);
        assert!(matches!(stopped, Err(UprivError::JobCancelled)));
    }

    #[test]
    fn a_delete_cut_short_shows_as_deleting_and_continue_ends_it() {
        let (_tmp, root) = notes();
        cut_short(&root, DeleteMode::All);

        let item = crate::vault::vault_list_item(&root, "notes").unwrap();
        assert_eq!(item.session, Some("deleting"));
        assert!(item.delete_unfinished);
        assert_eq!(item.delete_mode, Some(DeleteMode::All));
        assert!(matches!(
            open_vault(&root, "notes", PW),
            Err(UprivError::VaultDeleting)
        ));
        assert!(matches!(
            crate::vault::change_vault_password(
                &root,
                "notes",
                PW,
                b"next-pass-ok",
                false,
                "",
                &test_job_id()
            ),
            Err(UprivError::VaultDeleting)
        ));
        assert!(matches!(
            crate::vault::rename_vault(&root, "notes", "Other"),
            Err(UprivError::VaultDeleting)
        ));

        delete(&root, DeleteMode::None, false).unwrap();
        assert!(!root.vault_dir("notes").unwrap().host_exists());
    }

    #[cfg(unix)]
    #[test]
    fn continue_goes_on_with_the_mode_the_delete_began_with() {
        let (tmp, root) = notes();
        let links = linked(&blobs(&root), &tmp.path().join("links"));
        cut_short(&root, DeleteMode::All);
        delete(&root, DeleteMode::None, false).unwrap();
        for (link, _) in &links {
            assert!(std::fs::read(link).unwrap().iter().all(|byte| *byte == 0));
        }
    }

    #[test]
    fn a_vault_with_no_header_or_index_deletes_in_every_mode() {
        for mode in [DeleteMode::None, DeleteMode::Keys, DeleteMode::All] {
            let (_tmp, root) = notes();
            let store = root.vault_store_dir("notes").unwrap();
            crate::host_fs::remove_dir_all(store.join(HEADER_DIR_NAME)).unwrap();
            crate::host_fs::remove_dir_all(store.join(INDEX_DIR_NAME)).unwrap();
            delete(&root, mode, false).unwrap();
            assert!(!root.vault_dir("notes").unwrap().host_exists(), "{mode:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn keys_reaches_files_by_place_whatever_their_name_or_shape() {
        let (tmp, root) = notes();
        let dir = root.vault_dir("notes").unwrap();
        let short = dir
            .join(STORE_DIR_NAME)
            .join(DATA_DIR_NAME)
            .join("zz/short.blob");
        let stray = dir.join(HELD_DIR_NAME).join("stray.bin");
        let broken = dir
            .join(DATA_FOLDER_BACKUPS_DIR)
            .join("20260101000000-notes.zip");
        for (file, len) in [(&short, 100), (&stray, 6000), (&broken, 3000)] {
            crate::host_fs::create_dir_all(file.parent().unwrap()).unwrap();
            crate::host_fs::write(file, vec![5u8; len]).unwrap();
        }
        let links = linked(&[short, stray, broken], &tmp.path().join("links"));
        delete(&root, DeleteMode::Keys, false).unwrap();

        assert_eq!(
            std::fs::read(&links[0].0).unwrap(),
            [0; 100],
            "shorter than a key copy"
        );
        let stray = std::fs::read(&links[1].0).unwrap();
        assert!(stray[..KEY_COPY_LEN as usize].iter().all(|byte| *byte == 0));
        assert!(stray[KEY_COPY_LEN as usize..].iter().all(|byte| *byte == 5));
        assert_eq!(
            std::fs::read(&links[2].0).unwrap(),
            [0; 3000],
            "a zip whose central directory does not read goes whole"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_file_that_cannot_be_written_stops_the_delete_and_keeps_its_mark() {
        use std::os::unix::fs::PermissionsExt;
        if crate::test_support::running_as_root() {
            return;
        }
        let (_tmp, root) = notes();
        let blob = blobs(&root).remove(0);
        std::fs::set_permissions(&blob, std::fs::Permissions::from_mode(0o444)).unwrap();
        assert!(delete(&root, DeleteMode::Keys, false).is_err());
        let dir = root.vault_dir("notes").unwrap();
        assert!(is_deleting(&dir));
        assert!(blob.host_is_file());

        std::fs::set_permissions(&blob, std::fs::Permissions::from_mode(0o644)).unwrap();
        delete(&root, DeleteMode::Keys, false).unwrap();
        assert!(!dir.host_exists());
    }

    #[test]
    fn an_empty_vault_folder_does_not_block_a_create_of_its_id() {
        let (_tmp, root) = vault_root_with(&[]);
        let dir = root.vault_dir("notes").unwrap();
        crate::host_fs::create_dir_all(&dir).unwrap();
        assert!(!crate::config::known_vault_ids(&root)
            .unwrap()
            .contains("notes"));
        create_vault(
            &root,
            quiet_config("notes", "Notes"),
            PW,
            KdfUnlockPreset::M32,
        )
        .unwrap();
        assert!(crate::config::load_vault_config(&dir).is_ok());
    }

    #[test]
    fn delete_refuses_when_another_process_holds_the_lock_and_leaves_no_mark() {
        let (_tmp, root) = notes();
        let lock_path = root.runtime_lock_path("notes").unwrap();
        let _lock = crate::lockfile::acquire_vault_lock(lock_path).unwrap();
        let err = delete(&root, DeleteMode::Keys, false).unwrap_err();
        assert!(matches!(err, UprivError::VaultLocked(_)));
        let dir = root.vault_dir("notes").unwrap();
        assert!(dir.host_is_dir());
        assert!(!is_deleting(&dir));
    }

    #[test]
    fn delete_refuses_while_export_or_a_change_holds_the_vault() {
        let (_tmp, root) = notes();
        let dir = root.vault_dir("notes").unwrap();
        let _hold = crate::session::PreparingGuard::enter_exclusive(&dir).expect("hold");
        let err = delete(&root, DeleteMode::Keys, false).unwrap_err();
        assert!(matches!(err, UprivError::VaultConfigBusy { .. }));
        assert!(dir.host_is_dir());
        assert!(!is_deleting(&dir));
    }

    #[test]
    fn delete_refuses_while_another_device_has_plain_text_of_the_vault() {
        let (_tmp, root) = notes();
        let laptop = crate::device::DeviceId::from_machine_id(b"laptop")
            .as_str()
            .to_string();
        let elsewhere = crate::runtime_state::PlainRecord {
            device: laptop.clone(),
            ..crate::runtime_state::PlainRecord::written_here(
                "/media/usb/upriv-unlocked/Notes".into(),
                false,
                "token".into(),
                "0123456789abcdef0123456789abcdef".into(),
            )
        };
        crate::runtime_state::adopt_plain_record(&root, "notes", elsewhere).unwrap();

        let err = delete(&root, DeleteMode::Keys, false).unwrap_err();
        assert!(matches!(
            err,
            UprivError::VaultPlainElsewhere { ref device, ref path, .. }
                if *device == laptop && path == "/media/usb/upriv-unlocked/Notes"
        ));
        assert!(root.vault_dir("notes").unwrap().host_is_dir());
        assert_eq!(
            crate::runtime_state::plain_records(&root, "notes")
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn a_recorded_delete_reads_its_mode_and_a_mode_it_does_not_know_as_keys() {
        let (_tmp, root) = notes();
        let dir = root.vault_dir("notes").unwrap();
        let path = vault_config_path(&dir);
        let toml = crate::host_fs::read_to_string(&path).unwrap();
        for (deleting, mode) in [
            ("outside_backups = true\nmode = \"all\"\n", DeleteMode::All),
            ("outside_backups = true\n", DeleteMode::Keys),
            (
                "outside_backups = true\nmode = \"shred\"\n",
                DeleteMode::Keys,
            ),
        ] {
            crate::host_fs::write(&path, format!("{toml}\n[deleting]\n{deleting}")).unwrap();
            let recorded = load_vault_config(&dir).unwrap().deleting.unwrap();
            assert_eq!(recorded.mode, mode, "{deleting}");
            assert!(recorded.outside_backups);
        }
    }
}
