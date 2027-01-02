//! Import the files and folders the person chose into a closed vault, as one
//! job in core (`vault_import_into`): the same streaming as the import that makes a new
//! vault ([`ingest_planned`]), into a vault that already exists. Every vault
//! an import fills, new or not, reads as importing while it runs, and never
//! as open: its session is an import's ([`crate::session::IngestMark`]), so
//! the person's unlock is refused meanwhile, and nothing outside the app sees
//! it (no unlocked folder of any kind).
//!
//! 1. The chosen items are walked, by names, kinds, and sizes only, before
//!    any unlock, and no file is opened ([`ready_to_copy`]). When something
//!    cannot be imported and the person did not choose to leave it out, the
//!    import answers `ImportBlocked` with nothing unlocked or written; chosen
//!    items that are all themselves blocked always refuse it. The data
//!    folder's drive must then hold the rest (`ImportSpaceShort`).
//! 2. The vault is unlocked under the full unlock rule. An import that ends
//!    whole closes it with a backup when the person asked for one
//!    (Back up when it ends), whatever the vault's backup settings say, and
//!    with none when they did not; files it left out or could not read do
//!    not change that. A stop or a failure closes it with no backup.
//! 3. Each chosen item lands in the vault's top folder under its own name (or
//!    the one its picker gave, [`ChosenItem::name`]) made portable, or the
//!    next free one (`Photos_2`): nothing there, and no other chosen item, is
//!    merged into or replaced. Every name under it is made portable too, and
//!    the answer counts the names that changed.
//! 4. The files stream several at once. A file that cannot be opened or read
//!    once the copy took it is left out, tried once more when the rest is in,
//!    and then named, and the copy goes on. A chosen item that no longer
//!    answers (its drive was removed) keeps only its own files out. The
//!    person's stop names the files already left out and does not try them
//!    again, and counts the files it kept out (`not_reached`), naming none.
//! 5. The folders of a chosen item none of whose files got in are taken out
//!    ([`drop_empty`]), then the import seals what got in and closes the
//!    vault. The person's stop ends it the same way and answers `stopped`. A
//!    failure seals and closes too, and answers the error. A seal that fails
//!    lets the session go as a crash would, so the next unlock finds
//!    unclaimed, named, what no seal named. A quit, whatever ended the copy,
//!    leaves the close to the quit's close of every vault.
//!
//! Nothing is deleted: the vault keeps the files that got in, and it never
//! takes an `[importing]` mark, which belongs to a vault an import makes.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::session::{is_quitting, with_open_session, CloseBackup, Job, JobKind};
use crate::settings::load_vault_settings;
use crate::store::to_ui_path;

use super::fs::{fs_delete, fs_seal_staged_imports};
use super::import_job::leave_unsealed;
use super::import_slots::import_slots;
use super::open_close::{close_vault, open_vault_for_ingest, CloseVaultOutcome, StorageReset};
use super::os_import::{
    ingest_planned, log_count, plan_os_items, ready_to_copy, BlockedItems, ChosenItem,
    ImportUnreadable, Ingested, LandedItem,
};

/// What an import into a closed vault did.
#[derive(Debug)]
pub struct ImportedInto {
    /// The names the chosen items took in the vault's top folder, in the order
    /// they were chosen. One none of whose files got in is not there.
    pub names: Vec<String>,
    /// The files that went in.
    pub imported: usize,
    /// Items left out because the person chose to import without them.
    pub left_out: usize,
    /// Folders and files whose own name the vault made portable
    /// ([`crate::store::portable_name`]), the chosen items' included.
    pub renamed: usize,
    /// Files that are in and that another program wrote to while they were
    /// read, so each may hold parts of two versions.
    pub changed: usize,
    /// Files that could not be opened or read once the copy took them, left
    /// out and named.
    pub unreadable: ImportUnreadable,
    /// The person stopped it: the files that got in stay.
    pub stopped: bool,
    /// The files the stop kept out, neither in nor named: counted, for the
    /// toast and the end window.
    pub not_reached: usize,
    /// The unlock found the vault's storage value and its copy differing, and
    /// reset both to the default, as every unlock does.
    pub storage_reset: Option<StorageReset>,
    /// The vault's close, with its backup.
    pub closed: CloseVaultOutcome,
}

/// Import everything in `chosen` into the closed vault `vault_id`, as the job
/// `job_id`: see the module documentation. `blocked_items` says what to do
/// with items that cannot be imported, and `backup` whether the close writes a
/// backup.
pub fn import_into_vault(
    root: &DataFolder,
    vault_id: &str,
    password: &[u8],
    chosen: &[ChosenItem<'_>],
    blocked_items: BlockedItems,
    backup: bool,
    job_id: &str,
) -> Result<ImportedInto> {
    if password.is_empty() {
        return Err(UprivError::WrongPassword);
    }
    if chosen.is_empty() {
        return Err(UprivError::VaultStoreInvalid {
            path: PathBuf::new(),
            detail: "choose a file or folder".into(),
        });
    }
    let vault_id = vault_id.trim();
    Job::run(job_id, JobKind::VaultImport, Some(vault_id), |job| {
        let vault_dir = root.vault_dir(vault_id)?;
        // A vault an import made and an error after files got in, a quit, or
        // a crash cut off is the person's to keep or delete; only their
        // unlock drops its mark.
        if load_vault_settings(&vault_dir).is_ok_and(|settings| settings.importing.is_some()) {
            return Err(UprivError::VaultImportUnfinished);
        }
        super::refuse_newer_vault_files(root, &vault_dir)?;
        let mut planned = plan_os_items(chosen)?;
        ready_to_copy(root, &mut planned, blocked_items)?;
        let left_out = planned.blocked.count();
        let renamed = planned.renamed();
        job.ensure_running()?;
        let opened = open_vault_for_ingest(root, vault_id, password)?;
        let destination = super::import_job::ImportDestination::capture(root, vault_id)
            .inspect_err(|_| leave_unsealed(root, vault_id))?;
        // From here the import's session holds the vault: every end below
        // seals what got in and closes it, or lets the session go.
        let filled = (|| {
            let close_backup = if backup {
                CloseBackup::Always
            } else {
                CloseBackup::Never
            };
            with_open_session(&vault_dir, |session| {
                session.close_backup = close_backup;
                planned.land(&session.index);
                Ok(())
            })?;
            job.ensure_running()?;
            ingest_planned(root, vault_id, &planned, import_slots(), job)
        })();
        planned.blocked.log_left_out();
        let landed = Landed {
            items: planned.landed(),
            files: planned.file_count(),
            left_out,
            renamed,
            storage_reset: opened.storage_reset,
        };
        destination.check(root, vault_id, job)?;
        job.import_write(end_import(
            root,
            vault_id,
            landed,
            job.settle(filled),
            is_quitting(),
            job,
        ))
    })
}

/// What an import into a closed vault knew before its copy ended.
struct Landed {
    /// Where the chosen items land; none when the copy ended before they were
    /// given their names.
    items: Vec<LandedItem>,
    /// The files the copy was to bring in, in all.
    files: usize,
    left_out: usize,
    renamed: usize,
    storage_reset: Option<StorageReset>,
}

/// End an import into a closed vault whose session holds the vault, once its
/// copy `ended`: every file in or named, the person's stop, or a failure
/// (module documentation, step 5). While Upriv is `quitting`, a copy that
/// did not finish leaves the vault to the quit's close, which seals what the
/// session holds, and answers what ended it.
fn end_import(
    root: &DataFolder,
    vault_id: &str,
    landed: Landed,
    ended: Result<Ingested>,
    quitting: bool,
    job: &Job,
) -> Result<ImportedInto> {
    let ended = match ended {
        Ok(ended) => {
            if !ended.stopped {
                // Every file is in or named: a stop is moot from here.
                let _ = job.final_step();
            }
            ended
        }
        Err(error) if quitting => {
            log_event(LogLevel::Info, "vault_import_cut_off", &[("id", vault_id)]);
            return Err(error);
        }
        // The stop came before the copy's first file.
        Err(UprivError::JobStopped) => Ingested {
            unreadable: ImportUnreadable::default(),
            changed: 0,
            stopped: true,
            not_reached: landed.files,
        },
        Err(error) => {
            let imported: usize = root
                .vault_dir(vault_id)
                .map(|vault_dir| files_in(&vault_dir, &landed.items).iter().sum())
                .unwrap_or(0);
            // The failure is what the person needs to hear; a close that
            // fails too leaves the session for the quit or the next launch.
            if seal_and_close(root, vault_id, false).is_err() {
                log_event(
                    LogLevel::Warn,
                    "vault_import_failed_close_failed",
                    &[("id", vault_id)],
                );
            }
            log_event(
                LogLevel::Info,
                "vault_import_failed",
                &[
                    ("id", vault_id),
                    ("files", imported.to_string().as_str()),
                    ("left_out", landed.left_out.to_string().as_str()),
                    ("renamed", landed.renamed.to_string().as_str()),
                ],
            );
            return Err(error);
        }
    };
    let stopped = ended.stopped;
    let files = files_in(&root.vault_dir(vault_id)?, &landed.items);
    let imported: usize = files.iter().sum();
    let (kept, empty): (Vec<_>, Vec<_>) =
        landed
            .items
            .into_iter()
            .zip(files)
            .partition(|(item, files)| {
                // A chosen folder that holds no file is in as it is, unless a stop
                // left nothing else in.
                *files > 0 || (item.files == 0 && !(stopped && imported == 0))
            });
    let names = |items: Vec<(LandedItem, usize)>| items.into_iter().map(|(item, _)| item.name);
    drop_empty(root, vault_id, names(empty));
    let closed = seal_and_close(root, vault_id, !stopped)?;
    if stopped {
        job.end_as_stopped();
    }
    log_event(
        LogLevel::Info,
        if stopped {
            "vault_import_stopped"
        } else {
            "vault_imported"
        },
        &[
            ("id", vault_id),
            ("files", imported.to_string().as_str()),
            ("left_out", landed.left_out.to_string().as_str()),
            ("renamed", landed.renamed.to_string().as_str()),
            ("unreadable", ended.unreadable.count.to_string().as_str()),
        ],
    );
    log_count("import_changed", ended.changed);
    Ok(ImportedInto {
        names: names(kept).collect(),
        imported,
        left_out: landed.left_out,
        renamed: landed.renamed,
        changed: ended.changed,
        unreadable: ended.unreadable,
        stopped,
        not_reached: ended.not_reached,
        storage_reset: landed.storage_reset,
        closed,
    })
}

/// Take the folders the import made for the chosen items at `names` out of the
/// vault: none of their files got in. Each name was free when the import chose
/// it ([`PlannedOs::land`]), so everything under it is this import's. A chosen
/// file left nothing there. A delete that fails leaves the empty folders, and
/// the log says `vault_import_folder_kept`.
///
/// [`PlannedOs::land`]: super::os_import::PlannedOs::land
fn drop_empty(root: &DataFolder, vault_id: &str, names: impl Iterator<Item = String>) {
    let Ok(vault_dir) = root.vault_dir(vault_id) else {
        return;
    };
    let folders: Vec<String> = with_open_session(&vault_dir, |session| {
        Ok(names
            .filter(|name| session.index.find(name).is_some())
            .map(|name| to_ui_path(&name))
            .collect())
    })
    .unwrap_or_default();
    if !folders.is_empty() && fs_delete(root, vault_id, &folders, None).is_err() {
        log_event(
            LogLevel::Warn,
            "vault_import_folder_kept",
            &[("id", vault_id)],
        );
    }
}

/// How many files the import put under each of `items`, in their order, as the
/// session's index names them.
fn files_in(vault_dir: &Path, items: &[LandedItem]) -> Vec<usize> {
    let place: HashMap<&str, usize> = items
        .iter()
        .enumerate()
        .map(|(at, item)| (item.name.as_str(), at))
        .collect();
    let mut files = vec![0; items.len()];
    // A session that is gone holds nothing of theirs.
    let _ = with_open_session(vault_dir, |session| {
        for node in session.index.nodes() {
            let top = node.path.split('/').next().unwrap_or_default();
            if let (Some(_), Some(&at)) = (node.as_file(), place.get(top)) {
                files[at] += 1;
            }
        }
        Ok(())
    });
    files
}

/// Seal what the import staged and close the vault: with the backup Back up
/// when it ends chose once the import ended `whole`, with none otherwise. A
/// seal that fails lets the session go as a crash would.
fn seal_and_close(root: &DataFolder, vault_id: &str, whole: bool) -> Result<CloseVaultOutcome> {
    if !whole {
        with_open_session(&root.vault_dir(vault_id)?, |session| {
            session.close_backup = CloseBackup::Never;
            Ok(())
        })?;
    }
    if let Err(error) = fs_seal_staged_imports(root, vault_id) {
        leave_unsealed(root, vault_id);
        return Err(error);
    }
    close_vault(root, vault_id)
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::fs;

    use crate::host_fs::HostFsQuery;

    use super::*;
    use crate::folder_list::unlocked::EncryptedSwitch;
    use crate::folder_list::UNLOCKED_FOLDER_NAME;
    use crate::settings::VaultSettings;
    use crate::store::{is_reserved_logical, VaultPlainFiles, VaultStorage, VaultStorageMode};
    use crate::test_support::FAST_KDF;
    use crate::test_support::{
        data_folder_with, dir_bytes, listed_session, quiet_settings, test_job_id, unlocked_rows,
    };
    use crate::vault::create::{create_vault_with_welcome, NewVault};
    use crate::vault::fs::{fs_ensure_folder_path_staged, fs_read_file, fs_write_staged};
    use crate::vault::{
        attach_unlocked_folder, close_all_vaults_now, list_backups, open_vault, AttachAnswer,
    };

    const PW: &[u8] = b"pass-word-ok";

    /// A copy that finished, with nothing left unread.
    fn finished() -> Result<Ingested> {
        Ok(Ingested {
            unreadable: ImportUnreadable::default(),
            changed: 0,
            stopped: false,
            not_reached: 0,
        })
    }

    /// A closed vault `notes` made with `settings`, holding no file.
    fn closed_vault(settings: VaultSettings) -> (tempfile::TempDir, DataFolder) {
        let (tmp, root) = data_folder_with(&[]);
        create_vault_with_welcome(&root, settings, PW, FAST_KDF, None, NewVault::Complete).unwrap();
        (tmp, root)
    }

    /// `<tmp>/Album` holding `a.txt` and `sub/b.txt`.
    fn album(tmp: &tempfile::TempDir) -> std::path::PathBuf {
        let album = tmp.path().join("Album");
        fs::create_dir_all(album.join("sub")).unwrap();
        fs::write(album.join("a.txt"), b"alpha").unwrap();
        fs::write(album.join("sub/b.txt"), b"beta").unwrap();
        album
    }

    /// `path` as a picker that names nothing chose it.
    fn chosen(path: &Path) -> ChosenItem<'_> {
        ChosenItem { path, name: None }
    }

    fn import(
        root: &DataFolder,
        source: &Path,
        blocked_items: BlockedItems,
        backup: bool,
    ) -> Result<ImportedInto> {
        import_all(root, &[chosen(source)], blocked_items, backup)
    }

    /// [`import`] of `path` under the name a picker gave.
    fn import_named(root: &DataFolder, path: &Path, name: &str) -> Result<ImportedInto> {
        let named = ChosenItem {
            path,
            name: Some(name),
        };
        import_all(root, &[named], BlockedItems::Refuse, false)
    }

    fn import_all(
        root: &DataFolder,
        chosen: &[ChosenItem<'_>],
        blocked_items: BlockedItems,
        backup: bool,
    ) -> Result<ImportedInto> {
        import_into_vault(
            root,
            "notes",
            PW,
            chosen,
            blocked_items,
            backup,
            &test_job_id(),
        )
    }

    /// The refusal before any unlock, which the wrong password proves.
    fn refused_before_unlock(
        root: &DataFolder,
        chosen: &[ChosenItem<'_>],
        blocked_items: BlockedItems,
    ) -> UprivError {
        let wrong = b"wrong-password";
        let job = test_job_id();
        import_into_vault(root, "notes", wrong, chosen, blocked_items, false, &job).unwrap_err()
    }

    fn session(root: &DataFolder) -> Option<&'static str> {
        listed_session(root, "notes")
    }

    /// Every path the vault holds, folders and files, as an unlock finds it.
    fn held_paths(root: &DataFolder) -> Vec<String> {
        open_vault(root, "notes", PW).unwrap();
        let mut paths = with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            Ok(session
                .index
                .nodes()
                .iter()
                .filter(|node| !is_reserved_logical(&node.path))
                .map(|node| node.path.clone())
                .collect::<Vec<_>>())
        })
        .unwrap();
        close_vault(root, "notes").unwrap();
        paths.sort();
        paths
    }

    /// The import's session on `notes`, with `files` staged under `Album/`
    /// the way its copy stages them.
    fn staged(root: &DataFolder, files: &[&str]) {
        open_vault_for_ingest(root, "notes", PW).unwrap();
        fs_ensure_folder_path_staged(root, "notes", "Album", &mut HashSet::new()).unwrap();
        for file in files {
            let path = format!("/Album/{file}");
            fs_write_staged(
                root,
                "notes",
                &path,
                &mut file.as_bytes(),
                file.len() as u64,
            )
            .unwrap();
        }
    }

    fn album_landed() -> Landed {
        Landed {
            items: vec![LandedItem {
                name: "Album".into(),
                files: 4,
            }],
            files: 4,
            left_out: 0,
            renamed: 0,
            storage_reset: None,
        }
    }

    #[test]
    fn the_chosen_item_lands_under_its_own_name_or_the_next_free_one() {
        let (tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        let album = album(&tmp);
        fs::create_dir_all(album.join("empty")).unwrap();
        let photo = tmp.path().join("photo.jpg");
        fs::write(&photo, b"jpeg").unwrap();

        let first = import(&root, &album, BlockedItems::Refuse, false).unwrap();
        assert_eq!(
            (first.names, first.imported, first.stopped),
            (vec!["Album".to_string()], 2, false)
        );
        let second = import(&root, &album, BlockedItems::Refuse, false).unwrap();
        assert_eq!((second.names[0].as_str(), second.imported), ("Album_2", 2));
        let file = import(&root, &photo, BlockedItems::Refuse, false).unwrap();
        assert_eq!((file.names[0].as_str(), file.imported), ("photo.jpg", 1));
        let file_2 = import(&root, &photo, BlockedItems::Refuse, false).unwrap();
        assert_eq!(file_2.names, ["photo_2.jpg"]);
        assert_eq!(session(&root), None, "each import closes the vault");

        assert_eq!(
            held_paths(&root),
            [
                "Album",
                "Album/a.txt",
                "Album/empty",
                "Album/sub",
                "Album/sub/b.txt",
                "Album_2",
                "Album_2/a.txt",
                "Album_2/empty",
                "Album_2/sub",
                "Album_2/sub/b.txt",
                "photo.jpg",
                "photo_2.jpg",
            ]
        );
        open_vault(&root, "notes", PW).unwrap();
        assert_eq!(
            fs_read_file(&root, "notes", "/Album_2/sub/b.txt").unwrap(),
            b"beta"
        );
        assert_eq!(
            fs_read_file(&root, "notes", "/photo_2.jpg").unwrap(),
            b"jpeg"
        );
        close_vault(&root, "notes").unwrap();
    }

    /// Files and folders chosen together go in with one unlock, each under a
    /// name of its own, also when two of them have the same one.
    #[test]
    fn several_items_go_in_at_once_each_under_a_name_of_its_own() {
        let (tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        let album = album(&tmp);
        let photo = tmp.path().join("photo.jpg");
        fs::write(&photo, b"jpeg").unwrap();
        let other = tmp.path().join("other/Album");
        fs::create_dir_all(&other).unwrap();
        fs::write(other.join("c.txt"), b"gamma").unwrap();
        let empty = tmp.path().join("Empty");
        fs::create_dir_all(&empty).unwrap();

        let all = [&album, &photo, &other, &photo, &empty].map(|path| chosen(path));
        let imported = import_all(&root, &all, BlockedItems::Refuse, false).unwrap();
        assert_eq!(
            imported.names,
            ["Album", "photo.jpg", "Album_2", "photo_2.jpg", "Empty"]
        );
        assert_eq!((imported.imported, imported.stopped), (5, false));
        assert_eq!(session(&root), None);
        assert_eq!(
            held_paths(&root),
            [
                "Album",
                "Album/a.txt",
                "Album/sub",
                "Album/sub/b.txt",
                "Album_2",
                "Album_2/c.txt",
                "Empty",
                "photo.jpg",
                "photo_2.jpg",
            ]
        );
    }

    /// RF-49: nothing in the data folder holds an imported file's plaintext,
    /// at any write of the import and after it.
    #[test]
    fn an_import_writes_no_plaintext() {
        fn assert_sealed(data_folder: &Path) {
            for (path, bytes) in dir_bytes(data_folder) {
                let found = bytes.windows(MARKER.len()).any(|window| window == MARKER);
                assert!(!found, "{}", path.display());
            }
        }
        const MARKER: &[u8] = b"plaintext-marker-that-must-never-reach-the-disk";

        let (_tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        let outside = tempfile::tempdir().unwrap();
        let folder = outside.path().join("Papers");
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("deed.txt"), MARKER).unwrap();
        let file = outside.path().join("secret.txt");
        fs::write(&file, MARKER).unwrap();

        let writes = std::rc::Rc::new(std::cell::Cell::new(0));
        let (seen, data_folder) = (std::rc::Rc::clone(&writes), root.root().to_path_buf());
        crate::paths::observe_atomic_writes(Some(Box::new(move || {
            seen.set(seen.get() + 1);
            assert_sealed(&data_folder);
        })));
        let all = [&folder, &file].map(|path| chosen(path));
        let imported = import_all(&root, &all, BlockedItems::Refuse, true);
        crate::paths::observe_atomic_writes(None);
        assert_eq!(imported.unwrap().imported, 2);
        assert!(writes.get() > 0);
        assert_sealed(root.root());
    }

    #[test]
    fn an_import_of_nothing_is_refused_before_any_unlock() {
        let (_tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        let refused = refused_before_unlock(&root, &[], BlockedItems::Refuse);
        assert!(
            matches!(refused, UprivError::VaultStoreInvalid { .. }),
            "{refused:?}"
        );
    }

    /// One chosen item that cannot be imported is a line like any other while
    /// another one would go in; with none left there is nothing to go on with.
    #[test]
    fn a_blocked_item_stays_out_alone_and_all_of_them_refuse_the_import() {
        use crate::error::ImportBlockReason;
        let (tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        let album = album(&tmp);
        let gone = tmp.path().join("gone.jpg");
        let other = tmp.path().join("other/gone.jpg");
        let some = [&gone, &album, &other].map(|path| chosen(path));

        let blocked = |error: UprivError| {
            let UprivError::ImportBlocked { items, whole, .. } = error else {
                panic!("{error:?}");
            };
            assert!(items
                .iter()
                .all(|item| item.reason == ImportBlockReason::Missing));
            let paths: Vec<String> = items.into_iter().map(|item| item.path).collect();
            (paths, whole)
        };
        // Two items of one name are told apart, as they would land.
        let both = || vec!["gone.jpg".to_string(), "gone_2.jpg".to_string()];
        let refused = refused_before_unlock(&root, &some, BlockedItems::Refuse);
        assert_eq!(blocked(refused), (both(), false));
        let all = [&gone, &other].map(|path| chosen(path));
        let refused = refused_before_unlock(&root, &all, BlockedItems::LeaveOut);
        assert_eq!(blocked(refused), (both(), true));

        let imported = import_all(&root, &some, BlockedItems::LeaveOut, false).unwrap();
        assert_eq!(imported.names, ["Album"]);
        assert_eq!((imported.imported, imported.left_out), (2, 2));
        assert_eq!(
            held_paths(&root),
            ["Album", "Album/a.txt", "Album/sub", "Album/sub/b.txt"]
        );
    }

    /// The drive of one chosen folder goes once the copy began: that folder
    /// stays out, named in one line and with none of its folders left behind,
    /// and everything else goes in, with the backup the person asked for.
    #[test]
    fn a_chosen_item_that_goes_away_keeps_only_itself_out() {
        use crate::error::{ImportBlockReason, ImportBlockedItem};
        let (tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        let drive = tmp.path().join("drive/Album");
        fs::create_dir_all(drive.join("sub")).unwrap();
        for name in ["a.txt", "sub/b.txt", "sub/c.txt"] {
            fs::write(drive.join(name), b"lost").unwrap();
        }
        let notes = tmp.path().join("notes.txt");
        fs::write(&notes, b"kept").unwrap();
        let album = album(&tmp);
        {
            let drive = drive.clone();
            crate::vault::os_import::when_folders_are_made(move || {
                fs::remove_dir_all(&drive).unwrap();
            });
        }

        let all = [&album, &drive, &notes].map(|path| chosen(path));
        let imported = import_all(&root, &all, BlockedItems::Refuse, true).unwrap();
        assert!(!imported.stopped);
        assert_eq!(imported.names, ["Album", "notes.txt"]);
        assert_eq!((imported.imported, imported.not_reached), (3, 0));
        assert_eq!(imported.unreadable.count, 3);
        assert_eq!(
            imported.unreadable.items,
            [ImportBlockedItem {
                path: "Album_2".into(),
                reason: ImportBlockReason::Missing,
                files: Some(3),
            }]
        );
        assert!(imported.closed.backup_folder.is_some());
        assert_eq!(
            held_paths(&root),
            [
                "Album",
                "Album/a.txt",
                "Album/sub",
                "Album/sub/b.txt",
                "notes.txt"
            ]
        );
    }

    #[test]
    fn a_picked_folder_lands_under_the_name_its_picker_gave() {
        let (tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        // A phone's tree table reaches a picked folder by its key.
        let tree = tmp.path().join("3f2a1b0c9d8e7f6a5b4c3d2e1f0a9b8c");
        fs::create_dir_all(tree.join("sub")).unwrap();
        fs::write(tree.join("sub/b.txt"), b"beta").unwrap();

        let first = import_named(&root, &tree, "Camera").unwrap();
        assert_eq!((first.names[0].as_str(), first.imported), ("Camera", 1));
        let second = import_named(&root, &tree, "Camera").unwrap();
        assert_eq!(second.names, ["Camera_2"]);
        assert_eq!(
            held_paths(&root),
            [
                "Camera",
                "Camera/sub",
                "Camera/sub/b.txt",
                "Camera_2",
                "Camera_2/sub",
                "Camera_2/sub/b.txt",
            ]
        );

        // What the walk names starts with that name, never the key.
        #[cfg(unix)]
        {
            let _socket = std::os::unix::net::UnixListener::bind(tree.join("a.sock")).unwrap();
            let refused = import_named(&root, &tree, "Camera");
            let Err(UprivError::ImportBlocked { items, .. }) = refused else {
                panic!("{refused:?}");
            };
            assert_eq!(items[0].path, "Camera/a.sock");
        }
    }

    /// One document of a phone's file screen, which its provider hands out
    /// through a pipe: it lists `len` bytes and gives `body`.
    #[cfg(unix)]
    struct PipedDocument {
        len: Option<usize>,
        body: &'static [u8],
    }

    #[cfg(unix)]
    impl crate::host_fs::SafBridge for PipedDocument {
        fn dispatch(&self, op: &str, _payload: &str) -> std::io::Result<String> {
            use std::io::Write;
            use std::os::fd::IntoRawFd;
            let answer = match op {
                "stat" => serde_json::json!({ "ok": true, "kind": "file", "len": self.len }),
                "open" => {
                    let (reader, mut writer) = std::io::pipe()?;
                    writer.write_all(self.body)?;
                    serde_json::json!({ "ok": true, "fd": reader.into_raw_fd() })
                }
                _ => serde_json::json!({ "ok": false, "err": "invalid_input" }),
            };
            Ok(answer.to_string())
        }
    }

    /// A phone's loose files: each is reached at its own root, under the name
    /// its picker gave, and a pipe that ends before the listed size is a file
    /// that was not read, never a shorter one.
    #[cfg(unix)]
    #[test]
    fn documents_a_provider_hands_out_through_a_pipe_go_in_only_whole() {
        use crate::error::ImportBlockReason;
        use crate::host_fs::{mount_tree, unmount_tree};
        let (_tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        let documents = [
            ("content://cloud/document/1", "a.pdf", Some(5)),
            ("content://cloud/document/2", "b.pdf", Some(9)),
            ("content://cloud/document/3", "c.pdf", None),
        ];
        let roots = documents.map(|(uri, _, len)| {
            let body = b"alpha";
            mount_tree(uri, std::sync::Arc::new(PipedDocument { len, body }))
        });
        let items: Vec<_> = roots
            .iter()
            .zip(&documents)
            .map(|(path, (_, name, _))| ChosenItem {
                path,
                name: Some(name),
            })
            .collect();
        let imported = import_all(&root, &items, BlockedItems::Refuse, false);
        for (uri, ..) in documents {
            unmount_tree(uri);
        }
        let imported = imported.unwrap();
        assert_eq!(imported.names, ["a.pdf", "c.pdf"]);
        assert_eq!((imported.imported, imported.changed), (2, 0));
        assert_eq!(
            imported.unreadable.items,
            [crate::error::ImportBlockedItem {
                path: "b.pdf".into(),
                reason: ImportBlockReason::Unreadable,
                files: None,
            }]
        );
        assert_eq!(held_paths(&root), ["a.pdf", "c.pdf"]);
        open_vault(&root, "notes", PW).unwrap();
        assert_eq!(fs_read_file(&root, "notes", "/c.pdf").unwrap(), b"alpha");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_name_the_vault_cannot_hold_lands_made_portable_and_counted() {
        use crate::store::META_DIR;
        let (tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        // By its exact path Windows takes these names too.
        let album = crate::host_fs::exact_path(&album(&tmp));
        fs::write(album.join("aux.txt"), b"device").unwrap();
        fs::write(album.join("sub").join("nota."), b"dot").unwrap();
        let photo = tmp.path().join("photo.jpg");
        fs::write(&photo, b"jpeg").unwrap();

        // The chosen item's own name counts with the names under it.
        for (source, name, landed, renamed) in [
            (&album, "Camera/Roll", "Camera_Roll", 3),
            (&album, "..", "_", 3),
            (&album, META_DIR, ".upriv-meta_2", 2),
            (&photo, "aux.jpg", "aux_.jpg", 1),
            (&photo, "", "__2", 1),
        ] {
            let imported = import_named(&root, source, name).unwrap();
            assert_eq!(
                (imported.names[0].as_str(), imported.renamed),
                (landed, renamed),
                "{name:?}"
            );
        }
        let held = held_paths(&root);
        for path in ["Camera_Roll/aux_.txt", "Camera_Roll/sub/nota", "__2"] {
            assert!(held.iter().any(|held| held == path), "{path}: {held:?}");
        }
    }

    #[test]
    fn a_plain_reserved_chosen_name_refuses_before_unlock() {
        let (tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        let photo = tmp.path().join(".upriv-plain-marker");
        fs::write(&photo, b"marker").unwrap();
        let folder = tmp.path().join(".upriv-plain-dir");
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("a.txt"), b"hello").unwrap();

        for source in [&photo, &folder] {
            let err = refused_before_unlock(&root, &[chosen(source)], BlockedItems::LeaveOut);
            assert!(
                matches!(err, UprivError::VaultStoreInvalid { .. }),
                "{err:?}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn an_item_the_walk_finds_refuses_the_import_before_any_unlock() {
        use crate::error::ImportBlockReason;
        let (tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        let album = album(&tmp);
        let _socket = std::os::unix::net::UnixListener::bind(album.join("agent.sock")).unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let before = crate::test_support::dir_bytes(&vault_dir);

        let refused = refused_before_unlock(&root, &[chosen(&album)], BlockedItems::Refuse);
        let UprivError::ImportBlocked {
            count,
            items,
            whole,
        } = refused
        else {
            panic!("{refused:?}");
        };
        assert_eq!((count, whole), (1, false));
        assert_eq!(items[0].reason, ImportBlockReason::Special);
        assert_eq!(items[0].path, "Album/agent.sock");
        assert_eq!(crate::test_support::dir_bytes(&vault_dir), before);
        assert_eq!(session(&root), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_locked_file_is_not_opened_ahead_but_left_out_and_named() {
        use crate::error::ImportBlockReason;
        use std::os::unix::fs::PermissionsExt;
        if crate::test_support::running_as_root() {
            return;
        }
        let (tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        let album = album(&tmp);
        let locked = album.join("locked.txt");
        fs::write(&locked, b"secret").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();

        // The walk opens no file, so nothing refuses the import before the
        // copy: the locked file is left out, and the rest goes in.
        let imported = import(&root, &album, BlockedItems::Refuse, false).unwrap();
        assert_eq!((imported.imported, imported.left_out), (2, 0));
        assert_eq!(imported.unreadable.count, 1);
        assert_eq!(
            imported.unreadable.items,
            [crate::error::ImportBlockedItem {
                path: "Album/locked.txt".into(),
                reason: ImportBlockReason::Permission,
                files: None,
            }]
        );
        assert_eq!(
            held_paths(&root),
            ["Album", "Album/a.txt", "Album/sub", "Album/sub/b.txt"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn leaving_out_counts_what_the_walk_blocked_and_names_what_the_copy_could_not_read() {
        use crate::error::ImportBlockReason;
        use std::os::unix::fs::PermissionsExt;
        if crate::test_support::running_as_root() {
            return;
        }
        let (tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        let album = album(&tmp);
        fs::create_dir_all(album.join("db")).unwrap();
        fs::write(album.join("db/rows"), b"rows").unwrap();
        fs::write(album.join("locked.txt"), b"secret").unwrap();
        let mode = |path: &Path, bits: u32| {
            fs::set_permissions(path, fs::Permissions::from_mode(bits)).unwrap();
        };
        mode(&album.join("locked.txt"), 0o000);
        mode(&album.join("db"), 0o000);

        let imported = import(&root, &album, BlockedItems::LeaveOut, false);
        mode(&album.join("db"), 0o755);
        let imported = imported.unwrap();
        assert_eq!((imported.imported, imported.left_out), (2, 1));
        assert_eq!(imported.unreadable.count, 1);
        let unread = &imported.unreadable.items[0];
        assert_eq!(unread.reason, ImportBlockReason::Permission);
        assert!(unread.path.ends_with("locked.txt"), "{}", unread.path);
        assert_eq!(
            held_paths(&root),
            ["Album", "Album/a.txt", "Album/sub", "Album/sub/b.txt"]
        );
    }

    #[test]
    fn a_vault_an_import_made_and_left_unfinished_takes_no_other_import() {
        let (tmp, root) = data_folder_with(&[]);
        create_vault_with_welcome(
            &root,
            quiet_settings("notes", "Notes"),
            PW,
            FAST_KDF,
            None,
            NewVault::ForImport,
        )
        .unwrap();
        let refused = import(&root, &album(&tmp), BlockedItems::Refuse, false);
        assert!(
            matches!(refused, Err(UprivError::VaultImportUnfinished)),
            "{refused:?}"
        );
        assert!(load_vault_settings(root.vault_dir("notes").unwrap())
            .unwrap()
            .importing
            .is_some());
    }

    #[test]
    fn the_import_s_session_reads_as_importing_and_refuses_the_person_s_unlock() {
        let (tmp, root) = data_folder_with(&[]);
        let places = tmp.path().join("places");
        fs::create_dir_all(&places).unwrap();
        let mut settings = quiet_settings("notes", "Notes");
        settings.unlocked_folder.when_encrypted = EncryptedSwitch::On;
        unlocked_rows(&mut settings, &[&places]);
        create_vault_with_welcome(&root, settings, PW, FAST_KDF, None, NewVault::Complete).unwrap();
        staged(&root, &["a.txt"]);
        assert_eq!(session(&root), Some("importing"));
        let refused = open_vault(&root, "notes", PW);
        assert!(
            matches!(refused, Err(UprivError::VaultImportUnfinished)),
            "{refused:?}"
        );
        // Its folder is on, and still nothing outside the app sees the vault.
        assert_eq!(
            attach_unlocked_folder(&root, "notes", &test_job_id()).unwrap(),
            AttachAnswer::Off
        );
        assert!(!places.join(UNLOCKED_FOLDER_NAME).host_exists());

        let job = Job::untracked();
        let whole = end_import(&root, "notes", album_landed(), finished(), false, &job).unwrap();
        assert_eq!((whole.imported, whole.stopped), (1, false));
        assert!(!job.ends_as_stopped());
        assert_eq!(session(&root), None);
        assert_eq!(held_paths(&root), ["Album", "Album/a.txt"]);
    }

    #[test]
    fn a_stop_keeps_the_files_that_got_in_and_closes_the_vault() {
        let (_tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        staged(&root, &["a.txt", "b.txt"]);
        with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            session.close_backup = CloseBackup::Always;
            Ok(())
        })
        .unwrap();
        let job = Job::untracked();
        let stopped = end_import(
            &root,
            "notes",
            album_landed(),
            Err(UprivError::JobStopped),
            false,
            &job,
        )
        .unwrap();
        assert_eq!((stopped.imported, stopped.stopped), (2, true));
        assert!(job.ends_as_stopped());
        assert_eq!(session(&root), None);
        assert!(list_backups(&root, "notes").unwrap().is_empty());
        assert_eq!(held_paths(&root), ["Album", "Album/a.txt", "Album/b.txt"]);
    }

    #[test]
    fn a_stop_names_the_files_the_copy_had_already_failed_to_read() {
        let (_tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        staged(&root, &["a.txt"]);
        let unreadable = ImportUnreadable {
            count: 1,
            items: vec![crate::error::ImportBlockedItem {
                path: "Album/b.txt".into(),
                reason: crate::error::ImportBlockReason::Permission,
                files: None,
            }],
        };
        let job = Job::untracked();
        let stopped = end_import(
            &root,
            "notes",
            album_landed(),
            Ok(Ingested {
                unreadable: unreadable.clone(),
                changed: 1,
                stopped: true,
                not_reached: 3,
            }),
            false,
            &job,
        )
        .unwrap();
        assert!(stopped.stopped);
        assert_eq!(stopped.unreadable, unreadable);
        assert_eq!((stopped.changed, stopped.not_reached), (1, 3));
        assert!(job.ends_as_stopped());
        assert_eq!(session(&root), None);
        assert_eq!(held_paths(&root), ["Album", "Album/a.txt"]);
    }

    /// A stop before any file of the chosen folder got in takes out the
    /// folders the import made, so the vault is as it was and a new import
    /// lands under the same name again.
    #[test]
    fn a_stop_with_no_file_in_leaves_the_vault_as_it_was() {
        let (_tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        let before = held_paths(&root);
        staged(&root, &[]);
        fs_ensure_folder_path_staged(&root, "notes", "Album/inner", &mut HashSet::new()).unwrap();
        let job = Job::untracked();
        let stopped = end_import(
            &root,
            "notes",
            album_landed(),
            Err(UprivError::JobStopped),
            false,
            &job,
        )
        .unwrap();
        assert_eq!((stopped.imported, stopped.stopped), (0, true));
        assert_eq!(stopped.not_reached, 4, "every file it was to bring in");
        assert_eq!(session(&root), None);
        assert_eq!(held_paths(&root), before);
    }

    /// The stop kept every file of one chosen folder out: its folders go, and
    /// what got in stays, a chosen folder that holds no file too.
    #[test]
    fn a_stop_takes_out_only_the_chosen_folders_it_left_empty() {
        let (_tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        staged(&root, &["a.txt"]);
        let mut made = HashSet::new();
        for folder in ["Later/inner", "Empty"] {
            fs_ensure_folder_path_staged(&root, "notes", folder, &mut made).unwrap();
        }
        let item = |name: &str, files| LandedItem {
            name: name.into(),
            files,
        };
        let landed = Landed {
            items: vec![
                item("Album", 1),
                item("Later", 2),
                item("Empty", 0),
                // A chosen file that did not get in left nothing to take out.
                item("photo.jpg", 1),
            ],
            ..album_landed()
        };
        let ended = Err(UprivError::JobStopped);
        let job = Job::untracked();
        let stopped = end_import(&root, "notes", landed, ended, false, &job).unwrap();
        assert_eq!(stopped.names, ["Album", "Empty"]);
        assert_eq!(stopped.imported, 1);
        assert_eq!(held_paths(&root), ["Album", "Album/a.txt", "Empty"]);
    }

    #[test]
    fn a_failure_keeps_the_files_that_got_in_closes_the_vault_and_answers_the_error() {
        let (_tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        staged(&root, &["a.txt"]);
        with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            session.close_backup = CloseBackup::Always;
            Ok(())
        })
        .unwrap();
        let failed = end_import(
            &root,
            "notes",
            album_landed(),
            Err(crate::test_support::short_of_ram()),
            false,
            &Job::untracked(),
        );
        assert!(
            matches!(failed, Err(UprivError::InsufficientRam { .. })),
            "{failed:?}"
        );
        assert_eq!(session(&root), None, "closed, and not in recovery");
        assert!(list_backups(&root, "notes").unwrap().is_empty());
        assert_eq!(held_paths(&root), ["Album", "Album/a.txt"]);
    }

    /// The unlock gives a store that lost its `data/` the folder back, empty,
    /// so an import into it goes in.
    #[test]
    fn an_import_goes_into_a_vault_whose_store_lost_its_data_folder() {
        let (tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        let data = root
            .vault_store_dir("notes")
            .unwrap()
            .join(crate::store::DATA_DIR_NAME);
        fs::remove_dir_all(&data).unwrap();
        let imported = import(&root, &album(&tmp), BlockedItems::Refuse, false).unwrap();
        assert_eq!(imported.imported, 2);
        assert!(data.host_is_dir());
        open_vault(&root, "notes", PW).unwrap();
        assert_eq!(
            fs_read_file(&root, "notes", "/Album/sub/b.txt").unwrap(),
            b"beta"
        );
        close_vault(&root, "notes").unwrap();
    }

    /// A quit leaves the vault to its own close, Close now's, whatever ended
    /// the copy: that close seals the files that got in.
    #[test]
    fn a_quit_leaves_the_close_to_the_quit_s_close_of_every_vault() {
        let endings: [fn() -> UprivError; 2] =
            [|| UprivError::JobStopped, crate::test_support::short_of_ram];
        for ending in endings {
            let (_tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
            staged(&root, &["a.txt"]);
            let cut = end_import(
                &root,
                "notes",
                album_landed(),
                Err(ending()),
                true,
                &Job::untracked(),
            )
            .unwrap_err();
            assert_eq!(
                std::mem::discriminant(&cut),
                std::mem::discriminant(&ending()),
                "the answer is what ended the copy"
            );
            assert_eq!(session(&root), Some("importing"));

            assert_eq!(close_all_vaults_now(&root).unwrap(), ["notes"]);
            assert_eq!(session(&root), None);
            assert_eq!(held_paths(&root), ["Album", "Album/a.txt"]);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_seal_that_fails_lets_the_vault_go_as_a_crash_would_and_nothing_is_lost() {
        use crate::vault::fs::{fs_unclaimed_list, fs_unclaimed_put_back};
        use std::os::unix::fs::PermissionsExt;
        if crate::test_support::running_as_root() {
            return;
        }
        for failure in [
            None,
            Some(UprivError::JobStopped),
            Some(crate::test_support::short_of_ram()),
        ] {
            let (_tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
            staged(&root, &["a.txt"]);
            let index_dir = root
                .vault_store_dir("notes")
                .unwrap()
                .join(crate::store::INDEX_DIR_NAME);
            let restore = crate::host_fs::metadata(&index_dir).unwrap().permissions();
            let mut locked = restore.clone();
            locked.set_mode(0o555);
            crate::host_fs::set_permissions(&index_dir, locked).unwrap();
            let ended = end_import(
                &root,
                "notes",
                album_landed(),
                failure.map_or_else(finished, Err),
                false,
                &Job::untracked(),
            );
            crate::host_fs::set_permissions(&index_dir, restore).unwrap();
            assert!(ended.is_err());
            assert_eq!(session(&root), Some("unclean_close"), "as after a crash");

            // The next unlock finds unclaimed, named, what no seal named.
            open_vault(&root, "notes", PW).unwrap();
            let unclaimed = fs_unclaimed_list(&root, "notes").unwrap();
            assert_eq!(unclaimed.len(), 1);
            assert_eq!(unclaimed[0].file.as_ref().unwrap().path, "/Album/a.txt");
            fs_unclaimed_put_back(&root, "notes", &[unclaimed[0].name.clone()]).unwrap();
            assert_eq!(
                fs_read_file(&root, "notes", "/Album/a.txt").unwrap(),
                b"a.txt"
            );
            close_vault(&root, "notes").unwrap();
        }
    }

    #[test]
    fn a_plain_text_vault_fills_no_folder_while_files_go_in() {
        let (tmp, root) = data_folder_with(&[]);
        let places = tmp.path().join("places");
        fs::create_dir_all(&places).unwrap();
        let mut settings = quiet_settings("notes", "Notes");
        settings.storage = VaultStorage {
            mode: VaultStorageMode::PlainText,
            plain_files: VaultPlainFiles::Whole,
        };
        unlocked_rows(&mut settings, &[&places]);
        create_vault_with_welcome(&root, settings, PW, FAST_KDF, None, NewVault::Complete).unwrap();

        staged(&root, &["a.txt"]);
        let unlocked = places.join(UNLOCKED_FOLDER_NAME);
        assert!(!unlocked.host_exists());
        let dir = root.vault_dir("notes").unwrap();
        assert!(with_open_session(&dir, |session| Ok(session.plain.is_none())).unwrap());
        end_import(
            &root,
            "notes",
            album_landed(),
            finished(),
            false,
            &Job::untracked(),
        )
        .unwrap();
        assert!(!unlocked.host_exists());
    }

    #[test]
    fn back_up_when_it_ends_writes_a_backup_whatever_the_vault_s_settings_say() {
        let (tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        let imported = import(&root, &album(&tmp), BlockedItems::Refuse, true).unwrap();
        assert!(imported.closed.backup_folder.is_some());
        assert!(!imported.closed.backup_failed);
        let backups = list_backups(&root, "notes").unwrap();
        assert_eq!(backups.len(), 1);
        assert!(!backups[0].pinned, "as a close writes it");
        let file = crate::host_fs::File::open(&backups[0].path).unwrap();
        let archive = zip::ZipArchive::new(file).unwrap();
        let blobs = archive
            .file_names()
            .filter(|name| name.ends_with(".blob"))
            .count();
        assert!(blobs >= 2, "the imported files are in it: {blobs}");
    }

    #[test]
    fn a_whole_import_with_files_it_could_not_read_still_writes_its_backup() {
        let (_tmp, root) = closed_vault(quiet_settings("notes", "Notes"));
        staged(&root, &["a.txt"]);
        with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            session.close_backup = CloseBackup::Always;
            Ok(())
        })
        .unwrap();
        let unreadable = ImportUnreadable {
            count: 1,
            items: vec![crate::error::ImportBlockedItem {
                path: "Album/b.txt".into(),
                reason: crate::error::ImportBlockReason::Permission,
                files: None,
            }],
        };
        let mut landed = album_landed();
        landed.left_out = 2;
        let whole = end_import(
            &root,
            "notes",
            landed,
            Ok(Ingested {
                unreadable: unreadable.clone(),
                changed: 0,
                stopped: false,
                not_reached: 0,
            }),
            false,
            &Job::untracked(),
        )
        .unwrap();
        assert!(!whole.stopped);
        assert_eq!(whole.unreadable, unreadable);
        assert_eq!(whole.left_out, 2);
        assert!(whole.closed.backup_folder.is_some());
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 1);
    }

    #[test]
    fn without_back_up_when_it_ends_the_import_writes_none_and_the_next_close_does() {
        let mut settings = quiet_settings("notes", "Notes");
        settings.backup.enabled = true;
        let (tmp, root) = closed_vault(settings);
        let imported = import(&root, &album(&tmp), BlockedItems::Refuse, false).unwrap();
        assert_eq!(imported.closed.backup_folder, None);
        assert!(list_backups(&root, "notes").unwrap().is_empty());

        open_vault(&root, "notes", PW).unwrap();
        close_vault(&root, "notes").unwrap();
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 1);
    }
}
