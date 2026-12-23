//! The new vault an import fills: created with its `[importing]` mark, filled
//! through an import session, and closed once the mark is dropped. The
//! person's stop keeps the vault with the files that got in, and deletes it
//! when none did; either way the answer is the stop, so files the copy had
//! already failed to read can be named. A failure after files got in seals
//! them and closes the vault with its mark, so the person decides; one before
//! any file got in deletes it. A quit or a crash, whatever the import met,
//! leaves the mark with what the session sealed, and so does a session that
//! closed under the import: nothing then proves the vault empty. A vault with
//! the mark is in recovery for the person to keep or delete
//! ([`super::unfinished`]).

use crate::config::VaultConfig;
use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::session::{take_session, with_open_session, Job, JobStep};
use crate::store::{is_reserved_logical, KdfCost};

use super::create::{create_vault_with_welcome, new_vault_open_failure, NewVault};
use super::fs::fs_seal_staged_imports;
use super::open_close::{
    abandon_failed_import, close_vault, open_vault_for_ingest, CloseVaultOutcome,
};
use super::os_import::ImportUnreadable;
use super::unfinished::end_import_mark;

/// A new vault an import filled.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportedVault {
    pub id: String,
    /// Items found before the vault was made that cannot be imported, which
    /// the person chose to leave out.
    pub left_out: usize,
    /// Folders and files whose own name the vault made portable
    /// ([`crate::store::portable_name`]), counted for the toast.
    pub renamed: usize,
    /// Files the copy had already failed to read, named for the end window.
    /// A stop names the ones that had failed and does not try them again;
    /// the files it kept out are counted in `not_reached`, never named.
    pub unreadable: ImportUnreadable,
    /// The person stopped the import. The vault holds the files that got in
    /// and opens like any other. When none got in, the vault is gone and the
    /// answer is still this stop.
    pub stopped: bool,
    /// The files the stop kept out, neither in nor named: counted, for the
    /// toast and the end window. Zero when nothing counts them (an archive).
    pub not_reached: usize,
}

/// How the import that fills a new vault ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportEnd {
    /// Every file is in.
    Whole,
    /// The person stopped it; what got in stays.
    Stopped,
    /// It failed after files got in: they stay, and so does the vault's
    /// `[importing]` mark, so it reads Import not finished.
    Failed,
}

/// A failed or stopped fill may remove its own empty vault. If the
/// destination disappears or changes, even this cleanup must stay off it.
pub(super) struct ImportDestination {
    /// The vault folder.
    dir: std::path::PathBuf,
    /// Its identity ([`crate::host_fs::directory_identity`]).
    identity: Vec<u8>,
    /// The identity of its store's `data/`.
    data_identity: Vec<u8>,
}

impl ImportDestination {
    /// The vault folder of `id` and its store's `data/`, as they are now.
    pub(super) fn capture(root: &DataFolder, id: &str) -> Result<Self> {
        let dir = root.vault_dir(id)?;
        let identity = crate::host_fs::directory_identity(&dir)?;
        let data_identity = crate::host_fs::directory_identity(
            &root.vault_store_dir(id)?.join(crate::store::DATA_DIR_NAME),
        )?;
        Ok(Self {
            dir,
            identity,
            data_identity,
        })
    }

    /// Both folders are still the ones captured. When they are not, the
    /// import's session goes as a crash would ([`leave_for_recovery`]),
    /// nothing there is touched, and the failure is the answer, over a stop.
    pub(super) fn check(&self, root: &DataFolder, id: &str, job: &Job) -> Result<()> {
        if let Err(error) = self.verify() {
            leave_for_recovery(root, id);
            return job.import_write(Err(error));
        }
        Ok(())
    }

    fn verify(&self) -> Result<()> {
        let data = self
            .dir
            .join(crate::paths::STORE_DIR_NAME)
            .join(crate::store::DATA_DIR_NAME);
        if !crate::host_fs::symlink_metadata(&self.dir)?.is_dir()
            || !crate::host_fs::symlink_metadata(&data)?.is_dir()
            || self.data_identity != crate::host_fs::directory_identity(&data)?
            || self.identity != crate::host_fs::directory_identity(&self.dir)?
        {
            return Err(std::io::Error::other("import destination changed").into());
        }
        Ok(())
    }
}

/// Create the vault `config` names, fill it with `fill` (given its id) while
/// `job` runs, and close it. Once the vault is made the job is in its
/// importing step, so its row tells the create from the import. Once `fill`
/// has put every file in, a stop has nothing left to stop, and the import
/// ends whole. A vault folder another took the place of meanwhile is left
/// as it is ([`ImportDestination::check`]).
pub(super) fn fill_new_vault(
    root: &DataFolder,
    config: VaultConfig,
    new_password: &[u8],
    cost: KdfCost,
    job: &Job,
    fill: impl FnOnce(&str) -> Result<()>,
) -> Result<ImportedVault> {
    let id = config.vault.id.trim().to_string();
    create_vault_with_welcome(root, config, new_password, cost, None, NewVault::ForImport)?;
    let destination = job.import_write(ImportDestination::capture(root, &id))?;
    job.set_step(JobStep::Importing);
    let mut opened = false;
    let filled = (|| {
        job.ensure_running()?;
        // The first open of the new vault, from the disk, before any file.
        open_vault_for_ingest(root, &id, new_password)
            .map_err(|error| new_vault_open_failure(root, &id, error))?;
        opened = true;
        fill(&id)
    })();
    destination.check(root, &id, job)?;
    // A read the stop cut short fails with its own error: it reads as the stop.
    if let Err(error) = job.settle(filled) {
        // No file gets in before the import's session opens.
        let files = if opened {
            imported_files(root, &id)
        } else {
            Some(0)
        };
        let quitting = crate::session::is_quitting();
        let ended = end_unfinished_fill(root, &id, error, files, quitting);
        if ended.as_ref().is_ok_and(|imported| imported.stopped) {
            job.end_as_stopped();
        }
        return job.import_write(ended);
    }
    // From here a stop is refused; one that came after the last file is moot.
    let _ = job.final_step();
    job.import_write(close_filled_vault(root, &id, ImportEnd::Whole))?;
    Ok(ImportedVault {
        id,
        left_out: 0,
        renamed: 0,
        unreadable: ImportUnreadable::default(),
        stopped: false,
        not_reached: 0,
    })
}

/// An import of a new vault ended before every file was in, with `files` in
/// its session's tree: `None` once that session closed under the import,
/// which leaves them unknown.
///
/// While Upriv is `quitting`, whatever ended the import, the vault stays as
/// it is: the quit's close seals what the session holds, the mark keeps the
/// vault in recovery for the next launch, and the answer is what ended the
/// import. A session that closed under the import leaves the vault the same
/// way, since nothing proves it empty. Otherwise the person's stop keeps the
/// files that got in, or deletes the vault when none did, and answers the
/// stop either way. A failure after files got in keeps them, sealed and
/// closed with the mark, and answers the error; a failure before any file got
/// in deletes the vault.
fn end_unfinished_fill(
    root: &DataFolder,
    vault_id: &str,
    error: UprivError,
    files: Option<usize>,
    quitting: bool,
) -> Result<ImportedVault> {
    let Some(files) = files.filter(|_| !quitting) else {
        log_event(LogLevel::Info, "vault_import_cut_off", &[("id", vault_id)]);
        return Err(error);
    };
    match error {
        UprivError::JobStopped if files > 0 => {
            close_filled_vault(root, vault_id, ImportEnd::Stopped)?;
            Ok(ImportedVault {
                id: vault_id.to_string(),
                left_out: 0,
                renamed: 0,
                unreadable: ImportUnreadable::default(),
                stopped: true,
                not_reached: 0,
            })
        }
        // No file got in. The vault goes, and the answer is still the stop,
        // so the caller can name files the copy had already failed to read.
        UprivError::JobStopped => {
            let _ = abandon_failed_import(root, vault_id, UprivError::JobStopped);
            Ok(ImportedVault {
                id: vault_id.to_string(),
                left_out: 0,
                renamed: 0,
                unreadable: ImportUnreadable::default(),
                stopped: true,
                not_reached: 0,
            })
        }
        error if files > 0 => {
            // The failure is what the person needs to hear; a close that
            // fails too leaves the session for the quit or the next launch.
            if close_filled_vault(root, vault_id, ImportEnd::Failed).is_err() {
                log_event(
                    LogLevel::Warn,
                    "vault_import_failed_close_failed",
                    &[("id", vault_id)],
                );
            }
            Err(error)
        }
        error => Err(abandon_failed_import(root, vault_id, error)),
    }
}

/// The files the import put in the tree of `vault_id` so far, as the person
/// sees them (not the paths the vault keeps for itself, such as its seed);
/// `None` when its session is not open.
fn imported_files(root: &DataFolder, vault_id: &str) -> Option<usize> {
    imported_counts(root, vault_id).map(|(files, _)| files)
}

fn imported_counts(root: &DataFolder, vault_id: &str) -> Option<(usize, usize)> {
    let vault_dir = root.vault_dir(vault_id).ok()?;
    with_open_session(&vault_dir, |session| {
        let mut files = 0;
        let mut folders = 0;
        for node in session.index.nodes() {
            if is_reserved_logical(&node.path) || node.path.is_empty() {
                continue;
            }
            if node.as_file().is_some() {
                files += 1;
            } else {
                folders += 1;
            }
        }
        Ok((files, folders))
    })
    .ok()
}

/// Seal every file the import session of `vault_id` staged and close it. A
/// whole or stopped import drops the `[importing]` mark first, so the vault
/// opens like any other; the mark goes only once the index names every file.
/// A failed one keeps the mark, so the vault reads Import not finished.
///
/// A seal that fails keeps the mark. A whole import leaves the session for
/// its caller, whose failure settles the vault. A stopped or failed one is
/// never deleted for the person: its session is let go as a crash would, so
/// the vault is in recovery, where an unlock finds unclaimed, named, what the
/// seal missed.
pub(crate) fn close_filled_vault(
    root: &DataFolder,
    vault_id: &str,
    end: ImportEnd,
) -> Result<CloseVaultOutcome> {
    if let Err(error) = fs_seal_staged_imports(root, vault_id) {
        if end != ImportEnd::Whole {
            leave_for_recovery(root, vault_id);
        }
        return Err(error);
    }
    if end != ImportEnd::Failed {
        end_import_mark(root, vault_id);
    }
    let counts = imported_counts(root, vault_id);
    let closed = close_vault(root, vault_id)?;
    let event = match end {
        ImportEnd::Whole => "vault_imported",
        ImportEnd::Stopped => "vault_import_stopped",
        ImportEnd::Failed => "vault_import_failed",
    };
    if let Some((files, folders)) = counts {
        log_event(
            LogLevel::Info,
            event,
            &[
                ("id", vault_id),
                ("files", &files.to_string()),
                ("folders", &folders.to_string()),
            ],
        );
    } else {
        log_event(LogLevel::Info, event, &[("id", vault_id)]);
    }
    Ok(closed)
}

/// Let go of the session of `vault_id` without a seal, as a crash would: its
/// keys are wiped and its lock released. The open record stays, so the vault
/// is in recovery, where an unlock finds unclaimed what no seal named: a vault an
/// import made keeps its `[importing]` mark, and one an import filled reads
/// as a dirty close.
pub(super) fn leave_for_recovery(root: &DataFolder, vault_id: &str) {
    let released = root
        .vault_dir(vault_id)
        .and_then(|vault_dir| take_session(&vault_dir))
        .is_ok();
    let session = if released { "released" } else { "kept" };
    log_event(
        LogLevel::Warn,
        "vault_import_left_for_recovery",
        &[("id", vault_id), ("session", session)],
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;
    use crate::test_support::{
        data_folder_with, quiet_config, short_of_ram, test_job_id, FAST_KDF,
    };
    use crate::vault::fs::{fs_read_file, fs_write_staged};

    /// A new vault an import began to fill, holding `files`.
    fn begun(root: &DataFolder, files: &[&str]) {
        create_vault_with_welcome(
            root,
            quiet_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
            None,
            NewVault::ForImport,
        )
        .unwrap();
        open_vault_for_ingest(root, "notes", b"pass-word-ok").unwrap();
        for file in files {
            fs_write_staged(
                root,
                "notes",
                &format!("/{file}"),
                &mut file.as_bytes(),
                file.len() as u64,
            )
            .unwrap();
        }
    }

    fn marked(root: &DataFolder) -> bool {
        crate::config::load_vault_config(root.vault_dir("notes").unwrap())
            .unwrap()
            .importing
            .is_some()
    }

    fn row(root: &DataFolder) -> crate::vault::VaultListItem {
        crate::vault::list_vaults(root).unwrap().remove(0)
    }

    /// [`end_unfinished_fill`] of the import into `notes`, with the files its
    /// session holds.
    fn end(root: &DataFolder, error: UprivError, quitting: bool) -> Result<ImportedVault> {
        end_unfinished_fill(
            root,
            "notes",
            error,
            imported_files(root, "notes"),
            quitting,
        )
    }

    /// The vault the import left is in recovery, Import not finished, and the
    /// person's unlock keeps `files`.
    fn kept_for_the_person(root: &DataFolder, files: &[&str]) {
        assert!(marked(root));
        let left = row(root);
        assert_eq!(left.session, Some("recovery"));
        assert!(left.import_unfinished);
        let opened = crate::open_vault(root, "notes", b"pass-word-ok").unwrap();
        assert!(opened.import_kept);
        for file in files {
            let read = fs_read_file(root, "notes", &format!("/{file}")).unwrap();
            assert_eq!(read, file.as_bytes());
        }
        close_vault(root, "notes").unwrap();
    }

    /// An import's first open of the vault it made comes before any file: a
    /// key that does not come out the same there leaves nothing, and says so.
    #[test]
    fn an_import_whose_new_vault_does_not_open_leaves_nothing() {
        let (_tmp, root) = data_folder_with(&[]);
        crate::store::flip_derived_keks(1);
        let filled = fill_new_vault(
            &root,
            quiet_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
            &Job::untracked(),
            |_| unreachable!("no file goes into a vault that did not open"),
        );
        assert!(matches!(filled, Err(UprivError::KeyNotReproducible)));
        assert!(!root.vault_dir("notes").unwrap().host_exists());
    }

    /// A fill whose vault folder another took the place of meanwhile ends
    /// without touching the folder in its place.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_failed_fill_leaves_a_replacement_vault_directory_alone() {
        let (_tmp, root) = data_folder_with(&[]);
        let dir = root.vault_dir("notes").unwrap();
        let result = fill_new_vault(
            &root,
            quiet_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
            &Job::untracked(),
            |_| {
                std::fs::rename(&dir, dir.with_file_name("original"))?;
                std::fs::create_dir(&dir)?;
                std::fs::write(dir.join("sentinel"), b"keep")?;
                Err(UprivError::JobStopped)
            },
        );
        assert!(matches!(result, Err(UprivError::Io(_))));
        assert_eq!(std::fs::read(dir.join("sentinel")).unwrap(), b"keep");
    }

    /// No file gets in before the import's first open of the vault, so a stop
    /// that comes first deletes the vault.
    #[test]
    fn a_stop_before_the_first_open_deletes_the_new_vault() {
        let (_tmp, root) = data_folder_with(&[]);
        let job_id = test_job_id();
        let job = Job::start(&job_id).unwrap();
        crate::session::stop_job(&job_id).unwrap();
        let stopped = fill_new_vault(
            &root,
            quiet_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
            &job,
            |_| unreachable!("no file goes into a vault the stop came before"),
        )
        .unwrap();
        assert!(stopped.stopped);
        assert!(!root.vault_dir("notes").unwrap().host_exists());
    }

    /// A quit leaves the vault as it is, whatever ended the import and
    /// whether or not the quit's close took the session first: that close
    /// seals what the session holds, and the mark keeps the vault, with its
    /// files or none, for the person.
    #[test]
    fn a_quit_leaves_a_cut_off_import_for_the_person_whatever_ended_it() {
        let endings: [fn() -> UprivError; 2] = [|| UprivError::JobStopped, short_of_ram];
        for files in [&[][..], &["a.txt"][..]] {
            for ending in endings {
                for closed_first in [false, true] {
                    let (_tmp, root) = data_folder_with(&[]);
                    begun(&root, files);
                    let quit_close = || {
                        let closed = crate::vault::close_all_vaults_now(&root).unwrap();
                        assert_eq!(closed, ["notes"]);
                    };
                    if closed_first {
                        quit_close();
                    }
                    let ended = end(&root, ending(), true).unwrap_err();
                    assert_eq!(
                        std::mem::discriminant(&ended),
                        std::mem::discriminant(&ending()),
                        "the answer is what ended the import"
                    );
                    if !closed_first {
                        assert!(crate::session::is_vault_open_at(
                            &root.vault_dir("notes").unwrap()
                        ));
                        quit_close();
                    }
                    kept_for_the_person(&root, files);
                }
            }
        }
    }

    /// A session that closed under the import, as a quit's close does, leaves
    /// the vault with the files that close sealed: nothing proves it empty.
    #[test]
    fn a_session_closed_under_the_import_keeps_the_vault_with_what_got_in() {
        let (_tmp, root) = data_folder_with(&[]);
        let job_id = test_job_id();
        let job = Job::start(&job_id).unwrap();
        let ended = fill_new_vault(
            &root,
            quiet_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
            &job,
            |id| {
                fs_write_staged(&root, id, "/a.txt", &mut &b"a.txt"[..], 5)?;
                // What a quit does: stop the job, then close every vault now.
                crate::session::stop_job(&job_id)?;
                crate::vault::close_all_vaults_now(&root)?;
                let next = fs_write_staged(&root, id, "/b.txt", &mut &b"b.txt"[..], 5);
                job.import_write(next).map(|_| ())
            },
        );
        assert!(matches!(ended, Err(UprivError::JobStopped)), "{ended:?}");
        kept_for_the_person(&root, &["a.txt"]);
    }

    #[test]
    fn the_person_s_stop_keeps_the_files_that_got_in_and_the_vault_opens() {
        let (_tmp, root) = data_folder_with(&[]);
        begun(&root, &["a.txt", "b.txt"]);
        let kept = end(&root, UprivError::JobStopped, false).unwrap();
        assert_eq!(
            kept,
            ImportedVault {
                id: "notes".into(),
                left_out: 0,
                renamed: 0,
                unreadable: ImportUnreadable::default(),
                stopped: true,
                not_reached: 0,
            }
        );
        assert!(!marked(&root));
        let left = row(&root);
        assert_eq!(left.session, None, "closed, and not in recovery");
        assert!(!left.import_unfinished);

        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(fs_read_file(&root, "notes", "/a.txt").unwrap(), b"a.txt");
        assert_eq!(fs_read_file(&root, "notes", "/b.txt").unwrap(), b"b.txt");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_stop_before_any_file_got_in_deletes_the_new_vault() {
        let (_tmp, root) = data_folder_with(&[]);
        begun(&root, &[]);
        let ended = end(&root, UprivError::JobStopped, false).unwrap();
        assert!(ended.stopped);
        assert_eq!(ended.unreadable, ImportUnreadable::default());
        assert!(!root.vault_dir("notes").unwrap().host_exists());
    }

    #[test]
    fn a_failure_after_files_got_in_keeps_them_and_the_mark_for_the_person() {
        let (_tmp, root) = data_folder_with(&[]);
        begun(&root, &["a.txt"]);
        let ended = end(&root, short_of_ram(), false);
        assert!(matches!(ended, Err(UprivError::InsufficientRam { .. })));
        // Closed, Import not finished: the person's unlock keeps the files.
        kept_for_the_person(&root, &["a.txt"]);
    }

    #[test]
    fn a_failure_before_any_file_got_in_deletes_the_new_vault() {
        for failure in [short_of_ram(), UprivError::ImportSourceGone] {
            let (_tmp, root) = data_folder_with(&[]);
            begun(&root, &[]);
            let ended = end(&root, failure, false);
            assert!(ended.is_err());
            assert!(!root.vault_dir("notes").unwrap().host_exists());
        }
    }

    #[test]
    fn the_phone_s_close_of_a_failed_import_keeps_the_files_and_the_mark() {
        let (_tmp, root) = data_folder_with(&[]);
        begun(&root, &["a.txt"]);
        close_filled_vault(&root, "notes", ImportEnd::Failed).unwrap();
        assert!(marked(&root));
        assert!(row(&root).import_unfinished);
    }

    #[test]
    fn a_stop_that_cuts_a_file_short_still_keeps_what_got_in() {
        let (_tmp, root) = data_folder_with(&[]);
        let job_id = test_job_id();
        let job = Job::start(&job_id).unwrap();
        let kept = fill_new_vault(
            &root,
            quiet_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
            &job,
            |id| {
                fs_write_staged(&root, id, "/a.txt", &mut &b"alpha"[..], 5)?;
                crate::session::stop_job(&job_id)?;
                // What a read the stop cut short answers.
                Err(std::io::Error::other("job stopped").into())
            },
        )
        .unwrap();
        assert!(kept.stopped);
        assert!(job.ends_as_stopped(), "its end is logged as stopped");
        assert!(!marked(&root));
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(fs_read_file(&root, "notes", "/a.txt").unwrap(), b"alpha");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn the_job_is_in_its_importing_step_once_the_vault_is_made() {
        let (_tmp, root) = data_folder_with(&[]);
        let job_id = test_job_id();
        let job = Job::start(&job_id).unwrap();
        assert_eq!(crate::session::job_status(&job_id).unwrap().step, None);
        let mut step = None;
        fill_new_vault(
            &root,
            quiet_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
            &job,
            |_| {
                step = crate::session::job_status(&job_id).unwrap().step;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(step, Some(JobStep::Importing));
    }

    #[test]
    fn a_stop_after_the_last_file_ends_the_import_whole() {
        let (_tmp, root) = data_folder_with(&[]);
        let job_id = test_job_id();
        let job = Job::start(&job_id).unwrap();
        let whole = fill_new_vault(
            &root,
            quiet_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
            &job,
            |id| {
                fs_write_staged(&root, id, "/a.txt", &mut &b"alpha"[..], 5)?;
                fs_seal_staged_imports(&root, id)?;
                crate::session::stop_job(&job_id).map(|_| ())
            },
        )
        .unwrap();
        assert!(!whole.stopped);
        assert!(!job.ends_as_stopped(), "a whole import ends done");
        assert!(!marked(&root));
    }

    #[cfg(unix)]
    #[test]
    fn a_stop_or_failure_whose_seal_fails_leaves_the_vault_in_recovery_and_nothing_lost() {
        use std::os::unix::fs::PermissionsExt;

        if crate::test_support::running_as_root() {
            return;
        }
        for ending in [UprivError::JobStopped, short_of_ram()] {
            let (_tmp, root) = data_folder_with(&[]);
            begun(&root, &["a.txt"]);
            let index_dir = root
                .vault_store_dir("notes")
                .unwrap()
                .join(crate::store::INDEX_DIR_NAME);
            let restore = crate::host_fs::metadata(&index_dir).unwrap().permissions();
            let mut locked = restore.clone();
            locked.set_mode(0o555);
            crate::host_fs::set_permissions(&index_dir, locked).unwrap();
            let ended = end(&root, ending, false);
            crate::host_fs::set_permissions(&index_dir, restore).unwrap();
            assert!(ended.is_err());
            assert!(root.vault_dir("notes").unwrap().host_is_dir());
            assert!(marked(&root));
            let left = row(&root);
            assert_eq!(left.session, Some("recovery"));
            assert!(left.import_unfinished);

            let opened = crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
            assert!(opened.import_kept);
            let unclaimed = crate::vault::fs::fs_unclaimed_list(&root, "notes").unwrap();
            assert_eq!(unclaimed.len(), 1);
            assert_eq!(unclaimed[0].file.as_ref().unwrap().path, "/a.txt");
            let names = [unclaimed[0].name.clone()];
            crate::vault::fs::fs_unclaimed_put_back(&root, "notes", &names).unwrap();
            assert_eq!(fs_read_file(&root, "notes", "/a.txt").unwrap(), b"a.txt");
            close_vault(&root, "notes").unwrap();
        }
    }
}
