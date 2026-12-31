//! Create a new vault directory + `vault_settings.toml` + seeded `store/`.

use std::io::ErrorKind;
use std::path::Path;

use crate::error::{Result, UprivError};
use crate::held_folder::HeldFolder;
use crate::host_fs::HostFsQuery;
use crate::lockfile::VaultLock;
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::runtime_state::hold_vault;
use crate::session::{
    ensure_data_folder_idle, with_unlock_lock, with_vault_dir_lock, with_vault_registry_lock, Job,
    JobKind, PreparingGuard,
};
use crate::settings::{save_vault_settings, VaultSettings};
use crate::store::{
    content_hash_hex, create_seeded_store_with_trust, index_file_hash, open_store, probe_kdf_cost,
    KdfCost,
};

use super::open_close::abandon_failed_import;
use super::persistence::{recorded_files_bytes, save_vault_persistence, VaultPersistence};
use super::positions::PositionsList;
use super::unfinished::{forget_import, record_import, CREATING_MARKER_FILE};
use super::welcome::VaultWelcome;

/// Registry + Argon2id header + seed chunk.
pub fn create_vault(
    root: &DataFolder,
    settings: VaultSettings,
    password: &[u8],
    cost: KdfCost,
) -> Result<()> {
    create_vault_with_welcome(root, settings, password, cost, None, NewVault::Complete)
}

/// Scratch create as the job `job_id`. The Argon2id wrap cannot be cut short:
/// a stop that arrives while it runs removes the new vault once it is made.
/// `for_import` makes it a vault an import session fills: it keeps its
/// `[importing]` mark until that session finishes
/// ([`super::finish_import_session`]).
pub fn create_vault_as_job(
    root: &DataFolder,
    settings: VaultSettings,
    password: &[u8],
    cost: KdfCost,
    welcome: Option<VaultWelcome<'_>>,
    for_import: bool,
    job_id: &str,
) -> Result<()> {
    let id = settings.vault.id.trim().to_string();
    let made = if for_import {
        NewVault::ForImport
    } else {
        NewVault::Complete
    };
    Job::run(job_id, JobKind::VaultCreate, Some(&id), |job| {
        create_vault_with_welcome(root, settings, password, cost, welcome, made)?;
        job.final_step()
            .map_err(|error| abandon_failed_import(root, &id, error))
    })
}

/// What a new vault is once its create ends.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum NewVault {
    /// A vault as it is: every file it holds is in.
    Complete,
    /// A vault an import fills next, marked `[importing]` until it finishes.
    ForImport,
}

/// What a failed open of a vault made moments ago, with the password it was
/// made with, means. A wrong password there is a key this device did not
/// derive the same way twice, most likely through faulty RAM, never the
/// person's mistake: it answers [`UprivError::KeyNotReproducible`] and logs
/// the vault's cost. Any other error stays as it is.
pub(super) fn new_vault_open_failure(
    root: &DataFolder,
    vault_id: &str,
    error: UprivError,
) -> UprivError {
    if !matches!(error, UprivError::WrongPassword) {
        return error;
    }
    let event = "vault_key_not_reproducible";
    match root.vault_store_dir(vault_id).ok().and_then(probe_kdf_cost) {
        Some(cost) => log_event(
            LogLevel::Warn,
            event,
            &[
                ("id", vault_id),
                ("memory_mib", &cost.memory_mib().to_string()),
                ("passes", &cost.passes().to_string()),
            ],
        ),
        None => log_event(LogLevel::Warn, event, &[("id", vault_id)]),
    }
    UprivError::KeyNotReproducible
}

/// The marks of what a vault goes through are its own: a create starts with
/// none but the `[importing]` of an import, whatever settings it was given
/// (a backup's or an export's `vault_settings.toml` carries the source's marks).
pub(super) fn fresh_marks(settings: &mut VaultSettings, made: NewVault) {
    settings.deleting = None;
    settings.importing = (made == NewVault::ForImport)
        .then(crate::settings::vault_settings::VaultImportingSection::begun_now);
}

/// Scratch create. `welcome` is sealed in the same pass as the seed chunk.
pub(super) fn create_vault_with_welcome(
    root: &DataFolder,
    mut settings: VaultSettings,
    password: &[u8],
    cost: KdfCost,
    welcome: Option<VaultWelcome<'_>>,
    made: NewVault,
) -> Result<()> {
    if password.is_empty() {
        return Err(UprivError::WrongPassword);
    }
    fresh_marks(&mut settings, made);
    settings.unlocked_folder.confirm_changes = true;
    let initial_files = match welcome {
        Some(welcome) => welcome.files()?.to_vec(),
        None => Vec::new(),
    };
    // Folder is `vaults/<trimmed>/` (`vault_id_component`). Persist that same id
    // so list does not skip the row (`[vault].id` must match the directory name).
    let id = settings.vault.id.trim().to_string();
    settings.vault.id = id.clone();
    settings.vault.display_name =
        crate::settings::vault_settings::normalize_and_validate_display_name(
            &settings.vault.display_name,
        )?;
    let dest = root.vault_dir(&id)?;
    crate::host_fs::create_dir_all_private(root.vaults_dir())?;
    let ClaimedDir {
        folder,
        _preparing,
        _held,
    } = claim_new_vault_dir(root, &id, &dest)?;
    with_vault_dir_lock(&dest, || {
        let created: Result<()> = (|| {
            // A crash before the vault is complete leaves the creating marker
            // and this record, and the next launch deletes the folder.
            record_import(root, &id, &dest)?;
            save_vault_settings(&dest, &settings)?;
            let store = dest.join(crate::paths::STORE_DIR_NAME);
            let initial_trust = super::unlocked_trust::initial_trust_on_create(root, &settings);
            // Same process-wide Argon2 gate as `open_vault` — never two KDFs at once.
            let seeded = with_unlock_lock(|| {
                create_seeded_store_with_trust(
                    &store,
                    password,
                    cost,
                    settings.storage,
                    settings.security.hide_sizes,
                    &initial_files,
                    initial_trust,
                )
            })?;
            // A vault is offered only once it opens from the disk with its
            // password. The open of an import that fills it does the same.
            if made == NewVault::Complete {
                with_unlock_lock(|| open_store(&store, password))
                    .map(drop)
                    .map_err(|error| new_vault_open_failure(root, &id, error))?;
            }
            let positions =
                PositionsList::build(&seeded.index, index_file_hash(&seeded.sealed_index));
            super::positions::write(&store, &id, &positions);
            let hash = content_hash_hex(&store)?;
            let mut persistence = VaultPersistence::closed(
                id.clone(),
                settings.vault.display_name.clone(),
                Some(hash),
            );
            persistence.index_hash = Some(seeded.logical_hash);
            let files = initial_files
                .iter()
                .map(|(_, bytes)| bytes.len() as u64)
                .fold(0, u64::saturating_add);
            persistence.files_bytes =
                Some(recorded_files_bytes(files, settings.security.hide_sizes));
            folder.ensure_same()?;
            save_vault_persistence(&dest, &persistence)?;
            Ok(())
        })();
        if created.is_ok() || folder.remove() {
            forget_import(root, &id, &dest);
        }
        created
    })?;
    crate::settings::app_settings::reconcile_devices(root);
    log_event(LogLevel::Info, "vault_created", &[("id", id.as_str())]);
    if settings.vault.hidden {
        log_event(LogLevel::Info, "vault_hidden", &[]);
    }
    Ok(())
}

/// True when `dir` is a vault folder no create of this process is setting
/// up, and it is empty or holds nothing but the mark of a create: what a
/// create cut off before its first file leaves, and a delete that stops
/// between its last two steps. Its id is free.
pub(crate) fn vault_folder_is_free(dir: &Path) -> bool {
    !crate::session::is_vault_preparing_at(dir)
        && crate::host_fs::read_dir(dir).is_ok_and(|mut entries| {
            entries.all(|entry| {
                entry.is_ok_and(|entry| {
                    entry.file_name() == CREATING_MARKER_FILE
                        && entry.file_type().is_ok_and(|kind| kind.host_is_file())
                })
            })
        })
}

/// The folder of a vault being made, from its first moment to its last.
pub(super) struct ClaimedDir {
    pub(super) folder: HeldFolder,
    /// Makes `rename_vault` of this id refuse while Argon2 runs.
    pub(super) _preparing: PreparingGuard,
    /// Tells another Upriv, whose launch deletes what a create left
    /// unfinished, that this one is running.
    pub(super) _held: Option<VaultLock>,
}

/// Make `vaults/<id>/`, hold it open, and mark it preparing, in one registry
/// section. The registry lock covers only that, so Argon2 does not block
/// rename. A data-folder export takes the same section: it either sees this
/// vault on its way in, or this create refuses while the export runs. An id
/// whose folder holds a vault, or whose backups beside `.upriv`
/// (`upriv-backups/<id>/`) are there, is taken (`VaultAlreadyExists`), so a
/// new vault never lands on another's backups.
///
/// A create that fails removes the folder it holds, never the vault of
/// another drive that took its place meanwhile ([`HeldFolder::remove`]).
pub(super) fn claim_new_vault_dir(
    root: &DataFolder,
    vault_id: &str,
    dest: &Path,
) -> Result<ClaimedDir> {
    with_vault_registry_lock(|| {
        ensure_data_folder_idle(root.root())?;
        let held = hold_vault(root, vault_id)?;
        let backups = crate::paths::default_backup_folder(dest);
        if crate::host_fs::symlink_metadata(&backups).is_ok() {
            return Err(UprivError::VaultAlreadyExists(dest.to_path_buf()));
        }
        with_vault_dir_lock(dest, || match crate::host_fs::create_dir_private(dest) {
            Ok(()) => Ok(()),
            Err(error)
                if error.kind() == ErrorKind::AlreadyExists && vault_folder_is_free(dest) =>
            {
                Ok(())
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                Err(UprivError::VaultAlreadyExists(dest.to_path_buf()))
            }
            Err(error) => Err(error.into()),
        })?;
        Ok(ClaimedDir {
            folder: HeldFolder::open(dest)?,
            _preparing: PreparingGuard::enter(dest),
            _held: held,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;
    use crate::test_support::{data_folder_with, quiet_settings, FAST_KDF};
    use crate::vault::{close_vault, list_vaults, open_vault};

    const PW: &[u8] = b"pass-word-ok";

    #[test]
    fn an_id_whose_backups_are_beside_the_data_folder_is_taken() {
        let (_tmp, root) = data_folder_with(&[]);
        let backups = root.backups_dir("notes").unwrap().join("rotating");
        crate::host_fs::create_dir_all(&backups).unwrap();
        crate::host_fs::write(backups.join("theirs.zip"), "zip").unwrap();
        assert!(matches!(
            create_vault(&root, quiet_settings("notes", "Notes"), PW, FAST_KDF),
            Err(UprivError::VaultAlreadyExists(_))
        ));
        assert!(!root.vault_dir("notes").unwrap().host_exists());
        assert_eq!(
            crate::host_fs::read(backups.join("theirs.zip")).unwrap(),
            b"zip"
        );
    }

    /// What a create cut off before its first file leaves holds no name back.
    /// Anything else in the folder does, whatever stands beside the mark.
    #[test]
    fn an_id_is_free_while_its_folder_holds_nothing_but_the_mark_of_a_create() {
        for mark in [None, Some(""), Some("cut-off")] {
            let (_tmp, root) = data_folder_with(&[]);
            let dest = root.vault_dir("notes").unwrap();
            crate::host_fs::create_dir_all(&dest).unwrap();
            if let Some(token) = mark {
                crate::host_fs::write(dest.join(CREATING_MARKER_FILE), token).unwrap();
            }
            create_vault(&root, quiet_settings("notes", "Notes"), PW, FAST_KDF).unwrap();
            assert!(!dest.join(CREATING_MARKER_FILE).host_exists());
            open_vault(&root, "notes", PW).unwrap();
            close_vault(&root, "notes").unwrap();
        }

        for other in ["vault_settings.toml", "theirs.txt"] {
            let (_tmp, root) = data_folder_with(&[]);
            let dest = root.vault_dir("notes").unwrap();
            crate::host_fs::create_dir_all(&dest).unwrap();
            crate::host_fs::write(dest.join(CREATING_MARKER_FILE), "cut-off").unwrap();
            crate::host_fs::write(dest.join(other), "kept").unwrap();
            assert!(matches!(
                create_vault(&root, quiet_settings("notes", "Notes"), PW, FAST_KDF),
                Err(UprivError::VaultAlreadyExists(_))
            ));
            assert_eq!(crate::host_fs::read(dest.join(other)).unwrap(), b"kept");
        }

        // A folder by the mark's name is no mark.
        let (_tmp, root) = data_folder_with(&[]);
        let dest = root.vault_dir("notes").unwrap();
        crate::host_fs::create_dir_all(dest.join(CREATING_MARKER_FILE)).unwrap();
        assert!(!vault_folder_is_free(&dest));
    }

    /// Another Upriv on the same data folder sees that the vault being made
    /// is in use, so its launch does not take it for one a crash cut off.
    #[test]
    fn a_create_holds_the_vault_it_makes() {
        use crate::lockfile::{held_by_another_process, take_as_another_process};
        use std::cell::Cell;
        use std::rc::Rc;
        let (_tmp, root) = data_folder_with(&[]);
        let lock = root.runtime_lock_path("notes").unwrap();
        let (asked, taken) = (Rc::new(Cell::new(0)), Rc::new(Cell::new(0)));
        let (count, free, path) = (asked.clone(), taken.clone(), lock.clone());
        crate::paths::observe_atomic_writes(Some(Box::new(move || {
            count.set(count.get() + 1);
            free.set(free.get() + u32::from(take_as_another_process(&path).is_some()));
        })));
        let made = create_vault(&root, quiet_settings("notes", "Notes"), PW, FAST_KDF);
        crate::paths::observe_atomic_writes(None);
        made.unwrap();
        assert!(asked.get() > 0);
        assert_eq!(taken.get(), 0);
        assert!(take_as_another_process(&lock).is_some());

        let _other = held_by_another_process(&root.runtime_lock_path("other").unwrap());
        assert!(matches!(
            create_vault(&root, quiet_settings("other", "Other"), PW, FAST_KDF),
            Err(UprivError::VaultOpenElsewhere(_))
        ));
        assert!(!root.vault_dir("other").unwrap().host_exists());
    }

    /// A drive that takes the new vault's path while it is made, with a vault
    /// of its own under the same id: that vault stays as it is.
    #[cfg(unix)]
    #[test]
    fn a_vault_that_takes_the_place_of_the_one_being_made_is_left_alone() {
        use crate::test_support::{copy_dir, dir_bytes};
        let (_other, other) = data_folder_with(&[]);
        create_vault(&other, quiet_settings("notes", "Theirs"), PW, FAST_KDF).unwrap();
        let theirs = other.vault_dir("notes").unwrap();

        let (tmp, root) = data_folder_with(&[]);
        let dest = root.vault_dir("notes").unwrap();
        let (making, aside, from) = (dest.clone(), tmp.path().join("aside"), theirs.clone());
        crate::paths::observe_atomic_writes(Some(Box::new(move || {
            if crate::settings::vault_settings_path(&making).exists() && !aside.exists() {
                std::fs::rename(&making, &aside).unwrap();
                copy_dir(&from, &making);
            }
        })));
        let made = create_vault(&root, quiet_settings("notes", "Notes"), PW, FAST_KDF);
        crate::paths::observe_atomic_writes(None);
        assert!(
            matches!(made, Err(UprivError::VaultAlreadyExists(_))),
            "{made:?}"
        );
        assert!(tmp.path().join("aside").exists());
        assert_eq!(dir_bytes(&dest), dir_bytes(&theirs));
    }

    #[test]
    fn creation_registers_a_vault_only_group_before_returning() {
        let (_tmp, root) = data_folder_with(&[]);
        // data_folder_with creates only a discovery stub. Registering a
        // label requires a clean, writable settings file.
        crate::settings::save_app_settings_at(
            root.root(),
            &Default::default(),
            &Default::default(),
        )
        .unwrap();
        let mut settings = quiet_settings("notes", "Notes");
        let here = crate::device::this_device();
        let id = here.id.clone().unwrap();
        settings.backup.devices.0.insert(
            id.clone(),
            crate::folder_list::DeviceGroup::for_device(here),
        );
        create_vault(&root, settings, PW, FAST_KDF).unwrap();
        let loaded = crate::settings::load_app_settings_at(root.root()).unwrap();
        assert_eq!(loaded.settings.devices[&id].number, 1);
    }

    /// The key the create derived, with a bit flipped as faulty RAM would,
    /// does not open the new vault from the disk: the create says so and
    /// keeps nothing, and the next try makes the vault.
    #[test]
    fn a_new_vault_whose_key_does_not_come_out_the_same_is_not_kept() {
        let (_tmp, root) = data_folder_with(&[]);
        crate::store::flip_derived_keks(1);
        let made = create_vault(&root, quiet_settings("notes", "Notes"), PW, FAST_KDF);
        assert!(matches!(made, Err(UprivError::KeyNotReproducible)));
        assert!(!root.vault_dir("notes").unwrap().host_exists());
        assert!(list_vaults(&root).unwrap().is_empty());

        create_vault(&root, quiet_settings("notes", "Notes"), PW, FAST_KDF).unwrap();
        open_vault(&root, "notes", PW).unwrap();
        close_vault(&root, "notes").unwrap();
    }

    /// Another failure of that first open stays what it is.
    #[test]
    fn only_a_wrong_password_on_a_new_vault_reads_as_a_key_that_did_not_come_out_the_same() {
        let (_tmp, root) = data_folder_with(&[]);
        let ram = UprivError::InsufficientRam {
            needed: 1,
            available: Some(0),
        };
        assert!(matches!(
            new_vault_open_failure(&root, "notes", ram),
            UprivError::InsufficientRam { .. }
        ));
        assert!(matches!(
            new_vault_open_failure(&root, "notes", UprivError::WrongPassword),
            UprivError::KeyNotReproducible
        ));
    }

    #[cfg(unix)]
    #[test]
    fn every_folder_inside_a_new_vault_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let root = crate::paths::initialize_data_folder(dir.path()).unwrap();
        create_vault(&root, quiet_settings("notes", "Notes"), PW, FAST_KDF).unwrap();

        fn check_dirs(dir: &Path) {
            let mode = std::fs::metadata(dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700, "{}", dir.display());
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    check_dirs(&path);
                }
            }
        }
        check_dirs(&dir.path().join(".upriv"));
    }
}
