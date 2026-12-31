//! The Storage change of a closed vault: its storage value, sealed in the
//! index with the password, then copied into `vault_settings.toml`.
//!
//! In order, as one job:
//!
//! 1. A choice equal to the copy is refused from `vault_settings.toml` alone, before
//!    any unlock: the screen starts from the copy.
//! 2. The password unlocks the store under the unlock limit, and the open's
//!    checks apply. Argon2id cannot be cut short: a stop during it lands
//!    right after it, with nothing written. The positions list goes, blobs
//!    no file names are moved to `unclaimed/`, and what waits in the waiting
//!    folder is erased.
//! 3. The index is sealed with the chosen value and the store's hash
//!    recorded, then the copy is written: a step a stop cannot enter.
//! 4. What waits is erased to its end. The positions list is written once
//!    the job ends ([`super::closed_store::ClosedStore::changing`]).
//!
//! No file is converted: `store/` is ciphertext in both modes, and the mode
//! only says where the unlocked files appear while the vault is open. A crash
//! between the two writes leaves the values disagreeing, which the next open
//! resets to encrypted with no unlocked folder: plain text turned off stays
//! off, and plain text turned on is turned on again.

use serde::Serialize;

use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::session::{with_unlock_lock, Job, JobKind, JobStep};
use crate::settings::{load_vault_settings, save_vault_settings};
use crate::store::VaultStorage;

use super::closed_store::{steady, unlock_counted, with_closed_vault};

/// What a Storage change stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageChangeResult {
    pub storage: VaultStorage,
}

/// Make `storage` the storage value of the closed vault `vault_id`, as the
/// job `job_id`. `password` is the vault's.
pub fn change_vault_storage(
    root: &DataFolder,
    vault_id: &str,
    password: &[u8],
    storage: VaultStorage,
    job_id: &str,
) -> Result<StorageChangeResult> {
    Job::run(job_id, JobKind::StorageChange, Some(vault_id), |job| {
        change_storage(root, vault_id, password, storage, job)
    })
}

fn change_storage(
    root: &DataFolder,
    vault_id: &str,
    password: &[u8],
    storage: VaultStorage,
    job: &Job,
) -> Result<StorageChangeResult> {
    with_closed_vault(root, vault_id, |vault_dir| {
        let mut settings = load_vault_settings(vault_dir)?;
        if settings.storage == storage {
            return Err(UprivError::StorageUnchanged);
        }
        job.begin(JobStep::Unlocking, 0);
        let mut store = with_unlock_lock(|| {
            unlock_counted(vault_dir, password, |unlocked| {
                steady(vault_dir, vault_id, unlocked)
            })
        })?;
        job.ensure_running()?;
        store.changing(|store| {
            store.settle()?;
            store.erase_waiting(Some(job));
            job.final_step()?;
            job.begin(JobStep::Finishing, 0);
            store.index.storage = storage;
            if storage.is_plain() {
                super::unlocked_trust::approve_current_plain(root, &mut store.index, &settings);
            }
            store.seal(Vec::new())?;
            settings.storage = storage;
            save_vault_settings(vault_dir, &settings)?;
            log_event(
                LogLevel::Info,
                "vault_storage_changed",
                &[
                    ("id", vault_id),
                    ("mode", storage.mode.as_str()),
                    ("plain_files", storage.plain_files.as_str()),
                ],
            );
            store.erase_waiting(None);
            Ok(StorageChangeResult { storage })
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{open_store, VaultPlainFiles, VaultStorageMode};
    use crate::test_support::{
        data_folder_with, quiet_settings, test_job_id, unlocked_rows, FAST_KDF, OTHER_KDF,
    };
    use crate::vault::{close_vault, create_vault, open_vault, StorageReset};

    const PW: &[u8] = b"pass-word-ok";

    const PLAIN_WHOLE: VaultStorage = VaultStorage {
        mode: VaultStorageMode::PlainText,
        plain_files: VaultPlainFiles::Whole,
    };

    /// A closed encrypted vault `notes` with an unlocked folder row on this
    /// device, and the folder a plain-text open of it fills.
    fn notes() -> (tempfile::TempDir, DataFolder, std::path::PathBuf) {
        let (tmp, root) = data_folder_with(&[]);
        let places = tmp.path().join("places");
        crate::host_fs::create_dir_all(&places).unwrap();
        let mut settings = quiet_settings("notes", "Notes");
        unlocked_rows(&mut settings, &[&places]);
        create_vault(&root, settings, PW, FAST_KDF).unwrap();
        let folder = places
            .join(crate::folder_list::UNLOCKED_FOLDER_NAME)
            .join("notes");
        (tmp, root, folder)
    }

    fn change(root: &DataFolder, password: &[u8], storage: VaultStorage) -> Result<VaultStorage> {
        change_vault_storage(root, "notes", password, storage, &test_job_id())
            .map(|result| result.storage)
    }

    fn copy(root: &DataFolder) -> VaultStorage {
        load_vault_settings(root.vault_dir("notes").unwrap())
            .unwrap()
            .storage
    }

    fn sealed(root: &DataFolder) -> VaultStorage {
        open_store(root.vault_store_dir("notes").unwrap(), PW)
            .unwrap()
            .index
            .storage
    }

    #[test]
    fn the_chosen_value_is_sealed_and_copied_and_the_next_open_follows_it() {
        let (_tmp, root, folder) = notes();
        assert_eq!(change(&root, PW, PLAIN_WHOLE).unwrap(), PLAIN_WHOLE);
        assert_eq!(copy(&root), PLAIN_WHOLE);
        assert_eq!(sealed(&root), PLAIN_WHOLE);
        let opened = open_vault(&root, "notes", PW).unwrap();
        assert_eq!(opened.storage_reset, None);
        assert!(folder.is_dir());
        close_vault(&root, "notes").unwrap();

        assert_eq!(
            change(&root, PW, VaultStorage::default()).unwrap(),
            VaultStorage::default()
        );
        assert_eq!(copy(&root), VaultStorage::default());
        assert_eq!(sealed(&root), VaultStorage::default());
    }

    #[test]
    fn a_choice_equal_to_the_copy_is_refused_before_the_password_is_checked() {
        let (_tmp, root, _folder) = notes();
        assert!(matches!(
            change(&root, b"not-the-password", VaultStorage::default()),
            Err(UprivError::StorageUnchanged)
        ));
        let dir = root.vault_dir("notes").unwrap();
        crate::session::check_unlock_allowed(&dir).expect("no failed unlock was counted");
    }

    #[test]
    fn a_wrong_password_writes_nothing() {
        let (_tmp, root, _folder) = notes();
        assert!(matches!(
            change(&root, b"not-the-password", PLAIN_WHOLE),
            Err(UprivError::WrongPassword)
        ));
        assert_eq!(copy(&root), VaultStorage::default());
        assert_eq!(sealed(&root), VaultStorage::default());
    }

    #[test]
    fn an_open_vault_is_refused() {
        let (_tmp, root, _folder) = notes();
        open_vault(&root, "notes", PW).unwrap();
        assert!(matches!(
            change(&root, PW, PLAIN_WHOLE),
            Err(UprivError::VaultMustBeClosed)
        ));
        close_vault(&root, "notes").unwrap();
        assert_eq!(copy(&root), VaultStorage::default());
    }

    /// A stop that comes while Argon2id runs lands once it ends, before
    /// anything is written.
    #[test]
    fn a_stop_during_the_unlock_writes_nothing() {
        let (_tmp, root, _folder) = notes();
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        crate::session::stop_job(&id).unwrap();
        assert!(matches!(
            change_storage(&root, "notes", PW, PLAIN_WHOLE, &job),
            Err(UprivError::JobStopped)
        ));
        assert_eq!(copy(&root), VaultStorage::default());
        assert_eq!(sealed(&root), VaultStorage::default());
    }

    /// The change applies the open's checks and writes the list of the tree
    /// it sealed. One stopped before it sealed anything, after an unlock that
    /// found no list, leaves none: the tree on disk does not carry the note
    /// its checks made, so the next unlock notes every file rewritten again.
    #[cfg(unix)]
    #[test]
    fn a_change_that_sealed_nothing_leaves_no_list_where_the_unlock_found_none() {
        use crate::test_support::{open_vault_overwriting, waiting_item};
        let (_tmp, root) = open_vault_overwriting(crate::vault::DeleteMode::Keys);
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"first").unwrap();
        close_vault(&root, "notes").unwrap();
        let store = root.vault_store_dir("notes").unwrap();
        let list = store.join(crate::paths::POSITIONS_FILE_NAME);
        crate::host_fs::remove_file(&list).unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let (item, seen) = waiting_item(&vault_dir);
        let zeros = |bytes: &[u8]| bytes.iter().all(|&byte| byte == 0);

        // Stopped once the item's key copy is overwritten, before any seal.
        let id = test_job_id();
        let stop = id.clone();
        crate::vault::erase::after_first_pass(move || {
            crate::session::stop_job(&stop).unwrap();
            false
        });
        assert!(matches!(
            change_vault_storage(&root, "notes", PW, PLAIN_WHOLE, &id),
            Err(UprivError::JobStopped)
        ));
        assert_eq!(copy(&root), VaultStorage::default());
        assert!(!list.exists());
        assert!(item.exists(), "the rest of its overwrite waits");
        let left = seen.read();
        assert!(zeros(&left[..crate::store::KEY_COPY_LEN as usize]));

        change(&root, PW, PLAIN_WHOLE).unwrap();
        assert!(!item.exists());
        assert!(zeros(&seen.read()));
        let after = open_store(&store, PW).unwrap();
        assert!(
            !after.index.rewritten.is_empty(),
            "noted again, then sealed"
        );
        crate::vault::positions::assert_lists(&store, &after.index, true);
    }

    #[test]
    fn a_vault_being_deleted_is_refused() {
        let (_tmp, root, _folder) = notes();
        let dir = root.vault_dir("notes").unwrap();
        let mut settings = load_vault_settings(&dir).unwrap();
        settings.deleting = Some(crate::settings::vault_settings::VaultDeletingSection::default());
        save_vault_settings(&dir, &settings).unwrap();
        assert!(matches!(
            change(&root, PW, PLAIN_WHOLE),
            Err(UprivError::VaultDeleting)
        ));
    }

    /// The password change and the Unlock effort change reseal the index with
    /// the value it holds, so a plain-text vault still opens plain after both.
    #[test]
    fn the_key_changes_carry_the_storage_value() {
        let (_tmp, root, folder) = notes();
        change(&root, PW, PLAIN_WHOLE).unwrap();
        let next: &[u8] = b"next-pass-ok";
        crate::vault::change_vault_password(&root, "notes", PW, next, false, &test_job_id())
            .unwrap();
        crate::vault::change_vault_kdf(&root, "notes", next, OTHER_KDF, &test_job_id()).unwrap();
        let opened = open_vault(&root, "notes", next).unwrap();
        assert_eq!(opened.storage_reset, None);
        assert!(folder.is_dir());
        close_vault(&root, "notes").unwrap();
    }

    /// A crash after the index write leaves the copy as it was: the next
    /// open finds the two disagreeing and opens encrypted.
    #[test]
    fn a_crash_between_the_two_writes_leaves_a_disagreement_the_next_open_resets() {
        let (_tmp, root, folder) = notes();
        let dir = root.vault_dir("notes").unwrap();
        let settings_path = crate::settings::vault_settings_path(&dir);
        let before = std::fs::read(&settings_path).unwrap();
        change(&root, PW, PLAIN_WHOLE).unwrap();
        std::fs::write(&settings_path, before).unwrap();
        assert_eq!(copy(&root), VaultStorage::default());
        assert_eq!(sealed(&root), PLAIN_WHOLE);

        let opened = open_vault(&root, "notes", PW).unwrap();
        assert_eq!(opened.storage_reset, Some(StorageReset::Saved));
        assert!(!folder.exists());
        close_vault(&root, "notes").unwrap();
        assert_eq!(sealed(&root), VaultStorage::default());
    }
}
