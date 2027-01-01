//! What a crash, a kill, or a power cut leaves behind from a job, and the
//! cleanup at the next launch.
//!
//! A job that writes a file outside the vault (a vault export, a backup
//! export, the data-folder zip) records that file in `state.json` before its
//! first byte, except readable exports to picked trees, which only track ownership in RAM.
//! A create, and an import that copies a vault, records its new
//! vault before it writes the vault's store. A job that ends forgets its record.
//! [`sweep_unfinished`] clears what is still recorded: it removes each
//! proven unfinished file, overwriting a plain-text one first on a thread of its own,
//! and deletes each vault whose create or copy never finished, which holds
//! nothing to keep.
//!
//! An import that fills a whole new vault marks it `[importing]` in its own
//! `vault_settings.toml` instead, from the create on, and drops the mark once every
//! file is in. One an error after files got in, a quit, or a crash cut off
//! keeps the mark and the files its seals hold: that vault is in recovery
//! until the person keeps it (an unlock) or deletes it. Nothing removes it
//! for them.

use std::io::Write as _;
use std::path::{Path, PathBuf};

use uuid::Uuid;

use crate::error::Result;
use crate::host_fs::{tree_uri_of, HostFsQuery};
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::runtime_state::{
    add_unfinished_create, add_unfinished_file, remove_unfinished_create, remove_unfinished_file,
    unfinished_create_token, unfinished_creates_here, unfinished_files_here, vault_is_live,
    UnfinishedFileRecord, UnfinishedWork,
};
use crate::session::{job_status, Job};
use crate::settings::{load_vault_settings, save_vault_settings};

use super::backup::vault_id_log_field;
use super::export_folder::PART_SUFFIX;
use super::open_close::delete_failed_import;
use super::partial::{discard_partial, is_leaving, wipe_partial_behind, PartialWork};
use super::persistence::persistence_path;

/// Marker file placed inside a new vault directory while a create or store
/// copy is still in progress. Holds the same random token recorded in
/// `state.json`; a vault without a matching regular marker file is never
/// treated as an unfinished create or deleted by the launch sweep.
pub(super) const CREATING_MARKER_FILE: &str = ".upriv-creating";

pub(super) fn creating_marker_path(vault_dir: &Path) -> PathBuf {
    vault_dir.join(CREATING_MARKER_FILE)
}

/// True when `vault_dir` holds the create/copy marker file.
pub(super) fn has_creating_marker(vault_dir: &Path) -> bool {
    creating_marker_path(vault_dir).host_exists()
}

/// Native files need crash recovery. Picked trees use live cleanup only.
pub(super) fn require_plain_export_recovery(path: &Path) -> Result<()> {
    if !plain_export_recoverable(path, crate::device::this_device().id.is_some()) {
        return Err(crate::error::UprivError::PlainExportRecoveryUnavailable);
    }
    Ok(())
}

fn plain_export_recoverable(path: &Path, device_known: bool) -> bool {
    tree_uri_of(path).is_some() || (device_known && !crate::host_fs::is_bridge_path(path))
}

/// Reserve once, then write recovery evidence before handing out the handle.
pub(super) fn reserve_file(
    root: &DataFolder,
    work: UnfinishedWork,
    partial: &Path,
    job: &Job,
) -> Result<(crate::host_fs::File, UnfinishedFileRecord)> {
    use crate::runtime_state::PartialIdentity;
    use std::io::{Error, ErrorKind};
    if partial.to_str().is_none() {
        return Err(Error::from(ErrorKind::InvalidInput).into());
    }
    let stored = crate::paths::stored::stored_here(&crate::host_fs::path_text(partial))?;
    let tree = tree_uri_of(partial);
    let plain = work == UnfinishedWork::PlainExport;
    if plain {
        require_plain_export_recovery(partial)?;
    }
    let parent = PartialIdentity::parent_of(partial)?;
    let mut options = crate::host_fs::OpenOptions::new();
    options.write(true).create_new(true);
    if !plain {
        options.shared();
    }
    let file = options.open(partial)?;
    let mut record = UnfinishedFileRecord::written_here(work, stored, tree, job.id().to_string());
    let saved = (|| {
        let proof = PartialIdentity::in_parent(parent, &file)?;
        record.identity = Some(proof);
        if !record.owns(partial) {
            return Err(Error::from(ErrorKind::InvalidData).into());
        }
        if record.plain_tree_export() {
            return Ok(());
        }
        add_unfinished_file(root, record.clone())
    })();
    if let Err(error) = saved {
        // A transient metadata error may clear. Only roll back the empty
        // reservation if the open handle and the path still agree.
        if PartialIdentity::in_parent(parent, &file).is_ok_and(|proof| proof.matches(partial)) {
            let _ = crate::host_fs::remove_file(partial);
        }
        return Err(error);
    }
    Ok((file, record))
}

pub(super) fn forget_file(root: &DataFolder, record: &UnfinishedFileRecord) {
    if !record.plain_tree_export() {
        let _ = remove_unfinished_file(root, record);
    }
}

/// Mark the new vault folder `vault_dir` and record `vault_id` before a create
/// or store copy writes its store: the vault is not whole until the create or
/// copy lands and drops both the marker and the record. The folder's name goes
/// to the disk here, so a power cut after that never takes a whole vault, and
/// the marker before the record that names it, so the record finds it.
pub(super) fn record_import(root: &DataFolder, vault_id: &str, vault_dir: &Path) -> Result<String> {
    crate::paths::sync_dir(&root.vaults_dir())?;
    let token = Uuid::new_v4().simple().to_string();
    let marker = creating_marker_path(vault_dir);
    let mut file = crate::host_fs::File::create(&marker)?;
    file.write_all(token.as_bytes())?;
    file.sync_all()?;
    drop(file);
    crate::paths::sync_dir(vault_dir)?;
    if let Err(error) = add_unfinished_create(root, vault_id, &token) {
        let _ = crate::host_fs::remove_file(&marker);
        return Err(error);
    }
    Ok(token)
}

/// The vault is whole, or gone. Drops the creating marker (if still present as
/// a regular file) and removes the `state.json` record.
pub(super) fn forget_import(root: &DataFolder, vault_id: &str, vault_dir: &Path) {
    let marker = creating_marker_path(vault_dir);
    if crate::host_fs::symlink_metadata(&marker).is_ok_and(|meta| meta.is_file()) {
        let _ = crate::host_fs::remove_file(&marker);
    }
    let _ = remove_unfinished_create(root, vault_id);
}

fn has_matching_creating_marker(vault_dir: &Path, token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    if !crate::host_fs::symlink_metadata(vault_dir).is_ok_and(|meta| meta.is_dir()) {
        return false;
    }
    let marker = creating_marker_path(vault_dir);
    if !crate::host_fs::symlink_metadata(&marker).is_ok_and(|meta| meta.is_file()) {
        return false;
    }
    crate::host_fs::read_to_string(&marker).is_ok_and(|raw| raw.trim() == token)
}

fn vault_has_backups(vault_dir: &Path) -> bool {
    let backups = crate::paths::default_backup_folder(vault_dir);
    crate::host_fs::read_dir(&backups).is_ok_and(|mut entries| entries.next().is_some())
}

fn vault_has_persistence(vault_dir: &Path) -> bool {
    persistence_path(vault_dir).host_exists()
}

/// True only when `vault_dir` holds a regular `.upriv-creating` marker
/// matching `token`, has no `persistence.json` yet, and has no backups.
/// Prevents an unauthenticated `state.json` edit or stale synced state from
/// flagging or deleting an existing vault.
pub(crate) fn vault_creating_matches(vault_dir: &Path, token: &str) -> bool {
    has_matching_creating_marker(vault_dir, token)
        && !vault_has_persistence(vault_dir)
        && !vault_has_backups(vault_dir)
}

/// True when `vault_id` is recorded as an unfinished create or store copy in
/// `state.json` AND `vault_dir` still carries its matching creating marker with
/// no completed persistence or backups.
pub(crate) fn vault_creating_unfinished(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
) -> bool {
    unfinished_create_token(root, vault_id)
        .is_some_and(|token| vault_creating_matches(vault_dir, &token))
}

/// Something holds the vault `vault_id` at `vault_dir` now: its session is
/// open in this process, a create, an unlock, or other work on it runs here
/// (an export, the data folder's copy), or another Upriv holds its lock. A
/// vault an import marked or recorded that none of these holds is one a quit
/// or a crash cut off; one that is held is never taken for cut off.
pub(crate) fn import_running(root: &DataFolder, vault_id: &str, vault_dir: &Path) -> bool {
    vault_is_live(root, vault_id) || crate::session::is_vault_preparing_at(vault_dir)
}

/// The import of `vault_id` has every file in: drop the vault's
/// `[importing]` mark, once more when the write fails. A mark that stays
/// shows the vault in recovery, where an unlock keeps it.
pub(super) fn end_import_mark(root: &DataFolder, vault_id: &str) {
    let Ok(vault_dir) = root.vault_dir(vault_id) else {
        return;
    };
    let dropped = (0..2).any(|_| {
        crate::session::with_vault_dir_lock(&vault_dir, || {
            let mut settings = load_vault_settings(&vault_dir)?;
            if settings.importing.take().is_some() {
                save_vault_settings(&vault_dir, &settings)?;
            }
            Ok(())
        })
        .is_ok()
    });
    if !dropped {
        let fields: Vec<_> = vault_id_log_field(vault_id).into_iter().collect();
        log_event(LogLevel::Warn, "vault_import_mark_kept", &fields);
    }
}

/// How the log names the removal of an unfinished file of `work`.
pub(super) fn partial_work(work: UnfinishedWork) -> PartialWork {
    match work {
        UnfinishedWork::VaultExport | UnfinishedWork::PlainExport => PartialWork::VaultExport,
        UnfinishedWork::BackupExport => PartialWork::BackupExport,
        UnfinishedWork::DataFolderExport => PartialWork::DataFolderExport,
    }
}

/// What [`sweep_unfinished`] did.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct SweepOutcome {
    /// A partial cannot be identified safely after a restart. Its file stays
    /// and its record goes, so it is told once.
    pub needs_review: bool,
    /// The vaults whose create or store copy never finished that it deleted,
    /// by id.
    pub removed_vaults: Vec<String>,
    /// Interrupted imports whose backup publication could not be confirmed.
    pub unconfirmed_backups: Vec<String>,
}

/// Clear what a crash left: delete each vault whose create or store copy
/// never finished, then remove each unfinished file this computer recorded.
/// Whatever cannot be removed keeps its record for the next launch, except a
/// file nothing proves is Upriv's: it stays, told once.
pub fn sweep_unfinished(root: &DataFolder) -> Result<SweepOutcome> {
    let mut outcome = SweepOutcome::default();
    sweep_unfinished_vaults(root, &mut outcome)?;
    outcome.needs_review = sweep_files(root)?;
    Ok(outcome)
}

/// Each vault whose create or store copy a crash on this device cut off holds
/// nothing to keep: it is removed, but only when its folder still carries the
/// matching creating marker and has neither `persistence.json` nor backups. A
/// vault an import was filling has its own `[importing]` mark instead and
/// stays, in recovery, for the person.
fn sweep_unfinished_vaults(root: &DataFolder, outcome: &mut SweepOutcome) -> Result<()> {
    for record in unfinished_creates_here(root)? {
        let vault_id = record.vault_id;
        let vault_dir = root.vault_dir(&vault_id)?;
        // A create running in this process, or in another Upriv on the same
        // data folder, is not a leftover.
        if import_running(root, &vault_id, &vault_dir) {
            continue;
        }
        let fields: Vec<_> = vault_id_log_field(&vault_id).into_iter().collect();
        if has_matching_creating_marker(&vault_dir, &record.token) {
            // Never discard the recovery record when the two locations
            // disagree about completion. A later sweep can retry safely.
            if !vault_has_persistence(&vault_dir) && vault_has_backups(&vault_dir) {
                continue;
            }
            // Persistence commits the store. A crash may still have left
            // the backups beside their destination, or their marker inside it.
            if super::carried_backups::recover_staged(root, &vault_id, &record.token).is_err() {
                outcome.unconfirmed_backups.push(vault_id.clone());
                log_event(
                    LogLevel::Warn,
                    "vault_import_unfinished_recovery_failed",
                    &fields,
                );
                continue;
            }
            if vault_has_persistence(&vault_dir)
                && !super::carried_backups::external_backups_confirmed(root, &vault_id, &vault_dir)
            {
                outcome.unconfirmed_backups.push(vault_id.clone());
            }
        }
        if !vault_dir.host_exists() {
            let _ = remove_unfinished_create(root, &vault_id);
            continue;
        }
        // Cut off before its first file: with nothing in the folder there is
        // no vault to protect, whatever its marker says.
        let nothing_made = super::vault_folder_is_free(&vault_dir);
        if !nothing_made && !vault_creating_matches(&vault_dir, &record.token) {
            // Either the vault finished creating before a crash dropped the
            // record, or `state.json` names a vault that is not an unfinished
            // create/copy. Never delete it; drop the stale marker (if it
            // matches this record) and forget the record.
            if has_matching_creating_marker(&vault_dir, &record.token) {
                let _ = crate::host_fs::remove_file(creating_marker_path(&vault_dir));
            }
            let _ = remove_unfinished_create(root, &vault_id);
            log_event(LogLevel::Warn, "vault_import_unfinished_skipped", &fields);
            continue;
        }
        // A deleted vault forgets its record.
        match delete_failed_import(root, &vault_id) {
            Ok(()) => {
                log_event(LogLevel::Info, "vault_import_unfinished_removed", &fields);
                outcome.removed_vaults.push(vault_id);
            }
            Err(_) => log_event(
                LogLevel::Warn,
                "vault_import_unfinished_remove_failed",
                &fields,
            ),
        }
    }
    Ok(())
}

fn sweep_files(root: &DataFolder) -> Result<bool> {
    let mut needs_review = false;
    for record in unfinished_files_here(root)? {
        if job_status(&record.job).is_some() {
            continue;
        }
        // `state.json` is only trusted to name a file this app wrote.
        if !record.path.ends_with(PART_SUFFIX) {
            remove_unfinished_file(root, &record)?;
            continue;
        }
        // Storage-access providers cannot prove the parent identity after restart.
        let Some(proof) = record.identity.as_ref().filter(|_| record.tree.is_none()) else {
            remove_unfinished_file(root, &record)?;
            needs_review = true;
            continue;
        };
        let Some(expanded) = crate::paths::stored::expand_here(&record.path) else {
            continue;
        };
        let path = &crate::host_fs::exact_path(Path::new(&expanded));
        if !path.is_absolute() || is_leaving(path) || record.tree != tree_uri_of(path) {
            continue;
        }
        if !record.owns(path) {
            if proof.absent(path) {
                remove_unfinished_file(root, &record)?;
            }
            continue;
        }
        let work = partial_work(record.work);
        if record.work == UnfinishedWork::PlainExport {
            // The wipe forgets the record once the file is gone.
            wipe_partial_behind(root, path, work, &record);
            continue;
        }
        if discard_partial(path, work) {
            remove_unfinished_file(root, &record)?;
        }
    }
    Ok(needs_review)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;
    use crate::runtime_state::{load_runtime_state, save_runtime_state};
    use crate::test_support::{data_folder_with, test_job_id, FAST_KDF};

    fn record(
        path: &Path,
        work: UnfinishedWork,
        tree: Option<&str>,
        job: &str,
    ) -> UnfinishedFileRecord {
        let mut record = UnfinishedFileRecord::written_here(
            work,
            path.to_string_lossy().into_owned(),
            tree.map(str::to_string),
            job.into(),
        );
        record.identity = crate::host_fs::File::open(path)
            .ok()
            .and_then(|file| crate::runtime_state::PartialIdentity::capture(path, &file).ok());
        record
    }

    #[test]
    fn a_readable_export_to_a_native_folder_needs_a_known_device() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(plain_export_recoverable(tmp.path(), true));
        assert!(!plain_export_recoverable(tmp.path(), false));
    }

    #[test]
    fn a_partial_without_durable_proof_stays_and_is_told_once() {
        let (tmp, root) = data_folder_with(&[]);
        let path = tmp.path().join("copy.zip.upriv-part");
        std::fs::write(&path, b"zip").unwrap();
        let mut pending = record(&path, UnfinishedWork::VaultExport, None, "ended");
        pending.identity = None;
        add_unfinished_file(&root, pending).unwrap();
        assert!(sweep_unfinished(&root).unwrap().needs_review);
        assert_eq!(std::fs::read(path).unwrap(), b"zip");
        assert!(unfinished_files_here(&root).unwrap().is_empty());
        assert!(!sweep_unfinished(&root).unwrap().needs_review);
    }

    #[test]
    fn a_missing_file_is_only_settled_in_its_original_directory() {
        let (tmp, root) = data_folder_with(&[]);
        let dir = tmp.path().join("drive");
        let away = tmp.path().join("away");
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("copy.zip.upriv-part");
        std::fs::write(&path, b"zip").unwrap();
        let original = record(&path, UnfinishedWork::VaultExport, None, "ended");
        add_unfinished_file(&root, original).unwrap();
        std::fs::rename(&dir, &away).unwrap();
        std::fs::create_dir(&dir).unwrap();
        sweep_unfinished(&root).unwrap();
        assert_eq!(unfinished_files_here(&root).unwrap().len(), 1);
        std::fs::remove_dir(&dir).unwrap();
        std::fs::rename(&away, &dir).unwrap();
        std::fs::rename(&path, dir.join("copy.zip")).unwrap();
        sweep_unfinished(&root).unwrap();
        assert!(unfinished_files_here(&root).unwrap().is_empty());
    }

    #[test]
    fn a_replacement_is_never_wiped_or_forgotten() {
        let (tmp, root) = data_folder_with(&[]);
        let path = tmp.path().join("Notes.zip.upriv-part");
        crate::host_fs::write(&path, b"original").unwrap();
        let original = record(&path, UnfinishedWork::PlainExport, None, "stopped");
        add_unfinished_file(&root, original.clone()).unwrap();
        std::fs::rename(&path, tmp.path().join("moved")).unwrap();
        crate::host_fs::write(&path, b"replacement").unwrap();
        sweep_unfinished(&root).unwrap();
        crate::vault::wait_for_partials();
        assert_eq!(crate::host_fs::read(&path).unwrap(), b"replacement");
        assert_eq!(unfinished_files_here(&root).unwrap(), vec![original]);
    }

    #[test]
    fn a_sweep_wipes_a_plain_text_leftover_and_forgets_it() {
        let (tmp, root) = data_folder_with(&[]);
        let partial = tmp.path().join("Notes.zip.upriv-part");
        crate::host_fs::write(&partial, b"readable").unwrap();
        #[cfg(unix)]
        let kept = crate::test_support::keep_file(&partial);
        add_unfinished_file(
            &root,
            record(&partial, UnfinishedWork::PlainExport, None, "ended-job"),
        )
        .unwrap();

        assert_eq!(sweep_unfinished(&root).unwrap(), SweepOutcome::default());
        // The sweep answers at once; the wipe forgets the record when done.
        crate::vault::wait_for_partials();
        assert!(!partial.host_exists());
        #[cfg(unix)]
        assert_ne!(kept.read(), b"readable");
        assert!(load_runtime_state(&root)
            .unwrap()
            .unfinished_files
            .is_empty());
    }

    #[test]
    fn a_record_that_does_not_read_wipes_nothing() {
        let (tmp, root) = data_folder_with(&[]);
        let partial = tmp.path().join("Notes.zip.upriv-part");
        crate::host_fs::write(&partial, b"readable").unwrap();
        let here = crate::device::this_device().record_key();
        let body = serde_json::json!({
            "format_version": 1,
            "vaults": {},
            "unfinished_files": [
                { "work": "a_later_work", "device": here, "path": partial.display().to_string(), "job": "ended-job" },
                { "work": "plain_export", "device": here, "path": partial.display().to_string() },
            ],
        });
        crate::host_fs::write(root.state_path(), body.to_string().as_bytes()).unwrap();

        assert_eq!(sweep_unfinished(&root).unwrap(), SweepOutcome::default());
        crate::vault::wait_for_partials();
        assert_eq!(crate::host_fs::read(&partial).unwrap(), b"readable");
    }

    #[test]
    fn a_sweep_removes_every_kind_of_unfinished_file() {
        let (tmp, root) = data_folder_with(&[]);
        let works = [
            UnfinishedWork::VaultExport,
            UnfinishedWork::BackupExport,
            UnfinishedWork::DataFolderExport,
        ];
        let partials: Vec<_> = works
            .iter()
            .enumerate()
            .map(|(at, work)| {
                let partial = tmp.path().join(format!("file {at}.zip.upriv-part"));
                crate::host_fs::write(&partial, b"ciphertext").unwrap();
                add_unfinished_file(&root, record(&partial, *work, None, "ended-job")).unwrap();
                partial
            })
            .collect();

        sweep_unfinished(&root).unwrap();
        assert!(partials.iter().all(|partial| !partial.host_exists()));
        assert!(load_runtime_state(&root)
            .unwrap()
            .unfinished_files
            .is_empty());
    }

    #[test]
    fn a_sweep_leaves_a_job_still_running() {
        let (tmp, root) = data_folder_with(&[]);
        let partial = tmp.path().join("Notes.zip.upriv-part");
        crate::host_fs::write(&partial, b"readable").unwrap();
        let id = test_job_id();
        let _job = Job::start(&id).unwrap();
        add_unfinished_file(
            &root,
            record(&partial, UnfinishedWork::PlainExport, None, &id),
        )
        .unwrap();

        sweep_unfinished(&root).unwrap();
        assert!(partial.host_exists());
        assert_eq!(load_runtime_state(&root).unwrap().unfinished_files.len(), 1);
    }

    #[test]
    fn a_record_only_ever_names_an_unfinished_file() {
        let (tmp, root) = data_folder_with(&[]);
        let someone_elses = tmp.path().join("Notes.zip");
        crate::host_fs::write(&someone_elses, b"finished").unwrap();
        add_unfinished_file(
            &root,
            record(
                &someone_elses,
                UnfinishedWork::VaultExport,
                None,
                "ended-job",
            ),
        )
        .unwrap();

        sweep_unfinished(&root).unwrap();
        assert_eq!(crate::host_fs::read(&someone_elses).unwrap(), b"finished");
        assert!(load_runtime_state(&root)
            .unwrap()
            .unfinished_files
            .is_empty());
    }

    #[test]
    fn files_in_an_unverifiable_tree_need_manual_review_once() {
        let (_tmp, root) = data_folder_with(&[]);
        let tree = "content://tree/primary%3ADownload";
        let first = crate::host_fs::tree_root(tree).join("A.zip.upriv-part");
        let second = crate::host_fs::tree_root(tree).join("B.zip.upriv-part");
        add_unfinished_file(
            &root,
            record(&first, UnfinishedWork::PlainExport, Some(tree), "ended-a"),
        )
        .unwrap();
        add_unfinished_file(
            &root,
            record(&second, UnfinishedWork::VaultExport, Some(tree), "ended-b"),
        )
        .unwrap();

        assert!(sweep_unfinished(&root).unwrap().needs_review);
        assert!(load_runtime_state(&root)
            .unwrap()
            .unfinished_files
            .is_empty());
        assert!(!sweep_unfinished(&root).unwrap().needs_review);
    }

    #[test]
    fn a_record_from_another_device_waits_for_that_device() {
        let (tmp, root) = data_folder_with(&[]);
        let partial = tmp.path().join("Notes.zip.upriv-part");
        crate::host_fs::write(&partial, b"readable").unwrap();
        let mut state = load_runtime_state(&root).unwrap();
        state.unfinished_files.push(UnfinishedFileRecord {
            device: "3e301fc022fc5185e12822bc2a251f64".into(),
            ..record(&partial, UnfinishedWork::PlainExport, None, "ended-job")
        });
        save_runtime_state(&root, &state).unwrap();

        sweep_unfinished(&root).unwrap();
        assert!(partial.host_exists());
    }

    fn sample_settings(id: &str) -> crate::settings::VaultSettings {
        toml::from_str(&format!(
            r#"
[vault]
id = "{id}"
display_name = "Notes"
order = 1
[storage]
mode = "encrypted"
"#
        ))
        .expect("settings")
    }

    fn create_notes(root: &DataFolder) {
        crate::vault::create_vault(root, sample_settings("notes"), b"pass-word-ok", FAST_KDF)
            .unwrap();
    }

    /// Simulates a create or store copy cut off mid-flight: `vault_settings.toml` and
    /// `store/` exist, `persistence.json` has not landed yet, and both the
    /// creating marker and the `state.json` record remain.
    fn cut_off_create(root: &DataFolder) -> PathBuf {
        create_notes(root);
        let dir = root.vault_dir("notes").unwrap();
        crate::host_fs::remove_file(persistence_path(&dir)).unwrap();
        record_import(root, "notes", &dir).unwrap();
        dir
    }

    #[test]
    fn a_blocked_staging_cleanup_keeps_the_record_for_retry() {
        let (_tmp, root) = data_folder_with(&[]);
        let dir = cut_off_create(&root);
        let staging = super::super::carried_backups::staging_dir(&root, "notes").unwrap();
        crate::host_fs::create_dir_all_private(root.backups_folder()).unwrap();
        crate::host_fs::write(&staging, b"unrelated").unwrap();
        assert!(sweep_unfinished(&root).unwrap().removed_vaults.is_empty());
        assert!(dir.host_is_dir());
        crate::host_fs::remove_file(staging).unwrap();
        assert_eq!(
            sweep_unfinished(&root).unwrap().removed_vaults,
            vec!["notes"]
        );
    }

    #[test]
    fn a_sweep_deletes_the_vault_a_crash_cut_off_mid_import() {
        let (_tmp, root) = data_folder_with(&[]);
        let dir = cut_off_create(&root);
        assert!(dir.host_is_dir());
        // The backups its copy staged, which never joined a vault.
        let staging = super::super::carried_backups::staging_dir(&root, "notes").unwrap();
        crate::host_fs::create_dir_all_private(&staging).unwrap();
        let token = crate::host_fs::read(creating_marker_path(&dir)).unwrap();
        crate::host_fs::write(creating_marker_path(&staging), token).unwrap();
        crate::host_fs::write(staging.join("a.zip"), b"staged").unwrap();

        assert_eq!(
            sweep_unfinished(&root).unwrap().removed_vaults,
            vec!["notes"]
        );
        assert!(!dir.host_exists());
        assert!(!staging.host_exists());
        assert!(load_runtime_state(&root)
            .unwrap()
            .unfinished_creates
            .is_empty());
    }

    #[test]
    fn staging_cleanup_requires_both_markers_to_match_the_record() {
        for replace_vault_marker in [true, false] {
            let (_tmp, root) = data_folder_with(&[]);
            let dir = cut_off_create(&root);
            let staging = super::super::carried_backups::staging_dir(&root, "notes").unwrap();
            crate::host_fs::create_dir_all_private(&staging).unwrap();
            let token = crate::host_fs::read(creating_marker_path(&dir)).unwrap();
            crate::host_fs::write(creating_marker_path(&staging), token).unwrap();
            let other = if replace_vault_marker { &dir } else { &staging };
            crate::host_fs::write(creating_marker_path(other), b"different").unwrap();
            crate::host_fs::write(staging.join("unrelated"), b"keep").unwrap();
            sweep_unfinished(&root).unwrap();
            assert_eq!(
                crate::host_fs::read(staging.join("unrelated")).unwrap(),
                b"keep"
            );
        }
    }

    #[test]
    fn a_sweep_finishes_publication_on_either_side_of_the_backup_rename() {
        for renamed in [false, true] {
            let (_tmp, root) = data_folder_with(&[]);
            create_notes(&root);
            let dir = root.vault_dir("notes").unwrap();
            let token = record_import(&root, "notes", &dir).unwrap();
            let staging = super::super::carried_backups::staging_dir(&root, "notes").unwrap();
            let target = root.backups_dir("notes").unwrap();
            crate::host_fs::create_dir_all_private(&staging).unwrap();
            crate::host_fs::write(creating_marker_path(&staging), token.as_bytes()).unwrap();
            crate::host_fs::write(staging.join("a.zip"), b"staged").unwrap();
            if renamed {
                crate::host_fs::rename_unflushed(&staging, &target).unwrap();
            }
            for _ in 0..2 {
                assert!(sweep_unfinished(&root).unwrap().removed_vaults.is_empty());
                assert!(persistence_path(&dir).host_is_file());
                assert_eq!(
                    crate::host_fs::read(target.join("a.zip")).unwrap(),
                    b"staged"
                );
                assert!(!creating_marker_path(&dir).host_exists());
                assert!(!creating_marker_path(&target).host_exists());
                assert!(!staging.host_exists());
                assert!(load_runtime_state(&root)
                    .unwrap()
                    .unfinished_creates
                    .is_empty());
            }
        }
    }

    #[test]
    fn a_sweep_deletes_a_create_cut_off_before_its_settings_landed() {
        let (_tmp, root) = data_folder_with(&[]);
        let dir = root.vault_dir("notes").unwrap();
        crate::host_fs::create_dir_all(&dir).unwrap();
        record_import(&root, "notes", &dir).unwrap();

        assert_eq!(
            sweep_unfinished(&root).unwrap().removed_vaults,
            vec!["notes"]
        );
        assert!(!dir.host_exists());
        assert!(load_runtime_state(&root)
            .unwrap()
            .unfinished_creates
            .is_empty());
    }

    /// A record whose marker a power cut emptied or took: the folder holds
    /// nothing, so it goes. With anything else in it, it stays.
    #[test]
    fn a_sweep_removes_the_folder_of_a_create_that_made_nothing() {
        for mark in [None, Some("")] {
            let (_tmp, root) = data_folder_with(&[]);
            let dir = root.vault_dir("notes").unwrap();
            crate::host_fs::create_dir_all(&dir).unwrap();
            record_import(&root, "notes", &dir).unwrap();
            match mark {
                None => crate::host_fs::remove_file(creating_marker_path(&dir)).unwrap(),
                Some(cut) => crate::host_fs::write(creating_marker_path(&dir), cut).unwrap(),
            }
            assert_eq!(
                sweep_unfinished(&root).unwrap().removed_vaults,
                vec!["notes"]
            );
            assert!(!dir.host_exists());
            assert!(load_runtime_state(&root)
                .unwrap()
                .unfinished_creates
                .is_empty());
        }

        let (_tmp, root) = data_folder_with(&[]);
        let dir = root.vault_dir("notes").unwrap();
        crate::host_fs::create_dir_all(&dir).unwrap();
        record_import(&root, "notes", &dir).unwrap();
        crate::host_fs::write(creating_marker_path(&dir), "").unwrap();
        crate::host_fs::write(dir.join("theirs.txt"), "kept").unwrap();
        assert!(sweep_unfinished(&root).unwrap().removed_vaults.is_empty());
        assert_eq!(
            crate::host_fs::read(dir.join("theirs.txt")).unwrap(),
            b"kept"
        );
    }

    #[test]
    fn a_sweep_leaves_an_import_still_running_here() {
        let (_tmp, root) = data_folder_with(&[]);
        let dir = cut_off_create(&root);
        crate::vault::open_import_session(&root, "notes", b"pass-word-ok").unwrap();

        assert!(sweep_unfinished(&root).unwrap().removed_vaults.is_empty());
        assert!(dir.host_is_dir());
        assert_eq!(
            load_runtime_state(&root)
                .unwrap()
                .unfinished_creates
                .iter()
                .map(|record| record.vault_id.as_str())
                .collect::<Vec<_>>(),
            vec!["notes"]
        );
        crate::vault::abort_import_vault(&root, "notes").unwrap();
    }

    fn row(root: &DataFolder) -> crate::vault::VaultListItem {
        crate::vault::list_vaults(root).unwrap().remove(0)
    }

    /// An unlock while the folder's lock is held: a refusal that came after
    /// the lock would wait instead.
    fn unlock_behind_the_lock(root: &DataFolder) -> Result<crate::vault::VaultOpened> {
        let dir = root.vault_dir("notes").unwrap();
        crate::session::with_vault_dir_lock(&dir, || {
            Ok(crate::open_vault(root, "notes", b"pass-word-ok"))
        })
        .unwrap()
    }

    /// A vault an import was filling when a quit or a crash cut it off: the
    /// session's close sealed what got in, and the mark stays.
    fn cut_off_import(root: &DataFolder) {
        crate::create_vault_as_job(
            root,
            sample_settings("notes"),
            b"pass-word-ok",
            FAST_KDF,
            None,
            true,
            &test_job_id(),
        )
        .unwrap();
        crate::vault::open_import_session(root, "notes", b"pass-word-ok").unwrap();
        crate::vault::ingest_import_reader(
            root,
            "notes",
            "/",
            "a.txt",
            &mut &b"alpha"[..],
            5,
            &test_job_id(),
        )
        .unwrap();
        crate::close_vault(root, "notes").unwrap();
    }

    #[test]
    fn a_cut_off_create_is_removed_and_never_opens() {
        let (_tmp, root) = data_folder_with(&[]);
        cut_off_create(&root);

        let left = row(&root);
        assert_eq!(left.session, Some("deleting"));
        assert!(!left.delete_unfinished);
        assert!(!left.import_unfinished);
        assert!(matches!(
            unlock_behind_the_lock(&root),
            Err(crate::error::UprivError::VaultImportUnfinished)
        ));
    }

    #[test]
    fn a_create_still_running_is_creating() {
        let (_tmp, root) = data_folder_with(&[]);
        let dir = cut_off_create(&root);
        // What a create or a store copy holds until its vault is whole.
        let held = crate::session::PreparingGuard::enter(&dir);
        assert_eq!(row(&root).session, Some("creating"));
        drop(held);
        assert_eq!(row(&root).session, Some("deleting"));
    }

    #[test]
    fn a_new_vault_an_import_fills_is_importing_from_its_unlock_on() {
        let (_tmp, root) = data_folder_with(&[]);
        crate::create_vault_as_job(
            &root,
            sample_settings("notes"),
            b"pass-word-ok",
            FAST_KDF,
            None,
            true,
            &test_job_id(),
        )
        .unwrap();
        // The import's unlock holds the marked vault before its session exists.
        let unlocking = crate::session::PreparingGuard::enter(&root.vault_dir("notes").unwrap());
        assert_eq!(row(&root).session, Some("importing"));
        drop(unlocking);
        crate::vault::open_import_session(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(row(&root).session, Some("importing"));
        crate::vault::abort_import_vault(&root, "notes").unwrap();
    }

    #[test]
    fn an_import_still_running_is_importing_and_refuses_an_unlock() {
        let (_tmp, root) = data_folder_with(&[]);
        crate::create_vault_as_job(
            &root,
            sample_settings("notes"),
            b"pass-word-ok",
            FAST_KDF,
            None,
            true,
            &test_job_id(),
        )
        .unwrap();
        crate::vault::open_import_session(&root, "notes", b"pass-word-ok").unwrap();
        let running = row(&root);
        assert_eq!(running.session, Some("importing"));
        assert!(!running.import_unfinished);
        assert!(matches!(
            unlock_behind_the_lock(&root),
            Err(crate::error::UprivError::VaultImportUnfinished)
        ));
        crate::vault::abort_import_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_cut_off_import_is_in_recovery_until_an_unlock_keeps_it() {
        let (_tmp, root) = data_folder_with(&[]);
        cut_off_import(&root);
        let left = row(&root);
        assert_eq!(left.session, Some("recovery"));
        assert!(left.import_unfinished);
        // Nothing removes it for the person.
        assert!(sweep_unfinished(&root).unwrap().removed_vaults.is_empty());
        assert!(root.vault_dir("notes").unwrap().host_is_dir());

        let opened = crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(opened.import_kept);
        assert_eq!(row(&root).session, Some("open"));
        assert!(crate::vault::fs::fs_read_file(&root, "notes", "/a.txt").is_ok());
        crate::close_vault(&root, "notes").unwrap();

        let kept = row(&root);
        assert_eq!(kept.session, None);
        assert!(!kept.import_unfinished);
        let settings = load_vault_settings(root.vault_dir("notes").unwrap()).unwrap();
        assert_eq!(settings.importing, None);
    }

    #[test]
    fn a_wrong_password_keeps_a_cut_off_import_in_recovery() {
        let (_tmp, root) = data_folder_with(&[]);
        cut_off_import(&root);
        assert!(crate::open_vault(&root, "notes", b"not-the-password").is_err());
        assert!(row(&root).import_unfinished);
    }

    #[test]
    fn a_finished_import_is_a_vault_like_any_other() {
        let (_tmp, root) = data_folder_with(&[]);
        crate::create_vault_as_job(
            &root,
            sample_settings("notes"),
            b"pass-word-ok",
            FAST_KDF,
            None,
            true,
            &test_job_id(),
        )
        .unwrap();
        crate::vault::open_import_session(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::finish_import_session(&root, "notes", crate::vault::ImportEnd::Whole)
            .unwrap();
        let done = row(&root);
        assert_eq!(done.session, None);
        assert!(!done.import_unfinished);
        let opened = crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(!opened.import_kept);
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_complete_create_leaves_no_record() {
        let (_tmp, root) = data_folder_with(&[]);
        create_notes(&root);
        let dir = root.vault_dir("notes").unwrap();
        assert!(!creating_marker_path(&dir).host_exists());
        assert!(load_runtime_state(&root)
            .unwrap()
            .unfinished_creates
            .is_empty());
    }

    #[test]
    fn a_finished_import_leaves_no_record_to_sweep() {
        let (_tmp, root) = data_folder_with(&[]);
        let dir = root.vault_dir("notes").unwrap();
        crate::host_fs::create_dir_all(&dir).unwrap();
        record_import(&root, "notes", &dir).unwrap();
        assert!(creating_marker_path(&dir).host_exists());
        forget_import(&root, "notes", &dir);
        assert!(!creating_marker_path(&dir).host_exists());
        assert!(load_runtime_state(&root)
            .unwrap()
            .unfinished_creates
            .is_empty());
    }

    #[test]
    fn a_sweep_never_deletes_a_closed_vault_named_only_in_state_json() {
        let (_tmp, root) = data_folder_with(&[]);
        create_notes(&root);
        add_unfinished_create(&root, "notes", "forged-token").unwrap();

        // A forged `state.json` entry cannot mark a healthy vault as deleting,
        // refuse unlock, or allow `abort_import_vault` to delete it.
        assert_eq!(row(&root).session, None);
        assert!(matches!(
            crate::vault::abort_import_vault(&root, "notes"),
            Err(crate::error::UprivError::VaultNotImporting)
        ));

        assert!(sweep_unfinished(&root).unwrap().removed_vaults.is_empty());
        assert!(root.vault_dir("notes").unwrap().host_is_dir());
        assert!(load_runtime_state(&root)
            .unwrap()
            .unfinished_creates
            .is_empty());

        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_sweep_never_deletes_a_create_recorded_by_another_device() {
        let (_tmp, root) = data_folder_with(&[]);
        let dir = cut_off_create(&root);
        let mut state = load_runtime_state(&root).unwrap();
        state.unfinished_creates[0].device = "3e301fc022fc5185e12822bc2a251f64".into();
        save_runtime_state(&root, &state).unwrap();

        assert!(sweep_unfinished(&root).unwrap().removed_vaults.is_empty());
        assert!(dir.host_is_dir());
        assert_eq!(
            load_runtime_state(&root).unwrap().unfinished_creates.len(),
            1
        );
    }

    #[test]
    fn a_sweep_preserves_a_vault_whose_persistence_already_landed() {
        let (_tmp, root) = data_folder_with(&[]);
        create_notes(&root);
        let dir = root.vault_dir("notes").unwrap();
        // Simulate a crash between `save_vault_persistence` and `forget_import`.
        record_import(&root, "notes", &dir).unwrap();

        assert!(sweep_unfinished(&root).unwrap().removed_vaults.is_empty());
        assert!(dir.host_is_dir());
        assert!(!creating_marker_path(&dir).host_exists());
        assert!(load_runtime_state(&root)
            .unwrap()
            .unfinished_creates
            .is_empty());
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_sweep_never_deletes_a_vault_with_backups_even_with_matching_marker() {
        let (_tmp, root) = data_folder_with(&[]);
        let dir = cut_off_create(&root);
        let backups = crate::paths::default_backup_folder(&dir).join("rotating");
        crate::host_fs::create_dir_all(&backups).unwrap();
        crate::host_fs::write(backups.join("backup.zip"), b"zip-bytes").unwrap();

        assert!(sweep_unfinished(&root).unwrap().removed_vaults.is_empty());
        assert!(dir.host_is_dir());
        assert!(has_creating_marker(&dir));
        assert_eq!(
            load_runtime_state(&root).unwrap().unfinished_creates.len(),
            1
        );
        assert!(backups.join("backup.zip").host_is_file());
    }

    #[cfg(unix)]
    #[test]
    fn a_sweep_never_follows_a_symlinked_creating_marker() {
        let (tmp, root) = data_folder_with(&[]);
        create_notes(&root);
        let dir = root.vault_dir("notes").unwrap();
        crate::host_fs::remove_file(persistence_path(&dir)).unwrap();
        let outside = tmp.path().join("token.txt");
        std::fs::write(&outside, b"symlink-token").unwrap();
        std::os::unix::fs::symlink(&outside, creating_marker_path(&dir)).unwrap();
        add_unfinished_create(&root, "notes", "symlink-token").unwrap();

        assert!(sweep_unfinished(&root).unwrap().removed_vaults.is_empty());
        assert!(dir.host_is_dir());
    }
}
