//! The Unlock effort change of a closed vault: a new cost (the memory to
//! open it and the passes over that memory) and a new salt for the same
//! password, and the same keys.
//!
//! A new key would protect nothing while the password stays: an older copy
//! of the vault lets someone guess that password at the old cost, and the
//! password then opens the vault.
//!
//! In order, as one job:
//!
//! 1. The cost the header already has is refused from the header alone,
//!    before any unlock. A pending password change refuses it; an unfinished
//!    one allows it. The password unlocks, and the open's checks apply. The
//!    positions list goes, blobs no file names are moved to `unclaimed/`, and
//!    what waits in the waiting folder is erased.
//! 2. The new KEK, derived at the new cost as a step of its own
//!    ([`JobStep::ApplyingEffort`]), which takes as long as an unlock at
//!    that cost. The header: new salt and cost, the same keys and `since`, a
//!    new generation, sealed under the new KEK; the index sealed under that
//!    block's pair with the pass due. The four writes commit it
//!    ([`super::header_commit`]), a step a stop cannot enter.
//! 3. The pass makes every blob's key copy the new header's
//!    ([`super::key_pass`]), counted from zero so it can be stopped. A stop
//!    there is not a cancel: the job after the next open finishes it.
//! 4. What waits is erased to its end. The positions list is written once
//!    the job ends ([`super::closed_store::ClosedStore::changing`]).
//!
//! It writes no backup. No state of it can lock anyone out: the password
//! does not change, and a blob with the earlier key copy and one with the
//! later one both open with it. Backups already written keep the effort
//! they were written with.

use serde::Serialize;

use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::session::{with_unlock_lock, Job, JobKind, JobStep};
use crate::store::{probe_kdf_cost, HeaderKdf, KdfCost};

use super::closed_store::{steady, unlock_counted};
use super::header_commit::{next_generation, CommitRecord};
use super::key_pass::{pass_closed, KeyCopies};

/// What an Unlock effort change did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KdfChangeResult {
    pub key_copies: KeyCopies,
    /// Existing backups of this vault that open with less effort than the
    /// vault's new one: less memory or fewer passes.
    pub weaker_unlock_backups: u32,
}

/// Change the unlock effort of the closed vault `vault_id` to `cost`, as the
/// job `job_id`. The password stays `password`.
pub fn change_vault_kdf(
    root: &DataFolder,
    vault_id: &str,
    password: &[u8],
    cost: KdfCost,
    job_id: &str,
) -> Result<KdfChangeResult> {
    Job::run(job_id, JobKind::KdfChange, Some(vault_id), |job| {
        let key_copies = super::closed_store::with_closed_vault(root, vault_id, |vault_dir| {
            let store_dir = vault_dir.join(crate::paths::STORE_DIR_NAME);
            // The header keeps its cost in the clear: the one it has is
            // refused before an unlock that can take seconds.
            if probe_kdf_cost(&store_dir) == Some(cost) {
                return Err(UprivError::KdfUnchanged);
            }
            job.begin(JobStep::Unlocking, 0);
            let mut store = with_unlock_lock(|| {
                unlock_counted(vault_dir, password, |unlocked| {
                    steady(vault_dir, vault_id, unlocked)
                })
            })?;
            // The header the password opened decides: the other file may
            // hold another cost after a commit a crash cut short.
            if store.header.kdf_cost() == Some(cost) {
                return Err(UprivError::KdfUnchanged);
            }
            job.ensure_running()?;
            store.changing(|store| {
                store.settle()?;
                store.erase_waiting(Some(job));
                job.begin(JobStep::ApplyingEffort, 0);
                let kdf = HeaderKdf::fresh(cost);
                let kek = with_unlock_lock(|| kdf.derive_kek(password))?;
                job.final_step()?;
                job.begin(JobStep::Finishing, 0);
                let generation = next_generation(&store.store_dir(), &store.header)?;
                let keys = store.keys.draft().seal(generation, kdf, &kek)?;
                store.commit(keys, kek, CommitRecord::Rewritten)?;
                log_event(
                    LogLevel::Info,
                    "vault_kdf_changed",
                    &[
                        ("id", vault_id),
                        ("memory_mib", &cost.memory_mib().to_string()),
                        ("passes", &cost.passes().to_string()),
                    ],
                );
                let key_copies = pass_closed(store, job)?;
                store.erase_waiting(None);
                Ok(key_copies)
            })
        })?;
        let weaker_unlock_backups = super::backup::list_backups(root, vault_id)
            .map(|entries| {
                entries
                    .into_iter()
                    .filter(|entry| entry.weaker_unlock)
                    .count()
                    .min(u32::MAX as usize) as u32
            })
            .unwrap_or(0);
        Ok(KdfChangeResult {
            key_copies,
            weaker_unlock_backups,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{open_store, read_key_copy, read_prefix, KeyId, ARGON2_LANES};
    use crate::test_support::{
        data_folder_with, dir_bytes, quiet_config, test_job_id, FAST_KDF, OTHER_KDF,
    };
    use crate::vault::closed_store::{steady, unlock_counted};
    use crate::vault::{
        close_vault, create_vault, fs_read_file, fs_write_file, open_vault, update_blobs,
    };

    const PW: &[u8] = b"pass-word-ok";

    fn notes() -> (tempfile::TempDir, DataFolder) {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(&root, quiet_config("notes", "Notes"), PW, FAST_KDF).unwrap();
        open_vault(&root, "notes", PW).unwrap();
        fs_write_file(&root, "notes", "/a.txt", b"first").unwrap();
        fs_write_file(&root, "notes", "/b.txt", b"second").unwrap();
        close_vault(&root, "notes").unwrap();
        (tmp, root)
    }

    fn blobs(root: &DataFolder) -> Vec<std::path::PathBuf> {
        crate::store::list_blobs(&root.vault_store_dir("notes").unwrap())
            .unwrap()
            .into_iter()
            .map(|(path, _)| path)
            .collect()
    }

    #[test]
    fn the_cost_changes_the_keys_stay_and_every_key_copy_is_the_headers() {
        let (_tmp, root) = notes();
        let store = root.vault_store_dir("notes").unwrap();
        let before = open_store(&store, PW).unwrap();
        let keys: Vec<KeyId> = before.keys.ids().collect();
        let content = *before.keys.write_content();
        drop(before);

        let result = change_vault_kdf(&root, "notes", PW, OTHER_KDF, &test_job_id()).unwrap();
        assert_eq!(result.key_copies, KeyCopies::Done);
        let after = open_store(&store, PW).unwrap();
        assert_eq!(after.header.kdf_cost(), Some(OTHER_KDF));
        assert_eq!(after.header.top.kdf.parallelism, ARGON2_LANES);
        assert_eq!(after.keys.ids().collect::<Vec<_>>(), keys);
        assert_eq!(*after.keys.write_content(), content);
        for blob in blobs(&root) {
            let prefix = read_prefix(&blob).unwrap().unwrap();
            assert_eq!(prefix.generation, after.header.top.generation);
            assert_eq!(prefix.kdf.cost(), Some(OTHER_KDF));
            assert_eq!(prefix.kdf.parallelism, ARGON2_LANES);
        }
        // It writes no backup, and the password did not change.
        assert!(crate::vault::list_backups(&root, "notes")
            .unwrap()
            .is_empty());
        let config = crate::config::load_vault_config(root.vault_dir("notes").unwrap()).unwrap();
        assert!(config.security.password_changed_at.is_none());
        drop(after);
        open_vault(&root, "notes", PW).unwrap();
        assert_eq!(fs_read_file(&root, "notes", "/a.txt").unwrap(), b"first");
        close_vault(&root, "notes").unwrap();
    }

    /// The passes alone are a change: the same memory with more passes is
    /// taken, and the vault opens with it.
    #[test]
    fn a_change_of_the_passes_alone_is_taken() {
        let (_tmp, root) = notes();
        let more_passes = KdfCost::new(FAST_KDF.memory_mib(), FAST_KDF.passes() + 1).unwrap();
        change_vault_kdf(&root, "notes", PW, more_passes, &test_job_id()).unwrap();
        let store = root.vault_store_dir("notes").unwrap();
        assert_eq!(
            open_store(&store, PW).unwrap().header.kdf_cost(),
            Some(more_passes)
        );
    }

    /// The change applies the open's checks: after a close whose positions
    /// list could not be written, a mode that overwrites notes every file
    /// rewritten, and the list the change writes marks each one `old`; Don't
    /// overwrite notes none. What waited is erased in full in both.
    #[cfg(unix)]
    #[test]
    fn the_change_applies_the_opens_checks_erases_what_waits_and_writes_the_list() {
        use crate::test_support::{open_vault_overwriting, waiting_item};
        use crate::vault::DeleteMode;
        for mode in [DeleteMode::Keys, DeleteMode::None] {
            let (_tmp, root) = open_vault_overwriting(mode);
            fs_write_file(&root, "notes", "/a.txt", b"first").unwrap();
            fs_write_file(&root, "notes", "/b.txt", b"second").unwrap();
            close_vault(&root, "notes").unwrap();
            let store = root.vault_store_dir("notes").unwrap();
            crate::host_fs::remove_file(store.join(crate::paths::POSITIONS_FILE_NAME)).unwrap();
            let vault_dir = root.vault_dir("notes").unwrap();
            let (item, seen) = waiting_item(&vault_dir);

            change_vault_kdf(&root, "notes", PW, OTHER_KDF, &test_job_id()).unwrap();

            assert!(!item.exists(), "{mode:?}");
            assert!(seen.read().iter().all(|&byte| byte == 0), "{mode:?}");
            let after = open_store(&store, PW).unwrap();
            assert_eq!(
                after.index.rewritten.is_empty(),
                !mode.overwrites(),
                "{mode:?}"
            );
            crate::vault::positions::assert_lists(&store, &after.index, mode.overwrites());
        }
    }

    #[test]
    fn the_cost_the_header_has_is_refused_before_any_unlock() {
        let (_tmp, root) = notes();
        let store = root.vault_store_dir("notes").unwrap();
        let before = dir_bytes(&store);
        let refused = change_vault_kdf(
            &root,
            "notes",
            b"not-the-password",
            FAST_KDF,
            &test_job_id(),
        );
        assert!(matches!(refused, Err(UprivError::KdfUnchanged)));
        assert_eq!(dir_bytes(&store), before);
    }

    /// The change made, its pass stopped: both kinds of key copy open with
    /// the password, and the job after the next open finishes the pass.
    #[test]
    fn a_pass_left_by_a_stop_is_finished_by_the_job_after_the_next_open() {
        let (_tmp, root) = notes();
        let store = root.vault_store_dir("notes").unwrap();
        let earlier: Vec<Vec<u8>> = blobs(&root)
            .iter()
            .map(|blob| crate::host_fs::read(blob).unwrap())
            .collect();
        change_vault_kdf(&root, "notes", PW, OTHER_KDF, &test_job_id()).unwrap();
        // As a pass that reached no blob leaves them: the earlier key copies.
        for (blob, bytes) in blobs(&root).iter().zip(&earlier) {
            let mut now = crate::host_fs::read(blob).unwrap();
            now[..crate::store::KEY_COPY_LEN as usize]
                .copy_from_slice(&bytes[..crate::store::KEY_COPY_LEN as usize]);
            crate::host_fs::write(blob, &now).unwrap();
        }
        let mut opened = open_store(&store, PW).unwrap();
        opened.index.key_copies_due = true;
        crate::store::flush_index(&store, &mut opened).unwrap();
        let header = opened.header;
        for blob in blobs(&root) {
            let copy = read_key_copy(&blob).unwrap().unwrap();
            let kek = copy.prefix.kdf.derive_kek(PW).unwrap();
            assert!(copy.open(&kek).is_ok());
            assert!(copy.prefix.generation < header.top.generation);
        }

        open_vault(&root, "notes", PW).unwrap();
        let done = update_blobs(&root, "notes", &test_job_id()).unwrap();
        assert_eq!(done.key_copies, KeyCopies::Done);
        // Nothing left: the next call answers at once.
        assert_eq!(
            update_blobs(&root, "notes", &test_job_id())
                .unwrap()
                .key_copies,
            KeyCopies::Done
        );
        close_vault(&root, "notes").unwrap();
        let after = open_store(&store, PW).unwrap();
        assert!(!after.index.key_copies_due);
        for blob in blobs(&root) {
            assert_eq!(
                read_prefix(&blob).unwrap().unwrap().generation,
                after.header.top.generation
            );
        }
    }

    #[test]
    fn a_stop_during_the_pass_is_not_a_cancel() {
        let (_tmp, root) = notes();
        let vault_dir = root.vault_dir("notes").unwrap();
        let mut store = with_unlock_lock(|| {
            unlock_counted(&vault_dir, PW, |unlocked| {
                steady(&vault_dir, "notes", unlocked)
            })
        })
        .unwrap();
        store.index.key_copies_due = true;
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        crate::session::stop_job(&id).unwrap();
        assert_eq!(pass_closed(&mut store, &job).unwrap(), KeyCopies::Waiting);
        // It stopped before its seal: the index on disk is as it was.
        assert!(store.index.key_copies_due);
        drop(store);
        let on_disk = open_store(root.vault_store_dir("notes").unwrap(), PW).unwrap();
        assert!(!on_disk.index.key_copies_due);
    }

    /// The Backups window marks a backup that opens with less effort than
    /// the vault; the change never touches the backup itself.
    #[test]
    fn a_backup_from_before_a_raise_is_marked_as_opening_with_less_effort() {
        let (_tmp, root) = notes();
        let before = crate::vault::save_backup_now(&root, "notes", &test_job_id()).unwrap();
        assert!(!before.entry.weaker_unlock);
        let bytes = crate::host_fs::read(&before.entry.path).unwrap();
        let raised = change_vault_kdf(&root, "notes", PW, OTHER_KDF, &test_job_id()).unwrap();
        assert_eq!(raised.weaker_unlock_backups, 1);
        let after = crate::vault::save_backup_now(&root, "notes", &test_job_id()).unwrap();

        let listed = crate::vault::list_backups(&root, "notes").unwrap();
        let marked = |key: &str| {
            listed
                .iter()
                .find(|entry| entry.key == key)
                .unwrap()
                .weaker_unlock
        };
        assert!(marked(&before.entry.key));
        assert!(!marked(&after.entry.key));
        assert_eq!(crate::host_fs::read(&before.entry.path).unwrap(), bytes);

        // Lowering it back leaves neither marked.
        let lowered_res = change_vault_kdf(&root, "notes", PW, FAST_KDF, &test_job_id()).unwrap();
        assert_eq!(lowered_res.weaker_unlock_backups, 0);
        let lowered = crate::vault::list_backups(&root, "notes").unwrap();
        assert!(lowered.iter().all(|entry| !entry.weaker_unlock));
    }

    // On Windows the header's own flush would take the failure.
    #[cfg(unix)]
    #[test]
    fn a_blob_whose_key_copy_does_not_flush_is_copied() {
        let (_tmp, root) = notes();
        let before = blobs(&root);
        crate::paths::fail_file_flushes(1);
        let result = change_vault_kdf(&root, "notes", PW, OTHER_KDF, &test_job_id());
        crate::paths::fail_file_flushes(0);
        assert_eq!(result.unwrap().key_copies, KeyCopies::Done);
        let after = blobs(&root);
        assert_eq!(
            after.iter().filter(|blob| !before.contains(blob)).count(),
            1,
            "the blob whose flush failed has a copy"
        );
        let header = open_store(root.vault_store_dir("notes").unwrap(), PW)
            .unwrap()
            .header;
        for blob in &after {
            assert_eq!(
                read_prefix(blob).unwrap().unwrap().generation,
                header.top.generation
            );
        }
        open_vault(&root, "notes", PW).unwrap();
        assert_eq!(fs_read_file(&root, "notes", "/a.txt").unwrap(), b"first");
        assert_eq!(fs_read_file(&root, "notes", "/b.txt").unwrap(), b"second");
        close_vault(&root, "notes").unwrap();
    }
}
