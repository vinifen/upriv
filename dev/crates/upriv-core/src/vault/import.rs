//! Import a `.zip` of `store/` (ciphertext copy) or unpack a backup, named by
//! its key (`super::backup`), into a new vault.

use crate::host_fs::File;
use crate::host_fs::HostFsQuery;
use std::io::{ErrorKind, Read, Seek};
use std::path::Path;

use crate::config::{save_vault_config, taken_vault_ids, VaultConfig};
use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::paths::{display_name_to_vault_id, DataFolder};
use crate::session::{with_vault_dir_lock, Job, JobKind};
use crate::store::{content_hash_hex, load_header, VaultStorage, INDEX_DIR_NAME};

use super::backup::{copy_ciphertext_tree, hold_backup_zip, split_backup_locator};
use super::carried_backups::{
    clear_published_marker, publish_staged, remove_staged, stage_carried_backups, staging_dir,
};
use super::create::{claim_new_vault_dir, fresh_marks, NewVault};
use super::embedded_settings::parse_embedded_settings;
use super::meta_folder::{read_carried_settings, CarriedSettings};
use super::package::imported_vault_name;
use super::persistence::{save_vault_persistence, VaultPersistence};
use super::unfinished::{forget_import, record_import};
use super::zip_io::{
    buffered_zip_reader, read_store_zip_config, unzip_store_bytes, unzip_store_path,
};

pub(crate) fn map_archive_open_error(path: &Path, error: std::io::Error) -> UprivError {
    match crate::paths::nofollow_reject(&error) {
        Some(crate::paths::NofollowReject::Symlink) => UprivError::VaultStoreInvalid {
            path: path.to_path_buf(),
            detail: "refusing a symlink".into(),
        },
        Some(crate::paths::NofollowReject::NonFile) => UprivError::VaultStoreInvalid {
            path: path.to_path_buf(),
            detail: "refusing a non-file".into(),
        },
        None if archive_open_unreadable(&error) => {
            UprivError::ImportArchiveNotFound(path.to_path_buf())
        }
        None => error.into(),
    }
}

/// Missing, denied, or `O_NOFOLLOW` rejected by Android FUSE (Downloads).
/// Those are the chosen archive, not the data folder (`io_error`).
fn archive_open_unreadable(error: &std::io::Error) -> bool {
    if matches!(
        error.kind(),
        ErrorKind::NotFound | ErrorKind::PermissionDenied
    ) {
        return true;
    }
    #[cfg(unix)]
    {
        matches!(
            error.raw_os_error(),
            Some(libc::ENOENT | libc::EACCES | libc::EPERM)
        )
    }
    #[cfg(not(unix))]
    {
        let _ = error;
        false
    }
}

fn prepare_imported_id(root: &DataFolder, config: &mut VaultConfig) -> Result<String> {
    config.vault.display_name = crate::config::vault_config::normalize_and_validate_display_name(
        &config.vault.display_name,
    )?;
    let mut existing: Vec<String> = taken_vault_ids(root)?.into_iter().collect();
    existing.sort();
    if config.vault.id.trim().is_empty() {
        config.vault.id = display_name_to_vault_id(&config.vault.display_name, &existing);
    }
    let id = config.vault.id.trim().to_string();
    config.vault.id = id.clone();
    Ok(id)
}

/// Make the new vault and fill its `store/` with `fill_store` while `job`
/// runs. A failure or a stop removes the folder; a crash leaves it recorded as
/// unfinished, and the next launch removes it.
///
/// The copied store keeps the storage value sealed in its index, which only
/// its password could change, so the new `config.toml` holds `carried`, the
/// copy the source carried beside it, whatever `config` says. A copy that
/// disagrees with the sealed value meets a reset at the first open.
///
/// `stage_backups` puts the backups the source carries in a staging folder
/// (its second argument) once the store is whole, while the job can still
/// stop. Record the complete store before publishing any backups. The
/// launch sweep can then finish publication after an interruption.
fn materialize_imported_store<T>(
    root: &DataFolder,
    mut config: VaultConfig,
    carried: VaultStorage,
    keep_backups: bool,
    job: &Job,
    fill_store: impl FnOnce(&Path) -> Result<T>,
    stage_backups: impl FnOnce(&Path, &Path, &str, T) -> Result<usize>,
) -> Result<String> {
    config.storage = carried;
    // A copied store is whole once its copy lands; until then the record
    // below covers it, and a cut-off copy is removed.
    fresh_marks(&mut config, NewVault::Complete);
    let id = prepare_imported_id(root, &mut config)?;
    let dest = root.vault_dir(&id)?;
    crate::host_fs::create_dir_all_private(root.vaults_dir())?;
    let _preparing = claim_new_vault_dir(root, &dest)?;
    let mut staging = staging_dir(root, &id)?;
    let mut backups = root.backups_dir(&id)?;
    with_vault_dir_lock(&dest, || {
        let mut owner = None;
        let mut published = false;
        let created: Result<()> = (|| {
            let token = record_import(root, &id, &dest)?;
            save_vault_config(&dest, &config)?;
            let store = dest.join(crate::paths::STORE_DIR_NAME);
            let allowance = fill_store(&store)?;
            crate::store::ensure_danger_notice(&store)?;
            load_header(&store)?;
            if !store.join(INDEX_DIR_NAME).host_is_dir() {
                return Err(UprivError::VaultStoreInvalid {
                    path: store.clone(),
                    detail: "imported store is missing index/".into(),
                });
            }
            let token = owner.insert(token);
            let mut external = false;
            if keep_backups {
                // Resolve the wizard's selection directly. Automatic failover
                // must never redirect an import to an unintended folder.
                use crate::folder_list::{backup, Selection};
                let device = crate::device::this_device();
                let vault = &config.backup.devices;
                let app = match vault.selection_here(device) {
                    Selection::Fixed(backup::VaultBackupChoice::Inherit) | Selection::Nothing => {
                        crate::config::load_app_settings_at(root.root())?
                            .settings
                            .backups
                    }
                    _ => Default::default(),
                };
                let place = backup::checked_selection(&app, vault, device).ok_or(
                    UprivError::BackupUnavailable(crate::folder_probe::FolderState::Refused),
                )?;
                let active = super::backup_folder::BackupTarget::of(place, &dest, &id);
                if !active.is_default_path() {
                    let state = super::backup_folder::check_target(
                        &dest,
                        &active,
                        None,
                        crate::folder_probe::FOLDER_STATUS_CHECK_LIMIT,
                    );
                    if !state.is_ok() {
                        return Err(UprivError::BackupUnavailable(state));
                    }
                    backups = active.dir;
                    super::backup::check_backup_dirs(&backups)?;
                    crate::host_fs::create_dir_all_private(&backups)?;
                    super::backup::check_backup_dirs(&backups)?;
                    if !crate::host_fs::symlink_metadata(&backups)?.is_dir() {
                        return Err(UprivError::BackupUnavailable(
                            crate::folder_probe::FolderState::Refused,
                        ));
                    }
                    external = true;
                    staging = backups.join(format!(".{id}.importing"));
                }
            }
            let staged = stage_backups(&store, &staging, token, allowance)?;
            job.final_step()?;
            let hash = content_hash_hex(&store)?;
            let mut record =
                VaultPersistence::closed(id.clone(), config.vault.display_name.clone(), Some(hash));
            if external && staged > 0 {
                record.backup_folder_id = Some(id.clone());
                let reference = record.folder_ref_for(&backups.to_string_lossy());
                for name in super::carried_backups::prepare_external_saves(&staging, &backups)? {
                    record.backups_written.push(super::persistence::WrittenZip {
                        file_key: Some(super::persistence::backup_file_key(
                            &staging.join(super::backup::SAVES_DIR).join(&name),
                        )?),
                        pending: None,
                        name,
                        folder: reference.clone(),
                    });
                }
            }
            save_vault_persistence(&dest, &record)?;
            if staged > 0 {
                publish_staged(&staging, &backups, token)?;
                published = true;
            }
            Ok(())
        })();
        if let Some(token) = owner {
            if published && clear_published_marker(&backups, &token).is_err() {
                // Both the vault and backups are complete. Retry only marker cleanup.
                return created;
            }
            if created.is_err() {
                let _ = remove_staged(&staging, &token);
            }
        }
        let folder_gone = created.is_ok() || crate::host_fs::remove_dir_all(&dest).is_ok();
        if folder_gone {
            forget_import(root, &id, &dest);
        }
        created
    })?;
    crate::config::app_settings::reconcile_devices(root);
    log_event(LogLevel::Info, "vault_imported", &[("id", id.as_str())]);
    Ok(id)
}

/// Create a new vault whose `store/` is a ciphertext copy of the zip payload,
/// as the job `job_id`. With `keep_backups`, the backups the zip carries
/// join saves/ in the new vault's selected backup folder.
pub fn import_store_zip(
    root: &DataFolder,
    config: VaultConfig,
    zip_bytes: &[u8],
    keep_backups: bool,
    job_id: &str,
) -> Result<String> {
    let vault_id = config.vault.id.clone();
    let carried = carried_storage(std::io::Cursor::new(zip_bytes))?;
    Job::run(job_id, JobKind::VaultImport, Some(&vault_id), |job| {
        materialize_imported_store(
            root,
            config,
            carried,
            keep_backups,
            job,
            |store| unzip_store_bytes(zip_bytes, store, job),
            |store, staging, token, remaining| {
                if keep_backups {
                    let reader = std::io::Cursor::new(zip_bytes);
                    return stage_carried_backups(reader, store, staging, token, remaining, job);
                }
                Ok(0)
            },
        )
    })
}

/// Same as [`import_store_zip`], reading the archive from disk one entry at a time.
fn import_store_zip_path(
    root: &DataFolder,
    config: VaultConfig,
    zip_path: &Path,
    keep_backups: bool,
    job: &Job,
) -> Result<String> {
    if !zip_path.is_absolute() || !zip_path.host_is_file() {
        return Err(UprivError::ImportArchiveNotFound(zip_path.to_path_buf()));
    }
    let file = File::open(zip_path).map_err(|error| map_archive_open_error(zip_path, error))?;
    let carried = carried_storage(buffered_zip_reader(file)?)?;
    materialize_imported_store(
        root,
        config,
        carried,
        keep_backups,
        job,
        |store| unzip_store_path(zip_path, store, job),
        |store, staging, token, remaining| {
            if keep_backups {
                let file = File::open(zip_path)
                    .map_err(|error| map_archive_open_error(zip_path, error))?;
                return stage_carried_backups(
                    buffered_zip_reader(file)?,
                    store,
                    staging,
                    token,
                    remaining,
                    job,
                );
            }
            Ok(0)
        },
    )
}

/// Create a new vault by copying an existing ciphertext `store/` (or backup)
/// tree. A folder carries no settings Upriv reads, so its copy of the storage
/// value is the default.
fn import_store_tree(
    root: &DataFolder,
    config: VaultConfig,
    src: &Path,
    job: &Job,
) -> Result<String> {
    if !src.host_is_dir() {
        return Err(UprivError::VaultPathNotFound(src.display().to_string()));
    }
    materialize_imported_store(
        root,
        config,
        VaultStorage::default(),
        false,
        job,
        |store| copy_ciphertext_tree(src, store, job),
        |_, _, _, _| Ok(0),
    )
}

/// The storage value the `config.toml` beside a store zip's `store/` holds.
/// A zip with no settings, settings that do not read, or settings a newer
/// Upriv wrote carries the default. `FileTooNew` when a header file of its
/// store is a newer Upriv's: the import makes nothing.
fn carried_storage<R: Read + Seek>(reader: R) -> Result<VaultStorage> {
    let carried = match read_store_zip_config(reader) {
        Ok(carried) => carried,
        Err(error @ UprivError::FileTooNew { .. }) => return Err(error),
        Err(_) => return Ok(VaultStorage::default()),
    };
    Ok(carried
        .config
        .and_then(|bytes| parse_embedded_settings(&bytes).ok())
        .map(|settings| settings.config.storage)
        .unwrap_or_default())
}

/// The locator `backup:<vault id>/<key>`: the backup a new vault is made
/// from, by the vault whose backup it is and its key (`<folder>/<file>` or
/// `<folder>/saves/<file>`). Anything else is no locator.
pub fn parse_backup_import_path(path: &str) -> Option<(String, String)> {
    let (id, key) = path.strip_prefix(BACKUP_LOCATOR_PREFIX)?.split_once('/')?;
    if !crate::paths::slug_id_is_valid(id) {
        return None;
    }
    split_backup_locator(key).map(|key| (id.to_string(), key))
}

/// What starts a backup's locator ([`parse_backup_import_path`]).
pub const BACKUP_LOCATOR_PREFIX: &str = "backup:";

/// What a store zip carries for the vault made from it.
#[derive(Debug, Clone)]
pub struct StoreZipSettings {
    /// The `config.toml` beside `store/`, with the unlock effort its header
    /// names ([`read_carried_settings`]).
    pub settings: CarriedSettings,
    /// The name the new vault takes: the name its settings hold, as the
    /// person typed it, or else the zip's vault folder, the id of the vault
    /// it came from (`super::package::imported_vault_name`). `None` when the
    /// zip holds no store.
    pub vault_name: Option<String>,
    /// How many backups of the vault it carries.
    pub backups: usize,
}

fn store_zip_settings<R: Read + Seek>(reader: R) -> Result<StoreZipSettings> {
    let carried = read_store_zip_config(reader)?;
    let settings = match carried.config {
        Some(bytes) => read_carried_settings(&mut bytes.as_slice())?,
        None => CarriedSettings::None,
    };
    let settings = settings.with_effort(carried.kdf);
    let backups = carried.backups;
    let envelope = carried.envelope;
    let carried = settings
        .read()
        .map(|settings| settings.config.vault.display_name.as_str());
    let vault_name = envelope.map(|envelope| imported_vault_name(carried, envelope.package()));
    Ok(StoreZipSettings {
        settings,
        vault_name,
        backups,
    })
}

/// Public settings and the vault's name inside a store zip or a backup
/// locator. A missing `config.toml`, or one that does not read, is no
/// settings. `FileTooNew` when a header file of its store is a newer
/// Upriv's: no vault is made from it.
pub fn read_import_zip_settings(root: &DataFolder, archive_path: &str) -> Result<StoreZipSettings> {
    // A backup is held while its settings are read, as for a create from it.
    let (_reading, zip_path) = if let Some((id, key)) = parse_backup_import_path(archive_path) {
        let (reading, zip) = hold_backup_zip(root, &id, &key)?;
        (Some(reading), zip)
    } else {
        let path = Path::new(archive_path);
        if !path.is_absolute() || !path.host_is_file() {
            return Err(UprivError::ImportArchiveNotFound(path.to_path_buf()));
        }
        (None, path.to_path_buf())
    };
    let file = File::open(&zip_path).map_err(|error| map_archive_open_error(&zip_path, error))?;
    store_zip_settings(buffered_zip_reader(file)?)
}

/// [`read_import_zip_settings`] for a store zip already in memory.
pub fn read_import_zip_bytes_settings(zip_bytes: &[u8]) -> Result<StoreZipSettings> {
    store_zip_settings(std::io::Cursor::new(zip_bytes))
}

/// Unpack the backup `key` of `source_vault_id` into a new vault. The zip is
/// held for the whole copy, so no delete overwrites it while it is read.
fn import_from_backup(
    root: &DataFolder,
    source_vault_id: &str,
    key: &str,
    config: VaultConfig,
    job: &Job,
) -> Result<String> {
    let (_reading, zip) = hold_backup_zip(root, source_vault_id, key)?;
    import_store_zip_path(root, config, &zip, false, job)
}

/// Zip file, ciphertext directory, or backup locator (`backup:<id>/<key>`,
/// [`parse_backup_import_path`]), as the job `job_id`. With `keep_backups`,
/// the backups a zip file carries join the new vault's backups.
pub fn import_store_from_archive_path(
    root: &DataFolder,
    config: VaultConfig,
    archive_path: &str,
    keep_backups: bool,
    job_id: &str,
) -> Result<String> {
    let vault_id = config.vault.id.clone();
    Job::run(job_id, JobKind::VaultImport, Some(&vault_id), |job| {
        if let Some((source_id, key)) = parse_backup_import_path(archive_path) {
            return import_from_backup(root, &source_id, &key, config, job);
        }
        let path = Path::new(archive_path);
        if path.host_is_dir() {
            return import_store_tree(root, config, path, job);
        }
        import_store_zip_path(root, config, path, keep_backups, job)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;
    use crate::test_support::FAST_KDF;
    use crate::test_support::{data_folder_with, test_job_id};
    use crate::vault::{close_vault, create_vault, list_backups, open_vault};

    fn sample_config(id: &str, name: &str) -> VaultConfig {
        toml::from_str(&format!(
            r#"
[vault]
id = "{id}"
display_name = "{name}"
order = 1
[storage]
mode = "encrypted"
"#
        ))
        .expect("config")
    }

    #[test]
    fn a_backup_locator_names_a_backup_by_its_vault_and_key() {
        assert_eq!(
            parse_backup_import_path("backup:notes/data/20260528120000-notes.zip"),
            Some(("notes".into(), "data/20260528120000-notes.zip".into()))
        );
        assert_eq!(
            parse_backup_import_path("backup:notes/f2/saves/Trip.zip"),
            Some(("notes".into(), "f2/saves/Trip.zip".into()))
        );
        // A backup is known by what it holds, so any zip file name is a key.
        assert_eq!(
            parse_backup_import_path("backup:notes/data/notes.zip"),
            Some(("notes".into(), "data/notes.zip".into()))
        );
        assert_eq!(
            parse_backup_import_path("backup:notes/use/20260528120000-notes.zip"),
            Some(("notes".into(), "use/20260528120000-notes.zip".into()))
        );
        // A name whose id was cut to fit its folder.
        assert_eq!(
            parse_backup_import_path("backup:notes/data/20260528120000.zip"),
            Some(("notes".into(), "data/20260528120000.zip".into()))
        );
        for refused in [
            "backup:notes/20260528120000-notes.zip",
            "backup:notes/data/CON.zip",
            "backup:notes/data/notes.txt",
            "backup:notes/elsewhere/20260528120000-notes.zip",
            "backup:notes/data/saves/saves/20260528120000-notes.zip",
            "backup:../data/20260528120000-notes.zip",
            "backup:Notes/data/20260528120000-notes.zip",
            "/tmp/backup:notes/data/20260528120000-notes.zip",
            "/tmp/Notes.zip",
        ] {
            assert_eq!(parse_backup_import_path(refused), None, "{refused}");
        }
    }

    #[test]
    fn a_backup_being_copied_into_a_new_vault_is_held_until_the_copy_ends() {
        use crate::vault::{delete_backups, delete_vault};
        use std::cell::RefCell;
        use std::rc::Rc;

        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
        let key = list_backups(&root, "notes").unwrap()[0].key.clone();

        // Both deletes, asked while the copy writes its new vault.
        let refused = Rc::new(RefCell::new(None));
        let seen = Rc::clone(&refused);
        let (during, asked) = (root.clone(), key.clone());
        crate::paths::observe_atomic_writes(Some(Box::new(move || {
            if seen.borrow().is_some() {
                return;
            }
            let zip = delete_backups(
                &during,
                "notes",
                std::slice::from_ref(&asked),
                false,
                &test_job_id(),
            );
            let vault = delete_vault(&during, "notes", Default::default(), false, &test_job_id());
            *seen.borrow_mut() = Some((
                matches!(zip, Err(UprivError::BackupInUse)),
                matches!(vault, Err(UprivError::VaultConfigBusy { .. })),
            ));
        })));
        let copied = import_from_backup(
            &root,
            "notes",
            &key,
            sample_config("notes-backup", "Notes backup"),
            &Job::untracked(),
        );
        crate::paths::observe_atomic_writes(None);
        copied.unwrap();
        assert_eq!(*refused.borrow(), Some((true, true)));

        // Once the copy ends, the backup and its vault are free again.
        delete_backups(
            &root,
            "notes",
            std::slice::from_ref(&key),
            false,
            &test_job_id(),
        )
        .unwrap();
        delete_vault(&root, "notes", Default::default(), false, &test_job_id()).unwrap();
    }

    /// A backup and the zip of an export carry the vault's positions list
    /// with `store/`: a vault made from either keeps a list that names its
    /// own index, so its first open in a mode that overwrites notes no file
    /// rewritten.
    #[test]
    fn a_vault_made_from_a_store_copy_keeps_a_positions_list_for_its_index() {
        const PW: &[u8] = b"pass-word-ok";
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(&root, sample_config("notes", "Notes"), PW, FAST_KDF).unwrap();
        open_vault(&root, "notes", PW).unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"listed").unwrap();
        close_vault(&root, "notes").unwrap();
        let key = list_backups(&root, "notes").unwrap()[0].key.clone();
        let from_backup = import_from_backup(
            &root,
            "notes",
            &key,
            sample_config("from-backup", "From backup"),
            &Job::untracked(),
        )
        .unwrap();
        let out = tempfile::tempdir().unwrap();
        let exported = crate::vault::export_store_zip(
            &root,
            "notes",
            Default::default(),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let zip = crate::host_fs::read(&exported.path).unwrap();
        let from_zip = import_store_zip(
            &root,
            sample_config("from-zip", "From zip"),
            &zip,
            false,
            &test_job_id(),
        )
        .unwrap();

        for id in [from_backup, from_zip] {
            let store = root.vault_store_dir(&id).unwrap();
            assert!(super::super::positions::read_in(&store).is_some(), "{id}");
            open_vault(&root, &id, PW).unwrap();
            let rewritten = crate::session::with_open_session(&root.vault_dir(&id).unwrap(), |s| {
                Ok(s.index.rewritten.len())
            })
            .unwrap();
            assert_eq!(rewritten, 0, "{id}");
            close_vault(&root, &id).unwrap();
        }
    }

    #[test]
    fn import_from_backup_copies_ciphertext_into_new_vault() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
        let backups = list_backups(&root, "notes").unwrap();
        assert!(!backups.is_empty(), "close should freeze a backup");
        let key = backups[0].key.clone();
        let new_id = import_from_backup(
            &root,
            "notes",
            &key,
            sample_config("notes-backup", "Notes backup"),
            &Job::untracked(),
        )
        .unwrap();
        assert_eq!(new_id, "notes-backup");
        assert!(root.vault_store_dir("notes-backup").unwrap().host_is_dir());
        crate::store::load_header(root.vault_store_dir("notes-backup").unwrap())
            .expect("imported header");
        let notice = crate::store::STORE_DANGER_FILE_NAME;
        assert_eq!(
            crate::host_fs::read(root.vault_store_dir("notes").unwrap().join(notice)).unwrap(),
            crate::host_fs::read(root.vault_store_dir("notes-backup").unwrap().join(notice))
                .unwrap()
        );
    }

    #[test]
    fn a_damaged_blob_restores_the_rest_of_the_vault() {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"first file").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/b.txt", b"second file").unwrap();
        let a_blob =
            crate::session::with_open_session(&root.vault_dir("notes").unwrap(), |session| {
                let (file_id, _, _) = session
                    .index
                    .find("a.txt")
                    .and_then(|node| node.as_file())
                    .expect("a.txt");
                Ok(format!("{}/{file_id}.blob", &file_id[..2]))
            })
            .unwrap();
        close_vault(&root, "notes").unwrap();
        let key = list_backups(&root, "notes").unwrap()[0].key.clone();
        let mut bytes = crate::host_fs::read(
            super::super::backup::locate_backup_zip(&root, "notes", &key).unwrap(),
        )
        .unwrap();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes.clone())).unwrap();
        let blob = (0..archive.len())
            .find(|&index| archive.by_index(index).unwrap().name().ends_with(&a_blob))
            .expect("the blob of a.txt");
        let entry = archive.by_index(blob).unwrap();
        // Past the key copy and the nonce, inside the blob's one chunk: the
        // zip checksum no longer matches either.
        let in_chunk = (entry.data_start() + crate::store::KEY_COPY_LEN + 30) as usize;
        drop(entry);
        drop(archive);
        bytes[in_chunk] ^= 0x01;
        let damaged = tmp.path().join("damaged.zip");
        crate::host_fs::write(&damaged, &bytes).unwrap();

        let from_file = import_store_zip_path(
            &root,
            sample_config("copy", "Copy"),
            &damaged,
            false,
            &Job::untracked(),
        );
        let from_bytes = import_store_zip(
            &root,
            sample_config("copy2", "Copy 2"),
            &bytes,
            false,
            &test_job_id(),
        );
        for id in [from_file.unwrap(), from_bytes.unwrap()] {
            open_vault(&root, &id, b"pass-word-ok").unwrap();
            assert!(crate::vault::fs_read_file(&root, &id, "/a.txt").is_err());
            assert_eq!(
                crate::vault::fs_read_file(&root, &id, "/b.txt").unwrap(),
                b"second file"
            );
            close_vault(&root, &id).unwrap();
        }
    }

    #[test]
    fn import_zip_rejects_relative_filename() {
        let (_tmp, root) = data_folder_with(&[]);
        let err = import_store_from_archive_path(
            &root,
            sample_config("x", "X"),
            "Notes.zip",
            false,
            &test_job_id(),
        )
        .unwrap_err();
        assert!(matches!(err, UprivError::ImportArchiveNotFound(_)));
    }

    #[test]
    fn import_zip_rejects_missing_absolute_file() {
        let (tmp, root) = data_folder_with(&[]);
        let missing = tmp.path().join("no-such.zip");
        let err = import_store_from_archive_path(
            &root,
            sample_config("x", "X"),
            missing.to_str().expect("utf8 path"),
            false,
            &test_job_id(),
        )
        .unwrap_err();
        assert!(matches!(err, UprivError::ImportArchiveNotFound(_)));
    }

    #[test]
    fn import_zip_allows_while_another_vault_is_open() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        create_vault(
            &root,
            sample_config("other", "Other"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let out = tempfile::tempdir().unwrap();
        let exported = crate::vault::export_store_zip(
            &root,
            "notes",
            Default::default(),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let zip = crate::host_fs::read(&exported.path).unwrap();
        open_vault(&root, "other", b"pass-word-ok").unwrap();
        let new_id = import_store_zip(
            &root,
            sample_config("copy", "Copy"),
            &zip,
            false,
            &test_job_id(),
        )
        .expect("file import");
        assert_eq!(new_id, "copy");
        close_vault(&root, "other").unwrap();
    }

    #[test]
    fn a_stopped_import_leaves_no_vault_and_no_record() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let out = tempfile::tempdir().unwrap();
        let exported = crate::vault::export_store_zip(
            &root,
            "notes",
            Default::default(),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let zip = crate::host_fs::read(&exported.path).unwrap();
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        crate::session::stop_job(&id).unwrap();
        let err = materialize_imported_store(
            &root,
            sample_config("copy", "Copy"),
            VaultStorage::default(),
            false,
            &job,
            |store| unzip_store_bytes(&zip, store, &job),
            |_, _, _, _| Ok(0),
        )
        .unwrap_err();
        assert!(matches!(
            job.settle::<()>(Err(err)),
            Err(UprivError::JobStopped)
        ));
        assert!(!root.vault_dir("copy").unwrap().host_exists());
        let state = crate::runtime_state::load_runtime_state(&root).unwrap();
        assert!(state.unfinished_creates.is_empty());
    }

    /// A stop once the backups a store copy carries are staged takes them
    /// back with the vault: nothing joins the data folder's backups.
    #[test]
    fn a_stop_after_the_backups_are_staged_takes_them_back() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        crate::vault::save_backup_now(&root, "notes", &test_job_id()).unwrap();
        let out = tempfile::tempdir().unwrap();
        let include = crate::vault::StoreExportInclude {
            backups: crate::BackupScope::InUse,
        };
        let exported =
            crate::vault::export_store_zip(&root, "notes", include, out.path(), &test_job_id())
                .unwrap();
        let zip = crate::host_fs::read(&exported.path).unwrap();
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        let staged = std::cell::Cell::new(0);
        let err = materialize_imported_store(
            &root,
            sample_config("copy", "Copy"),
            VaultStorage::default(),
            true,
            &job,
            |store| unzip_store_bytes(&zip, store, &job),
            |store, staging, token, remaining| {
                staged.set(stage_carried_backups(
                    std::io::Cursor::new(&zip),
                    store,
                    staging,
                    token,
                    remaining,
                    &job,
                )?);
                crate::session::stop_job(&id).unwrap();
                Ok(staged.get())
            },
        )
        .unwrap_err();
        assert_eq!(staged.get(), 1);
        assert!(matches!(
            job.settle::<()>(Err(err)),
            Err(UprivError::JobStopped)
        ));
        assert!(!root.vault_dir("copy").unwrap().host_exists());
        assert!(!root.backups_dir("copy").unwrap().host_exists());
        assert!(!staging_dir(&root, "copy").unwrap().host_exists());
    }

    #[test]
    fn import_from_backup_copies_frozen_tree_while_source_is_open() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
        let key = list_backups(&root, "notes").unwrap()[0].key.clone();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let new_id = import_from_backup(
            &root,
            "notes",
            &key,
            sample_config("notes-backup", "Notes backup"),
            &Job::untracked(),
        )
        .unwrap();
        assert_eq!(new_id, "notes-backup");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn import_from_backup_allows_while_another_vault_is_open() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        create_vault(
            &root,
            sample_config("other", "Other"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
        let key = list_backups(&root, "notes").unwrap()[0].key.clone();
        open_vault(&root, "other", b"pass-word-ok").unwrap();
        let new_id = import_from_backup(
            &root,
            "notes",
            &key,
            sample_config("notes-backup", "Notes backup"),
            &Job::untracked(),
        )
        .unwrap();
        assert_eq!(new_id, "notes-backup");
        close_vault(&root, "other").unwrap();
    }

    const PLAIN_WHOLE: VaultStorage = VaultStorage {
        mode: crate::store::VaultStorageMode::PlainText,
        plain_files: crate::store::VaultPlainFiles::Whole,
    };

    /// A closed plain-text vault `notes` of every file, and the store zip of it.
    fn plain_vault_zip(root: &DataFolder) -> Vec<u8> {
        let mut config = sample_config("notes", "Notes");
        config.storage = PLAIN_WHOLE;
        create_vault(root, config, b"pass-word-ok", FAST_KDF).unwrap();
        let out = tempfile::tempdir().unwrap();
        let exported = crate::vault::export_store_zip(
            root,
            "notes",
            Default::default(),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        crate::host_fs::read(&exported.path).unwrap()
    }

    fn sealed_storage(root: &DataFolder, vault_id: &str) -> VaultStorage {
        crate::store::open_store(root.vault_store_dir(vault_id).unwrap(), b"pass-word-ok")
            .unwrap()
            .index
            .storage
    }

    #[test]
    fn a_store_zip_copy_keeps_its_sealed_value_and_takes_the_copy_it_carries() {
        let (_tmp, root) = data_folder_with(&[]);
        let zip = plain_vault_zip(&root);
        let asked = sample_config("copy", "Copy");
        assert_eq!(asked.storage, VaultStorage::default());
        let id = import_store_zip(&root, asked, &zip, false, &test_job_id()).unwrap();
        let config = crate::config::load_vault_config(root.vault_dir(&id).unwrap()).unwrap();
        assert_eq!(config.storage, PLAIN_WHOLE);
        assert_eq!(sealed_storage(&root, &id), PLAIN_WHOLE);
    }

    #[test]
    fn a_backup_copy_takes_the_copy_its_zip_carries() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut config = sample_config("notes", "Notes");
        config.storage = PLAIN_WHOLE;
        config.backup.enabled = true;
        create_vault(&root, config, b"pass-word-ok", FAST_KDF).unwrap();
        let key = crate::vault::save_backup_now(&root, "notes", &test_job_id())
            .unwrap()
            .entry
            .key;
        let id = import_from_backup(
            &root,
            "notes",
            &key,
            sample_config("copy", "Copy"),
            &Job::untracked(),
        )
        .unwrap();
        let config = crate::config::load_vault_config(root.vault_dir(&id).unwrap()).unwrap();
        assert_eq!(config.storage, PLAIN_WHOLE);
        assert_eq!(sealed_storage(&root, &id), PLAIN_WHOLE);
    }

    #[test]
    fn a_store_zip_with_no_settings_carries_the_default() {
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        zip.start_file("store/header/vault.header", Default::default())
            .unwrap();
        std::io::Write::write_all(&mut zip, b"header").unwrap();
        let bytes = zip.finish().unwrap().into_inner();
        assert_eq!(
            carried_storage(std::io::Cursor::new(bytes)).unwrap(),
            VaultStorage::default()
        );
        assert_eq!(
            carried_storage(std::io::Cursor::new(b"not a zip".to_vec())).unwrap(),
            VaultStorage::default()
        );
    }

    /// `bytes`, a zip, with the entry of every name that ends in `/<leaf>`
    /// holding `body` instead.
    fn with_entries_replaced(bytes: &[u8], leaf: &str, body: &[u8]) -> Vec<u8> {
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut out = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for i in 0..archive.len() {
            let file = archive.by_index_raw(i).unwrap();
            if !file.name().ends_with(&format!("/{leaf}")) {
                out.raw_copy_file(file).unwrap();
                continue;
            }
            let name = file.name().to_string();
            drop(file);
            let stored = zip::write::FileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            out.start_file(name, stored).unwrap();
            std::io::Write::write_all(&mut out, body).unwrap();
        }
        out.finish().unwrap().into_inner()
    }

    /// Settings that do not read count as none, as a `.7z`'s or a plain-text
    /// zip's do: the vault takes the name of the package's vault folder, and
    /// the copy is made all the same.
    #[test]
    fn a_store_zip_whose_settings_do_not_read_carries_none() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let out = tempfile::tempdir().unwrap();
        let exported = crate::vault::export_store_zip(
            &root,
            "notes",
            Default::default(),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let zip = crate::host_fs::read(&exported.path).unwrap();
        assert_eq!(
            read_import_zip_bytes_settings(&zip)
                .unwrap()
                .vault_name
                .as_deref(),
            Some("Notes")
        );

        let damaged = with_entries_replaced(&zip, "config.toml", b"not toml");
        let carried = read_import_zip_bytes_settings(&damaged).unwrap();
        assert_eq!(carried.settings, CarriedSettings::None);
        assert_eq!(carried.vault_name.as_deref(), Some("notes"));
        let id = import_store_zip(
            &root,
            sample_config("copy", "Copy"),
            &damaged,
            false,
            &test_job_id(),
        )
        .unwrap();
        open_vault(&root, &id, b"pass-word-ok").unwrap();
        close_vault(&root, &id).unwrap();
    }

    /// A store zip whose header a newer Upriv wrote is refused, by the probe
    /// and by the import, before any vault is made. Settings a newer Upriv
    /// wrote are not used, and the copy is made with the wizard's.
    #[test]
    fn a_store_zip_a_newer_upriv_wrote_makes_nothing_and_its_newer_settings_are_not_used() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let out = tempfile::tempdir().unwrap();
        let exported = crate::vault::export_store_zip(
            &root,
            "notes",
            Default::default(),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let zip = crate::host_fs::read(&exported.path).unwrap();

        let header_path = root
            .vault_store_dir("notes")
            .unwrap()
            .join(crate::store::HEADER_DIR_NAME)
            .join(crate::store::HEADER_FILE_NAME);
        let mut header: serde_json::Value =
            serde_json::from_slice(&crate::host_fs::read(header_path).unwrap()).unwrap();
        header["format_version"] = serde_json::json!(2);
        let newer = with_entries_replaced(
            &zip,
            crate::store::HEADER_FILE_NAME,
            &serde_json::to_vec(&header).unwrap(),
        );
        assert!(matches!(
            read_import_zip_bytes_settings(&newer),
            Err(UprivError::FileTooNew {
                file: crate::config::tolerant::FileKind::Header,
                format_version: 2,
            })
        ));
        assert!(matches!(
            import_store_zip(
                &root,
                sample_config("copy", "Copy"),
                &newer,
                false,
                &test_job_id()
            ),
            Err(UprivError::FileTooNew { .. })
        ));
        assert!(!root.vault_dir("copy").unwrap().host_exists());

        let settings = b"format_version = 2\n[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\n";
        let newer_settings = with_entries_replaced(&zip, "config.toml", settings);
        let carried = read_import_zip_bytes_settings(&newer_settings).unwrap();
        assert_eq!(carried.settings, CarriedSettings::TooNew);
        assert_eq!(carried.vault_name.as_deref(), Some("notes"));
        let id = import_store_zip(
            &root,
            sample_config("copy", "Copy"),
            &newer_settings,
            false,
            &test_job_id(),
        )
        .unwrap();
        let config = crate::config::load_vault_config(root.vault_dir(&id).unwrap()).unwrap();
        assert_eq!(config.vault.display_name, "Copy");
        open_vault(&root, &id, b"pass-word-ok").unwrap();
        close_vault(&root, &id).unwrap();
    }

    #[test]
    fn a_ciphertext_folder_copy_holds_the_default_copy() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut config = sample_config("notes", "Notes");
        config.storage = PLAIN_WHOLE;
        create_vault(&root, config, b"pass-word-ok", FAST_KDF).unwrap();
        let source = root.vault_store_dir("notes").unwrap();
        let id = import_store_from_archive_path(
            &root,
            sample_config("copy", "Copy"),
            &source.display().to_string(),
            false,
            &test_job_id(),
        )
        .unwrap();
        let config = crate::config::load_vault_config(root.vault_dir(&id).unwrap()).unwrap();
        assert_eq!(config.storage, VaultStorage::default());
        assert_eq!(sealed_storage(&root, &id), PLAIN_WHOLE);
    }
}
