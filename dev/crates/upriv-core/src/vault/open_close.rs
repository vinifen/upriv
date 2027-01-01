//! Open / close against `store/` with an in-process session.

use std::cell::Cell;
use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;

use crate::device::this_device;
use crate::error::{Result, UprivError};
use crate::folder_list::backup_dirs::backups_of;
use crate::folder_list::unlocked::EncryptedSwitch;
use crate::folder_list::{Switch, UNLOCKED_FOLDER_NAME};
use crate::host_fs::HostFsQuery;
use crate::lockfile::{acquire_vault_lock, wait_for_lock_holder};
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::runtime_state::{
    mark_session_closed, mark_session_open, release_recorded_mount, vault_held_elsewhere,
};
use crate::session::{
    abandon_broken_session, any_close_under, check_unlock_allowed, end_taken_session,
    hurry_close_at, hurry_closes_under, insert_session, is_vault_closing_at, is_vault_ingest_at,
    is_vault_open_at, open_session_ids_under, take_session, vault_close_step_at, vault_gone,
    wait_let_go, with_unlock_lock, with_vault_dir_lock, CloseBackup, ClosePhase, CloseStep,
    ClosingGuard, IngestMark, Job, JobKind, OpenSession, PreparingGuard,
};
use crate::settings::{load_vault_settings, save_vault_settings, VaultSettings};
use crate::store::{
    blob_path, content_hash_hex, content_hash_with_index, dead_spans, erasing_items,
    flush_index_parts, index_file_hash, index_logical_hash, pack_blob_waste, remove_empty_erasing,
    remove_vacated, BlobPackMode, ChunkBlobMutation, DeadSpans, OpenedStore, RecordsDue, Sealed,
    StoreAnchor, Unlock, VaultIndex, VaultStorage,
};

use super::backup::{
    backup_on_close, discard_unfinished_backups, follow_before_backup, list_backups,
    note_last_backup, save_backup, CopiedStore, SealedVault, ZipsOfTree,
};
use super::closed_store::{steady, unlock_counted, ClosedStore};
use super::erase::{erase_dead_spans, erase_waiting, DeleteMode};
use super::header_commit::{next_generation, CommitRecord};
use super::password_change::{settle_pending, SettledPending};
use super::persistence::{
    hold_records, load_vault_persistence, read_for_close, recorded_files_bytes,
    update_vault_persistence, write_after_close, PersistenceSkipped, VaultPersistence,
};
use super::positions::PositionsList;
use super::wipe::PreviousCopies;
use crate::failure::classify_write_failure;

/// How often quit looks for closes still running on other threads.
const CLOSE_WAIT_POLL: Duration = Duration::from_millis(20);

/// Unmount, then start thumbnail cleanup for that path, which it returns.
/// The cache lives outside the mount. Cleanup returns immediately, so a bad
/// cache cannot hold this close open.
fn discard_mount(mount: Option<crate::mount::MountedVault>) -> Option<PathBuf> {
    let path = mount
        .as_ref()
        .map(|mounted| mounted.mount_point().to_path_buf());
    drop(mount);
    if let Some(path) = &path {
        crate::mount::purge_folder_thumbnails(path);
        super::plain::purge_recent_async(path);
    }
    path
}

/// What the password opened at an open, as a closed store the session takes
/// over: a steady header and its index, or a pending password change settled
/// first ([`settle_pending`]). A lost index is its error.
fn opened_store(vault_dir: &Path, vault_id: &str, unlocked: Result<Unlock>) -> Result<ClosedStore> {
    match unlocked? {
        Unlock::Pending(pending) => match settle_pending(vault_dir, vault_id, pending)? {
            SettledPending::Settled(store) => Ok(*store),
            SettledPending::IndexLost(_) => Err(UprivError::VaultIndexUnreadable {
                detail: "the index does not open under the settled header".into(),
            }),
        },
        steady_or_lost => steady(vault_dir, vault_id, Ok(steady_or_lost)),
    }
}

/// Remove the header keys no chunk and no unclaimed blob's file use: a header
/// write in a new generation with the pass due, so no key copy keeps them
/// once the pass after the open ends. The write key always stays. Only an
/// open does this: it holds the KEK, and the pass runs after it. A failure is
/// logged and leaves the keys.
fn drop_unused_keys(store: &mut ClosedStore) {
    let in_use = store.index.keys_in_use();
    let write = store.keys.write_id();
    let keep = |id: crate::store::KeyId| id == write || in_use.contains(&id);
    if store.keys.ids().all(keep) {
        return;
    }
    let dropped = next_generation(&store.store_dir(), &store.header).and_then(|generation| {
        let keys = store.keys.draft().retain(keep).seal(
            generation,
            store.keys.block().kdf.clone(),
            &store.kek,
        )?;
        let kek = store.kek.clone();
        store.commit(keys, kek, CommitRecord::Hash)
    });
    let outcome = if dropped.is_ok() { "removed" } else { "kept" };
    log_event(
        LogLevel::Info,
        "vault_unused_keys",
        &[("id", store.vault_id.as_str()), ("outcome", outcome)],
    );
}

fn vault_dir_or_not_found(root: &DataFolder, vault_id: &str) -> Result<std::path::PathBuf> {
    let dir = root.vault_dir(vault_id)?;
    if !dir.host_is_dir() {
        return Err(UprivError::VaultNotFound(dir));
    }
    Ok(dir)
}

/// What an open did beyond the unlock.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultOpened {
    /// Set when a plain-text vault's files went to another folder than the last
    /// time.
    pub switched: Option<Switch>,
    /// The sealed storage value and its copy disagreed: the vault opened
    /// encrypted with no unlocked folder, and both values went back to the
    /// default ([`StorageReset`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storage_reset: Option<StorageReset>,
    /// The vault's import had been cut off, and this unlock kept what got in:
    /// its `[importing]` mark is gone, and it is a vault like any other.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub import_kept: bool,
    /// Files of the store found in another shard folder of its `data/` and put back
    /// in their place: another program moved them.
    pub blobs_returned: usize,
    /// A plain-text vault's destination folder was not yet approved inside the
    /// encrypted index on this device: the vault opened in RAM without writing
    /// any plain-text files until the user confirms or declines.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unlocked_folder_confirm: Option<super::unlocked_trust::UnlockedFolderConfirm>,
}

/// Whether a reset at open reached the disk.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageReset {
    /// The sealed value is the default, and `vault_settings.toml` holds the default
    /// with the vault's unlocked folder switch off.
    Saved,
    /// A write failed: the next unlock finds the same disagreement and
    /// writes the reset then.
    Unsaved,
}

/// Put the sealed storage value and its copy back to the default, with the
/// vault's unlocked folder switch off: the open found them disagreeing,
/// something changed one of them outside Upriv, and the vault opens
/// encrypted with no folder. The caller holds the vault's directory lock.
///
/// The copy is written first, and the sealed value changes only once the
/// copy is on disk: a copy that did not reach the disk leaves the sealed
/// value as it was, in RAM too, so no seal of the session can make the two
/// agree with the folder switch still on, and the next unlock finds the same
/// disagreement. A sealed value whose seal fails reaches the disk with the
/// session's next seal.
fn reset_storage(
    vault_dir: &Path,
    store: &mut ClosedStore,
    settings: &mut VaultSettings,
) -> StorageReset {
    settings.storage = VaultStorage::default();
    settings.unlocked_folder.when_encrypted = EncryptedSwitch::Off;
    settings.unlocked_folder.confirm_changes = true;
    let saved = save_vault_settings(vault_dir, settings).is_ok() && {
        store.index.storage = VaultStorage::default();
        store.index.confirm_changes = true;
        super::unlocked_trust::clear_encrypted_trust(&mut store.index);
        store.seal(Vec::new()).is_ok()
    };
    log_event(
        LogLevel::Warn,
        "vault_storage_reset",
        &[
            ("id", store.vault_id.as_str()),
            ("saved", if saved { "true" } else { "false" }),
        ],
    );
    if saved {
        StorageReset::Saved
    } else {
        StorageReset::Unsaved
    }
}

/// Unlock into a RAM session. A plaintext vault fills its unlocked folder on
/// this device; an encrypted vault's unlocked folder is attached afterwards
/// ([`crate::vault::attach_unlocked_folder`]), so the open never waits for a
/// folder. The password is never trimmed. Refused with
/// [`UprivError::VaultOpenElsewhere`] while the core of an app that went away still
/// holds the vault: only a job, which can be stopped, waits for it
/// ([`open_vault_as_job`]).
pub fn open_vault(root: &DataFolder, vault_id: &str, password: &[u8]) -> Result<VaultOpened> {
    open_unlocked_session(root, vault_id, password, OpenKind::User, &Job::untracked())
}

/// [`open_vault`] as the job `job_id`. The wait for an app that is still
/// closing this vault comes first ([`wait_for_previous_app`]), so the job
/// starts only when the unlock does. A stop during Argon2id lets the hash
/// finish, then drops the keys; a stop while a plaintext folder fills wipes
/// what was written. The vault stays closed either way.
pub fn open_vault_as_job(
    root: &DataFolder,
    vault_id: &str,
    password: &[u8],
    job_id: &str,
) -> Result<VaultOpened> {
    wait_for_previous_app(root, vault_id, job_id)?;
    Job::run(job_id, JobKind::VaultOpen, Some(vault_id), |job| {
        open_unlocked_session(root, vault_id, password, OpenKind::User, job)
    })
}

/// The core of an app that went away may still be closing this vault, backup
/// zip included: wait for it to let go of the vault's lock, with no time
/// limit. The job `job_id` is not started meanwhile, so the open shows as
/// queued. A stop of that job, or a quit, ends the wait, and the job then
/// refuses to start. Returns at once when nothing else holds the vault, so
/// the desktop core runs it first on a thread of its own, off the lane every
/// unlock shares, and the open then finds nothing to wait for.
pub fn wait_for_previous_app(root: &DataFolder, vault_id: &str, job_id: &str) -> Result<()> {
    vault_dir_or_not_found(root, vault_id)?;
    if vault_held_elsewhere(root, vault_id) && !Job::refused_before_start(job_id) {
        log_event(LogLevel::Info, "vault_open_waiting", &[("id", vault_id)]);
        wait_for_lock_holder(&root.runtime_lock_path(vault_id)?, || {
            Job::refused_before_start(job_id)
        });
    }
    Ok(())
}

/// Unlock for an in-process ingest (an import), under the full unlock rule.
/// Nothing appears outside the app: no unlocked folder of any kind, and the
/// session is marked as an import's ([`IngestMark`]), so the vault reads as
/// importing and refuses the person's unlock until it closes. Its close writes
/// no backup until the import says otherwise. The answer says what the open
/// found, such as a storage value it reset.
pub(crate) fn open_vault_for_ingest(
    root: &DataFolder,
    vault_id: &str,
    password: &[u8],
) -> Result<VaultOpened> {
    open_unlocked_session(
        root,
        vault_id,
        password,
        OpenKind::Ingest,
        &Job::untracked(),
    )
}

/// While a create, a store copy, or an import still makes or fills the vault,
/// and for a vault whose create or copy was cut off (the launch sweep removes
/// it), an unlock is refused before any lock, so it never waits behind that
/// work. A vault whose import was cut off opens: that unlock keeps what got in.
fn refuse_while_made(root: &DataFolder, vault_id: &str, vault_dir: &Path) -> Result<()> {
    let filling =
        || load_vault_settings(vault_dir).is_ok_and(|settings| settings.importing.is_some());
    if super::unfinished::vault_creating_unfinished(root, vault_id, vault_dir)
        || is_vault_ingest_at(vault_dir)
        || (filling() && super::unfinished::import_running(root, vault_id, vault_dir))
    {
        return Err(UprivError::VaultImportUnfinished);
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum OpenKind {
    /// The person opens the vault: an unlocked folder may follow.
    User,
    /// An import streams files into the vault: one it made, or one it fills.
    Ingest,
}

/// The unlock itself. `job` decides when a stop still applies: up to the
/// session insert for an encrypted vault, up to the end of the folder fill for
/// a plaintext one.
fn open_unlocked_session(
    root: &DataFolder,
    vault_id: &str,
    password: &[u8],
    kind: OpenKind,
    job: &Job,
) -> Result<VaultOpened> {
    if password.is_empty() {
        return Err(UprivError::WrongPassword);
    }
    let vault_dir = vault_dir_or_not_found(root, vault_id)?;
    let user = kind == OpenKind::User;
    if user {
        refuse_while_made(root, vault_id, &vault_dir)?;
    }
    wait_let_go(&vault_dir)?;
    let _preparing = PreparingGuard::enter_exclusive(&vault_dir)?;
    with_vault_dir_lock(&vault_dir, || {
        if !vault_dir.host_is_dir() {
            return Err(UprivError::VaultNotFound(vault_dir.clone()));
        }
        let mut settings = load_vault_settings(&vault_dir)?;
        super::refuse_newer_vault_files(root, &vault_dir)?;
        if settings.deleting.is_some() {
            return Err(UprivError::VaultDeleting);
        }
        // Before any key is derived: a record that cannot be read stops the
        // unlock, since its close could not keep the vault's backups; one
        // that does not parse is quarantined.
        load_vault_persistence(&vault_dir)?;
        // A vault another process holds is not a leftover: the lock below
        // refuses it with the right error. A leftover plain-text folder
        // blocks every open, whatever the copy says.
        if !crate::runtime_state::vault_is_live(root, vault_id) {
            super::plain::ensure_no_leftover(root, vault_id)?;
            if user && settings.storage.is_plain() {
                super::plain::check_before_unlock(root, vault_id, &settings)?;
            }
        }
        let (plain, mut opened) = with_unlock_lock(|| {
            check_unlock_allowed(&vault_dir)?;
            if is_vault_open_at(&vault_dir) {
                return Err(UprivError::VaultAlreadyOpen(vault_id.to_string()));
            }
            if is_vault_closing_at(&vault_dir) {
                return Err(UprivError::VaultSettingsBusy {
                    target: "action.open".into(),
                });
            }
            let lock = acquire_vault_lock(root.runtime_lock_path(vault_id)?)?;
            // This process now owns the lock, so any recorded mount is stale,
            // and a backup zip still marked unfinished will never finish.
            release_recorded_mount(root, vault_id);
            discard_unfinished_backups(&vault_dir);
            let mut store = unlock_counted(&vault_dir, password, |unlocked| {
                opened_store(&vault_dir, vault_id, unlocked)
            })?;
            // The sealed value decides. Plain text goes to disk only when its
            // copy, which the list and the unlock window showed, says the same.
            let agree = store.index.storage == settings.storage;
            let plain = user && agree && settings.storage.is_plain();
            // Argon2id cannot be cut short; a stop that came meanwhile drops
            // the keys here, before any session exists. An encrypted vault has
            // nothing left to stop once its session is in.
            if plain {
                job.ensure_running()?;
            } else {
                job.final_step()?;
            }
            // Before the walk, so the session's next seal carries what they
            // change; then the positions list goes before anything is
            // written, so it never describes a session.
            store.check_rewritten();
            store.take_list_out();
            // Reading needs no seal: a vault on a disk that refuses writes
            // still opens, and the session's next seal carries the records.
            if store.settle().is_err() {
                log_event(
                    LogLevel::Warn,
                    "vault_unclaimed_seal_failed",
                    &[("id", vault_id)],
                );
            }
            let storage_reset =
                (!agree).then(|| reset_storage(&vault_dir, &mut store, &mut settings));
            if user && storage_reset.is_none() {
                super::unlocked_trust::sync_confirm_copy(&vault_dir, &mut settings, &store.index);
                if let Ok(loaded) = crate::settings::load_app_settings_at(root.root()) {
                    if super::unlocked_trust::prune_for_this_device(
                        root,
                        &mut store.index,
                        &loaded.settings.unlocked_folders,
                        &settings.unlocked_folder,
                    ) {
                        let _ = store.seal(Vec::new());
                    }
                }
            }
            // The person's unlock of a vault whose import was cut off keeps
            // what got in. The mark goes before the session exists, so no
            // session of theirs sits on a marked vault; a write that fails
            // fails the open, and the vault stays in recovery.
            let import_kept = user && settings.importing.is_some();
            if import_kept {
                settings.importing = None;
                save_vault_settings(&vault_dir, &settings)?;
                log_event(LogLevel::Info, "vault_import_kept", &[("id", vault_id)]);
            }
            drop_unused_keys(&mut store);
            let opened_as = VaultOpened {
                storage_reset,
                import_kept,
                blobs_returned: store.blobs_returned,
                ..VaultOpened::default()
            };
            // Every blob of the session goes under `data/`, which imports
            // anchor to from the session's start: a store that lost the
            // folder gets it back, empty. A disk that refuses writes still
            // opens.
            let _ = crate::host_fs::create_dir_private(
                vault_dir
                    .join(crate::paths::STORE_DIR_NAME)
                    .join(crate::store::DATA_DIR_NAME),
            );
            let anchor = store.anchor;
            let opened = OpenedStore {
                header: store.header,
                keys: store.keys,
                index: store.index,
                repaired: false,
            };
            let mut session = OpenSession::from_opened(
                vault_id.to_string(),
                settings.vault.display_name.clone(),
                vault_dir.clone(),
                opened,
                anchor,
            );
            if user && settings.backup.enabled && settings.backup.skip_unchanged {
                note_first_open(&vault_dir, vault_id, &session.index, &session.keys)?;
            }
            // Writes hash only when a close will compare contents. Turning the
            // skip on later costs one zip, not a re-read.
            session.index.writes.track_digests =
                settings.backup.enabled && settings.backup.skip_unchanged;
            session.lock = Some(lock);
            if !user {
                session.close_backup = CloseBackup::Never;
                session.ingest = Some(IngestMark::enter(&vault_dir));
            }
            session.storage_reset = storage_reset.is_some();
            insert_session(session)?;
            if let Err(error) = mark_session_open(root, vault_id, None) {
                let _ = take_session(&vault_dir);
                return Err(error);
            }
            Ok((plain, opened_as))
        })?;
        // Outside the unlock lock: filling a folder can take minutes, and
        // other vaults must still open meanwhile.
        if plain {
            match super::plain::preview_place(root, vault_id, &settings) {
                Ok((place, folder, class)) => {
                    let trusted = crate::session::with_open_session(&vault_dir, |session| {
                        Ok(super::unlocked_trust::is_plain_place_trusted(
                            root,
                            &session.index,
                            &place,
                        ))
                    })?;
                    if trusted {
                        match super::plain::activate(root, vault_id, &vault_dir, job) {
                            Ok(switched) => opened.switched = switched,
                            Err(error) => {
                                drop_unfinished_session(root, vault_id, &vault_dir);
                                return Err(error);
                            }
                        }
                    } else {
                        opened.unlocked_folder_confirm =
                            Some(super::unlocked_trust::UnlockedFolderConfirm {
                                path: crate::host_fs::path_text(&folder),
                                class,
                            });
                    }
                }
                Err(error) => {
                    drop_unfinished_session(root, vault_id, &vault_dir);
                    return Err(error);
                }
            }
        }
        log_event(LogLevel::Info, "vault_opened", &[("id", vault_id)]);
        Ok(opened)
    })
}

/// Record the tree as this device's starting point when it has no record of
/// the vault's backups yet: the first open of a new vault, an import, a copy
/// of a backup, or a vault from another device. Files its first close finds
/// unchanged since then are no change: with `keep_current` that close still
/// writes this device's first zip, unless another one holds them there. A
/// record that does not read fails the open, as before the unlock; a failed
/// write costs that close a zip, and is logged; an unknown device records
/// nothing.
fn note_first_open(
    vault_dir: &Path,
    vault_id: &str,
    index: &VaultIndex,
    keys: &crate::store::Keyring,
) -> Result<()> {
    if this_device().id.is_none() {
        return Ok(());
    }
    let recorded = load_vault_persistence(vault_dir)?
        .is_some_and(|saved| saved.this_device_record().is_some());
    if recorded {
        return Ok(());
    }
    let hash = index_logical_hash(index, keys);
    let noted = update_vault_persistence(vault_dir, vault_id, |persistence| {
        if let Some(record) = persistence.this_device_record_mut() {
            record.index_hash = Some(hash);
        }
    });
    if noted.is_err() {
        log_event(
            LogLevel::Warn,
            "backup_start_unrecorded",
            &[("id", vault_id)],
        );
    }
    Ok(())
}

/// Drop a session whose open did not finish.
pub(crate) fn drop_unfinished_session(root: &DataFolder, vault_id: &str, vault_dir: &Path) {
    drop(take_session(vault_dir));
    let _ = mark_session_closed(root, vault_id);
}

#[derive(Clone, Copy)]
enum CloseKind {
    User,
    Auto,
    /// Close now: a close that starts out hurried.
    Now,
    Shutdown,
    /// [`CloseKind::Now`] while the app quits.
    ShutdownNow,
}

impl CloseKind {
    fn reason(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Auto => "auto",
            Self::Now => "now",
            Self::Shutdown => "shutdown",
            Self::ShutdownNow => "shutdown_now",
        }
    }

    fn quitting(self) -> bool {
        matches!(self, Self::Shutdown | Self::ShutdownNow)
    }

    fn immediate(self) -> bool {
        matches!(self, Self::Now | Self::ShutdownNow)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloseVaultOutcome {
    pub backup_failed: bool,
    pub backup_stopped: bool,
    /// `disk_full`, `permission`, or `other` when the close backup was not written.
    pub backup_failure: Option<&'static str>,
    /// The backup went to another folder than the last one ([`Switch`]).
    pub backup_switched: Option<Switch>,
    /// Why a vault whose files did not change still got a zip, so the person
    /// is told; `None` for a zip of changed files, a first one, or none.
    pub backup_reason: Option<CloseBackupReason>,
    /// The backup folder that took the close's zip; `None` when it wrote none.
    pub backup_folder: Option<String>,
    /// Older backups the close's rotation kept in `saves/` instead of
    /// deleting them: they hold data the vault lost on the disk outside
    /// Upriv (`vault::lost_data`).
    pub backup_kept: usize,
    /// What happened to a plaintext vault's folder.
    pub plain: Option<super::plain::PlainCloseSummary>,
    /// Zips of this vault are recorded in folders outside the data folder,
    /// as the vault list reads it ([`VaultPersistence::has_outside_backups`]):
    /// once the close's zip and its rotation are recorded, or as the close
    /// left `persistence.json` when it wrote no zip. Unknown if the read failed.
    pub outside_backups: Option<bool>,
    /// The close left `persistence.json` as it was, since a newer Upriv
    /// wrote it or it could not be read, and so wrote no backup.
    pub persistence_skipped: Option<PersistenceSkipped>,
}

/// Why a close wrote a zip of files that did not change since this device's
/// last backup, while unchanged files skip their zip: no backup in the folder
/// in use holds the vault as it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CloseBackupReason {
    /// A password change, an Unlock effort change, or a rebuild rewrote the
    /// store since: no zip holds it as it is, and keep-last can now drop a
    /// zip of the store from before.
    Rewritten,
    /// The zips that hold it are in other folders than the one in use now.
    Moved,
    /// The zips that held it are gone.
    Missing,
    /// The zips of it in the folder in use hold parts of its files damaged
    /// that the vault holds whole now: a disk that reads them again.
    Incomplete,
    /// This device has written no zip of the vault yet: its first close since
    /// its first open here, a new vault's among them.
    First,
}

/// Keep the newest backup for good: it holds the vault from before a session
/// in which other apps changed most of it. True when it is kept.
fn pin_newest_backup(root: &DataFolder, vault_id: &str) -> bool {
    match list_backups(root, vault_id) {
        Ok(entries) => match entries.first() {
            Some(entry) if entry.saved => true,
            Some(entry) => save_backup(root, vault_id, &entry.key).is_ok(),
            None => false,
        },
        Err(_) => false,
    }
}

/// A close backup is due: what the close decided while it still held the tree.
struct BackupDue {
    /// The contents id of the tree the close sealed.
    tree: String,
    /// The store that holds it, for the zip.
    copied: CopiedStore,
    /// `[backup] skip_unchanged`: unchanged files may skip their zip.
    skip_unchanged: bool,
    /// `[backup] keep_current`: unchanged files still get a zip while no
    /// backup in the folder in use holds the vault as it is.
    keep_current: bool,
    /// The session always backs up ([`CloseBackup::Always`]): a zip whatever
    /// the files and the settings say.
    forced: bool,
}

/// How the backup of a close that sealed ended.
#[derive(Default)]
struct CloseBackupReport {
    stopped: bool,
    failure: Option<&'static str>,
    switched: Option<Switch>,
    /// Why files that did not change got a zip.
    reason: Option<CloseBackupReason>,
    /// The folder the zip went to.
    folder: Option<String>,
    /// Older zips rotation kept because they hold data the vault lost.
    kept: usize,
    /// Whether zips are recorded outside the data folder once the zip and
    /// its rotation are recorded; `None` when no zip was.
    outside_backups: Option<bool>,
}

/// What a close does about its zip.
enum CloseBackupNeed {
    /// The files did not change, and a backup in the folder in use holds them
    /// or `keep_current` is off.
    Skip,
    /// A zip, and why when the files did not change.
    Write(Option<CloseBackupReason>),
}

/// A close that does not compare (`skip_unchanged` off) and changed files get
/// a zip with no reason to tell. Files did not change when they are those of
/// this device's last backup, of its first open here ([`note_first_open`]), or
/// of the newest zip in the folder in use, another device's too. An older zip
/// of the same files is not enough: the newest one would hold other files.
/// Unchanged files get a zip only with `keep_current`, while no backup in the
/// folder in use, a close's or a save, holds the vault as it is. A session
/// that always backs up gets one.
fn close_backup_need(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
    due: &BackupDue,
    stopped: &dyn Fn() -> bool,
) -> CloseBackupNeed {
    if due.forced || !due.skip_unchanged {
        return CloseBackupNeed::Write(None);
    }
    let Some(saved) = load_vault_persistence(vault_dir).ok().flatten() else {
        return CloseBackupNeed::Write(None);
    };
    let sealed = SealedVault {
        tree: &due.tree,
        damaged: &due
            .copied
            .damaged
            .iter()
            .chain(&saved.changed_blobs)
            .map(String::as_str)
            .collect(),
    };
    let zips = ZipsOfTree::of(root, vault_id, vault_dir, &saved, &sealed, stopped);
    let Some(device) = saved
        .this_device_record()
        .filter(|record| record.index_hash.as_ref() == Some(&due.tree))
    else {
        return if zips.newest && zips.kept_in_use() {
            CloseBackupNeed::Skip
        } else {
            CloseBackupNeed::Write(None)
        };
    };
    if !due.keep_current || zips.kept_in_use() || zips.away {
        return CloseBackupNeed::Skip;
    }
    CloseBackupNeed::Write(Some(if zips.recorded_in_use() {
        CloseBackupReason::Missing
    } else if zips.incomplete {
        CloseBackupReason::Incomplete
    } else if device.rewritten && !zips.elsewhere {
        CloseBackupReason::Rewritten
    } else if !device.backed_up {
        CloseBackupReason::First
    } else if zips.elsewhere {
        CloseBackupReason::Moved
    } else {
        CloseBackupReason::Missing
    }))
}

/// Write the close backup, by `settings`, the vault settings the close read. A
/// backup is ciphertext and needs no key, so a close runs it after the keys
/// are gone and the folder is released: however slow or stuck the drive, the
/// vault is already locked. Close now ends it, and a failure never fails the
/// close; settings that did not read are that failure.
fn write_close_backup(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
    closing: &ClosingGuard,
    due: BackupDue,
    settings: std::result::Result<&VaultSettings, &UprivError>,
) -> CloseBackupReport {
    if closing.backup_job().backup_skipped() {
        return CloseBackupReport::default();
    }
    let store = &due.copied;
    if let Err(lost) = store.ensure_there() {
        return backup_failed(vault_id, &lost);
    }
    let job = closing.backup_job();
    let stopped = || job.is_stopped() || job.backup_skipped();
    follow_before_backup(vault_dir, vault_id, &stopped);
    let CloseBackupNeed::Write(reason) =
        close_backup_need(root, vault_id, vault_dir, &due, &stopped)
    else {
        return CloseBackupReport::default();
    };
    let settings = match settings {
        Ok(settings) => settings,
        Err(error) => return backup_failed(vault_id, error),
    };
    closing.set_phase(ClosePhase::Backup);
    match backup_on_close(
        root,
        vault_id,
        settings,
        store,
        closing.backup_job(),
        || closing.set_phase(ClosePhase::Rotate),
    ) {
        Ok(written) => CloseBackupReport {
            stopped: false,
            failure: None,
            outside_backups: store
                .ensure_there()
                .ok()
                .and_then(|()| note_last_backup(vault_dir, vault_id, &written)),
            folder: backups_of(&written.path).map(crate::host_fs::path_text),
            switched: written.switched,
            reason,
            kept: written.kept,
        },
        // The person's Stop of the zip alone, or Close now, ended it; the
        // next normal close writes it. Only the Stop is told as such: Close
        // now skips the zip by its own choice.
        Err(UprivError::JobStopped) => CloseBackupReport {
            stopped: !closing.hurry().load(Ordering::Relaxed),
            ..CloseBackupReport::default()
        },
        Err(error) => backup_failed(vault_id, &error),
    }
}

/// What a close's flush hands the steps after its keys drop.
struct Flushed {
    /// The backup zip, when one is due.
    backup_due: Option<BackupDue>,
    /// The dead spans of the rewritten list, when this close measured them:
    /// a normal close in a mode that overwrites, after a seal that flushed.
    spans: Option<DeadSpans>,
    /// The positions list of the tree the close sealed, written once its
    /// erase step is done.
    positions: ClosePositions,
    /// Zips are recorded outside the data folder, as the close saved
    /// `persistence.json`: the answer when it writes no zip.
    outside_backups: Option<bool>,
    /// The close left `persistence.json` as it was, and writes no zip.
    persistence_skipped: Option<PersistenceSkipped>,
}

/// The positions list a close writes, built while the keys were in RAM,
/// and the blobs it marks `old` by how the erase step ends.
struct ClosePositions {
    list: PositionsList,
    /// Blobs whose dead spans only this close's erase step could overwrite:
    /// the rewritten list, in a mode that overwrites. A blob whose record
    /// failed at this close is one, and its spans were not measured.
    rewritten: Vec<String>,
}

impl ClosePositions {
    /// The list to write once the erase step is done: when it did not
    /// overwrite every dead span (`spans_done` false), each blob of the
    /// rewritten list is `old`, since the slot rule may miss what it holds.
    fn finished(mut self, spans_done: bool) -> PositionsList {
        if !spans_done {
            self.list
                .mark_old(self.rewritten.iter().map(String::as_str));
        }
        self.list
    }
}

/// The blobs `index` still lists as released that may be in `data/`, as
/// paths below the store at `store`: what a take-out left, or what a seal
/// that did not flush keeps. The close backup leaves them out. One a file
/// names again is the file's, and one this session took out without a flush
/// that shows it is gone.
fn released_in_data(store: &Path, index: &VaultIndex) -> HashSet<PathBuf> {
    let named: HashSet<&str> = index.named_blobs().collect();
    index
        .released
        .iter()
        .filter(|entry| !index.released_unflushed.contains(&entry.name))
        .filter(|entry| !named.contains(entry.name.as_str()))
        .filter_map(|entry| blob_path(store, &entry.name).ok())
        .filter_map(|blob| blob.strip_prefix(store).ok().map(Path::to_path_buf))
        .collect()
}

/// The blobs of the files `index` marks as missing or damaged, by file id.
fn marked_blobs(index: &VaultIndex) -> Vec<String> {
    index
        .nodes()
        .iter()
        .filter(|node| node.problem.is_some())
        .filter_map(|node| Some(node.as_file()?.0.to_string()))
        .collect()
}

/// The close's erase step, with no key in RAM (phase `erase`): every item of
/// the waiting folder in full ([`erase_waiting`]), then the dead spans the
/// flush measured ([`erase_dead_spans`]). Close now removes what waits with
/// no overwrite and stops the spans. Once every span is on the disk,
/// `persistence.json` records the save count of the tree the close sealed,
/// so the next unlock of that tree empties its rewritten list. Then the
/// waiting folder goes once empty, and so do the folders of `data/` the
/// take-outs emptied. It never fails the close: what it could not overwrite
/// stays for the next one, and so does everything once the store is no longer
/// the one `anchor` holds. True when the flush measured every dead span and
/// each is overwritten and on the disk.
fn erase_at_close(
    closing: &ClosingGuard,
    vault_id: &str,
    vault_dir: &Path,
    anchor: &StoreAnchor,
    spans: Option<DeadSpans>,
    saves: u64,
    vacated: BTreeSet<PathBuf>,
) -> bool {
    if anchor.ensure(false).is_err() {
        return false;
    }
    let store = anchor.store();
    let listed = erasing_items(store);
    // Nothing in this step makes the folder, so one the listing did not find
    // is not looked for again.
    let waiting_folder = !matches!(listed, Ok(None));
    let items = listed.ok().flatten().unwrap_or_default();
    let span_blobs = spans.as_ref().map_or(0, |spans| spans.blobs.len());
    let mut spans_done = spans.as_ref().is_some_and(|spans| spans.complete);
    if !items.is_empty() || span_blobs > 0 {
        closing.set_phase(ClosePhase::Erase);
        let job = closing.erase_job();
        let waiting = erase_waiting(anchor, items, &job);
        if let Some(spans) = &spans {
            spans_done &= erase_dead_spans(anchor, &spans.blobs, &job);
        }
        let items = waiting.items.to_string();
        let spans_count = span_blobs.to_string();
        log_event(
            LogLevel::Info,
            "vault_close_erased",
            &[
                ("id", vault_id),
                ("items", items.as_str()),
                ("spans", spans_count.as_str()),
                ("now", if job.hurried() { "true" } else { "false" }),
            ],
        );
        if waiting.left > 0 {
            let left = waiting.left.to_string();
            log_event(
                LogLevel::Warn,
                "vault_erase_left",
                &[("id", vault_id), ("count", left.as_str())],
            );
        }
    }
    if anchor.ensure(false).is_err() {
        return false;
    }
    if spans.is_some() && spans_done {
        let recorded = update_vault_persistence(vault_dir, vault_id, |persistence| {
            persistence.spans_overwritten_save = Some(saves);
        });
        if recorded.is_err() {
            log_event(
                LogLevel::Warn,
                "vault_spans_unrecorded",
                &[("id", vault_id)],
            );
        }
    }
    super::release::finish_fast_unlinks(store);
    if waiting_folder {
        remove_empty_erasing(store);
    }
    remove_vacated(vacated);
    spans_done
}

/// The close backup failed with `error`: logged, and the report says why.
fn backup_failed(vault_id: &str, error: &UprivError) -> CloseBackupReport {
    let class = classify_write_failure(error);
    let os = class.os.map(|code| code.to_string());
    let mut fields = vec![
        ("id", vault_id),
        ("reason", class.reason),
        ("kind", class.kind),
    ];
    if let Some(code) = os.as_deref() {
        fields.push(("os", code));
    }
    log_event(LogLevel::Warn, "backup_on_close_failed", &fields);
    CloseBackupReport {
        failure: Some(class.reason),
        ..CloseBackupReport::default()
    }
}

#[cfg(test)]
thread_local! {
    /// Runs on the closing thread just before a close writes its backup.
    static AT_CLOSE_BACKUP: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn at_close_backup(run: impl FnOnce() + 'static) {
    AT_CLOSE_BACKUP.with(|slot| *slot.borrow_mut() = Some(Box::new(run)));
}

/// Where the close of one vault stands, read without waiting on it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseState {
    /// Core holds the session and no close has started.
    Open,
    /// A close runs, at this step.
    Closing(CloseStep),
    /// No session and no close: closed, or never opened.
    Closed,
}

impl CloseState {
    pub fn as_str(self) -> &'static str {
        match self {
            CloseState::Open => "open",
            CloseState::Closing(_) => "closing",
            CloseState::Closed => "closed",
        }
    }
}

/// Where the close of `vault_id` stands. A close marks itself closing before
/// it takes the session and until it is done, so reading the session first
/// never shows a running close as closed.
pub fn close_state(root: &DataFolder, vault_id: &str) -> Result<CloseState> {
    let vault_dir = root.vault_dir(vault_id)?;
    let open = is_vault_open_at(&vault_dir);
    Ok(match vault_close_step_at(&vault_dir) {
        Some(step) => CloseState::Closing(step),
        None if open => CloseState::Open,
        None => CloseState::Closed,
    })
}

/// Make the close running for this vault finish the way [`close_vault_now`]
/// does: the closing pass, the backup, and the overwrite stop where they are.
/// Sealing the index still finishes. False when no close is running.
pub fn hurry_close(root: &DataFolder, vault_id: &str, backup_only: bool) -> Result<bool> {
    Ok(hurry_close_at(&root.vault_dir(vault_id)?, backup_only))
}

fn close_vault_inner(
    root: &DataFolder,
    vault_id: &str,
    kind: CloseKind,
) -> Result<CloseVaultOutcome> {
    let vault_dir = root.vault_dir(vault_id)?;
    if !vault_dir.host_is_dir() {
        return Err(vault_gone(&vault_dir));
    }
    let closing = ClosingGuard::enter(&vault_dir);
    super::unlocked_folder::stop_attach(&vault_dir);
    super::key_pass::stop_blobs_update(&vault_dir);
    let hurry = Arc::clone(closing.hurry());
    if kind.immediate() {
        hurry.store(true, Ordering::Relaxed);
    }
    let hurried = || hurry.load(Ordering::Relaxed);
    let plain_pass = super::plain::before_close(&vault_dir, &hurry);
    if abandon_broken_session(&vault_dir) {
        // Its index may be half changed, so nothing of it is saved. The keys
        // and the mount go, and what is on the disk, `state.json`'s record
        // and a plain-text folder included, waits for the next open.
        super::plain::stop_sync(&vault_dir);
        log_event(LogLevel::Warn, "vault_session_broken", &[("id", vault_id)]);
        return Err(UprivError::VaultSessionBroken);
    }
    // Detach the OS mount while the session is still open so in-flight reads,
    // writes, and deletes complete cleanly and file managers receive a clean
    // unmount signal before the session leaves RAM.
    let mount = crate::session::with_open_session(&vault_dir, |session| {
        session.anchor.ensure_unchanged()?;
        Ok(session.mount.take())
    })?;
    if let Some(point) = discard_mount(mount) {
        // While the `upriv-unlocked` around it still proves where it was.
        release_recorded_mount(root, vault_id);
        if let Some(upriv_folder) = point
            .parent()
            .filter(|parent| crate::folder_list::names_folder(parent, UNLOCKED_FOLDER_NAME))
        {
            // `upriv-unlocked` goes with its last vault folder when no row
            // leads to it.
            super::release_unlocked_upriv_folder(root, upriv_folder);
        }
    }
    let mut session = take_session(&vault_dir)?;
    let anchor = Arc::clone(&session.anchor);
    let pin_backup = session
        .plain
        .as_ref()
        .is_some_and(super::plain::PlainSession::wants_pinned_backup);
    // The files are the only copy of an edit until the seal, so they stay when
    // there is no store to seal into.
    if hurried() && anchor.ensure(true).is_ok() {
        if let Some(plain) = session.plain.as_mut() {
            super::plain::drop_files_before_seal(plain);
        }
    }
    let store = anchor.store();
    // Read once for the whole close: the Overwriting mode and the backup
    // settings. One that does not read overwrites by the default mode, and
    // the backup reports it.
    let settings = load_vault_settings(&vault_dir);
    let mode = settings.as_ref().map_or(DeleteMode::default(), |settings| {
        settings.security.overwrite
    });
    let mut backup_pinned = false;
    let pack_undone = Cell::new(false);
    let mut save = |pack: bool| {
        // Only blobs this session left dead bytes in. Every other blob was
        // already measured by the close after its last write. A hurried close
        // leaves them: dead bytes cost space, and the next write packs them.
        // A file whose data is missing or damaged is marked and left as it
        // is; the mark is sealed below.
        // Flush any buffered sequential writes and close cached blob handles
        // before packing, recording, and sealing the final index.
        super::fs::flush_pending_writes(&mut session)?;
        let rewritten: Vec<String> = session
            .index
            .writes
            .rewritten_blobs
            .iter()
            .cloned()
            .collect();
        let packed = if hurried() || !pack {
            ChunkBlobMutation::default()
        } else {
            match pack_blob_waste(
                store,
                &session.keys,
                &mut session.index,
                BlobPackMode::Close,
                Some(&rewritten),
            ) {
                Ok(packed) => packed.mutation,
                Err(_error) => {
                    log_event(
                        LogLevel::Warn,
                        "vault_blob_pack_failed",
                        &[("id", vault_id)],
                    );
                    ChunkBlobMutation::default()
                }
            }
        };
        let packed_ok = if packed.created.is_empty() {
            false
        } else if packed.sync_before_index(&mut session.records()).is_ok() {
            true
        } else {
            packed.restore_packed_nodes(&mut session.index);
            packed.discard_created();
            log_event(
                LogLevel::Warn,
                "vault_blob_pack_failed",
                &[("id", vault_id)],
            );
            false
        };
        // The layout held since the last seal is sealed by this close.
        let layout = super::fs::stage_pending_layout(&mut session);
        // An error leaves the previous index in place, so the pack is undone.
        // Once the new index is in place, its blobs stay whatever happens next.
        let undo_pack = |session: &mut OpenSession| {
            if packed_ok {
                packed.restore_packed_nodes(&mut session.index);
                packed.discard_created();
                pack_undone.set(true);
            }
        };
        if !hurried() {
            // Each blob of the rewritten list ends with a record of its file
            // as it is once sealed: its dead spans end where that record
            // starts, and a rebuild reads the file by it.
            session
                .staged_blobs
                .stage_outdated(store, &session.index, &session.keys);
            if !mode.overwrites() {
                // Don't overwrite keeps nothing for a later close to go over.
                session.index.clear_rewritten();
            }
        }
        // The close records every blob written after its last record.
        let copied = match super::fs::sync_staged(&mut session, RecordsDue::All) {
            Ok(copied) => copied,
            Err(error) => {
                super::fs::settle_staged_layout(&mut session, layout, None);
                undo_pack(&mut session);
                return Err(error);
            }
        };
        let unrecorded = session.staged_blobs.unrecorded_ids();
        // Before the seal, so the digests of files written in order are stored.
        session.index.settle_digest_streams();
        // What this seal drops is listed in the index it writes.
        let mut dropped = copied
            .as_ref()
            .map(ChunkBlobMutation::superseded_entries)
            .unwrap_or_default();
        if let Some(layout) = &layout {
            dropped.extend(layout.dropped());
        }
        if packed_ok {
            dropped.extend(packed.superseded_entries());
        }
        let listed = session.index.list_released(dropped);
        let previous = PreviousCopies::of(mode);
        let (sealed_index, sealed) =
            match flush_index_parts(&anchor, &session.keys, &mut session.index, previous) {
                Ok(sealed) => sealed,
                Err(error) => {
                    session.index.unlist_released(&listed);
                    super::fs::undo_copy(&mut session, copied);
                    super::fs::settle_staged_layout(&mut session, layout, None);
                    undo_pack(&mut session);
                    return Err(error);
                }
            };
        super::fs::settle_staged_layout(&mut session, layout, Some(sealed));
        session.staged_blobs.clear();
        // Not flushed: what the previous index names stays on disk, since a
        // power cut may bring it back; the index lists it as released for
        // the next session's first seal that flushes, and no dead span is
        // proven dead.
        let mut spans = None;
        let hash = if sealed == Sealed::Flushed {
            session.index.clear_unsealed_holes();
            super::fs::take_out(&mut session, mode, &Job::untracked());
            if mode.overwrites() && !hurried() && !session.index.rewritten.is_empty() {
                spans = Some(dead_spans(store, &session.index, &unrecorded));
            }
            // The index just written is still in hand; only the header is read.
            content_hash_with_index(store, &sealed_index)?
        } else {
            content_hash_hex(store)?
        };
        // Don't overwrite tracks nothing it let go of, so its list marks no
        // blob `old`.
        let rewritten = if mode.overwrites() {
            session.index.rewritten.iter().cloned().collect()
        } else {
            Vec::new()
        };
        let positions = ClosePositions {
            list: PositionsList::build(&session.index, index_file_hash(&sealed_index)),
            rewritten,
        };
        drop(sealed_index);
        let read = settings.as_ref().ok();
        // Unreadable settings are not the default "skip": the backup attempt
        // reports that failure. Readable settings with the key omitted are on.
        let backup_settings = read.map(|settings| settings.backup.clone());
        let backups_off = backup_settings
            .as_ref()
            .is_some_and(|backup| !backup.enabled);
        let skip_unchanged = backup_settings
            .as_ref()
            .is_some_and(|backup| backup.skip_unchanged);
        let keep_current = backup_settings
            .as_ref()
            .is_none_or(|backup| backup.keep_current);
        // A session that always backs up writes its zip with backups off and
        // unchanged files too; Close now writes none whatever the session says.
        let close_backup = session.close_backup;
        let forced = close_backup == CloseBackup::Always;
        let skip_backup = close_backup == CloseBackup::Never || hurried();
        // Every close records it, with a zip or not: a backup written of the
        // closed vault, with no key, then knows the tree it holds.
        let tree = index_logical_hash(&session.index, &session.keys);
        // A record a newer Upriv wrote, or one that cannot be read, stays as
        // it is: the close still seals and drops the keys, and writes no
        // record, no zip, and no rotation. Held to the write below: a move of
        // this vault's backups writes its own records meanwhile.
        anchor.ensure(sealed != Sealed::Flushed)?;
        let records = hold_records();
        let previous = read_for_close(&vault_dir, vault_id);
        let display_name = read.map_or_else(
            || session.vault_id.clone(),
            |settings| settings.vault.display_name.clone(),
        );
        let previous = match previous {
            Ok(previous) => previous,
            Err(skipped) => {
                super::persistence::remember_skipped_hash(&vault_dir, hash);
                return Ok(Flushed {
                    backup_due: None,
                    spans,
                    positions,
                    outside_backups: None,
                    persistence_skipped: Some(skipped),
                });
            }
        };
        // Only what a close decides changes: the record of the vault's backups stays.
        let mut persistence = previous.unwrap_or_else(|| {
            VaultPersistence::closed(session.vault_id.clone(), String::new(), None)
        });
        persistence.mark_closed(session.vault_id.clone(), display_name, hash, tree.clone());
        // Settings that do not read hide sizes, as the default does.
        let hide_sizes = read.is_none_or(|settings| settings.security.hide_sizes);
        persistence.files_bytes = Some(recorded_files_bytes(
            super::files_bytes(&session.index),
            hide_sizes,
        ));
        write_after_close(&vault_dir, &persistence)?;
        drop(records);
        if pin_backup {
            backup_pinned = pin_newest_backup(root, vault_id);
        }
        Ok(Flushed {
            backup_due: (!skip_backup && (forced || !backups_off)).then(|| BackupDue {
                tree,
                copied: CopiedStore {
                    leave_out: released_in_data(store, &session.index),
                    damaged: marked_blobs(&session.index),
                    anchor: Some(Arc::clone(&anchor)),
                },
                skip_unchanged,
                keep_current,
                forced,
            }),
            spans,
            positions,
            outside_backups: Some(persistence.has_outside_backups()),
            persistence_skipped: None,
        })
    };
    let mut saved = save(true);
    // On a nearly full disk the packed blobs can take the room the index
    // needs. The save comes first, so it runs again without them.
    if saved.is_err() && pack_undone.get() {
        saved = save(false);
    }
    let flushed = match saved {
        Ok(flushed) => flushed,
        Err(error) => return Err(settle_failed_close(session, kind, error)),
    };
    let marked = anchor.ensure(false).and_then(|()| {
        release_recorded_mount(root, vault_id);
        mark_session_closed(root, vault_id)
    });
    match marked {
        // A `state.json` a newer Upriv wrote while the vault was open stays
        // as it is: the lock goes on and writes nothing to it.
        Ok(()) | Err(UprivError::FileTooNew { .. }) => {}
        Err(error) => return Err(settle_failed_close(session, kind, error)),
    }
    // Clear the folder while the lock file is still held, so another process
    // cannot fill it again meanwhile.
    let plain = session.plain.take().map(|plain| {
        super::plain::after_close(root, vault_id, plain, plain_pass, backup_pinned, &hurry)
    });
    // What the steps with no key in RAM need from the session.
    let vacated = std::mem::take(&mut session.index.vacated);
    let saves = session.index.saves;
    // The keys go now. The lock stays until the zip is done, and so does the
    // closing mark, so nothing can open, export, or change this vault under it.
    let lock = session.lock.take();
    drop(session);
    let spans_done = erase_at_close(
        &closing,
        vault_id,
        &vault_dir,
        &anchor,
        flushed.spans,
        saves,
        vacated,
    );
    // Before the backup, which carries it with `store/`.
    if anchor.ensure(false).is_ok() {
        super::positions::write(store, vault_id, &flushed.positions.finished(spans_done));
    }
    #[cfg(test)]
    AT_CLOSE_BACKUP.with(|slot| {
        if let Some(run) = slot.borrow_mut().take() {
            run();
        }
    });
    let report = match flushed.backup_due {
        // Close now may have come during the steps above.
        Some(due) if !hurried() => {
            write_close_backup(root, vault_id, &vault_dir, &closing, due, settings.as_ref())
        }
        _ => CloseBackupReport::default(),
    };
    drop(lock);
    log_event(
        LogLevel::Info,
        "vault_closed",
        &[("id", vault_id), ("reason", kind.reason())],
    );
    Ok(CloseVaultOutcome {
        backup_failed: report.failure.is_some(),
        backup_stopped: report.stopped,
        backup_failure: report.failure,
        backup_switched: report.switched,
        backup_reason: report.reason,
        backup_folder: report.folder,
        backup_kept: report.kept,
        plain,
        outside_backups: report.outside_backups.or(flushed.outside_backups),
        persistence_skipped: flushed.persistence_skipped,
    })
}

/// `session`, whose close failed with `error` before the vault was closed.
/// One whose drive is lost ends ([`end_taken_session`]), and so does one of a
/// quit, which must exit; a plaintext folder stays recorded for recovery. Any
/// other goes back in the table, so a later close can still save it, and a
/// plaintext vault syncs again. Returns the error to answer.
fn settle_failed_close(session: OpenSession, kind: CloseKind, error: UprivError) -> UprivError {
    session.anchor.look_after(&error, true);
    if session.anchor.is_lost() {
        end_taken_session(session);
        return UprivError::VaultDriveLost;
    }
    if !kind.quitting() {
        let vault_dir = session.vault_dir.clone();
        let vault_id = session.vault_id.clone();
        let plain = session.plain.is_some();
        if insert_session(session).is_ok() && plain {
            super::plain::resume_after_failed_close(&vault_dir, &vault_id);
        }
    }
    error
}

/// Flush the open session into `store/`. A manual lock.
pub fn close_vault(root: &DataFolder, vault_id: &str) -> Result<CloseVaultOutcome> {
    close_vault_inner(root, vault_id, CloseKind::User)
}

/// Same flush as [`close_vault`]. The log line records `reason=auto`.
pub fn close_vault_auto(root: &DataFolder, vault_id: &str) -> Result<CloseVaultOutcome> {
    close_vault_inner(root, vault_id, CloseKind::Auto)
}

/// Seal the open session and drop its keys and mount, with no backup. A
/// plaintext vault's folder is removed without the closing pass or an
/// overwrite, so what other apps changed since the last pass is lost.
pub fn close_vault_now(root: &DataFolder, vault_id: &str) -> Result<CloseVaultOutcome> {
    close_vault_inner(root, vault_id, CloseKind::Now)
}

/// Flush every open vault, and wait for the closes already running. Used by
/// `app_shutdown`.
pub fn close_all_vaults(root: &DataFolder) -> Result<Vec<String>> {
    close_every_vault(root, CloseKind::Shutdown)
}

/// [`close_vault_now`] for every open vault, and [`hurry_close`] for every
/// close already running. Used by `app_shutdown` on the quit dialog's Close now.
pub fn close_all_vaults_now(root: &DataFolder) -> Result<Vec<String>> {
    close_every_vault(root, CloseKind::ShutdownNow)
}

/// Set once a quit turns into Close now; it never clears, because the process
/// is about to exit.
static QUIT_NOW: AtomicBool = AtomicBool::new(false);

/// The person chose Close now while a normal quit ([`close_all_vaults`]) is
/// closing vaults: hurry every close already running, and close the rest the
/// Close now way.
pub fn hurry_quit(root: &DataFolder) {
    QUIT_NOW.store(true, Ordering::Relaxed);
    hurry_closes_under(&root.vaults_dir());
}

fn close_every_vault(root: &DataFolder, kind: CloseKind) -> Result<Vec<String>> {
    let vaults_dir = root.vaults_dir();
    if kind.immediate() {
        hurry_closes_under(&vaults_dir);
    }
    let mut closed = Vec::new();
    let mut first_err = None;
    for id in open_session_ids_under(&vaults_dir) {
        // Its close is already running; the wait below covers it.
        if root
            .vault_dir(&id)
            .is_ok_and(|dir| is_vault_closing_at(&dir))
        {
            continue;
        }
        let kind = if QUIT_NOW.load(Ordering::Relaxed) {
            CloseKind::ShutdownNow
        } else {
            kind
        };
        match close_vault_inner(root, &id, kind) {
            // One whose session broke or lost its drive is closed too, and
            // recovers at its next open.
            Ok(_) | Err(UprivError::VaultSessionBroken | UprivError::VaultDriveLost) => {
                closed.push(id)
            }
            Err(error) => {
                if first_err.is_none() {
                    first_err = Some(error);
                }
            }
        }
    }
    // The process exits next, and a close on another thread must not die
    // halfway. Electron's limit on `app_shutdown` bounds this.
    while any_close_under(&vaults_dir) {
        std::thread::sleep(CLOSE_WAIT_POLL);
    }
    match first_err {
        Some(error) => Err(error),
        None => Ok(closed),
    }
}

/// Remove a vault whose import did not finish.
///
/// The partial `store/` is discarded. Closing it would flush that tree and
/// write a backup, which needs more free space and can fail when the disk is
/// already full. Drop the session so delete is not refused, then remove the
/// folder.
pub(crate) fn delete_failed_import(root: &DataFolder, vault_id: &str) -> Result<()> {
    let dir = root.vault_dir(vault_id)?;
    if is_vault_open_at(&dir) {
        drop(take_session(&dir)?);
    }
    if crate::host_fs::symlink_metadata(&dir).is_ok_and(|meta| meta.is_dir()) {
        if crate::settings::vault_settings_path(&dir).host_exists()
            || dir.join(crate::paths::STORE_DIR_NAME).host_exists()
        {
            super::delete::delete_unfinished_import(root, vault_id)?;
        } else {
            crate::host_fs::remove_dir_all(&dir)?;
        }
    }
    super::unfinished::forget_import(root, vault_id, &dir);
    Ok(())
}

/// Drop a failed import and always surface `ingest_error`.
///
/// A cleanup failure is logged and tried once more. It does not replace the
/// reason the import stopped.
pub(crate) fn abandon_failed_import(
    root: &DataFolder,
    vault_id: &str,
    ingest_error: UprivError,
) -> UprivError {
    if let Err(_error) = delete_failed_import(root, vault_id) {
        log_event(
            LogLevel::Warn,
            "vault_import_cleanup_failed",
            &[("id", vault_id)],
        );
        if let Err(_error) = delete_failed_import(root, vault_id) {
            log_event(
                LogLevel::Warn,
                "vault_import_cleanup_retry_failed",
                &[("id", vault_id)],
            );
        }
    }
    ingest_error
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;
    use crate::session::Job;
    use crate::store::open_store;
    use crate::test_support::{data_folder_with, listed_session, FAST_KDF};
    use crate::vault::create_vault;

    fn sample_settings(id: &str, name: &str) -> crate::settings::VaultSettings {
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
        .expect("settings")
    }

    /// A folder put in the place of a header or index file of an open vault
    /// holds neither its save nor its close, and the next open brings that file
    /// back.
    #[test]
    fn a_folder_in_the_place_of_a_store_file_holds_no_close() {
        let (_tmp, root) = data_folder_with(&[]);
        let password = b"pass-word-ok";
        create_vault(&root, sample_settings("notes", "Notes"), password, FAST_KDF).unwrap();
        let store = root.vault_store_dir("notes").unwrap();
        let index = store.join(crate::store::INDEX_DIR_NAME);
        let places = [
            crate::store::VaultHeader::path(&store),
            crate::store::VaultHeader::copy_path(&store),
            index.join(crate::store::INDEX_FILE_NAME),
            index.join(crate::store::INDEX_COPY_FILE_NAME),
        ];
        for (at, place) in places.iter().enumerate() {
            open_vault(&root, "notes", password).unwrap();
            std::fs::remove_file(place).unwrap();
            std::fs::create_dir(place).unwrap();
            let text = format!("text {at}");
            crate::vault::fs_write_file(&root, "notes", "/a.txt", text.as_bytes()).unwrap();
            close_vault(&root, "notes").unwrap();

            open_vault(&root, "notes", password).unwrap();
            let read = crate::vault::fs_read_file(&root, "notes", "/a.txt").unwrap();
            assert_eq!(read, text.as_bytes());
            assert!(places.iter().all(|place| place.is_file()));
            close_vault(&root, "notes").unwrap();
        }
    }

    /// Work that panics while it holds the session leaves it unusable. A close
    /// still lets go of it, saving nothing more, and the vault recovers at its
    /// next open with every file saved before.
    #[test]
    fn a_close_lets_go_of_a_session_that_work_broke() {
        let (_tmp, root) = data_folder_with(&[]);
        let password = b"pass-word-ok";
        create_vault(&root, sample_settings("notes", "Notes"), password, FAST_KDF).unwrap();
        for kind in [CloseKind::User, CloseKind::Now] {
            open_vault(&root, "notes", password).unwrap();
            crate::vault::fs_write_file(&root, "notes", "/kept.txt", b"kept").unwrap();
            let vault_dir = root.vault_dir("notes").unwrap();
            let broke = std::panic::catch_unwind(|| {
                crate::session::with_open_session(&vault_dir, |_| -> Result<()> {
                    panic!("test: work on the open vault failed")
                })
            });
            assert!(broke.is_err());
            assert!(matches!(
                crate::vault::fs_read_file(&root, "notes", "/kept.txt"),
                Err(UprivError::VaultSessionBroken)
            ));

            assert!(matches!(
                close_vault_inner(&root, "notes", kind),
                Err(UprivError::VaultSessionBroken)
            ));
            assert_eq!(close_state(&root, "notes").unwrap(), CloseState::Closed);
            assert_eq!(listed_session(&root, "notes"), Some("unclean_close"));

            open_vault(&root, "notes", password).unwrap();
            let kept = crate::vault::fs_read_file(&root, "notes", "/kept.txt").unwrap();
            assert_eq!(&kept[..], b"kept");
            close_vault(&root, "notes").unwrap();
        }
    }

    /// The core of an app that went away still holds the vault. The open job
    /// waits for it, not started, with no time limit: a stop ends the wait
    /// and the job refuses, and once the lock is let go an open goes through.
    #[test]
    fn an_open_waits_queued_for_the_previous_core_until_a_stop_or_its_release() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let lock_path = root.runtime_lock_path("notes").unwrap();
        let previous = crate::lockfile::held_by_another_process(&lock_path);
        let open_as = |job_id: String| {
            let root = root.clone();
            std::thread::spawn(move || open_vault_as_job(&root, "notes", b"pass-word-ok", &job_id))
        };

        let stopped = crate::test_support::test_job_id();
        let waiting = open_as(stopped.clone());
        std::thread::sleep(Duration::from_millis(300));
        // An unlock would be running by now; the job has not even started.
        assert!(crate::session::job_status(&stopped).is_none());
        assert_eq!(
            crate::session::stop_job(&stopped).unwrap(),
            crate::session::JobStop::Kept
        );
        assert!(matches!(
            waiting.join().unwrap(),
            Err(UprivError::JobStopped)
        ));
        let vault_dir = root.vault_dir("notes").unwrap();
        assert!(!is_vault_open_at(&vault_dir));

        let opens = open_as(crate::test_support::test_job_id());
        std::thread::sleep(Duration::from_millis(300));
        assert!(!opens.is_finished());
        drop(previous);
        opens.join().unwrap().unwrap();
        assert!(is_vault_open_at(&vault_dir));
        // This session's own lock is no other process's.
        assert!(!vault_held_elsewhere(&root, "notes"));
        close_vault(&root, "notes").unwrap();
    }

    /// Work on a closed vault refuses while the core of an app that went away
    /// still holds it, and goes through once it lets go.
    #[test]
    fn closed_vault_work_refuses_while_the_previous_core_holds_the_vault() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        fn locked<T>(result: Result<T>) -> bool {
            matches!(result, Err(UprivError::VaultOpenElsewhere(_)))
        }
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let out = tempfile::tempdir().unwrap();
        let job = crate::test_support::test_job_id;
        let saved = crate::vault::save_backup_now(&root, "notes", &job())
            .unwrap()
            .entry
            .stamp;
        let lock_path = root.runtime_lock_path("notes").unwrap();
        let previous = crate::lockfile::held_by_another_process(&lock_path);

        // Its close writes and prunes this vault's backups.
        let stamps = std::slice::from_ref(&saved);
        assert!(locked(crate::vault::delete_backups(
            &root,
            "notes",
            stamps,
            false,
            &job()
        )));
        assert!(locked(crate::vault::save_backup(&root, "notes", &saved)));
        assert!(locked(crate::vault::export_backups(
            &root,
            "notes",
            stamps,
            out.path(),
            &job()
        )));

        assert!(locked(crate::vault::change_vault_password(
            &root,
            "notes",
            b"pass-word-ok",
            b"pass-word-new",
            true,
            &job()
        )));
        assert!(locked(crate::vault::rename_vault(
            &root, "notes", "Renamed"
        )));
        assert!(locked(crate::vault::export_store_zip(
            &root,
            "notes",
            Default::default(),
            out.path(),
            &job()
        )));
        assert!(locked(crate::vault::save_backup_now(
            &root,
            "notes",
            &job()
        )));
        assert!(locked(crate::vault::delete_vault(
            &root,
            "notes",
            Default::default(),
            false,
            &job()
        )));
        assert!(matches!(
            crate::vault::export_data_folder_at(
                &root,
                false,
                out.path(),
                "copy",
                Default::default(),
                &job()
            ),
            Err(UprivError::DataFolderExportBusy)
        ));
        assert_eq!(crate::host_fs::read_dir(out.path()).unwrap().count(), 0);
        assert!(root.vault_dir("notes").unwrap().host_is_dir());

        drop(previous);
        crate::vault::export_store_zip(&root, "notes", Default::default(), out.path(), &job())
            .unwrap();
        let renamed = root.runtime_lock_path("renamed").unwrap();
        let other = crate::lockfile::held_by_another_process(&renamed);
        assert!(locked(crate::vault::rename_vault(
            &root, "notes", "Renamed"
        )));
        drop(other);
        crate::vault::rename_vault(&root, "notes", "Renamed").unwrap();
    }

    /// No other Upriv opens the vault from the first read of closed vault work
    /// to its end. The work is no session: what a crash left still shows.
    #[test]
    fn closed_vault_work_keeps_another_process_out_until_it_ends() {
        use crate::vault::data_folder_export::{hold_data_folder_for, HoldDataFolderOptions};
        use crate::vault::export::{hold_closed_vault, ClosedVaultUse};

        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        mark_session_open(&root, "notes", None).unwrap();
        let lock_path = root.runtime_lock_path("notes").unwrap();
        let held = || {
            assert!(!vault_held_elsewhere(&root, "notes"));
            crate::lockfile::take_as_another_process(&lock_path).is_none()
        };

        let during = |_: &Path| Ok(held());
        assert!(crate::vault::closed_store::with_closed_vault(&root, "notes", during).unwrap());
        assert!(crate::vault::backup::with_backups_settled(&root, "notes", during).unwrap());
        let export = hold_closed_vault(&root, "notes", ClosedVaultUse::Store).unwrap();
        assert!(held());
        // Work that runs beside it neither waits for that lock nor frees it.
        assert!(crate::vault::backup::with_backups_settled(&root, "notes", during).unwrap());
        assert!(held());
        drop(export);
        let copy = hold_data_folder_for(
            &root,
            HoldDataFolderOptions {
                kind: crate::session::DataFolderJob::Export,
                busy_error: || UprivError::DataFolderExportBusy,
                hold_locks: true,
                require_process_idle: false,
            },
        )
        .unwrap();
        assert!(held());
        drop(copy);
        assert!(!held(), "free once the work ends");
    }

    #[test]
    fn open_refuses_while_the_vault_is_held() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let _held = PreparingGuard::enter(&vault_dir);
        let err = open_vault(&root, "notes", b"pass-word-ok").unwrap_err();
        assert!(matches!(err, UprivError::VaultBusy));
    }

    #[test]
    fn close_succeeds_when_backup_copy_fails() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let backups = crate::paths::default_backup_folder(&vault_dir);
        if backups.host_is_dir() {
            crate::host_fs::remove_dir_all(&backups).unwrap();
        }
        crate::host_fs::create_dir_all(backups.parent().unwrap()).unwrap();
        crate::host_fs::write(&backups, b"not-a-directory").unwrap();
        let outcome = close_vault(&root, "notes").unwrap();
        assert!(
            outcome.backup_failed,
            "close must report the failed snapshot"
        );
        assert_eq!(outcome.backup_failure, Some("other"));
        assert!(
            !crate::session::is_vault_open_at(&vault_dir),
            "session must still drop when the close backup fails"
        );
    }

    #[test]
    fn second_close_keeps_the_existing_backup_when_nothing_changed() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
        let first = list_backups(&root, "notes").unwrap();
        assert_eq!(first.len(), 1);
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
        let second = list_backups(&root, "notes").unwrap();
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].file_name, first[0].file_name);
    }

    #[test]
    fn a_close_writes_its_backup_with_the_vault_already_closed_and_still_held() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/hello.txt", b"secret").unwrap();

        let seen = std::rc::Rc::new(std::cell::Cell::new(false));
        let reported = std::rc::Rc::clone(&seen);
        let at = root.clone();
        at_close_backup(move || {
            let dir = at.vault_dir("notes").unwrap();
            assert!(!is_vault_open_at(&dir));
            assert!(is_vault_closing_at(&dir), "nothing can touch it yet");
            let state = crate::runtime_state::load_runtime_state(&at).unwrap();
            assert!(
                !state.vaults.contains_key("notes"),
                "a crash from here on leaves the vault locked"
            );
            assert_eq!(listed_session(&at, "notes"), None);
            assert!(
                acquire_vault_lock(at.runtime_lock_path("notes").unwrap()).is_err(),
                "the lock outlives the keys"
            );
            reported.set(true);
        });
        close_vault(&root, "notes").unwrap();
        assert!(seen.get(), "the close reached its backup");
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 1);
        assert!(
            acquire_vault_lock(root.runtime_lock_path("notes").unwrap()).is_ok(),
            "the lock goes when the close ends"
        );
    }

    #[test]
    fn close_now_during_the_last_steps_writes_no_backup() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let at = root.clone();
        at_close_backup(move || {
            assert!(hurry_close(&at, "notes", false).unwrap());
        });
        let outcome = close_vault(&root, "notes").unwrap();
        assert!(!outcome.backup_failed);
        assert!(list_backups(&root, "notes").unwrap().is_empty());
    }

    #[test]
    fn a_close_keeps_the_record_of_the_backups_it_did_not_touch() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.keep_last = 3;
        settings.backup.skip_unchanged = false;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        update_vault_persistence(&vault_dir, "notes", |persistence| {
            persistence.note_changed_blobs(["0badcafe".to_string()]);
        })
        .unwrap();

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();

        let saved = load_vault_persistence(&vault_dir).unwrap().unwrap();
        assert_eq!(saved.changed_blobs, ["0badcafe"]);
        assert_eq!(saved.backups_written.len(), 2);
    }

    #[test]
    fn a_close_records_the_files_size_rounded_while_sizes_are_hidden() {
        for hide_sizes in [true, false] {
            let (_tmp, root) = data_folder_with(&[]);
            let mut settings = sample_settings("notes", "Notes");
            settings.security.hide_sizes = hide_sizes;
            create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
            open_vault(&root, "notes", b"pass-word-ok").unwrap();
            crate::vault::fs_write_file(&root, "notes", "/a.bin", &[7u8; 100_001]).unwrap();
            close_vault(&root, "notes").unwrap();

            let vault_dir = root.vault_dir("notes").unwrap();
            let opened = open_store(
                vault_dir.join(crate::paths::STORE_DIR_NAME),
                b"pass-word-ok",
            )
            .unwrap();
            let exact = crate::vault::files_bytes(&opened.index);
            assert_ne!(crate::store::padme(exact), exact, "the size must round");
            let expected = if hide_sizes {
                crate::store::padme(exact)
            } else {
                exact
            };
            let saved = load_vault_persistence(&vault_dir).unwrap().unwrap();
            assert_eq!(
                saved.files_bytes,
                Some(expected),
                "hide_sizes = {hide_sizes}"
            );
        }
    }

    #[test]
    fn close_now_seals_the_files_and_writes_no_backup() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/hello.txt", b"secret").unwrap();
        let outcome = close_vault_now(&root, "notes").unwrap();
        assert!(!outcome.backup_failed);
        assert!(list_backups(&root, "notes").unwrap().is_empty());

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs_read_file(&root, "notes", "/hello.txt").unwrap(),
            b"secret"
        );
        // The next close makes the backup Close now skipped.
        close_vault(&root, "notes").unwrap();
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn a_close_now_that_fails_leaves_the_next_close_its_backup() {
        use std::os::unix::fs::PermissionsExt;
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/hello.txt", b"secret").unwrap();
        let index = root.vault_dir("notes").unwrap().join("store/index");
        std::fs::set_permissions(&index, std::fs::Permissions::from_mode(0o500)).unwrap();
        let failed = close_vault_now(&root, "notes");
        std::fs::set_permissions(&index, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(failed.is_err());

        close_vault(&root, "notes").unwrap();
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 1);
    }

    #[test]
    fn a_stopped_close_backup_leaves_no_zip_and_the_next_close_writes_one() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let stopped =
            crate::vault::backup::close_backup_zip(&root, "notes", &Job::stopped_by(stop));
        assert!(matches!(stopped, Err(UprivError::JobStopped)));
        assert!(list_backups(&root, "notes").unwrap().is_empty());
        assert!(!root.backups_dir("notes").unwrap().host_exists());

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 1);
    }

    #[test]
    fn hurry_close_says_when_no_close_is_running() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        assert!(!hurry_close(&root, "notes", false).unwrap());
        let vault_dir = root.vault_dir("notes").unwrap();
        let closing = ClosingGuard::enter(&vault_dir);
        assert!(hurry_close(&root, "notes", false).unwrap());
        assert!(closing.hurry().load(Ordering::Relaxed));
    }

    #[test]
    fn close_state_follows_a_vault_from_open_to_closed() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        assert_eq!(close_state(&root, "notes").unwrap(), CloseState::Closed);
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(close_state(&root, "notes").unwrap(), CloseState::Open);
        {
            let vault_dir = root.vault_dir("notes").unwrap();
            let closing = ClosingGuard::enter(&vault_dir);
            let step = || match close_state(&root, "notes").unwrap() {
                CloseState::Closing(step) => Some(step),
                CloseState::Open | CloseState::Closed => None,
            };
            assert_eq!(step().map(|step| step.phase), Some(ClosePhase::Flush));
            closing.set_phase(ClosePhase::Backup);
            let backup = step().unwrap();
            assert_eq!(backup.phase, ClosePhase::Backup);
            assert!(backup.backup.is_some());
        }
        close_vault(&root, "notes").unwrap();
        assert_eq!(close_state(&root, "notes").unwrap(), CloseState::Closed);
    }

    #[test]
    fn close_all_waits_for_a_close_already_running() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let closing = ClosingGuard::enter(&vault_dir);
        let ending = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            let hurried = closing.hurry().load(Ordering::Relaxed);
            drop(closing);
            hurried
        });
        close_all_vaults_now(&root).unwrap();
        assert!(!is_vault_closing_at(&vault_dir));
        assert!(
            ending.join().unwrap(),
            "quit tells a running close to hurry"
        );
    }

    #[test]
    fn queued_skip_only_omits_that_vaults_backup() {
        let (_tmp, root) = data_folder_with(&[]);
        for id in ["notes", "photos"] {
            create_vault(&root, sample_settings(id, id), b"pass-word-ok", FAST_KDF).unwrap();
            open_vault(&root, id, b"pass-word-ok").unwrap();
        }
        assert!(crate::session::skip_quit_backup(
            &root.vault_dir("notes").unwrap()
        ));
        assert_eq!(close_all_vaults(&root).unwrap().len(), 2);
        assert!(list_backups(&root, "notes").unwrap().is_empty());
        assert_eq!(list_backups(&root, "photos").unwrap().len(), 1);
    }

    #[test]
    fn close_all_now_closes_every_vault_with_no_backup() {
        let (_tmp, root) = data_folder_with(&[]);
        for (id, name) in [("notes", "Notes"), ("photos", "Photos")] {
            create_vault(&root, sample_settings(id, name), b"pass-word-ok", FAST_KDF).unwrap();
            open_vault(&root, id, b"pass-word-ok").unwrap();
        }
        let mut closed = close_all_vaults_now(&root).unwrap();
        closed.sort();
        assert_eq!(closed, ["notes", "photos"]);
        assert!(list_backups(&root, "notes").unwrap().is_empty());
        assert!(list_backups(&root, "photos").unwrap().is_empty());
    }

    #[test]
    fn workspace_layout_does_not_create_a_backup() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
        let first = list_backups(&root, "notes").unwrap();
        assert_eq!(first.len(), 1);

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(
            &root,
            "notes",
            "/.upriv-workspace.json",
            br#"{"open_tabs":["/README.md"],"active_tab_path":"/README.md"}"#,
        )
        .unwrap();
        close_vault(&root, "notes").unwrap();
        let after_layout = list_backups(&root, "notes").unwrap();
        assert_eq!(after_layout.len(), 1);
        assert_eq!(after_layout[0].file_name, first[0].file_name);

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/note.txt", b"edited").unwrap();
        close_vault(&root, "notes").unwrap();
        let after_edit = list_backups(&root, "notes").unwrap();
        assert_eq!(after_edit.len(), 2);
        assert_eq!(after_edit[1].file_name, first[0].file_name);
        assert_ne!(after_edit[0].file_name, first[0].file_name);
    }

    /// Close timings on this machine. Needs about 200 MiB free in the temp dir:
    /// `cargo test --release -p upriv-core --lib close_cost_report -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn close_cost_report() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.keep_last = 50;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let timed_close = |label: &str| {
            let started = std::time::Instant::now();
            close_vault(&root, "notes").unwrap();
            let zips = backup_names(&root).len();
            eprintln!("close {label}: {:?} ({zips} backups)", started.elapsed());
        };

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_mkdir(&root, "notes", "/small").unwrap();
        for i in 0..2000 {
            let path = format!("/small/{i}.txt");
            crate::vault::fs_write_file(&root, "notes", &path, &[b'x'; 1024]).unwrap();
        }
        timed_close("after 2000 new small files");
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        timed_close("unchanged, 2000 files");

        let big: Vec<u8> = (0..64 * 1024 * 1024).map(|i| (i % 251) as u8).collect();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        write_in_pieces(&root, "/big.bin", &big, 128 * 1024);
        timed_close("after 64 MiB written in order");
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_truncate(&root, "notes", "/big.bin", 0).unwrap();
        write_in_pieces(&root, "/big.bin", &big, 128 * 1024);
        timed_close("after the same 64 MiB written again");
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        timed_close("unchanged, all files");
    }

    /// A file copied into the Linux folder, timed. Needs FUSE and the helper
    /// beside the test binary:
    /// `cargo build --release -p upriv-fuse && cargo test --release -p upriv-core --lib mount_write_cost_report -- --ignored --nocapture`
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore]
    fn mount_write_cost_report() {
        use std::io::Write;
        let (tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let point = tmp.path().join("folder");
        let mounted =
            crate::mount::mount_encrypted(root.clone(), "notes".into(), point.clone()).unwrap();
        let big: Vec<u8> = (0..16 * 1024 * 1024).map(|i| (i % 251) as u8).collect();
        let started = std::time::Instant::now();
        let mut out = std::fs::File::create(point.join("big.bin")).unwrap();
        for part in big.chunks(1024 * 1024) {
            out.write_all(part).unwrap();
        }
        out.sync_all().unwrap();
        drop(out);
        let wrote = started.elapsed();
        assert_eq!(std::fs::read(point.join("big.bin")).unwrap(), big);
        drop(mounted);
        let started = std::time::Instant::now();
        close_vault(&root, "notes").unwrap();
        eprintln!(
            "16 MiB through the folder: write {wrote:?}, close {:?}",
            started.elapsed()
        );
    }

    /// Many small files copied into the Linux folder, then the folder
    /// `fsync`ed, timed: the copy waits for no seal. Each file reads back
    /// after a close and an unlock. Needs FUSE and the helper beside the test
    /// binary:
    /// `cargo build --release -p upriv-fuse && cargo test --release -p upriv-core --lib mount_copy_cost_report -- --ignored --nocapture`
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore]
    fn mount_copy_cost_report() {
        const FILES: usize = 4_000;
        let (tmp, root) = data_folder_with(&[]);
        let settings = crate::test_support::quiet_settings("notes", "Notes");
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let point = tmp.path().join("folder");
        let mounted =
            crate::mount::mount_encrypted(root.clone(), "notes".into(), point.clone()).unwrap();
        let body = |i: usize| format!("file {i}: {}", "x".repeat(1000)).into_bytes();
        let started = std::time::Instant::now();
        for i in 0..FILES {
            std::fs::write(point.join(format!("{i}.txt")), body(i)).unwrap();
        }
        let copied = started.elapsed();
        std::fs::File::open(&point).unwrap().sync_all().unwrap();
        let synced = started.elapsed();
        drop(mounted);
        close_vault(&root, "notes").unwrap();
        eprintln!(
            "{FILES} files of 1 KiB through the folder: copied {copied:?}, fsynced {synced:?}"
        );

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        for i in 0..FILES {
            let read = crate::vault::fs_read_file(&root, "notes", &format!("/{i}.txt")).unwrap();
            assert!(read == body(i), "{i}.txt after an unlock");
        }
        close_vault(&root, "notes").unwrap();
    }

    /// Files copied into the Windows folder with the system's own copy
    /// routine (`std::fs::copy` is `CopyFileExW`), timed, with the seals each
    /// file took. Needs WinFsp:
    /// `cargo test --release -p upriv-core --lib winfsp_copy_cost_report -- --ignored --nocapture`
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn winfsp_copy_cost_report() {
        const FILES: usize = 2_000;
        let (tmp, root) = data_folder_with(&[]);
        let settings = crate::test_support::quiet_settings("notes", "Notes");
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let source = tmp.path().join("source");
        std::fs::create_dir(&source).unwrap();
        for i in 0..FILES {
            std::fs::write(source.join(format!("{i}.txt")), vec![b'x'; 1024]).unwrap();
        }
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let saves = || {
            crate::session::with_open_session(&root.vault_dir("notes").unwrap(), |session| {
                Ok(session.index.saves)
            })
            .unwrap()
        };
        let point = tmp.path().join("folder");
        let mounted =
            crate::mount::mount_encrypted(root.clone(), "notes".into(), point.clone()).unwrap();
        let first = saves();
        let started = std::time::Instant::now();
        for i in 0..FILES {
            let name = format!("{i}.txt");
            std::fs::copy(source.join(&name), point.join(&name)).unwrap();
        }
        let copied = started.elapsed();
        let seals = saves() - first;
        drop(mounted);
        close_vault(&root, "notes").unwrap();
        eprintln!(
            "{FILES} files of 1 KiB copied into the folder: {copied:?}, {seals} seals \
             ({:.2} per file)",
            seals as f64 / FILES as f64
        );
    }

    /// Edits made through the Linux folder read back the same through it and
    /// from the store after a close and an unlock. Needs FUSE and the helper
    /// beside the test binary:
    /// `cargo build -p upriv-fuse && cargo test -p upriv-core --lib folder_edits_reach_the_store_intact -- --ignored`
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore]
    fn folder_edits_reach_the_store_intact() {
        use std::collections::BTreeMap;
        use std::io::Write;
        use std::os::unix::fs::FileExt;

        const CHUNK: usize = 256 * 1024;
        let pattern = |len: usize, seed: u8| -> Vec<u8> {
            (0..len)
                .map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed))
                .collect()
        };
        let (tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let point = tmp.path().join("folder");
        let mounted =
            crate::mount::mount_encrypted(root.clone(), "notes".into(), point.clone()).unwrap();
        let mut expected: BTreeMap<String, Vec<u8>> = BTreeMap::new();

        // Written in order, as a copy does, then edited in place.
        let mut big = pattern(3 * CHUNK + 12_345, 1);
        let mut out = std::fs::File::create(point.join("big.bin")).unwrap();
        for part in big.chunks(1024 * 1024) {
            out.write_all(part).unwrap();
        }
        drop(out);
        let file = std::fs::OpenOptions::new()
            .write(true)
            .open(point.join("big.bin"))
            .unwrap();
        let across_chunks = pattern(3_000, 2);
        file.write_all_at(&across_chunks, (CHUNK - 1_000) as u64)
            .unwrap();
        big[CHUNK - 1_000..CHUNK + 2_000].copy_from_slice(&across_chunks);
        // Shrink inside a chunk, then grow: the new bytes are zeros.
        file.set_len((2 * CHUNK + 7) as u64).unwrap();
        big.truncate(2 * CHUNK + 7);
        file.set_len((2 * CHUNK + 5_000) as u64).unwrap();
        big.resize(2 * CHUNK + 5_000, 0);
        // A write past the end leaves zeros before it.
        file.write_all_at(b"tail", (3 * CHUNK) as u64).unwrap();
        big.resize(3 * CHUNK, 0);
        big.extend_from_slice(b"tail");
        file.sync_all().unwrap();
        drop(file);
        expected.insert("big.bin".into(), big);

        std::fs::write(point.join("log.txt"), b"first\n").unwrap();
        let mut log = std::fs::OpenOptions::new()
            .append(true)
            .open(point.join("log.txt"))
            .unwrap();
        log.write_all(b"second\n").unwrap();
        drop(log);
        expected.insert("log.txt".into(), b"first\nsecond\n".to_vec());

        std::fs::create_dir_all(point.join("docs").join("drafts")).unwrap();
        for i in 0..20u8 {
            let name = format!("{i}.md");
            let bytes = pattern(100 + usize::from(i), i);
            std::fs::write(point.join("docs").join("drafts").join(&name), &bytes).unwrap();
            expected.insert(format!("docs/final/{name}"), bytes);
        }
        std::fs::rename(
            point.join("docs").join("drafts"),
            point.join("docs").join("final"),
        )
        .unwrap();

        // Saved as editors do it: a new file renamed over the old one.
        std::fs::write(point.join("note.txt"), b"old text").unwrap();
        let mut saved = std::fs::File::create(point.join("note.txt.tmp")).unwrap();
        saved
            .write_all(b"new text, longer than the old one")
            .unwrap();
        saved.sync_all().unwrap();
        drop(saved);
        std::fs::rename(point.join("note.txt.tmp"), point.join("note.txt")).unwrap();
        expected.insert(
            "note.txt".into(),
            b"new text, longer than the old one".to_vec(),
        );

        std::fs::write(point.join("move-me.txt"), b"moved").unwrap();
        std::fs::rename(
            point.join("move-me.txt"),
            point.join("docs").join("moved.txt"),
        )
        .unwrap();
        expected.insert("docs/moved.txt".into(), b"moved".to_vec());
        std::fs::write(point.join("gone.txt"), b"gone").unwrap();
        std::fs::remove_file(point.join("gone.txt")).unwrap();
        std::fs::create_dir(point.join("empty")).unwrap();
        std::fs::remove_dir(point.join("empty")).unwrap();

        for (path, bytes) in &expected {
            let read = std::fs::read(point.join(path)).unwrap();
            assert!(&read == bytes, "{path} through the folder");
        }
        drop(mounted);
        close_vault(&root, "notes").unwrap();

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        for (path, bytes) in &expected {
            let read = crate::vault::fs_read_file(&root, "notes", &format!("/{path}")).unwrap();
            assert!(&read == bytes, "{path} after an unlock");
        }
        for gone in [
            "/gone.txt",
            "/move-me.txt",
            "/note.txt.tmp",
            "/docs/drafts/0.md",
            "/empty",
        ] {
            assert!(
                crate::vault::fs_read_file(&root, "notes", gone).is_err(),
                "{gone} is gone"
            );
        }
        close_vault(&root, "notes").unwrap();
    }

    /// Closing a mounted vault performs a non-lazy unmount first so file
    /// managers monitoring the folder (`inotify` / `GFileMonitor`) receive
    /// `IN_UNMOUNT` cleanly before the mount leaf is removed.
    /// Needs FUSE and `libupriv_fuse.so` beside the test binary.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore]
    fn close_unmounts_linux_folder_cleanly_with_inotify_event() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let (tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let upriv_folder = tmp.path().join(UNLOCKED_FOLDER_NAME);
        std::fs::create_dir_all(&upriv_folder).unwrap();
        let point = upriv_folder.join("notes");
        let mounted =
            crate::mount::mount_encrypted(root.clone(), "notes".into(), point.clone()).unwrap();
        std::fs::write(point.join("a.txt"), b"alpha").unwrap();
        std::fs::write(point.join("b.txt"), b"beta").unwrap();
        std::fs::remove_file(point.join("a.txt")).unwrap();

        crate::session::with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            session.mount = Some(mounted);
            Ok(())
        })
        .unwrap();

        let inotify = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
        assert!(inotify >= 0, "inotify_init1 failed");
        let c_point = CString::new(point.as_os_str().as_bytes()).unwrap();
        let wd = unsafe {
            libc::inotify_add_watch(
                inotify,
                c_point.as_ptr(),
                libc::IN_DELETE_SELF | libc::IN_MOVE_SELF | libc::IN_ATTRIB,
            )
        };
        assert!(wd >= 0, "inotify_add_watch failed");

        close_vault(&root, "notes").unwrap();

        let mut buf = [0u8; 4096];
        let n = unsafe { libc::read(inotify, buf.as_mut_ptr().cast(), buf.len()) };
        unsafe { libc::close(inotify) };
        assert!(n > 0, "expected inotify event on unmount");
        let mut saw_unmount = false;
        let mut offset = 0usize;
        let hdr_len = std::mem::size_of::<libc::inotify_event>();
        while offset + hdr_len <= n as usize {
            let ev = unsafe {
                std::ptr::read_unaligned(buf.as_ptr().add(offset).cast::<libc::inotify_event>())
            };
            if ev.mask & libc::IN_UNMOUNT != 0 {
                saw_unmount = true;
            }
            offset += hdr_len + ev.len as usize;
        }
        assert!(
            saw_unmount,
            "file-manager watcher must receive IN_UNMOUNT on clean close"
        );
        assert!(!point.exists(), "mount leaf should be removed after close");
    }

    /// Closing a mounted vault while an external process still holds an open
    /// directory descriptor finishes cleanly, returns `ENOTCONN` (never
    /// `ENOENT`) on lingering handles, and never exposes a reopened session.
    /// Needs FUSE and `libupriv_fuse.so` beside the test binary.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore]
    fn close_aborts_busy_linux_folder_with_enotconn_and_isolates_reopen() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let (tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let point = tmp.path().join("Notes");
        let mounted =
            crate::mount::mount_encrypted(root.clone(), "notes".into(), point.clone()).unwrap();
        std::fs::write(point.join("keep.txt"), b"hello").unwrap();

        crate::session::with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            session.mount = Some(mounted);
            Ok(())
        })
        .unwrap();

        let c_point = CString::new(point.as_os_str().as_bytes()).unwrap();
        let dir_fd = unsafe {
            libc::open(
                c_point.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        assert!(dir_fd >= 0, "open mount root dir_fd failed");

        close_vault(&root, "notes").unwrap();
        assert!(!point.exists(), "mount leaf should be removed after close");

        let probe = CString::new("probe-after-close.txt").unwrap();
        let rc = unsafe { libc::openat(dir_fd, probe.as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC) };
        let err = std::io::Error::last_os_error().raw_os_error();
        assert_eq!(rc, -1);
        assert_eq!(
            err,
            Some(libc::ENOTCONN),
            "detached mount must fail with ENOTCONN, never ENOENT"
        );

        // Reopening the vault must never be reachable through the old detached fd.
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let keep = CString::new("keep.txt").unwrap();
        let rc2 = unsafe { libc::openat(dir_fd, keep.as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC) };
        let err2 = std::io::Error::last_os_error().raw_os_error();
        unsafe { libc::close(dir_fd) };
        assert_eq!(rc2, -1);
        assert_eq!(
            err2,
            Some(libc::ENOTCONN),
            "old detached mount handle must stay disconnected after reopen"
        );
        close_vault(&root, "notes").unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "mounts a real FUSE filesystem; requires /dev/fuse and libupriv_fuse.so"]
    fn the_unlocked_folder_is_dated_when_it_was_mounted_on_linux_fuse() {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let point = tmp.path().join("unlocked-dated");
        let before = std::time::SystemTime::now();
        let mounted = crate::mount::mount_encrypted(root.clone(), "notes".into(), point.clone())
            .expect("FUSE mount for the date test");
        let dated = std::fs::metadata(&point).unwrap().modified().unwrap();
        drop(mounted);
        assert!(dated >= before && dated <= std::time::SystemTime::now());
        close_vault(&root, "notes").unwrap();
    }

    /// Copy a large file in 64 KiB blocks and recursively delete a folder of
    /// 100 files through the real Linux FUSE mount, verifying integrity.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "mounts a real FUSE filesystem; requires /dev/fuse and libupriv_fuse.so"]
    fn folder_bulk_copy_and_delete_stay_intact_on_linux_fuse() {
        use std::io::Write;

        let (tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let point = tmp.path().join("unlocked-bulk");
        let mounted = crate::mount::mount_encrypted(root.clone(), "notes".into(), point.clone())
            .expect("FUSE mount for bulk test");
        crate::session::with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            session.mount = Some(mounted);
            Ok(())
        })
        .unwrap();

        // 1. Copy 64 MiB in 64 KiB writes (typical Nautilus / GIO block size).
        let big = point.join("big-64m.bin");
        let block = vec![0x5au8; 64 * 1024];
        let total_bytes: usize = 64 * 1024 * 1024;
        {
            let mut file = std::fs::File::create(&big).unwrap();
            let mut written = 0usize;
            while written < total_bytes {
                file.write_all(&block).unwrap();
                written += block.len();
            }
        }
        assert_eq!(std::fs::metadata(&big).unwrap().len(), total_bytes as u64);

        // 2. Create 100 files in a folder, flush so they are sealed, then delete
        //    the whole folder through FUSE (100 unlinks + 1 rmdir).
        let bulk_dir = point.join("many");
        std::fs::create_dir(&bulk_dir).unwrap();
        for i in 0..100 {
            std::fs::write(bulk_dir.join(format!("item-{i:03}.bin")), [i as u8; 8192]).unwrap();
        }
        crate::vault::fs::fs_flush(&root, "notes").unwrap();

        std::fs::remove_dir_all(&bulk_dir).unwrap();
        assert!(!bulk_dir.exists());

        close_vault(&root, "notes").unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let head = crate::vault::fs_read_range(&root, "notes", "/big-64m.bin", 0, 4096).unwrap();
        assert_eq!(head, vec![0x5au8; 4096]);
        let tail = crate::vault::fs_read_range(
            &root,
            "notes",
            "/big-64m.bin",
            (total_bytes - 4096) as u64,
            4096,
        )
        .unwrap();
        assert_eq!(tail, vec![0x5au8; 4096]);
        assert!(crate::vault::fs_read_file(&root, "notes", "/many/item-000.bin").is_err());
        close_vault(&root, "notes").unwrap();
    }

    /// `rotating/` of the backups beside the data folder of the vault at
    /// `vault_dir`.
    fn rotating(vault_dir: &Path) -> PathBuf {
        crate::paths::default_backup_folder(vault_dir).join("rotating")
    }

    fn backup_names(root: &crate::paths::DataFolder) -> Vec<String> {
        list_backups(root, "notes")
            .unwrap()
            .into_iter()
            .map(|entry| entry.file_name)
            .collect()
    }

    /// A blob stays in the released list until a seal flushes, also once its
    /// file, cut to nothing, was written again under its id. The close backup
    /// takes it: it is the file's.
    #[test]
    fn the_close_backup_holds_a_file_emptied_and_written_again() {
        use crate::vault::fs::{fs_set_len, fs_write_range};
        let (_tmp, root) = data_folder_with(&[]);
        let password = b"pass-word-ok";
        create_vault(&root, sample_settings("notes", "Notes"), password, FAST_KDF).unwrap();
        open_vault(&root, "notes", password).unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"first words").unwrap();
        fs_set_len(&root, "notes", "/a.txt", 0).unwrap();
        fs_write_range(&root, "notes", "/a.txt", 0, b"second words").unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let blob = crate::session::with_open_session(&vault_dir, |session| {
            let node = session.index.find("a.txt").and_then(|node| node.as_file());
            let id = node.unwrap().0.to_string();
            assert!(session.index.released.iter().any(|entry| entry.name == id));
            Ok(id)
        })
        .unwrap();
        crate::paths::fail_folder_flushes(2);
        close_vault(&root, "notes").unwrap();
        crate::paths::fail_folder_flushes(0);

        let backup = rotating(&vault_dir).join(&backup_names(&root)[0]);
        let zip = zip::ZipArchive::new(std::fs::File::open(backup).unwrap()).unwrap();
        assert!(zip
            .file_names()
            .any(|name| name.ends_with(&format!("{blob}.blob"))));
    }

    /// A vault named for these tests alone, so the notices they look for are
    /// theirs.
    fn records_vault(root: &crate::paths::DataFolder) -> std::path::PathBuf {
        create_vault(
            root,
            sample_settings("records", "Records"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(root, "records", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(root, "records", "/a.txt", b"alpha").unwrap();
        root.vault_dir("records").unwrap()
    }

    #[test]
    fn a_record_that_does_not_parse_is_quarantined_and_the_close_starts_a_new_one() {
        let (_tmp, root) = data_folder_with(&[]);
        let dir = records_vault(&root);
        crate::host_fs::write(crate::vault::persistence_path(&dir), b"{oops").unwrap();

        let closed = close_vault(&root, "records").unwrap();
        assert_eq!(closed.persistence_skipped, None);
        assert!(closed.backup_folder.is_some(), "the close backs up");
        let saved = load_vault_persistence(&dir).unwrap().expect("a new record");
        assert!(saved.content_hash.is_some());
        assert_eq!(saved.backups_written.len(), 1);
        let set_aside = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.unwrap().file_name().into_string().ok())
            .filter(|name| name.starts_with("persistence.json.corrupt."))
            .count();
        assert_eq!(set_aside, 1);
        assert!(crate::settings::file_notices::waiting_for("records")
            .iter()
            .any(|notice| notice.kind
                == crate::settings::file_notices::FileNoticeKind::Quarantined
                && notice.file == crate::settings::tolerant::FileKind::Persistence
                && notice.vault_name.as_deref() == Some("Records")));
    }

    #[test]
    fn a_skipped_record_uses_the_sealed_hash_until_the_next_close() {
        let (tmp, root) = data_folder_with(&[]);
        let dir = records_vault(&root);
        close_vault(&root, "records").unwrap();
        let store = root.vault_store_dir("records").unwrap();
        let snapshot = tmp.path().join("snapshot");
        copy_tree(&store, &snapshot);
        open_vault(&root, "records", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "records", "/b.txt", b"beta").unwrap();
        let path = crate::vault::persistence_path(&dir);
        let saved = crate::host_fs::read(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        let closed = close_vault(&root, "records").unwrap();
        assert_eq!(
            closed.persistence_skipped,
            Some(PersistenceSkipped::IoError)
        );
        assert_eq!(closed.outside_backups, None);
        std::fs::remove_dir(&path).unwrap();
        crate::host_fs::write(&path, saved).unwrap();
        assert_eq!(listed_session(&root, "records"), None);

        replace_tree(&snapshot, &store);
        assert_eq!(listed_session(&root, "records"), Some("unclean_close"));
        open_vault(&root, "records", b"pass-word-ok").unwrap();
        close_vault(&root, "records").unwrap();
        assert_eq!(crate::vault::persistence::skipped_hash(&dir), None);
        assert_eq!(listed_session(&root, "records"), None);
    }

    #[test]
    fn a_record_a_newer_upriv_wrote_stays_the_close_seals_without_a_backup_and_no_unlock_starts() {
        let (_tmp, root) = data_folder_with(&[]);
        let dir = records_vault(&root);
        let path = crate::vault::persistence_path(&dir);
        let newer = br#"{"format_version":2,"vault_id":"records"}"#;
        crate::host_fs::write(&path, newer).unwrap();

        let closed = close_vault(&root, "records").unwrap();
        assert_eq!(closed.persistence_skipped, Some(PersistenceSkipped::TooNew));
        assert_eq!(closed.outside_backups, None);
        assert_eq!(closed.backup_folder, None);
        assert!(!is_vault_open_at(&dir));
        assert_eq!(crate::host_fs::read(&path).unwrap(), newer);
        let backups = crate::paths::default_backup_folder(&dir);
        assert!(std::fs::read_dir(&backups).map_or(true, |mut entries| entries.next().is_none()));

        assert!(matches!(
            open_vault(&root, "records", b"wrong-password"),
            Err(UprivError::FileTooNew {
                file: crate::settings::tolerant::FileKind::Persistence,
                format_version: 2
            })
        ));

        // The close sealed what the session wrote.
        crate::host_fs::remove_file(&path).unwrap();
        open_vault(&root, "records", b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs_read_file(&root, "records", "/a.txt").unwrap(),
            b"alpha"
        );
        close_vault(&root, "records").unwrap();
    }

    #[test]
    fn rewriting_the_same_bytes_does_not_create_a_backup() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.keep_last = 9;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"alpha").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/b.txt", b"beta").unwrap();
        close_vault(&root, "notes").unwrap();
        let first = backup_names(&root);
        assert_eq!(first.len(), 1);

        // New blob, chunk versions, and timestamps; the node also moves in the index.
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"alpha").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"alpha").unwrap();
        close_vault(&root, "notes").unwrap();
        assert_eq!(backup_names(&root), first);

        // Same size, different bytes.
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"ALPHA").unwrap();
        close_vault(&root, "notes").unwrap();
        assert_eq!(backup_names(&root).len(), 2);
    }

    fn sha256_of(bytes: &[u8]) -> String {
        use sha2::Digest;
        let mut hasher = sha2::Sha256::new();
        hasher.update(bytes);
        crate::store::sha256_hex(hasher)
    }

    fn sealed_digest(root: &crate::paths::DataFolder, path: &str) -> Option<String> {
        let store = root
            .vault_dir("notes")
            .unwrap()
            .join(crate::paths::STORE_DIR_NAME);
        let opened = open_store(&store, b"pass-word-ok").unwrap();
        let node = opened.index.find(path).expect(path);
        node.current_digest().map(str::to_owned)
    }

    /// FUSE and WinFsp write a file as ranges in order, after a truncate.
    fn write_in_pieces(root: &crate::paths::DataFolder, path: &str, bytes: &[u8], piece: usize) {
        for (i, part) in bytes.chunks(piece).enumerate() {
            crate::vault::fs_write_range(root, "notes", path, (i * piece) as u64, part).unwrap();
        }
    }

    #[test]
    fn close_seals_the_digest_each_writer_already_held() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        // Crosses chunk boundaries, and ends mid-chunk.
        let big: Vec<u8> = (0..700 * 1024).map(|i| (i % 251) as u8).collect();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"alpha").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/empty.txt", b"").unwrap();
        write_in_pieces(&root, "/big.bin", &big, 96 * 1024);
        crate::vault::fs_write_file(&root, "notes", "/gone.txt", b"to empty").unwrap();
        crate::vault::fs_truncate(&root, "notes", "/gone.txt", 0).unwrap();
        // A gap past the end is zero-filled.
        crate::vault::fs_write_range(&root, "notes", "/gap.bin", 0, b"ab").unwrap();
        crate::vault::fs_write_range(&root, "notes", "/gap.bin", 5, b"cd").unwrap();
        close_vault(&root, "notes").unwrap();

        assert_eq!(sealed_digest(&root, "a.txt"), Some(sha256_of(b"alpha")));
        assert_eq!(sealed_digest(&root, "empty.txt"), Some(sha256_of(b"")));
        assert_eq!(sealed_digest(&root, "big.bin"), Some(sha256_of(&big)));
        assert_eq!(sealed_digest(&root, "gone.txt"), Some(sha256_of(b"")));
        assert_eq!(
            sealed_digest(&root, "gap.bin"),
            Some(sha256_of(b"ab\0\0\0cd"))
        );
    }

    #[test]
    fn a_running_digest_follows_its_file_when_it_moves() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let early: Vec<u8> = (0..300 * 1024).map(|i| (i % 251) as u8).collect();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_create_folder(&root, "notes", "/", "drafts").unwrap();
        write_in_pieces(&root, "/drafts/early.bin", &early, 96 * 1024);
        crate::vault::fs_rename(&root, "notes", "/drafts", "final").unwrap();
        // More files written in order than digests run at once, so the moved
        // file's digest is bound before the close.
        for i in 0..20 {
            write_in_pieces(&root, &format!("/f{i}.bin"), b"written in order", 4);
        }
        write_in_pieces(&root, "/late.bin", b"bound by the close", 5);
        crate::vault::fs_move(&root, "notes", &["/late.bin".into()], "/final").unwrap();
        close_vault(&root, "notes").unwrap();

        assert_eq!(
            sealed_digest(&root, "final/early.bin"),
            Some(sha256_of(&early))
        );
        assert_eq!(
            sealed_digest(&root, "final/late.bin"),
            Some(sha256_of(b"bound by the close"))
        );
        assert_eq!(
            sealed_digest(&root, "f0.bin"),
            Some(sha256_of(b"written in order"))
        );
    }

    #[test]
    fn the_first_close_after_a_rewrite_backs_up_and_says_why() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.keep_last = 9;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"one").unwrap();
        let closed = close_vault(&root, "notes").unwrap();
        assert_eq!(closed.backup_reason, None, "changed files need no reason");
        assert_eq!(backup_names(&root).len(), 1);

        crate::vault::change_vault_password(
            &root,
            "notes",
            b"pass-word-ok",
            b"pass-word-new",
            false,
            &crate::test_support::test_job_id(),
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-new").unwrap();
        let closed = close_vault(&root, "notes").unwrap();
        assert_eq!(closed.backup_reason, Some(CloseBackupReason::Rewritten));
        assert_eq!(backup_names(&root).len(), 2);

        open_vault(&root, "notes", b"pass-word-new").unwrap();
        let closed = close_vault(&root, "notes").unwrap();
        assert_eq!(closed.backup_reason, None);
        assert_eq!(backup_names(&root).len(), 2, "unchanged: no zip");

        // Files changed since a rewrite: a zip, and no claim that none changed.
        crate::vault::change_vault_password(
            &root,
            "notes",
            b"pass-word-new",
            b"pass-word-third",
            false,
            &crate::test_support::test_job_id(),
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-third").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/b.txt", b"two").unwrap();
        let closed = close_vault(&root, "notes").unwrap();
        assert_eq!(closed.backup_reason, None);
        assert_eq!(backup_names(&root).len(), 3);
    }

    #[test]
    fn a_new_vault_compares_from_its_first_open() {
        let (_tmp, root) = data_folder_with(&[]);
        for (id, keep_current) in [("kept", true), ("unkept", false)] {
            let mut settings = sample_settings(id, id);
            settings.backup.keep_current = keep_current;
            create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        }

        // Nothing changed since the first open: only `keep_current` writes a
        // zip, and says it is the first.
        open_vault(&root, "kept", b"pass-word-ok").unwrap();
        let closed = close_vault(&root, "kept").unwrap();
        assert_eq!(closed.backup_reason, Some(CloseBackupReason::First));
        assert_eq!(list_backups(&root, "kept").unwrap().len(), 1);
        open_vault(&root, "unkept", b"pass-word-ok").unwrap();
        let closed = close_vault(&root, "unkept").unwrap();
        assert_eq!(closed.backup_reason, None);
        assert!(list_backups(&root, "unkept").unwrap().is_empty());

        // A file written since is a change: a zip, with nothing to explain.
        open_vault(&root, "unkept", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "unkept", "/a.txt", b"one").unwrap();
        let closed = close_vault(&root, "unkept").unwrap();
        assert_eq!(closed.backup_reason, None);
        assert_eq!(list_backups(&root, "unkept").unwrap().len(), 1);
    }

    #[test]
    fn with_keep_current_off_only_changed_files_back_up() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.keep_last = 9;
        settings.backup.keep_current = false;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"one").unwrap();
        close_vault(&root, "notes").unwrap();
        let first = backup_names(&root);
        assert_eq!(first.len(), 1);

        // The store rewritten, the files the same: no zip.
        crate::vault::change_vault_password(
            &root,
            "notes",
            b"pass-word-ok",
            b"pass-word-new",
            false,
            &crate::test_support::test_job_id(),
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-new").unwrap();
        let closed = close_vault(&root, "notes").unwrap();
        assert_eq!(closed.backup_reason, None);
        assert_eq!(backup_names(&root), first);

        // Its last zip gone: still none.
        let vault_dir = root.vault_dir("notes").unwrap();
        crate::host_fs::remove_file(rotating(&vault_dir).join(&first[0])).unwrap();
        open_vault(&root, "notes", b"pass-word-new").unwrap();
        let closed = close_vault(&root, "notes").unwrap();
        assert_eq!(closed.backup_reason, None);
        assert!(backup_names(&root).is_empty());

        open_vault(&root, "notes", b"pass-word-new").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"two").unwrap();
        close_vault(&root, "notes").unwrap();
        assert_eq!(backup_names(&root).len(), 1, "a changed file backs up");
    }

    #[test]
    fn a_write_in_the_middle_drops_the_digest() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.keep_last = 9;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"abcdef").unwrap();
        crate::vault::fs_write_range(&root, "notes", "/a.txt", 2, b"XY").unwrap();
        crate::vault::fs_truncate(&root, "notes", "/a.txt", 5).unwrap();
        close_vault(&root, "notes").unwrap();
        assert_eq!(sealed_digest(&root, "a.txt"), None);
        let first = backup_names(&root);
        assert_eq!(first.len(), 1);

        // No digest: the file counts by its storage, which did not move.
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
        assert_eq!(backup_names(&root), first);

        // Rewriting it in place with the same bytes cannot be told apart: one zip.
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_range(&root, "notes", "/a.txt", 2, b"XY").unwrap();
        close_vault(&root, "notes").unwrap();
        assert_eq!(backup_names(&root).len(), 2);
    }

    #[test]
    fn streamed_rewrite_of_the_same_bytes_does_not_create_a_backup() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.keep_last = 9;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let big: Vec<u8> = (0..600 * 1024).map(|i| (i % 241) as u8).collect();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        write_in_pieces(&root, "/big.bin", &big, 128 * 1024);
        close_vault(&root, "notes").unwrap();
        let first = backup_names(&root);
        assert_eq!(first.len(), 1);

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_truncate(&root, "notes", "/big.bin", 0).unwrap();
        write_in_pieces(&root, "/big.bin", &big, 100 * 1024);
        close_vault(&root, "notes").unwrap();
        assert_eq!(backup_names(&root), first);
    }

    /// A close whose save fails once its pack is made, as on a disk the packed
    /// blob filled, saves without it: the edit is kept, in the blob it was
    /// written to.
    #[cfg(unix)]
    #[test]
    fn a_close_that_cannot_save_a_pack_saves_without_it() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        write_in_pieces(&root, "/a.txt", b"hello world", 5);
        let dir = root.vault_dir("notes").unwrap();
        let blob = |store: &crate::store::VaultIndex| {
            let node = store.find("a.txt").unwrap();
            node.as_file().unwrap().0.to_string()
        };
        let written =
            crate::session::with_open_session(&dir, |session| Ok(blob(&session.index))).unwrap();
        crate::paths::write_aside(true);
        crate::paths::fail_aside_place_after(0);
        let closed = close_vault(&root, "notes");
        crate::paths::write_aside(false);
        closed.unwrap();

        let store = dir.join(crate::paths::STORE_DIR_NAME);
        let opened = open_store(&store, b"pass-word-ok").unwrap();
        assert_eq!(blob(&opened.index), written, "not packed");
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs_read_file(&root, "notes", "/a.txt").unwrap(),
            b"hello world"
        );
        assert!(crate::vault::fs_unclaimed_list(&root, "notes")
            .unwrap()
            .is_empty());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_packed_file_keeps_its_digest() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.keep_last = 9;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        // The second piece rewrites chunk 0, so close packs this small blob.
        write_in_pieces(&root, "/a.txt", b"hello world", 5);
        let before_pack =
            crate::session::with_open_session(&root.vault_dir("notes").unwrap(), |session| {
                let node = session.index.find("a.txt").unwrap();
                Ok(node.as_file().unwrap().0.to_string())
            })
            .unwrap();
        close_vault(&root, "notes").unwrap();
        let store = root
            .vault_dir("notes")
            .unwrap()
            .join(crate::paths::STORE_DIR_NAME);
        let opened = open_store(&store, b"pass-word-ok").unwrap();
        let node = opened.index.find("a.txt").unwrap();
        assert_ne!(node.as_file().unwrap().0, before_pack, "close packed it");
        let expected = sha256_of(b"hello world");
        assert_eq!(node.current_digest(), Some(expected.as_str()));
        let first = backup_names(&root);

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"hello world").unwrap();
        close_vault(&root, "notes").unwrap();
        assert_eq!(backup_names(&root), first);
    }

    #[test]
    fn writes_skip_hashing_when_no_close_compares() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.skip_unchanged = false;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"alpha").unwrap();
        write_in_pieces(&root, "/b.txt", b"streamed", 3);
        close_vault(&root, "notes").unwrap();
        assert_eq!(sealed_digest(&root, "a.txt"), None);
        assert_eq!(sealed_digest(&root, "b.txt"), None);
        assert_eq!(backup_names(&root).len(), 1);
    }

    #[test]
    fn close_reads_no_file_contents() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.keep_last = 9;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"alpha").unwrap();
        close_vault(&root, "notes").unwrap();
        let first = backup_names(&root);
        assert_eq!(first.len(), 1);

        // Break a.txt on disk. Close never decrypts a file, so the sealed
        // digest still decides and no backup is written.
        let store = root
            .vault_dir("notes")
            .unwrap()
            .join(crate::paths::STORE_DIR_NAME);
        let opened = open_store(&store, b"pass-word-ok").unwrap();
        let (file_id, _, _) = opened.index.find("a.txt").unwrap().as_file().unwrap();
        let blob = crate::store::blob_path(&store, file_id).unwrap();
        let len = crate::host_fs::read(&blob).unwrap().len();
        crate::host_fs::write(&blob, vec![0u8; len]).unwrap();

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
        assert_eq!(backup_names(&root), first);
    }

    #[test]
    fn close_writes_a_backup_on_every_close_when_skip_unchanged_is_off() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.skip_unchanged = false;
        settings.backup.keep_last = 5;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
        let backups = list_backups(&root, "notes").unwrap();
        assert_eq!(backups.len(), 2);
        assert_ne!(backups[0].file_name, backups[1].file_name);
    }

    #[test]
    fn close_writes_a_new_backup_when_the_recorded_zip_is_gone() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.keep_last = 5;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"one").unwrap();
        close_vault(&root, "notes").unwrap();
        let first = list_backups(&root, "notes").unwrap();
        assert_eq!(first.len(), 1);

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"two").unwrap();
        close_vault(&root, "notes").unwrap();
        let both = list_backups(&root, "notes").unwrap();
        assert_eq!(both.len(), 2);
        let newest = both[0].file_name.clone();
        let older = both[1].file_name.clone();
        let vault_dir = root.vault_dir("notes").unwrap();
        crate::host_fs::remove_file(rotating(&vault_dir).join(&newest)).unwrap();
        let after_delete = list_backups(&root, "notes").unwrap();
        assert_eq!(after_delete.len(), 1);
        assert_eq!(after_delete[0].file_name, older);

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let closed = close_vault(&root, "notes").unwrap();
        assert_eq!(closed.backup_reason, Some(CloseBackupReason::Missing));
        let replaced = list_backups(&root, "notes").unwrap();
        assert_eq!(replaced.len(), 2);
        assert!(replaced.iter().any(|entry| entry.file_name == older));

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
        let kept = list_backups(&root, "notes").unwrap();
        assert_eq!(
            kept.iter()
                .map(|entry| &entry.file_name)
                .collect::<Vec<_>>(),
            replaced
                .iter()
                .map(|entry| &entry.file_name)
                .collect::<Vec<_>>()
        );
    }

    fn copy_tree(src: &std::path::Path, dst: &std::path::Path) {
        std::fs::create_dir_all(dst).unwrap();
        for entry in std::fs::read_dir(src).unwrap() {
            let entry = entry.unwrap();
            let file_type = entry.file_type().unwrap();
            let to = dst.join(entry.file_name());
            if file_type.is_symlink() {
                continue;
            }
            if file_type.is_dir() {
                copy_tree(&entry.path(), &to);
            } else if file_type.is_file() {
                std::fs::copy(entry.path(), &to).unwrap();
            }
        }
    }

    fn replace_tree(src: &std::path::Path, dst: &std::path::Path) {
        std::fs::remove_dir_all(dst).unwrap();
        copy_tree(src, dst);
    }

    #[test]
    fn a_rolled_back_store_lists_as_not_locked_normally_and_unlock_keeps_it() {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/notes.txt", b"generation-one").unwrap();
        close_vault(&root, "notes").unwrap();
        assert_eq!(listed_session(&root, "notes"), None);

        let store = root.vault_store_dir("notes").unwrap();
        let snapshot = tmp.path().join("store-generation-one");
        copy_tree(&store, &snapshot);

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/notes.txt", b"generation-two").unwrap();
        close_vault(&root, "notes").unwrap();
        let newer = crate::vault::load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .expect("persistence")
            .content_hash
            .expect("content_hash");
        let rolled_back_hash = crate::store::content_hash_hex(&snapshot).unwrap();
        assert_ne!(rolled_back_hash, newer);

        replace_tree(&snapshot, &store);
        let persistence = crate::vault::load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .expect("persistence");
        assert_eq!(persistence.content_hash.as_deref(), Some(newer.as_str()));
        assert_eq!(listed_session(&root, "notes"), Some("unclean_close"));

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs_read_file(&root, "notes", "/notes.txt").unwrap(),
            b"generation-one"
        );
        assert_eq!(listed_session(&root, "notes"), Some("open"));
        let during_open = crate::vault::load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .expect("persistence")
            .content_hash;
        assert_eq!(during_open.as_deref(), Some(newer.as_str()));
        close_vault(&root, "notes").unwrap();

        assert_eq!(listed_session(&root, "notes"), None);
        let accepted = crate::vault::load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .expect("persistence")
            .content_hash
            .expect("content_hash");
        assert_eq!(accepted, crate::store::content_hash_hex(&store).unwrap());
        assert_ne!(accepted, newer);
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs_read_file(&root, "notes", "/notes.txt").unwrap(),
            b"generation-one"
        );
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_damaged_chunk_does_not_change_how_the_vault_lists() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let store = root.vault_store_dir("notes").unwrap();
        let before = crate::store::content_hash_hex(&store).unwrap();
        let mut flipped = false;
        let mut pending = vec![store.join(crate::store::DATA_DIR_NAME)];
        while let Some(dir) = pending.pop() {
            for entry in std::fs::read_dir(&dir).unwrap() {
                let entry = entry.unwrap();
                let path = entry.path();
                let file_type = entry.file_type().unwrap();
                if file_type.is_dir() {
                    pending.push(path);
                    continue;
                }
                if path.extension().and_then(|ext| ext.to_str()) != Some("blob") {
                    continue;
                }
                let mut bytes = std::fs::read(&path).unwrap();
                // Past the key copy and the nonce, inside the blob's first chunk.
                bytes[crate::store::KEY_COPY_LEN as usize + 30] ^= 0xff;
                std::fs::write(&path, bytes).unwrap();
                flipped = true;
                break;
            }
            if flipped {
                break;
            }
        }
        assert!(flipped);
        assert_eq!(crate::store::content_hash_hex(&store).unwrap(), before);
        assert_eq!(listed_session(&root, "notes"), None);
    }

    #[test]
    fn a_store_with_no_hash_on_record_lists_as_locked_until_its_header_is_gone() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let mut persistence = crate::vault::load_vault_persistence(&vault_dir)
            .unwrap()
            .expect("persistence");
        persistence.content_hash = None;
        crate::vault::persistence::save_vault_persistence(&vault_dir, &persistence).unwrap();
        let store = root.vault_store_dir("notes").unwrap();
        let index = store
            .join(crate::store::INDEX_DIR_NAME)
            .join(crate::store::INDEX_FILE_NAME);
        std::fs::write(&index, b"torn").unwrap();
        assert_eq!(listed_session(&root, "notes"), None);

        let header = store
            .join(crate::store::HEADER_DIR_NAME)
            .join(crate::store::HEADER_FILE_NAME);
        std::fs::remove_file(&header).unwrap();
        std::fs::remove_file(
            store
                .join(crate::store::HEADER_DIR_NAME)
                .join(format!("{}.copy", crate::store::HEADER_FILE_NAME)),
        )
        .unwrap();
        assert!(crate::store::content_hash_hex(&store).is_err());
        assert_eq!(listed_session(&root, "notes"), Some("recovery"));
    }

    #[test]
    fn a_torn_primary_index_still_unlocks_and_the_close_settles_the_row() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/notes.txt", b"kept").unwrap();
        close_vault(&root, "notes").unwrap();
        assert_eq!(listed_session(&root, "notes"), None);

        let store = root.vault_store_dir("notes").unwrap();
        let index = store
            .join(crate::store::INDEX_DIR_NAME)
            .join(crate::store::INDEX_FILE_NAME);
        let original = std::fs::read(&index).unwrap();
        std::fs::write(&index, b"torn").unwrap();
        assert_eq!(listed_session(&root, "notes"), Some("unclean_close"));

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs_read_file(&root, "notes", "/notes.txt").unwrap(),
            b"kept"
        );
        assert_eq!(std::fs::read(&index).unwrap(), original);
        close_vault(&root, "notes").unwrap();
        assert_eq!(listed_session(&root, "notes"), None);
    }

    /// A large file of a vault that hides its sizes, edited in place: the
    /// new piece takes the filler, and the close puts the new record where
    /// the old one was. The blob keeps its id, its length, and a filler, so
    /// the file is never packed for it, and it reads back.
    #[test]
    fn editing_a_large_padded_file_fills_its_filler_and_keeps_its_size() {
        let (_tmp, root) = data_folder_with(&[]);
        let pw: &[u8] = b"pass-word-ok";
        create_vault(&root, sample_settings("notes", "Notes"), pw, FAST_KDF).unwrap();
        let store = root.vault_store_dir("notes").unwrap();
        // 80 full chunks: the blob ends half a MiB below a Padmé length, so
        // its filler holds one slot.
        let body = crate::test_support::patterned(80 * u64::from(crate::store::CHUNK_SIZE), 9);
        open_vault(&root, "notes", pw).unwrap();
        crate::vault::fs_write_from_reader(&root, "notes", "/big.bin", &mut body.as_slice())
            .unwrap();
        close_vault(&root, "notes").unwrap();
        let end = |store: &Path| {
            let opened = open_store(store, pw).unwrap();
            let node = opened.index.find("big.bin").unwrap().clone();
            let blob = blob_path(store, node.as_file().unwrap().0).unwrap();
            let mut file =
                crate::paths::open_nofollow(&blob, crate::paths::NofollowMode::Read).unwrap();
            let len = file.metadata().unwrap().len();
            let newest = crate::store::newest_record(&mut file, len).unwrap();
            let chain = crate::store::record_chain(&mut file, 0, len).unwrap();
            (node, blob, len, newest, chain)
        };
        let (node, blob, len, newest, _) = end(&store);
        assert_eq!(crate::store::padme(len), len);
        let (filler_at, record_at) = newest.filler(node.filler_at).unwrap();
        let slot = u64::from(crate::store::CHUNK_SIZE) + 40;
        assert!(record_at - filler_at >= slot, "the filler holds a slot");

        open_vault(&root, "notes", pw).unwrap();
        crate::vault::fs_write_range(&root, "notes", "/big.bin", 10, b"edited").unwrap();
        close_vault(&root, "notes").unwrap();
        let (edited, same_blob, after, newest, chain) = end(&store);
        assert_eq!(same_blob, blob, "not packed");
        assert_eq!(after, len);
        assert_eq!(edited.chunk_offsets().unwrap()[0], filler_at);
        assert_eq!(edited.filler_at, Some(filler_at + slot));
        assert_eq!(
            newest.filler(edited.filler_at),
            Some((filler_at + slot, newest.start))
        );
        assert_eq!(chain, [newest.span()], "the old record is gone");

        open_vault(&root, "notes", pw).unwrap();
        let head = crate::vault::fs_read_range(&root, "notes", "/big.bin", 0, 100).unwrap();
        let mut want = body[..100].to_vec();
        want[10..16].copy_from_slice(b"edited");
        assert_eq!(head, want);
        let tail_at = body.len() as u64 - 100;
        let tail = crate::vault::fs_read_range(&root, "notes", "/big.bin", tail_at, 100).unwrap();
        assert_eq!(tail, body[body.len() - 100..]);
        close_vault(&root, "notes").unwrap();
    }
}

/// The open trusts the sealed storage value, never its copy alone.
#[cfg(test)]
mod storage_tests {
    use super::*;
    use crate::session::with_open_session;
    use crate::store::{open_store, VaultPlainFiles, VaultStorageMode};
    use crate::test_support::{data_folder_with, quiet_settings, unlocked_rows, FAST_KDF};
    use crate::vault::create_vault;

    const PW: &[u8] = b"pass-word-ok";

    const PLAIN_WHOLE: VaultStorage = VaultStorage {
        mode: VaultStorageMode::PlainText,
        plain_files: VaultPlainFiles::Whole,
    };

    /// A closed vault `notes` sealed with `sealed`, whose unlocked folder row
    /// on this device is `<tmp>/places`. Its copy says `sealed` too.
    fn vault_sealed(sealed: VaultStorage) -> (tempfile::TempDir, DataFolder, PathBuf) {
        let (tmp, root) = data_folder_with(&[]);
        let places = tmp.path().join("places");
        crate::host_fs::create_dir_all(&places).unwrap();
        let mut settings = quiet_settings("notes", "Notes");
        settings.storage = sealed;
        unlocked_rows(&mut settings, &[&places]);
        create_vault(&root, settings, PW, FAST_KDF).unwrap();
        let folder = places.join(UNLOCKED_FOLDER_NAME).join("notes");
        (tmp, root, folder)
    }

    fn edit_copy(root: &DataFolder, edit: impl FnOnce(&mut VaultSettings)) {
        let dir = root.vault_dir("notes").unwrap();
        let mut settings = load_vault_settings(&dir).unwrap();
        edit(&mut settings);
        save_vault_settings(&dir, &settings).unwrap();
    }

    fn copy(root: &DataFolder) -> VaultSettings {
        load_vault_settings(root.vault_dir("notes").unwrap()).unwrap()
    }

    fn sealed(root: &DataFolder) -> VaultStorage {
        open_store(root.vault_store_dir("notes").unwrap(), PW)
            .unwrap()
            .index
            .storage
    }

    fn assert_reset(root: &DataFolder, opened: &VaultOpened, folder: &Path) {
        assert_eq!(opened.storage_reset, Some(StorageReset::Saved));
        assert!(!folder.host_exists(), "no plain text was written");
        let dir = root.vault_dir("notes").unwrap();
        assert!(with_open_session(&dir, |session| Ok(session.plain.is_none())).unwrap());
        let settings = copy(root);
        assert_eq!(settings.storage, VaultStorage::default());
        assert_eq!(
            settings.unlocked_folder.when_encrypted,
            EncryptedSwitch::Off
        );
        close_vault(root, "notes").unwrap();
        assert_eq!(sealed(root), VaultStorage::default());
    }

    #[test]
    fn both_values_plain_fill_the_folder_and_both_encrypted_fill_none() {
        let (_tmp, root, folder) = vault_sealed(PLAIN_WHOLE);
        let opened = open_vault(&root, "notes", PW).unwrap();
        assert_eq!(opened.storage_reset, None);
        assert!(folder.host_is_dir());
        close_vault(&root, "notes").unwrap();
        assert_eq!(copy(&root).storage, PLAIN_WHOLE);
        assert_eq!(sealed(&root), PLAIN_WHOLE);

        let (_tmp, root, folder) = vault_sealed(VaultStorage::default());
        let opened = open_vault(&root, "notes", PW).unwrap();
        assert_eq!(opened.storage_reset, None);
        assert!(!folder.host_exists());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_copy_saying_plain_over_a_sealed_encrypted_value_opens_encrypted_and_resets_both() {
        let (_tmp, root, folder) = vault_sealed(VaultStorage::default());
        edit_copy(&root, |settings| settings.storage = PLAIN_WHOLE);
        let opened = open_vault(&root, "notes", PW).unwrap();
        assert_reset(&root, &opened, &folder);
    }

    #[test]
    fn a_sealed_plain_value_under_an_encrypted_copy_opens_encrypted_and_resets_both() {
        let (_tmp, root, folder) = vault_sealed(PLAIN_WHOLE);
        edit_copy(&root, |settings| settings.storage = VaultStorage::default());
        let opened = open_vault(&root, "notes", PW).unwrap();
        assert_reset(&root, &opened, &folder);
    }

    #[test]
    fn a_difference_in_the_files_choice_alone_is_a_reset() {
        let (_tmp, root, folder) = vault_sealed(VaultStorage {
            mode: VaultStorageMode::PlainText,
            plain_files: VaultPlainFiles::Chosen,
        });
        edit_copy(&root, |settings| {
            settings.storage.plain_files = VaultPlainFiles::Whole
        });
        let opened = open_vault(&root, "notes", PW).unwrap();
        assert_reset(&root, &opened, &folder);
    }

    /// Something changes the copy while the vault is open: neither the
    /// folder's turn nor the fill itself writes a readable file, and the next
    /// unlock resets both.
    #[test]
    fn a_copy_changed_while_the_vault_is_open_writes_no_readable_file() {
        use crate::test_support::test_job_id;
        use crate::vault::{attach_unlocked_folder, AttachAnswer};
        let chosen = VaultStorage {
            mode: VaultStorageMode::PlainText,
            plain_files: VaultPlainFiles::Chosen,
        };
        for (sealed, copy) in [
            (VaultStorage::default(), PLAIN_WHOLE),
            (chosen, PLAIN_WHOLE),
            (PLAIN_WHOLE, VaultStorage::default()),
        ] {
            let (_tmp, root, folder) = vault_sealed(sealed);
            let dir = root.vault_dir("notes").unwrap();
            // Open, with its folder still to fill.
            open_vault_for_ingest(&root, "notes", PW).unwrap();
            with_open_session(&dir, |session| {
                session.ingest = None;
                Ok(())
            })
            .unwrap();
            edit_copy(&root, |settings| settings.storage = copy);
            let answer = attach_unlocked_folder(&root, "notes", &test_job_id()).unwrap();
            assert_eq!(answer, AttachAnswer::Off);
            let filled = crate::vault::plain::activate(&root, "notes", &dir, &Job::untracked());
            assert_eq!(filled.unwrap(), None);
            assert!(!folder.host_exists());
            close_vault(&root, "notes").unwrap();

            let opened = open_vault(&root, "notes", PW).unwrap();
            assert_reset(&root, &opened, &folder);
        }
    }

    #[test]
    fn the_open_after_a_reset_agrees_and_resets_nothing() {
        let (_tmp, root, _folder) = vault_sealed(PLAIN_WHOLE);
        edit_copy(&root, |settings| settings.storage = VaultStorage::default());
        open_vault(&root, "notes", PW).unwrap();
        close_vault(&root, "notes").unwrap();
        let again = open_vault(&root, "notes", PW).unwrap();
        assert_eq!(again.storage_reset, None);
        close_vault(&root, "notes").unwrap();
    }

    /// The copy cannot be written: the sealed value stays as it was, the
    /// session still gets no folder although the switch on disk says on, and
    /// the next unlock writes the reset.
    #[cfg(unix)]
    #[test]
    fn a_reset_that_cannot_write_the_copy_keeps_the_folder_off_and_waits_for_the_next_open() {
        use crate::test_support::test_job_id;
        use crate::vault::{attach_unlocked_folder, AttachAnswer};
        use std::os::unix::fs::PermissionsExt;
        // SAFETY: `geteuid` has no preconditions.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let (_tmp, root, folder) = vault_sealed(PLAIN_WHOLE);
        edit_copy(&root, |settings| {
            settings.storage = VaultStorage::default();
            settings.unlocked_folder.when_encrypted = EncryptedSwitch::On;
        });
        let dir = root.vault_dir("notes").unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let opened = open_vault(&root, "notes", PW);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let opened = opened.unwrap();
        assert_eq!(opened.storage_reset, Some(StorageReset::Unsaved));
        assert!(!folder.host_exists());
        assert_eq!(
            copy(&root).unlocked_folder.when_encrypted,
            EncryptedSwitch::On
        );
        assert_eq!(
            attach_unlocked_folder(&root, "notes", &test_job_id()).unwrap(),
            AttachAnswer::Off
        );
        close_vault(&root, "notes").unwrap();
        assert_eq!(sealed(&root), PLAIN_WHOLE);

        let again = open_vault(&root, "notes", PW).unwrap();
        assert_reset(&root, &again, &folder);
    }
}

/// The close's erase step: what waits, and the dead spans edits leave. The
/// tests read what an overwrite left through a second name of each file.
#[cfg(all(test, unix))]
mod erase_tests {
    use std::cell::Cell;
    use std::collections::BTreeSet;
    use std::path::PathBuf;
    use std::rc::Rc;

    use crate::host_fs::HostFsQuery;
    use crate::paths::{DataFolder, ERASING_DIR_NAME, POSITIONS_FILE_NAME};
    use crate::session::{abandon_session, with_open_session};
    use crate::settings::{load_vault_settings, save_vault_settings};
    use crate::store::{blob_path, VaultNode, CHUNK_SIZE, KEY_COPY_LEN, VAULT_FS_MAX_INLINE_BYTES};
    use crate::test_support::{keep_file, open_vault_overwriting, patterned, test_job_id};
    use crate::vault::fs::{fs_delete, fs_flush, fs_read_range, fs_write_file, fs_write_range};
    use crate::vault::{close_vault, close_vault_now, list_backups, open_vault, DeleteMode};

    use super::{at_close_backup, load_vault_persistence};

    const PW: &[u8] = b"pass-word-ok";
    const CHUNK: u64 = CHUNK_SIZE as u64;
    /// A full piece on disk: its plaintext, its nonce, and its tag.
    const SPACING: u64 = CHUNK + 24 + 16;
    /// The most a file manager call writes or reads at a time.
    const INLINE: u64 = VAULT_FS_MAX_INLINE_BYTES;
    /// A file with more live bytes than a close packs whole, so the close
    /// overwrites its dead spans in place.
    const LARGE: u64 = 36 * CHUNK;

    fn vault_dir(root: &DataFolder) -> PathBuf {
        root.vault_dir("notes").unwrap()
    }

    fn erasing(root: &DataFolder) -> PathBuf {
        vault_dir(root).join(ERASING_DIR_NAME)
    }

    fn node_of(root: &DataFolder, path: &str) -> VaultNode {
        with_open_session(&vault_dir(root), |session| {
            Ok(session.index.find(path).unwrap().clone())
        })
        .unwrap()
    }

    fn blob_of(root: &DataFolder, node: &VaultNode) -> PathBuf {
        let store = root.vault_store_dir("notes").unwrap();
        blob_path(&store, node.as_file().unwrap().0).unwrap()
    }

    fn rewritten(root: &DataFolder) -> BTreeSet<String> {
        with_open_session(&vault_dir(root), |session| {
            Ok(session.index.rewritten.clone())
        })
        .unwrap()
    }

    fn backups_on(root: &DataFolder) {
        let dir = vault_dir(root);
        let mut settings = load_vault_settings(&dir).unwrap();
        settings.backup.enabled = true;
        save_vault_settings(&dir, &settings).unwrap();
    }

    /// `bytes[start..end]` are all zeros.
    fn zeros(bytes: &[u8], start: u64, end: u64) -> bool {
        bytes[start as usize..end as usize]
            .iter()
            .all(|byte| *byte == 0)
    }

    /// `a.bin`, too large for a close to pack whole: its first pieces
    /// written and sealed with their record, the rest appended after that
    /// record, then its first piece edited and sealed again. The old first
    /// piece and that record are dead.
    struct Edited {
        id: String,
        blob: PathBuf,
        /// Where the first record lies.
        record: (u64, u64),
        content: Vec<u8>,
    }

    impl Edited {
        fn new(root: &DataFolder) -> Self {
            let mut content = patterned(LARGE, 4);
            fs_write_file(root, "notes", "/a.bin", &content[..INLINE as usize]).unwrap();
            let node = node_of(root, "a.bin");
            let blob = blob_of(root, &node);
            let end = crate::host_fs::symlink_metadata(&blob).unwrap().len();
            for offset in (INLINE..LARGE).step_by(INLINE as usize) {
                let part = &content[offset as usize..(offset + INLINE).min(LARGE) as usize];
                fs_write_range(root, "notes", "/a.bin", offset, part).unwrap();
            }
            fs_write_range(root, "notes", "/a.bin", 10, b"edited").unwrap();
            fs_flush(root, "notes").unwrap();
            content[10..16].copy_from_slice(b"edited");
            Self {
                id: node.as_file().unwrap().0.to_string(),
                blob,
                record: (KEY_COPY_LEN + INLINE / CHUNK * SPACING, end),
                content,
            }
        }

        /// The old first piece and the first record are overwritten.
        fn spans_overwritten(&self, bytes: &[u8]) -> bool {
            zeros(bytes, KEY_COPY_LEN, KEY_COPY_LEN + SPACING)
                && zeros(bytes, self.record.0, self.record.1)
        }

        fn reads(&self, root: &DataFolder) -> bool {
            (0..LARGE).step_by(INLINE as usize).all(|offset| {
                let len = INLINE.min(LARGE - offset);
                fs_read_range(root, "notes", "/a.bin", offset, len).unwrap()
                    == self.content[offset as usize..(offset + len) as usize]
            })
        }
    }

    /// In both modes that overwrite, the close overwrites every byte of what
    /// waits before it writes its backup: a blob a Stop moved whole, and in
    /// Overwrite everything the deleted file, stripped. Then it removes the
    /// waiting folder and every shard folder the delete emptied.
    #[test]
    fn a_close_erases_what_waits_before_its_backup_and_leaves_no_empty_folder() {
        for mode in [DeleteMode::All, DeleteMode::Keys] {
            let (_tmp, root) = open_vault_overwriting(mode);
            backups_on(&root);
            fs_write_file(&root, "notes", "/a.bin", &patterned(CHUNK + 300, 1)).unwrap();
            let node = node_of(&root, "a.bin");
            fs_delete(&root, "notes", &["/a.bin".into()], None).unwrap();
            let stripped = erasing(&root).join(format!("{}.blob", node.as_file().unwrap().0));
            assert_eq!(stripped.host_exists(), mode == DeleteMode::All, "{mode:?}");
            let whole = erasing(&root).join(format!("{}.blob", uuid::Uuid::new_v4()));
            crate::host_fs::create_dir_all(erasing(&root)).unwrap();
            crate::host_fs::write(&whole, patterned(9000, 2)).unwrap();
            let mut seen = vec![keep_file(&whole)];
            if mode == DeleteMode::All {
                seen.push(keep_file(&stripped));
            }
            let checked = Rc::new(Cell::new(false));
            let at_backup = Rc::clone(&checked);
            let waiting = erasing(&root);
            at_close_backup(move || {
                assert!(!waiting.host_exists());
                for item in &seen {
                    let bytes = item.read();
                    assert!(bytes.iter().all(|byte| *byte == 0));
                }
                at_backup.set(true);
            });
            close_vault(&root, "notes").unwrap();
            assert!(checked.get(), "{mode:?}: erased before the backup");
            assert!(!list_backups(&root, "notes").unwrap().is_empty());
            let data = root.vault_store_dir("notes").unwrap().join("data");
            for shard in crate::host_fs::read_dir(&data).unwrap() {
                let shard = shard.unwrap().path();
                assert!(crate::host_fs::read_dir(&shard).unwrap().next().is_some());
            }
        }
    }

    /// A normal close in a mode that overwrites overwrites the dead spans of
    /// an edited file: the old piece and the older record are zeros, and the
    /// file reads. Don't overwrite leaves them, and its close empties the
    /// list. The next open of a tree whose every span was overwritten empties
    /// its list too.
    #[test]
    fn a_normal_close_overwrites_the_dead_spans_an_edit_left() {
        for mode in [DeleteMode::Keys, DeleteMode::All, DeleteMode::None] {
            let (_tmp, root) = open_vault_overwriting(mode);
            let edited = Edited::new(&root);
            assert!(rewritten(&root).contains(&edited.id));
            let seen = keep_file(&edited.blob);
            close_vault(&root, "notes").unwrap();
            let after = seen.read();
            assert_eq!(
                edited.spans_overwritten(&after),
                mode.overwrites(),
                "{mode:?}"
            );
            let recorded = load_vault_persistence(vault_dir(&root))
                .unwrap()
                .unwrap()
                .spans_overwritten_save;
            assert_eq!(recorded.is_some(), mode.overwrites(), "{mode:?}");

            open_vault(&root, "notes", PW).unwrap();
            assert!(rewritten(&root).is_empty(), "{mode:?}");
            assert!(edited.reads(&root));
            close_vault(&root, "notes").unwrap();
        }
    }

    /// Close now removes what waits with no overwrite and leaves the dead
    /// spans, whose list it keeps sealed. The next normal close overwrites
    /// them, and the file reads.
    #[test]
    fn close_now_removes_what_waits_and_leaves_the_spans_to_the_next_close() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        let item = erasing(&root).join(format!("{}.blob", uuid::Uuid::new_v4()));
        crate::host_fs::create_dir_all(erasing(&root)).unwrap();
        crate::host_fs::write(&item, patterned(9000, 3)).unwrap();
        let item_seen = keep_file(&item);
        let edited = Edited::new(&root);
        let blob_seen = keep_file(&edited.blob);
        let before = blob_seen.read();

        close_vault_now(&root, "notes").unwrap();
        assert!(!item.host_exists());
        assert_eq!(item_seen.read(), patterned(9000, 3));
        assert!(!erasing(&root).host_exists());
        let after = blob_seen.read();
        assert_eq!(after[..before.len()], before[..]);

        open_vault(&root, "notes", PW).unwrap();
        assert!(rewritten(&root).contains(&edited.id));
        close_vault(&root, "notes").unwrap();
        assert!(edited.spans_overwritten(&blob_seen.read()));
        open_vault(&root, "notes", PW).unwrap();
        assert!(edited.reads(&root));
        close_vault(&root, "notes").unwrap();
    }

    /// A crash keeps the sealed list, and the blob it left with chunks after
    /// its last record gets a record at the next normal close, which then
    /// overwrites its dead spans.
    #[test]
    fn the_rewritten_list_survives_a_crash_and_the_next_close_overwrites_the_spans() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        let edited = Edited::new(&root);
        let seen = keep_file(&edited.blob);
        assert!(abandon_session(&vault_dir(&root)));

        open_vault(&root, "notes", PW).unwrap();
        assert!(rewritten(&root).contains(&edited.id));
        close_vault(&root, "notes").unwrap();
        assert!(edited.spans_overwritten(&seen.read()));
        open_vault(&root, "notes", PW).unwrap();
        assert!(edited.reads(&root));
        close_vault(&root, "notes").unwrap();
    }

    /// An erase that fails keeps its item, the backup is written all the
    /// same, and the next close erases it.
    #[test]
    fn a_failed_erase_keeps_the_item_for_the_next_close_and_the_backup_is_written() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::All);
        backups_on(&root);
        fs_write_file(&root, "notes", "/a.bin", &patterned(5000, 5)).unwrap();
        let node = node_of(&root, "a.bin");
        fs_delete(&root, "notes", &["/a.bin".into()], None).unwrap();
        let item = erasing(&root).join(format!("{}.blob", node.as_file().unwrap().0));
        assert!(item.host_exists());

        super::super::erase::fail_batch_flushes(1);
        close_vault(&root, "notes").unwrap();
        assert!(item.host_exists());
        assert!(!list_backups(&root, "notes").unwrap().is_empty());

        open_vault(&root, "notes", PW).unwrap();
        close_vault(&root, "notes").unwrap();
        assert!(!erasing(&root).host_exists());
    }

    /// The file id of every file with data of the open vault `notes`.
    fn file_ids(root: &DataFolder) -> BTreeSet<String> {
        with_open_session(&vault_dir(root), |session| {
            Ok(session
                .index
                .nodes()
                .iter()
                .filter_map(VaultNode::as_file)
                .filter(|(_, size, _)| *size > 0)
                .map(|(id, _, _)| id.to_string())
                .collect())
        })
        .unwrap()
    }

    fn store(root: &DataFolder) -> PathBuf {
        root.vault_store_dir("notes").unwrap()
    }

    /// Where the blob of `id` sits in the positions list of `notes`, as its
    /// JSON reads: `{"runs": [...]}` or `{"old": true}`.
    fn place_of(root: &DataFolder, id: &str) -> serde_json::Value {
        let list = crate::host_fs::read(store(root).join(POSITIONS_FILE_NAME)).unwrap();
        let list: serde_json::Value = serde_json::from_slice(&list).unwrap();
        list["blobs"][id].clone()
    }

    /// An open whose tree has no positions list of its own follows a session
    /// that ended in a crash: every file joins the rewritten list, also once
    /// Remove cleared the crash record, and the next normal close overwrites
    /// the piece that session wrote past the sealed index. Don't overwrite
    /// leaves the piece, and its close empties the list.
    #[test]
    fn an_open_with_no_list_for_its_tree_notes_every_file_rewritten() {
        for mode in [DeleteMode::Keys, DeleteMode::All, DeleteMode::None] {
            let (_tmp, root) = open_vault_overwriting(mode);
            fs_write_file(&root, "notes", "/a.bin", &patterned(3 * CHUNK, 1)).unwrap();
            fs_write_file(&root, "notes", "/b.txt", b"small").unwrap();
            close_vault(&root, "notes").unwrap();
            open_vault(&root, "notes", PW).unwrap();
            assert!(rewritten(&root).is_empty(), "{mode:?}: its list matched");
            let blob = blob_of(&root, &node_of(&root, "a.bin"));
            let sealed = crate::host_fs::symlink_metadata(&blob).unwrap().len();
            fs_write_range(&root, "notes", "/a.bin", 10, b"never sealed").unwrap();
            let written = crate::host_fs::symlink_metadata(&blob).unwrap().len();
            assert!(written > sealed);
            let seen = keep_file(&blob);
            assert!(abandon_session(&vault_dir(&root)));
            crate::vault::remove_plain_leftover(&root, "notes", &test_job_id()).unwrap();

            open_vault(&root, "notes", PW).unwrap();
            assert_eq!(rewritten(&root), file_ids(&root), "{mode:?}");
            close_vault(&root, "notes").unwrap();
            let after = seen.read();
            assert_eq!(
                zeros(&after, sealed, written),
                mode.overwrites(),
                "{mode:?}"
            );
            open_vault(&root, "notes", PW).unwrap();
            assert!(rewritten(&root).is_empty(), "{mode:?}");
            let read = fs_read_range(&root, "notes", "/a.bin", 0, 3 * CHUNK).unwrap();
            assert_eq!(read, patterned(3 * CHUNK, 1), "{mode:?}");
            close_vault(&root, "notes").unwrap();
        }
    }

    /// An open that cannot take the positions list out counts as one whose
    /// list did not match: in a mode that overwrites it notes every file
    /// rewritten, and it seals at once, so the list left on the disk no
    /// longer matches, and a crash before any other seal still leaves the
    /// next open noting every file.
    #[test]
    fn an_open_that_cannot_take_the_list_out_seals_so_it_stops_matching() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        fs_write_file(&root, "notes", "/a.bin", &patterned(CHUNK, 1)).unwrap();
        close_vault(&root, "notes").unwrap();
        let list = store(&root).join(POSITIONS_FILE_NAME);
        let kept = crate::host_fs::read(&list).unwrap();
        super::super::positions::fail_removal();
        open_vault(&root, "notes", PW).unwrap();
        assert_eq!(
            crate::host_fs::read(&list).unwrap(),
            kept,
            "the list stayed"
        );
        let all = file_ids(&root);
        assert_eq!(rewritten(&root), all);

        assert!(abandon_session(&vault_dir(&root)));
        crate::vault::remove_plain_leftover(&root, "notes", &test_job_id()).unwrap();
        open_vault(&root, "notes", PW).unwrap();
        assert_eq!(rewritten(&root), all);
        close_vault(&root, "notes").unwrap();
    }

    /// The create writes the positions list for its first index, every open
    /// takes it out before it writes anything, and every close writes it
    /// again, for the index it sealed, after its erase step and before its
    /// backup, which carries it.
    #[test]
    fn the_positions_list_lives_from_each_close_to_the_next_open() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        let list = store(&root).join(POSITIONS_FILE_NAME);
        assert!(!list.host_exists(), "the open took it out");
        backups_on(&root);
        fs_write_file(&root, "notes", "/a.bin", &patterned(2 * CHUNK, 2)).unwrap();
        let id = node_of(&root, "a.bin").as_file().unwrap().0.to_string();
        let checked = Rc::new(Cell::new(false));
        let at_backup = Rc::clone(&checked);
        let in_store = store(&root);
        at_close_backup(move || {
            assert!(super::super::positions::read_in(&in_store).is_some());
            at_backup.set(true);
        });
        close_vault(&root, "notes").unwrap();
        assert!(checked.get(), "written before the backup");
        let listed = super::super::positions::read_in(&store(&root)).unwrap();
        assert_eq!(listed.runs_of(&id), Some(&[KEY_COPY_LEN][..]));

        let zip = list_backups(&root, "notes").unwrap()[0].path.clone();
        let mut archive = zip::ZipArchive::new(std::fs::File::open(&zip).unwrap()).unwrap();
        let mut carried = Vec::new();
        std::io::Read::read_to_end(
            &mut archive
                .by_name(&format!("notes/store/{POSITIONS_FILE_NAME}"))
                .unwrap(),
            &mut carried,
        )
        .unwrap();
        assert_eq!(carried, crate::host_fs::read(&list).unwrap());
        assert!(super::super::zip_io::store_zip_ranges(&zip).is_some());

        // A new vault's list names its first index.
        let (_other, fresh) = crate::test_support::data_folder_with(&[]);
        crate::vault::create_vault(
            &fresh,
            crate::test_support::quiet_settings("notes", "Notes"),
            PW,
            crate::test_support::FAST_KDF,
        )
        .unwrap();
        assert!(super::super::positions::read_in(&store(&fresh)).is_some());
    }

    /// Close now writes the list with every blob of the rewritten list
    /// marked `old`, and a normal close marks `old` a blob whose record it
    /// could not write. Don't overwrite marks nothing.
    #[test]
    fn close_now_and_a_failed_record_mark_blobs_old_and_dont_overwrite_marks_none() {
        for mode in [DeleteMode::Keys, DeleteMode::None] {
            let (_tmp, root) = open_vault_overwriting(mode);
            let edited = Edited::new(&root);
            close_vault_now(&root, "notes").unwrap();
            let place = place_of(&root, &edited.id);
            assert_eq!(place["old"] == true, mode.overwrites(), "{mode:?}: {place}");

            let (_tmp, root) = open_vault_overwriting(mode);
            fs_write_file(&root, "notes", "/a.bin", &patterned(CHUNK, 3)).unwrap();
            let id = node_of(&root, "a.bin").as_file().unwrap().0.to_string();
            fs_write_range(&root, "notes", "/a.bin", CHUNK, &patterned(CHUNK, 4)).unwrap();
            assert!(rewritten(&root).is_empty(), "an append replaces no piece");
            crate::store::fail_record_appends(1);
            close_vault(&root, "notes").unwrap();
            let place = place_of(&root, &id);
            assert_eq!(place["old"] == true, mode.overwrites(), "{mode:?}: {place}");
        }
    }

    /// A close whose record swap cannot write, as on a drive with no room
    /// left, still finishes: the blob is cut back to its length with its old
    /// record, the positions list marks it `old`, and the file reads as it
    /// was saved.
    #[test]
    fn a_close_whose_record_swap_cannot_write_still_finishes() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        let (body, blob) = padded_file(&root);
        let id = node_of(&root, "big.bin").as_file().unwrap().0.to_string();
        let len = crate::host_fs::symlink_metadata(&blob).unwrap().len();
        fs_write_range(&root, "notes", "/big.bin", 10, b"edited").unwrap();
        crate::store::fail_record_writes(1);
        close_vault(&root, "notes").unwrap();
        assert_eq!(crate::store::fail_record_writes(0), 0, "the close swapped");
        assert_eq!(crate::host_fs::symlink_metadata(&blob).unwrap().len(), len);
        assert_eq!(place_of(&root, &id)["old"], true);
        open_vault(&root, "notes", PW).unwrap();
        let read = fs_read_range(&root, "notes", "/big.bin", 0, 100).unwrap();
        let mut want = body[..100].to_vec();
        want[10..16].copy_from_slice(b"edited");
        assert_eq!(read, want);
        close_vault(&root, "notes").unwrap();
    }

    /// A file of 80 full pieces, closed: its blob ends half a MiB below a
    /// Padmé length, so its filler holds one slot, and an edit's piece goes
    /// there, before the record. Returns what it holds and its blob, with the
    /// vault open.
    fn padded_file(root: &DataFolder) -> (Vec<u8>, PathBuf) {
        let body = patterned(80 * CHUNK, 9);
        crate::vault::fs_write_from_reader(root, "notes", "/big.bin", &mut body.as_slice())
            .unwrap();
        close_vault(root, "notes").unwrap();
        open_vault(root, "notes", PW).unwrap();
        let blob = blob_of(root, &node_of(root, "big.bin"));
        (body, blob)
    }

    fn ends_with_a_record(blob: &std::path::Path) -> bool {
        let mut file = std::fs::File::open(blob).unwrap();
        let len = file.metadata().unwrap().len();
        crate::store::newest_record(&mut file, len).is_some()
    }

    /// The newest record of `big.bin`'s blob holds the entry of the open tree.
    fn record_is_current(root: &DataFolder) -> bool {
        let node = node_of(root, "big.bin");
        let id = node.as_file().unwrap().0;
        let keys = with_open_session(&vault_dir(root), |session| Ok(session.keys.clone())).unwrap();
        crate::store::read_record(&blob_of(root, &node), id, &keys, false)
            .is_some_and(|record| record.node.kind == node.kind)
    }

    /// `big.bin` comes back as `body` from its blob alone, both index files
    /// lost. Closes the vault.
    fn rebuilds_as(root: &DataFolder, body: &[u8]) {
        close_vault(root, "notes").unwrap();
        let index = store(root).join(crate::store::INDEX_DIR_NAME);
        for name in [
            crate::store::INDEX_FILE_NAME,
            crate::store::INDEX_COPY_FILE_NAME,
        ] {
            crate::host_fs::write(index.join(name), b"torn").unwrap();
        }
        crate::vault::rebuild_vault(root, "notes", PW, &test_job_id()).unwrap();
        open_vault(root, "notes", PW).unwrap();
        for offset in (0..body.len() as u64).step_by(INLINE as usize) {
            let len = INLINE.min(body.len() as u64 - offset);
            let read = fs_read_range(root, "notes", "/big.bin", offset, len).unwrap();
            assert!(read == body[offset as usize..(offset + len) as usize]);
        }
        close_vault(root, "notes").unwrap();
    }

    /// A session that crashed after it sealed an edit left the blob's record
    /// naming the piece the edit replaced. The next normal close writes a
    /// record of the file as it is before it overwrites that piece, so a
    /// rebuild still finds every piece. Don't overwrite writes it too.
    #[test]
    fn a_close_after_a_crash_records_an_edit_before_it_overwrites_the_old_piece() {
        for mode in [DeleteMode::Keys, DeleteMode::None] {
            let (_tmp, root) = open_vault_overwriting(mode);
            let (mut body, blob) = padded_file(&root);
            let seen = keep_file(&blob);
            fs_write_range(&root, "notes", "/big.bin", 10, b"edited").unwrap();
            fs_flush(&root, "notes").unwrap();
            body[10..16].copy_from_slice(b"edited");
            assert!(ends_with_a_record(&blob), "the piece went before it");
            assert!(!record_is_current(&root));
            assert!(abandon_session(&vault_dir(&root)));

            open_vault(&root, "notes", PW).unwrap();
            close_vault(&root, "notes").unwrap();
            assert_eq!(
                zeros(&seen.read(), KEY_COPY_LEN, KEY_COPY_LEN + SPACING),
                mode.overwrites(),
                "{mode:?}"
            );
            open_vault(&root, "notes", PW).unwrap();
            assert!(record_is_current(&root), "{mode:?}");
            rebuilds_as(&root, &body);
        }
    }

    /// A close that cannot write a blob's record leaves the pieces its old
    /// one names. The next normal close writes the record, then overwrites
    /// them.
    #[test]
    fn a_blob_whose_record_failed_keeps_its_dead_spans_until_a_close_records_it() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        let (mut body, blob) = padded_file(&root);
        let seen = keep_file(&blob);
        let old_piece = || zeros(&seen.read(), KEY_COPY_LEN, KEY_COPY_LEN + SPACING);
        fs_write_range(&root, "notes", "/big.bin", 10, b"edited").unwrap();
        body[10..16].copy_from_slice(b"edited");
        crate::store::fail_record_writes(1);
        close_vault(&root, "notes").unwrap();
        assert_eq!(crate::store::fail_record_writes(0), 0, "the record failed");
        assert!(!old_piece());

        open_vault(&root, "notes", PW).unwrap();
        assert!(!record_is_current(&root));
        close_vault(&root, "notes").unwrap();
        assert!(old_piece());
        open_vault(&root, "notes", PW).unwrap();
        assert!(record_is_current(&root));
        assert!(rewritten(&root).is_empty());
        rebuilds_as(&root, &body);
    }

    /// A file that only grew before a crash, which replaced no piece, gets a
    /// record of its new size at the next normal close, in every mode.
    #[test]
    fn a_close_after_a_crash_records_a_file_that_grew() {
        for mode in [DeleteMode::Keys, DeleteMode::None] {
            let (_tmp, root) = open_vault_overwriting(mode);
            let (mut body, _) = padded_file(&root);
            let more = patterned(2 * CHUNK, 5);
            fs_write_range(&root, "notes", "/big.bin", body.len() as u64, &more).unwrap();
            body.extend_from_slice(&more);
            fs_flush(&root, "notes").unwrap();
            assert!(rewritten(&root).is_empty(), "an append replaces no piece");
            assert!(abandon_session(&vault_dir(&root)));

            open_vault(&root, "notes", PW).unwrap();
            close_vault(&root, "notes").unwrap();
            open_vault(&root, "notes", PW).unwrap();
            assert!(record_is_current(&root), "{mode:?}");
            rebuilds_as(&root, &body);
        }
    }

    /// A record a close could not write waits through Close now, which writes
    /// none of them, for the next normal close, in every mode.
    #[test]
    fn close_now_keeps_a_record_that_failed_for_the_next_close() {
        for mode in [DeleteMode::Keys, DeleteMode::None] {
            let (_tmp, root) = open_vault_overwriting(mode);
            let (mut body, _) = padded_file(&root);
            fs_write_range(&root, "notes", "/big.bin", 10, b"edited").unwrap();
            body[10..16].copy_from_slice(b"edited");
            crate::store::fail_record_writes(1);
            close_vault(&root, "notes").unwrap();
            assert_eq!(crate::store::fail_record_writes(0), 0, "the record failed");
            open_vault(&root, "notes", PW).unwrap();
            close_vault_now(&root, "notes").unwrap();

            open_vault(&root, "notes", PW).unwrap();
            assert!(!record_is_current(&root), "{mode:?}");
            close_vault(&root, "notes").unwrap();
            open_vault(&root, "notes", PW).unwrap();
            assert!(record_is_current(&root), "{mode:?}");
            assert!(rewritten(&root).is_empty(), "{mode:?}");
            rebuilds_as(&root, &body);
        }
    }

    /// A new blob whose record failed gets one at the next normal close.
    #[test]
    fn a_new_blob_whose_record_failed_gets_one_at_the_next_close() {
        for mode in [DeleteMode::Keys, DeleteMode::None] {
            let (_tmp, root) = open_vault_overwriting(mode);
            crate::store::fail_record_writes(1);
            fs_write_file(&root, "notes", "/big.bin", b"small").unwrap();
            assert_eq!(crate::store::fail_record_writes(0), 0, "the record failed");
            let blob = blob_of(&root, &node_of(&root, "big.bin"));
            assert!(!ends_with_a_record(&blob));
            close_vault(&root, "notes").unwrap();
            open_vault(&root, "notes", PW).unwrap();
            assert!(record_is_current(&root), "{mode:?}");
            rebuilds_as(&root, b"small");
        }
    }

    /// A piece the drive stopped part way is cut off the blob, which still
    /// ends with its record, and the file reads as it was.
    #[test]
    fn a_piece_cut_short_leaves_the_blob_ending_with_its_record() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        let edited = Edited::new(&root);
        close_vault(&root, "notes").unwrap();
        open_vault(&root, "notes", PW).unwrap();
        let len = crate::host_fs::symlink_metadata(&edited.blob)
            .unwrap()
            .len();
        // Past every free slot of the blob: two whole pieces at its end.
        for (offset, data) in [
            (LARGE, patterned(2 * CHUNK, 7)),
            (CHUNK, patterned(CHUNK, 8)),
            (2 * CHUNK + 5, b"part of a piece".to_vec()),
        ] {
            crate::store::fail_piece_writes(1);
            fs_write_range(&root, "notes", "/a.bin", offset, &data).unwrap_err();
            assert!(ends_with_a_record(&edited.blob), "{offset}");
            assert_eq!(
                crate::host_fs::symlink_metadata(&edited.blob)
                    .unwrap()
                    .len(),
                len
            );
        }
        assert!(edited.reads(&root));
        close_vault(&root, "notes").unwrap();
    }

    /// The save Back up first writes carries the list of the tree it saved.
    #[test]
    fn back_up_first_carries_the_positions_list() {
        let (_tmp, root) = open_vault_overwriting(DeleteMode::Keys);
        fs_write_file(&root, "notes", "/a.bin", &patterned(CHUNK, 5)).unwrap();
        close_vault(&root, "notes").unwrap();
        let changed = crate::vault::change_vault_password(
            &root,
            "notes",
            PW,
            b"next-pass-ok",
            true,
            &test_job_id(),
        )
        .unwrap();
        let name = changed.backup.unwrap();
        let zip = crate::paths::default_backup_folder(&vault_dir(&root))
            .join("saves")
            .join(name);
        assert!(super::super::zip_io::store_zip_ranges(&zip).is_some());
    }
}
