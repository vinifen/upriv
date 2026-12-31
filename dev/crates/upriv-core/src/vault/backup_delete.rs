//! Delete backups of a closed vault, as a job (`backup_delete`, the delete
//! lane, no time limit), with the vault's Overwriting mode ([`DeleteMode`],
//! `[security] overwrite`, read when the delete starts) and the delete engine
//! (`super::erase`). Rotation sets aside and erases the old backups of a
//! close with these same steps (`super::backup`).
//!
//! The vault is held as closed-vault work, so an open waits until the delete
//! ends; a vault in recovery may delete its backups, as it may be deleted.
//!
//! 1. Every key is resolved before anything is written. A key with a record
//!    in `persistence.json` (`backups_deleting`) is a Continue, with the mode
//!    it began with; so is a set-aside zip in the data folder with no record,
//!    with `keys`. Any other key must name a backup that no copy holds (a
//!    backup export, a create from a backup).
//! 2. Under the vault folder's lock, one write of `persistence.json` records
//!    every new zip with the mode ([`record_targets`]) and takes it off the
//!    list of zips Upriv wrote; then each zip is renamed `<name>.deleting`
//!    and its folder flushed ([`set_targets_aside`]). From then on nothing
//!    reads it as a backup: the Backups window shows it as not fully deleted
//!    until it is gone.
//! 3. Outside that lock, so renaming and pinning other backups stay free, the
//!    engine erases each set-aside zip with its record's mode
//!    ([`erase_targets`]): in `keys` what opens it, with no password; in
//!    `all` that first for every zip, made durable, then every other byte.
//! 4. The records of the zips that are gone are dropped ([`drop_records`]).
//!
//! A crash or a quit at any point leaves records a Continue finishes: it
//! renames a zip not renamed yet, erases what is set aside, and drops a
//! record whose zip is gone. Delete now (`job_hurry`, or `now`) removes what
//! is not overwritten yet with no overwrite. A folder that does not answer
//! keeps its records, and the answer names it.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use crate::error::Result;
use crate::folder_list::backup_dirs::zips_dir;
use crate::folder_list::ListedRow;
use crate::folder_probe::{FolderState, FOLDER_STATUS_CHECK_LIMIT};
use crate::host_fs::HostFsQuery;
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::renames::{refused, Renames};
use crate::session::{ensure_backups_not_read, ensure_data_folder_idle, Job, JobKind};

use super::backup::{
    key_dir, locate_backup_zip, parse_backup_key, record_gone, record_places, set_aside_name,
    with_backups_settled, BackupKey,
};
use super::backup_folder::check_readable;
use super::erase::{DeleteMode, Eraser, Reach};
use super::export::{hold_closed_vault, ClosedVaultUse};
use super::persistence::{
    backup_written_at, holds_another, load_vault_persistence, update_vault_persistence,
    DeletingZip, VaultPersistence, DEFAULT_FOLDER_REF,
};
use super::release::overwrite_mode;

/// What a backup delete did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupDeleteOutcome {
    /// The zips that are gone.
    pub removed: usize,
    /// The folders that did not answer: their zips stay listed as not fully
    /// deleted.
    pub kept_folders: Vec<PathBuf>,
}

/// One zip a delete erases.
#[derive(Debug, Clone)]
pub(super) struct Target {
    /// The backup folder its record names.
    pub(super) base: PathBuf,
    /// Its record: the one on file, or the one this delete writes. Its
    /// folder is `use` until that write gives the folder in use a reference.
    pub(super) record: DeletingZip,
    /// Not on record yet: this delete records it.
    pub(super) new: bool,
}

impl Target {
    /// The folder of the zip is a folder still, and no link leads out of it.
    fn verify(&self) -> Result<()> {
        let invalid = || std::io::Error::from(std::io::ErrorKind::InvalidData);
        if !crate::host_fs::symlink_metadata(&self.base)?.is_dir() {
            return Err(invalid().into());
        }
        match crate::host_fs::symlink_metadata(zips_dir(&self.base, self.record.saved)) {
            Ok(meta) if meta.host_is_dir() && !meta.file_type().is_symlink() => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            _ => Err(invalid().into()),
        }
    }
}

/// The record of the key `parsed`, when its delete started.
fn record_of<'a>(
    saved: Option<&'a VaultPersistence>,
    parsed: &BackupKey<'_>,
) -> Option<&'a DeletingZip> {
    saved?.backups_deleting.iter().find(|deleting| {
        deleting.folder == parsed.folder
            && deleting.name == parsed.file
            && deleting.saved == parsed.saved
    })
}

/// Delete the backups `keys` of the closed vault `vault_id`, as the job
/// `job_id`, by the steps of the module documentation. The zips whose delete
/// starts now go by the vault's Overwriting mode as its `vault_settings.toml` says
/// now (the default when it does not read); a Continue goes on with the mode
/// it began with. `now` is Delete now from the start.
pub fn delete_backups(
    root: &DataFolder,
    vault_id: &str,
    keys: &[String],
    now: bool,
    job_id: &str,
) -> Result<BackupDeleteOutcome> {
    let vault_id = vault_id.trim();
    Job::run(job_id, JobKind::BackupDelete, Some(vault_id), |job| {
        // Export data folder holds every vault: say that, not that the vault
        // is busy.
        ensure_data_folder_idle(root.root())?;
        let hold = hold_closed_vault(root, vault_id, ClosedVaultUse::Backups)?;
        if now {
            job.hurry();
        }
        let mode = overwrite_mode(&hold.vault_dir);
        let away = folders_away(root, vault_id, &hold.vault_dir, keys)?;
        let targets = with_backups_settled(root, vault_id, |vault_dir| {
            let mut targets = resolve(root, vault_id, vault_dir, keys, mode, &away)?;
            if targets.iter().any(|target| target.new) {
                update_vault_persistence(vault_dir, vault_id, |persistence| {
                    record_targets(persistence, &mut targets);
                })?;
            }
            set_targets_aside(&targets)?;
            Ok(targets)
        })?;
        erase_targets(&targets, job)?;
        let removed = with_backups_settled(root, vault_id, |vault_dir| {
            drop_records(vault_dir, vault_id, &targets)
        })?;
        let continued = targets.iter().filter(|target| !target.new).count();
        log_event(
            LogLevel::Info,
            "backups_deleted",
            &[
                ("id", vault_id),
                ("count", &targets.len().to_string()),
                ("continued", &continued.to_string()),
                ("modes", &mode_counts(&targets)),
                ("now", if job.hurried() { "true" } else { "false" }),
                ("kept", &away.len().to_string()),
            ],
        );
        Ok(BackupDeleteOutcome {
            removed,
            kept_folders: away,
        })
    })
}

/// The folders of the keys whose delete started that do not answer within
/// [`FOLDER_STATUS_CHECK_LIMIT`]: they keep their records. Asked before the
/// vault folder's lock, so a drive that stopped answering holds nothing up.
fn folders_away(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
    keys: &[String],
) -> Result<Vec<PathBuf>> {
    let saved = load_vault_persistence(vault_dir)?;
    let mut asked = HashSet::new();
    let mut away = Vec::new();
    for key in keys {
        let Ok(parsed) = parse_backup_key(key) else {
            continue;
        };
        if parsed.folder == DEFAULT_FOLDER_REF || record_of(saved.as_ref(), &parsed).is_none() {
            continue;
        }
        let Ok(base) = key_dir(root, vault_id, vault_dir, saved.as_ref(), parsed.folder) else {
            continue;
        };
        if asked.insert(base.clone())
            && check_readable(&base, FOLDER_STATUS_CHECK_LIMIT) != FolderState::Ok
        {
            away.push(base);
        }
    }
    Ok(away)
}

/// Step 1: every key to a target, or the request fails before anything is
/// written. A key in a folder that is `away` is left out.
fn resolve(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
    keys: &[String],
    mode: DeleteMode,
    away: &[PathBuf],
) -> Result<Vec<Target>> {
    let saved = load_vault_persistence(vault_dir)?;
    let mut targets: Vec<Target> = Vec::new();
    for key in keys {
        let parsed = parse_backup_key(key)?;
        let base = key_dir(root, vault_id, vault_dir, saved.as_ref(), parsed.folder)?;
        if away.contains(&base) {
            continue;
        }
        if targets.iter().any(|target| {
            target.base == base
                && target.record.name == parsed.file
                && target.record.saved == parsed.saved
        }) {
            continue;
        }
        let dir = zips_dir(&base, parsed.saved);
        let (mode, new, written_at) = match record_of(saved.as_ref(), &parsed) {
            Some(record) => (record.overwrite, false, record.written_at.clone()),
            None if parsed.folder == DEFAULT_FOLDER_REF
                && dir.join(set_aside_name(parsed.file)).host_is_file() =>
            {
                (DeleteMode::Keys, true, None)
            }
            None => {
                let zip = locate_backup_zip(root, vault_id, key)?;
                ensure_backups_not_read(vault_dir, std::slice::from_ref(&zip))?;
                (mode, true, backup_written_at(&zip)?)
            }
        };
        targets.push(Target {
            base,
            record: DeletingZip {
                written_at,
                name: parsed.file.to_string(),
                folder: parsed.folder.to_string(),
                saved: parsed.saved,
                overwrite: mode,
            },
            new,
        });
    }
    Ok(targets)
}

/// Step 2, in the one write of `persistence.json` it makes: record every new
/// zip of `targets` in `persistence` and take it off the list of zips Upriv
/// wrote. A record whose folder is a row's gets a reference to that folder.
pub(super) fn record_targets(persistence: &mut VaultPersistence, targets: &mut [Target]) {
    for target in targets.iter_mut().filter(|target| target.new) {
        let record = &mut target.record;
        if ListedRow::is_key(&record.folder) {
            record.folder = persistence.folder_ref_for(&target.base, None);
        }
        // The list of written zips names a zip by its backup folder, in
        // `rotating/` or in `saves/`.
        persistence
            .backups_written
            .retain(|written| written.name != record.name || written.folder != record.folder);
        persistence.backups_deleting.push(record.clone());
    }
}

/// Step 2, once the records are on the disk: rename each zip of `targets`
/// `<name>.deleting`, then flush the renames. A zip
/// already set aside stays as it is. Another file under the name of one still
/// to rename is never taken for it.
pub(super) fn set_targets_aside(targets: &[Target]) -> Result<()> {
    let mut renames = Renames::default();
    for target in targets {
        target.verify()?;
        let [aside, zip] = record_places(&target.base, &target.record);
        if aside.host_exists() && zip.host_exists() {
            return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists).into());
        }
        if aside.host_exists() || !zip.host_is_file() {
            continue;
        }
        let written_at = target.record.written_at.as_deref();
        if written_at.is_some_and(|written_at| holds_another(&zip, written_at)) {
            return Err(std::io::Error::from(std::io::ErrorKind::InvalidData).into());
        }
        renames.rename(&zip, &aside).map_err(refused)?;
    }
    renames.flush()
}

/// Step 3: erase each zip of `targets`, set aside or not yet, with its
/// record's mode, as the job `job`. In `keys`, what opens it
/// ([`Reach::ZipPieces`]); in `all`, that first for every zip of `targets`,
/// made durable, then every other byte.
pub(super) fn erase_targets(targets: &[Target], job: &Job) -> Result<()> {
    let mut eraser = Eraser::new(job);
    for target in targets {
        target.verify()?;
        let [aside, _] = record_places(&target.base, &target.record);
        eraser.measure(&aside, Reach::ZipPieces, target.record.overwrite);
    }
    eraser.begin();
    let two = targets
        .iter()
        .any(|target| target.record.overwrite == DeleteMode::All);
    eraser.passes(two, |eraser| {
        for target in targets {
            target.verify()?;
            let [aside, _] = record_places(&target.base, &target.record);
            eraser.file(&aside, Reach::ZipPieces, target.record.overwrite)?;
        }
        Ok(())
    })
}

/// The modes the zips of `targets` go by, each with how many: `keys:2,all:1`,
/// in the order `none`, `keys`, `all`. A Continue goes on with each zip's
/// recorded mode, so one delete can erase in several.
pub(super) fn mode_counts(targets: &[Target]) -> String {
    [DeleteMode::None, DeleteMode::Keys, DeleteMode::All]
        .into_iter()
        .filter_map(|mode| {
            let count = targets
                .iter()
                .filter(|target| target.record.overwrite == mode)
                .count();
            (count > 0).then(|| format!("{}:{count}", mode.as_str()))
        })
        .collect::<Vec<_>>()
        .join(",")
}

/// Step 4: drop the record of each zip of `targets` that is gone, set aside
/// or not, then the folder references nothing names. Returns how many went.
pub(super) fn drop_records(vault_dir: &Path, vault_id: &str, targets: &[Target]) -> Result<usize> {
    let gone: Vec<&DeletingZip> = targets
        .iter()
        .filter(|target| {
            target.verify().is_ok()
                && record_gone(&target.base, &target.record)
                && target.verify().is_ok()
        })
        .map(|target| &target.record)
        .collect();
    if gone.is_empty() {
        return Ok(0);
    }
    update_vault_persistence(vault_dir, vault_id, |persistence| {
        persistence.backups_deleting.retain(|deleting| {
            !gone.iter().any(|record| {
                deleting.name == record.name
                    && deleting.folder == record.folder
                    && deleting.saved == record.saved
            })
        });
        persistence.drop_empty_folders();
    })?;
    Ok(gone.len())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    use super::*;
    use crate::error::UprivError;
    use crate::paths::observe_atomic_writes;
    use crate::session::{stop_job, PreparingGuard};
    use crate::test_support::FAST_KDF;
    use crate::test_support::{
        backup_rows, data_folder_with, exact_tempdir, quiet_settings, test_job_id,
    };
    use crate::vault::backup::{
        backup_listing, close_backup_zip, entry_key, list_backups, BackupDeletingEntry,
        WrittenBackup,
    };
    use crate::vault::{close_vault, create_vault, forget_backup_folder, open_vault};
    #[cfg(unix)]
    use {
        super::super::erase::after_first_pass,
        super::super::zip_io::store_zip_ranges,
        crate::session::hurry_job,
        crate::vault::backup::{
            locate_backup_zip, move_backups, rename_backup, save_backup, with_other_drives,
        },
    };

    #[test]
    fn a_changed_folder_or_a_conflicting_file_stops_a_delete() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("drive");
        std::fs::create_dir_all(zips_dir(&base, false)).unwrap();
        let target = Target {
            base: base.clone(),
            record: DeletingZip {
                written_at: None,
                name: "notes.zip".into(),
                folder: "f1".into(),
                saved: false,
                overwrite: DeleteMode::Keys,
            },
            new: false,
        };
        let [aside, zip] = record_places(&base, &target.record);
        std::fs::write(&zip, b"original").unwrap();
        let targets = std::slice::from_ref(&target);
        set_targets_aside(targets).unwrap();
        std::fs::write(&zip, b"replacement").unwrap();
        assert!(set_targets_aside(targets).is_err());
        assert_eq!(std::fs::read(&aside).unwrap(), b"original");
        assert_eq!(std::fs::read(&zip).unwrap(), b"replacement");
        std::fs::rename(&base, tmp.path().join("away")).unwrap();
        assert!(!record_gone(&base, &target.record));
    }

    #[cfg(unix)]
    #[test]
    fn a_zip_set_aside_under_a_name_that_may_not_be_on_the_disk_is_not_erased() {
        let (_tmp, root) = notes(&[]);
        let written = backup(&root);
        crate::paths::fail_next_name_flush_of(written.path.parent().unwrap());
        assert!(delete(&root, &[key(&written)]).is_err());
        let aside = written
            .path
            .with_file_name(set_aside_name(&file_name(&written)));
        assert!(aside.host_is_file());
        assert_eq!(deleting_rows(&root).len(), 1);
    }

    /// A delete's log line counts its zips by the mode each goes by: a
    /// Continue keeps each zip's recorded mode.
    #[test]
    fn the_log_counts_the_zips_of_each_mode() {
        let target = |mode| Target {
            base: PathBuf::from("/backups"),
            record: DeletingZip {
                written_at: None,
                name: "20260101000000-notes.zip".into(),
                folder: DEFAULT_FOLDER_REF.into(),
                saved: false,
                overwrite: mode,
            },
            new: false,
        };
        let targets = [
            target(DeleteMode::All),
            target(DeleteMode::Keys),
            target(DeleteMode::Keys),
        ];
        assert_eq!(mode_counts(&targets), "keys:2,all:1");
        assert_eq!(mode_counts(&[target(DeleteMode::None)]), "none:1");
        assert_eq!(mode_counts(&[]), "");
    }

    const PW: &[u8] = b"pass-word-ok";

    /// A data folder with the closed vault `notes`, which backs up on close
    /// to the folders `rows` (the data folder when there are none).
    /// Overwrites on this thread write zeros.
    fn notes(rows: &[&Path]) -> (tempfile::TempDir, DataFolder) {
        crate::vault::wipe::overwrite_with_zeros();
        let (tmp, root) = data_folder_with(&[]);
        let mut settings = quiet_settings("notes", "Notes");
        settings.backup.enabled = true;
        settings.backup.keep_last = 10;
        if !rows.is_empty() {
            backup_rows(&mut settings, rows);
        }
        create_vault(&root, settings, PW, FAST_KDF).unwrap();
        (tmp, root)
    }

    /// A backup of `notes` where its backups go now.
    fn backup(root: &DataFolder) -> WrittenBackup {
        close_backup_zip(root, "notes", &Job::untracked()).unwrap()
    }

    fn file_name(written: &WrittenBackup) -> String {
        written
            .path
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .to_string()
    }

    fn key(written: &WrittenBackup) -> String {
        entry_key(&written.folder, false, &file_name(written))
    }

    fn delete(root: &DataFolder, keys: &[String]) -> Result<BackupDeleteOutcome> {
        delete_backups(root, "notes", keys, false, &test_job_id())
    }

    /// `notes` lets go of data in `mode` from now on.
    fn set_mode(root: &DataFolder, mode: DeleteMode) {
        let dir = root.vault_dir("notes").unwrap();
        let mut settings = crate::settings::load_vault_settings(&dir).unwrap();
        settings.security.overwrite = mode;
        crate::settings::save_vault_settings(&dir, &settings).unwrap();
    }

    /// `bytes`, the bytes of the zip at `zip` before its delete, as a delete
    /// in `keys` leaves them: what opens it is zeros, the rest as it was.
    #[cfg(unix)]
    fn keys_zeroed(zip: &Path, bytes: &[u8]) -> Vec<u8> {
        let mut expected = bytes.to_vec();
        for (start, len) in store_zip_ranges(zip).unwrap() {
            expected[start as usize..(start + len) as usize].fill(0);
        }
        assert_ne!(expected, vec![0; bytes.len()], "the bodies stay");
        expected
    }

    fn records(root: &DataFolder) -> Vec<DeletingZip> {
        load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .map(|saved| saved.backups_deleting)
            .unwrap_or_default()
    }

    fn deleting_rows(root: &DataFolder) -> Vec<BackupDeletingEntry> {
        backup_listing(root, "notes")
            .unwrap()
            .sections
            .into_iter()
            .flat_map(|section| section.deleting)
            .collect()
    }

    fn listed_names(root: &DataFolder) -> Vec<String> {
        list_backups(root, "notes")
            .unwrap()
            .into_iter()
            .map(|entry| entry.file_name)
            .collect()
    }

    /// Cut the delete of `keys` short right after it records them: the stop
    /// then ends it after the rename, before its first overwrite. True when
    /// each zip was still under its name once its record was on disk.
    fn cut_short(root: &DataFolder, keys: &[String], zips: &[PathBuf]) -> bool {
        let job = test_job_id();
        let stop = job.clone();
        let unrenamed = Arc::new(AtomicBool::new(false));
        let seen = Arc::clone(&unrenamed);
        let zips = zips.to_vec();
        let mut calls = 0;
        // The first write a backup delete makes is its records.
        observe_atomic_writes(Some(Box::new(move || {
            calls += 1;
            if calls == 2 {
                seen.store(zips.iter().all(|zip| zip.host_is_file()), Ordering::Relaxed);
                let _ = stop_job(&stop);
            }
        })));
        let stopped = delete_backups(root, "notes", keys, false, &job);
        observe_atomic_writes(None);
        assert!(matches!(stopped, Err(UprivError::JobStopped)));
        unrenamed.load(Ordering::Relaxed)
    }

    /// An open read handle for `file`, so a test reads what the delete left in it.
    #[cfg(unix)]
    fn linked(file: &Path) -> (crate::test_support::KeptFile, Vec<u8>) {
        let kept = crate::test_support::keep_file(file);
        let before = kept.read();
        (kept, before)
    }

    /// Each mode of the vault's setting reaches what it names, with no
    /// password: in `keys`, what opens the zip, by its own positions list.
    #[cfg(unix)]
    #[test]
    fn each_mode_of_the_setting_reaches_what_it_names_and_the_zip_goes() {
        for mode in [DeleteMode::Keys, DeleteMode::All, DeleteMode::None] {
            let (_tmp, root) = notes(&[]);
            set_mode(&root, mode);
            let first = backup(&root);
            let second = backup(&root);
            let (link, before) = linked(&first.path);
            let expected = match mode {
                DeleteMode::Keys => keys_zeroed(&first.path, &before),
                DeleteMode::All => vec![0; before.len()],
                DeleteMode::None => before.clone(),
            };

            let outcome = delete(&root, &[key(&first)]).unwrap();
            assert_eq!(outcome.removed, 1, "{mode:?}");
            assert!(outcome.kept_folders.is_empty());
            assert!(!first.path.host_exists());
            assert_eq!(listed_names(&root), vec![file_name(&second)]);
            assert!(records(&root).is_empty());
            let saved = load_vault_persistence(root.vault_dir("notes").unwrap())
                .unwrap()
                .unwrap();
            assert!(!saved
                .backups_written
                .iter()
                .any(|written| written.name == file_name(&first)));
            assert_eq!(link.read(), expected, "{mode:?}");
        }
    }

    /// Delete now from the start removes the zips with no overwrite, in both
    /// modes that overwrite.
    #[cfg(unix)]
    #[test]
    fn delete_now_removes_the_zips_with_no_overwrite() {
        for mode in [DeleteMode::Keys, DeleteMode::All] {
            let (_tmp, root) = notes(&[]);
            set_mode(&root, mode);
            let written = backup(&root);
            let (link, before) = linked(&written.path);
            delete_backups(&root, "notes", &[key(&written)], true, &test_job_id()).unwrap();
            assert!(!written.path.host_exists());
            assert_eq!(link.read(), before, "{mode:?}");
        }
    }

    /// Overwrite everything reaches what opens every zip it deletes, made
    /// durable, before any other byte: cut there, each zip is set aside with
    /// only its bodies left, and Continue finishes it.
    #[cfg(unix)]
    #[test]
    fn overwrite_everything_reaches_what_opens_every_zip_before_any_other_byte() {
        let (_tmp, root) = notes(&[]);
        set_mode(&root, DeleteMode::All);
        let zips = [backup(&root), backup(&root)];
        let mut seen = Vec::new();
        for written in &zips {
            let (link, before) = linked(&written.path);
            seen.push((link, keys_zeroed(&written.path, &before)));
        }
        let at_cut = seen.clone();
        after_first_pass(move || {
            for (link, expected) in &at_cut {
                assert_eq!(&link.read(), expected);
            }
            true
        });
        let keys: Vec<String> = zips.iter().map(key).collect();
        assert!(delete(&root, &keys).is_err());
        assert_eq!(deleting_rows(&root).len(), 2);
        assert!(listed_names(&root).is_empty());

        delete(&root, &keys).unwrap();
        assert!(records(&root).is_empty());
        for (link, _) in &seen {
            assert!(link.read().iter().all(|byte| *byte == 0));
        }
    }

    /// Delete now in the second pass of Overwrite everything removes what is
    /// left at once: what opens the zip is gone, the bodies stay.
    #[cfg(unix)]
    #[test]
    fn delete_now_in_the_second_pass_leaves_the_bodies_and_nothing_that_opens() {
        let (_tmp, root) = notes(&[]);
        set_mode(&root, DeleteMode::All);
        let written = backup(&root);
        let (link, before) = linked(&written.path);
        let expected = keys_zeroed(&written.path, &before);
        let job = test_job_id();
        let hurried = job.clone();
        after_first_pass(move || {
            assert!(hurry_job(&hurried).unwrap());
            false
        });
        delete_backups(&root, "notes", &[key(&written)], false, &job).unwrap();
        assert!(records(&root).is_empty());
        assert_eq!(link.read(), expected);
    }

    #[test]
    fn deleting_backups_needs_the_vault_closed_and_a_vault_in_recovery_may() {
        let (_tmp, root) = notes(&[]);
        let written = backup(&root);
        open_vault(&root, "notes", PW).unwrap();
        assert!(matches!(
            delete(&root, &[key(&written)]),
            Err(UprivError::VaultMustBeClosed)
        ));
        close_vault(&root, "notes").unwrap();
        assert!(records(&root).is_empty(), "a refusal writes nothing");

        // A pending password change refuses work that reads the store, and
        // lets the delete of backups through.
        let store = root.vault_store_dir("notes").unwrap();
        let mut header = crate::store::load_header(&store).unwrap();
        let mut change = header.top.clone();
        // A change is written above the top block it starts from.
        change.generation += 1;
        header.change = Some(change);
        crate::store::save_header(&store, &header).unwrap();
        assert!(super::super::closed_store::change_pending(
            &root.vault_dir("notes").unwrap()
        ));
        let out = tempfile::tempdir().unwrap();
        assert!(matches!(
            crate::vault::export_store_zip(
                &root,
                "notes",
                Default::default(),
                out.path(),
                &test_job_id()
            ),
            Err(UprivError::PasswordChangeInterrupted)
        ));
        delete(&root, &[key(&written)]).unwrap();
        assert!(!written.path.host_exists());
    }

    #[test]
    fn a_second_delete_meets_the_hold_of_the_first() {
        let (_tmp, root) = notes(&[]);
        let written = backup(&root);
        let _running = PreparingGuard::enter_exclusive(&root.vault_dir("notes").unwrap()).unwrap();
        assert!(matches!(
            delete(&root, &[key(&written)]),
            Err(UprivError::VaultBusy)
        ));
        assert!(written.path.host_is_file());
    }

    #[test]
    fn a_key_that_names_no_backup_fails_before_anything_is_written() {
        let (_tmp, root) = notes(&[]);
        let written = backup(&root);
        let missing = entry_key(DEFAULT_FOLDER_REF, false, "20000101000000-notes.zip");
        assert!(matches!(
            delete(&root, &[key(&written), missing]),
            Err(UprivError::VaultPathNotFound(_))
        ));
        assert!(written.path.host_is_file());
        assert!(records(&root).is_empty());
    }

    /// Each zip whose delete starts is recorded with the mode the vault's
    /// setting says then, and a Continue keeps that mode once the setting
    /// changes.
    #[test]
    fn a_delete_records_the_mode_of_the_setting_and_continue_keeps_it() {
        let (_tmp, root) = notes(&[]);
        set_mode(&root, DeleteMode::None);
        let written = backup(&root);
        cut_short(&root, &[key(&written)], std::slice::from_ref(&written.path));
        assert_eq!(records(&root)[0].overwrite, DeleteMode::None);
        assert_eq!(deleting_rows(&root)[0].mode, DeleteMode::None);

        set_mode(&root, DeleteMode::All);
        delete(&root, &[key(&written)]).unwrap();
        assert!(records(&root).is_empty());
        let aside = written
            .path
            .with_file_name(set_aside_name(&file_name(&written)));
        assert!(!aside.host_exists());
    }

    #[cfg(unix)]
    #[test]
    fn the_record_comes_before_the_rename_and_the_rename_before_the_overwrite() {
        let (_tmp, root) = notes(&[]);
        let written = backup(&root);
        let other = backup(&root);
        let (link, before) = linked(&written.path);
        let expected = keys_zeroed(&written.path, &before);

        let unrenamed = cut_short(&root, &[key(&written)], std::slice::from_ref(&written.path));
        assert!(unrenamed, "the record is on disk before the rename");
        let aside = written
            .path
            .with_file_name(set_aside_name(&file_name(&written)));
        assert!(aside.host_is_file());
        assert_eq!(link.read(), before, "nothing overwritten");
        assert_eq!(records(&root).len(), 1);

        // It is no backup now: listed apart, and nothing else reaches it.
        assert_eq!(listed_names(&root), vec![file_name(&other)]);
        let rows = deleting_rows(&root);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].key, key(&written));
        assert_eq!(rows[0].mode, DeleteMode::Keys);
        assert_eq!(rows[0].size_bytes, before.len() as u64);
        for refused in [
            locate_backup_zip(&root, "notes", &key(&written)).map(|_| ()),
            rename_backup(&root, "notes", &key(&written), "named").map(|_| ()),
            save_backup(&root, "notes", &key(&written)),
        ] {
            assert!(matches!(refused, Err(UprivError::VaultPathNotFound(_))));
        }

        // Continue goes on with the mode it began with.
        set_mode(&root, DeleteMode::None);
        let outcome = delete(&root, &[key(&written)]).unwrap();
        assert_eq!(outcome.removed, 1);
        assert!(!aside.host_exists());
        assert!(records(&root).is_empty());
        assert!(deleting_rows(&root).is_empty());
        assert_eq!(link.read(), expected);
    }

    /// Record `written` as a delete a crash cut off before its rename.
    fn record_unrenamed(root: &DataFolder, written: &WrittenBackup, mode: DeleteMode) {
        let name = file_name(written);
        update_vault_persistence(&root.vault_dir("notes").unwrap(), "notes", |persistence| {
            persistence.backups_written.retain(|zip| zip.name != name);
            persistence.backups_deleting.push(DeletingZip {
                written_at: super::super::persistence::backup_written_at(&written.path).unwrap(),
                name: name.clone(),
                folder: written.folder.clone(),
                saved: false,
                overwrite: mode,
            });
        })
        .unwrap();
    }

    /// The original of a moved backup goes by the vault's Overwriting mode.
    #[cfg(unix)]
    #[test]
    fn a_moved_backup_leaves_its_old_drive_by_the_vaults_mode() {
        for mode in [DeleteMode::None, DeleteMode::Keys, DeleteMode::All] {
            let drive = tempfile::tempdir().unwrap();
            let (_tmp, root) = notes(&[drive.path()]);
            set_mode(&root, mode);
            let written = backup(&root);
            let bytes = crate::host_fs::read(&written.path).unwrap();
            let expected = match mode {
                DeleteMode::None => bytes.clone(),
                DeleteMode::Keys => keys_zeroed(&written.path, &bytes),
                DeleteMode::All => vec![0; bytes.len()],
            };
            let kept = crate::test_support::keep_file(&written.path);
            let target = root.backups_dir("notes").unwrap();
            let listed = list_backups(&root, "notes").unwrap().remove(0);
            with_other_drives(|| {
                move_backups(&root, "notes", &[listed.key], &target, &test_job_id())
            })
            .unwrap();

            assert!(!written.path.host_exists());
            assert!(records(&root).is_empty());
            assert_eq!(kept.read(), expected, "{mode:?}");
            let moved = list_backups(&root, "notes").unwrap();
            assert_eq!(moved.len(), 1);
            assert_eq!(crate::host_fs::read(&moved[0].path).unwrap(), bytes);
        }
    }

    /// A move cut short once the copy is whole leaves the original as an
    /// unfinished delete, which the Backups window continues.
    #[cfg(unix)]
    #[test]
    fn a_move_cut_off_while_it_overwrites_leaves_a_delete_to_continue() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = notes(&[drive.path()]);
        set_mode(&root, DeleteMode::All);
        let written = backup(&root);
        let target = root.backups_dir("notes").unwrap();
        let listed = list_backups(&root, "notes").unwrap().remove(0);
        after_first_pass(|| true);
        let keys = [listed.key];
        let moved =
            with_other_drives(|| move_backups(&root, "notes", &keys, &target, &test_job_id()));
        assert!(moved.is_err());

        assert!(!written.path.host_exists());
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 1);
        assert_eq!(records(&root).len(), 1);
        assert_eq!(delete(&root, &keys).unwrap().removed, 1);
        assert!(records(&root).is_empty());
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 1);
    }

    #[test]
    fn a_replacement_zip_does_not_inherit_an_interrupted_delete() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = notes(&[drive.path()]);
        let written = backup(&root);
        let other = backup(&root);
        record_unrenamed(&root, &written, DeleteMode::All);
        std::fs::remove_file(&written.path).unwrap();
        std::fs::rename(&other.path, &written.path).unwrap();
        assert!(delete(&root, &[key(&written)]).is_err());
        assert_eq!(listed_names(&root), vec![file_name(&written)]);
        assert!(records(&root).is_empty());
        assert!(written.path.is_file());
    }

    #[test]
    fn continue_finishes_a_delete_cut_off_before_its_rename() {
        let (_tmp, root) = notes(&[]);
        let written = backup(&root);
        record_unrenamed(&root, &written, DeleteMode::All);
        assert!(listed_names(&root).is_empty(), "no backup while recorded");
        let rows = deleting_rows(&root);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].mode, DeleteMode::All);

        let outcome = delete(&root, &[rows[0].key.clone()]).unwrap();
        assert_eq!(outcome.removed, 1);
        assert!(!written.path.host_exists());
        let aside = written
            .path
            .with_file_name(set_aside_name(&file_name(&written)));
        assert!(!aside.host_exists());
        assert!(records(&root).is_empty());
    }

    #[test]
    fn a_record_whose_zip_is_gone_goes_on_continue_and_on_a_listing() {
        let (_tmp, root) = notes(&[]);
        let first = backup(&root);
        let second = backup(&root);
        for written in [&first, &second] {
            record_unrenamed(&root, written, DeleteMode::Keys);
            crate::host_fs::remove_file(&written.path).unwrap();
        }
        let outcome = delete(&root, &[key(&first)]).unwrap();
        assert_eq!(outcome.removed, 1);
        assert_eq!(records(&root).len(), 1);
        assert!(deleting_rows(&root).is_empty());
        assert!(records(&root).is_empty(), "the listing dropped it");
    }

    #[test]
    fn a_set_aside_zip_with_no_record_in_the_data_folder_is_listed_and_finished() {
        let (_tmp, root) = notes(&[]);
        let written = backup(&root);
        let aside = written
            .path
            .with_file_name(set_aside_name(&file_name(&written)));
        crate::host_fs::replace_unflushed(&written.path, &aside).unwrap();
        let rows = deleting_rows(&root);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].mode, DeleteMode::Keys);
        assert!(listed_names(&root).is_empty());

        delete(&root, &[rows[0].key.clone()]).unwrap();
        assert!(!aside.host_exists());
        assert!(records(&root).is_empty());
    }

    #[test]
    fn a_folder_that_does_not_answer_keeps_its_records_until_it_is_forgotten() {
        let tmp = exact_tempdir();
        let drive = tmp.path().join("drive");
        crate::host_fs::create_dir_all(&drive).unwrap();
        let (_keep, root) = notes(&[&drive]);
        let written = backup(&root);
        let dir = drive.join("upriv-notes-backups");
        assert_eq!(written.path.parent(), Some(zips_dir(&dir, false).as_path()));
        cut_short(&root, &[key(&written)], std::slice::from_ref(&written.path));
        crate::host_fs::replace_unflushed(&drive, tmp.path().join("away")).unwrap();

        let outcome = delete(&root, &[key(&written)]).unwrap();
        assert_eq!(outcome.removed, 0);
        assert_eq!(outcome.kept_folders, vec![dir]);
        assert_eq!(records(&root).len(), 1);
        let rows = deleting_rows(&root);
        assert_eq!(rows.len(), 1, "still listed, with its folder away");
        assert_eq!(rows[0].size_bytes, 0);

        forget_backup_folder(&root, "notes", &written.folder).unwrap();
        assert!(records(&root).is_empty());
        assert!(deleting_rows(&root).is_empty());
        let away = tmp.path().join("away/upriv-notes-backups/rotating");
        let name = written.path.file_name().unwrap().to_str().unwrap();
        assert!(away.join(set_aside_name(name)).host_is_file());
    }

    #[test]
    fn a_zip_in_the_folder_in_use_records_that_folder_under_a_reference_of_its_own() {
        let tmp = exact_tempdir();
        let drive = tmp.path().join("drive");
        crate::host_fs::create_dir_all(&drive).unwrap();
        let (_keep, root) = notes(&[&drive]);
        // A zip of this vault there that no record names yet: one another
        // copy of the data folder wrote.
        let written = save_in_data_folder(&root);
        let dir = drive.join("upriv-notes-backups");
        let rotating = zips_dir(&dir, false);
        crate::host_fs::create_dir_all(&rotating).unwrap();
        let there = rotating.join(file_name(&written));
        crate::host_fs::copy(&written.path, &there).unwrap();
        let in_use = backup_listing(&root, "notes")
            .unwrap()
            .sections
            .into_iter()
            .find(|section| section.path == dir)
            .unwrap();
        assert_eq!(in_use.folder, "vault-1");
        let use_key = in_use.entries[0].key.clone();

        cut_short(
            &root,
            std::slice::from_ref(&use_key),
            std::slice::from_ref(&there),
        );
        let recorded = records(&root);
        assert_eq!(recorded.len(), 1);
        assert_ne!(recorded[0].folder, in_use.folder);
        let saved = load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(
            saved
                .folder(&recorded[0].folder)
                .map(|folder| folder.path.clone()),
            Some(crate::host_fs::path_text(&dir))
        );

        let key = entry_key(&recorded[0].folder, false, &file_name(&written));
        delete(&root, &[key]).unwrap();
        assert!(records(&root).is_empty());
        assert!(!there.host_exists());
    }

    /// A backup of `notes` in its data folder, whatever its list selects.
    fn save_in_data_folder(root: &DataFolder) -> WrittenBackup {
        let vault_dir = root.vault_dir("notes").unwrap();
        let mut settings = crate::settings::load_vault_settings(&vault_dir).unwrap();
        let rows = std::mem::take(&mut settings.backup.devices);
        crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();
        let written = backup(root);
        settings.backup.devices = rows;
        crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();
        written
    }
}
