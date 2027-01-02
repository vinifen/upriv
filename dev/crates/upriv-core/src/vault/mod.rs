//! Vault domain: list / create / open / close (SDD §4.2 `vault/`).
//!
//! Daemon and UI adapters call into this module; they must not reimplement vault I/O.

use crate::host_fs::HostFsQuery;
mod archive_import;
mod backup;
mod backup_delete;
mod backup_folder;
mod backup_meta;
mod carried_backups;
mod carried_settings;
mod closed_store;
mod create;
mod data_folder;
mod data_folder_delete;
mod data_folder_export;
mod delete;
mod erase;
mod export;
mod export_folder;
mod files_zip;
mod folder_names;
mod folder_status;
mod folder_vault;
mod found_vault;
pub(crate) mod fs;
mod header_commit;
mod import;
mod import_into;
mod import_job;
pub(crate) mod import_line;
mod import_names;
mod import_probe;
mod import_slots;
mod kdf_change;
mod key_pass;
mod lost_data;
mod lost_sessions;
mod lost_writes;
pub use lost_sessions::activation;
mod meta_folder;
mod named_folders;
pub(crate) mod new_files;
mod open_close;
mod os_import;
mod package;
mod partial;
mod password_change;
mod persistence;
mod plain;
mod plain_zip;
mod positions;
mod rebuild;
mod recover_dir;
pub(crate) use recover_dir::{idle_store, readable_store};
mod release;
mod rename;
mod seven_zip;
mod seven_zip_pack;
mod storage_change;
mod taken_names;
mod unfinished;
mod unlocked_destination;
mod unlocked_folder;
mod unlocked_trust;
mod unread;
mod vault_source;
mod welcome;
pub(crate) mod wipe;
mod zip_io;

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

use crate::error::{Result, UprivError};
use crate::paths::listing::folders_through;
use crate::paths::DataFolder;
use crate::runtime_state::{sweep_stale_mount_leaves, vault_is_live, RecordedSession};
use crate::session::{is_letting_go, is_vault_closing_at, is_vault_open_at};
use crate::settings::tolerant::FileKind;
use crate::settings::vault_settings::{load_vault_settings, VaultSettings};
use crate::store::{
    content_hash_hex, probe_header, KdfCost, PasswordChangeState, VaultStorageMode,
};

pub use archive_import::ArchiveAnswers;
pub use backup::{
    back_up_now, backup_folder_in_use, backup_folder_list, backup_folders, backup_preview,
    export_backups, follow_vault_rename, forget_backup_folder, list_backups, move_backups,
    pin_backup, rename_backup, BackedUp, BackupDeletingEntry, BackupEntry, BackupFolder,
    BackupFolderDevice, BackupFolderInUse, BackupFolderListing, BackupFolders, BackupNameRoom,
    BackupPreview, BackupSkip, FollowedRename, BACKUP_NAME_MAX_CHARS,
};
pub use backup_delete::{delete_backups, BackupDeleteOutcome};
pub use carried_settings::CarriedVaultSettings;
pub(crate) use create::vault_folder_is_free;
pub use create::{create_vault, create_vault_as_job};
pub use data_folder::{
    apply_data_folder, data_folder_status, data_folder_view, enter_choice, returned_data_folder,
    search_data_folder, waits_for_data_folder, DataFolderApplied, DataFolderApply,
    DataFolderDetails, DataFolderReturned, DataFolderSearch, DataFolderStatus, DataFolderView,
};
pub(crate) use data_folder_delete::mark::DELETING_MARK_FILE;
pub use data_folder_delete::{
    data_folder_backup_trees, data_folder_delete_probe, delete_data_folder,
    DataFolderDeleteOutcome, DataFolderDeleteProbe,
};
#[cfg(test)]
pub(crate) use data_folder_export::export_data_folder_at;
pub use data_folder_export::{
    data_folder_backup_preview, export_data_folder, DataFolderExport, DataFolderExportInclude,
};
pub use delete::{delete_vault, OutsideBackups, VaultDeleteOutcome};
pub use erase::DeleteMode;
pub use export::{
    export_logical_seven_zip, export_plain_zip, export_store_zip, BackupScope, StoreExportInclude,
};
pub use export_folder::ExportedFile;
pub use files_zip::import_logical_files_zip_path;
pub use folder_names::{FolderNameStatus, NameLock, UnchangedName};
pub use folder_status::{device_trees, folder_status, FolderDetails, FolderStatus, StatusList};
pub(crate) use folder_status::{name_app_folders, name_vault_folders};
pub use fs::{
    fs_create_file, fs_create_folder, fs_delete, fs_ensure_folder, fs_import_from_os_path, fs_list,
    fs_mkdir, fs_move, fs_os_path, fs_preview_fits, fs_problems, fs_read_file, fs_read_range,
    fs_rename, fs_search, fs_stat, fs_tree_revision, fs_truncate, fs_unclaimed_delete,
    fs_unclaimed_list, fs_unclaimed_put_back, fs_write_file, fs_write_from_reader, fs_write_range,
    FsDeleted, FsListing, FsMoved, FsProblems, FsSearch, FsStat, ImportedFile, OsFolder,
    PreviewFit, PreviewKind, UnclaimedFile, UnclaimedItem,
};
pub use import::{import_store, ImportedStore};
pub use import_into::{import_into_vault, ImportedInto};
pub use import_job::{ImportEnd, ImportedVault};
pub use import_probe::{
    probe_import_folder, probe_import_zip, ImportNote, ImportProbe, ImportProbeKind,
};
pub use kdf_change::{change_vault_kdf, KdfChangeResult};
pub use key_pass::{
    update_blobs, vault_key_status, BlobsUpdate, Checks, KeyCopies, KeyStatus, Sizes,
};
pub(crate) use lost_sessions::{active_data_folder_root, mark_data_folder_entered};
#[cfg(test)]
pub(crate) use lost_sessions::{data_folder_entered, forget_data_folder_in_use};
pub use lost_sessions::{
    end_lost_sessions, give_up_data_folder, leave_lost_data_folder, DataFolderGivenUp,
};
pub use meta_folder::{CarriedSettings, ExportInclude, ImportExtras};
pub use open_close::{
    close_all_vaults, close_all_vaults_now, close_state, close_vault, close_vault_auto,
    close_vault_now, hurry_close, hurry_quit, open_vault, open_vault_as_job, wait_for_previous_app,
    CloseBackupReason, CloseState, CloseVaultOutcome, StorageReset, VaultOpened,
};
#[cfg(test)]
pub(crate) use os_import::ingest_import_reader;
pub use os_import::{
    abort_import_vault, finish_import_session, import_logical_os_path, import_room,
    ingest_import_file, open_import_session, BlockedItems, ChosenItem, ImportUnreadable,
};
pub use partial::{hurry_partials, saf_cleanup_pending, wait_for_partials};
pub use password_change::{
    change_vault_password, finish_password_change, PasswordChangeFinishResult, PasswordChangeResult,
};
pub(crate) use persistence::forget_device_records;
pub use persistence::{load_vault_persistence, PersistenceSkipped, VaultPersistence};
pub(crate) use persistence::{persistence_path, PERSISTENCE_FORMAT_VERSION};
pub(crate) use plain::{
    ensure_no_leftover, purge_recent_async, stop_sync as stop_plain_sync, PlainSession,
};
pub use plain::{
    plain_held_answer, plain_leftover, plain_record_forget, plain_send, plain_status, plain_sync,
    plain_unsend, remove_plain_leftover, set_plain_observer, PlainCloseSummary, PlainFolderClass,
    PlainHeldFiles, PlainKeptReason, PlainKeptWarning, PlainLeftover, PlainObserver,
    PlainRecordState, PlainRecordTarget, PlainRecordView, PlainStatus, PlainSyncReport,
    PlainTotals, PlainUnsend, PlainWipe,
};
pub use rebuild::{rebuild_vault, VaultRebuild};
pub use rename::{rename_vault, VaultRenameResult};
pub use seven_zip::{import_logical_seven_zip_path, probe_logical_seven_zip_path};
pub use seven_zip_pack::seven_zip_export_available;
pub use storage_change::{change_vault_storage, StorageChangeResult};
pub use taken_names::{taken_names, vaults_lost_to_letters};
pub use unfinished::sweep_unfinished;
pub use unlocked_destination::{unlocked_destination, UnlockedDestination};
pub use unlocked_folder::{
    attach_unlocked_folder, attach_unlocked_folder_with_decision, unlocked_folder_info,
    AttachAnswer, AttachDecision, UnlockedFolderInfo,
};
pub(crate) use unlocked_folder::{
    folders_in_use, refuse_folders_in_use, release_unlocked_upriv_folder,
};
pub use unlocked_trust::UnlockedFolderConfirm;
pub use welcome::{VaultWelcome, WELCOME_FILE_MAX_BYTES, WELCOME_README_LOGICAL_PATH};
pub(crate) use zip_io::StoreEnvelope;

/// What the vault's files hold, in bytes, as its index counts them: the
/// files only, not the store's own entries.
pub(crate) fn files_bytes(index: &crate::store::VaultIndex) -> u64 {
    index
        .nodes()
        .iter()
        .filter(|node| !crate::store::is_reserved_logical(&node.path))
        .filter_map(|node| node.as_file().map(|(_, size, _)| size))
        .fold(0u64, u64::saturating_add)
}

/// Wire DTO for `vault_list`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultListItem {
    pub id: String,
    pub display_name: String,
    /// Beside closed: `open`, `recovery` (the person has something to settle
    /// before or at the unlock: a plain-text folder of this device on record,
    /// a password change, a cut-off import (`import_unfinished`), or a store
    /// with no header that reads), `deleting` (a delete
    /// started, or a vault whose create or store copy was cut off, which the
    /// launch sweep removes), `creating` (a create or a store copy still
    /// makes it), or `importing` (an import fills it: one that made it, from
    /// its unlock on, or one into the vault as it is).
    pub session: Option<&'static str>,
    /// The row is closed, and the vault was not locked by Upriv the last time:
    /// its session is on record as open and nothing holds it (a crash, a kill,
    /// a power cut), or its `store/` is not the one the last close left. The
    /// unlock window says so. The store is sealed after every change, so there
    /// is nothing to settle.
    pub unclean_close: bool,
    pub storage_mode: VaultStorageMode,
    pub order: i64,
    pub hidden: bool,
    /// When the vault was last open: its unlock while it is open, its last
    /// lock otherwise.
    pub last_accessed_at: Option<String>,
    /// The unlock effort the header states in the clear; `None` when no
    /// header file reads, or its cost is not one Upriv opens with.
    pub kdf: Option<KdfCost>,
    /// Keys the header holds: one in a steady vault, more while files wait
    /// on earlier keys.
    pub key_count: usize,
    /// A password change pending or not finished, read from the header in
    /// the clear. Either makes the row `recovery`: a pending one opens with
    /// the new password, and an unfinished one waits for Finish.
    pub password_change: PasswordChangeState,
    /// The row is `deleting` and no delete of it runs in this process: one
    /// that a quit or a crash stopped, which Continue goes on with.
    pub delete_unfinished: bool,
    /// The mode a delete that started goes on with, while `[deleting]` is in
    /// its `vault_settings.toml`.
    pub delete_mode: Option<DeleteMode>,
    /// The row is `recovery` because an error after files got in, a quit, or
    /// a crash cut off the import that filled it: an unlock keeps the files
    /// it got in.
    pub import_unfinished: bool,
    /// A plaintext folder from an earlier session waits to be removed. Its
    /// folder path, mode, and name are locked until then.
    pub plain_leftover: bool,
    /// Plain-text folders of this vault on record: this device's leftover,
    /// one on a drive that is away, and other devices'.
    pub plain_records: Vec<PlainRecordView>,
    /// A plain-text record of this vault does not read: no device can tell
    /// where its folder is, so the vault does not unlock until the person
    /// forgets it.
    pub plain_record_unreadable: bool,
    /// Zips of this vault are recorded in folders outside the data folder.
    /// Read from the vault's own files, with no drive access.
    pub outside_backups: bool,
    /// The vault's Overwriting setting (`[security] overwrite`): the mode
    /// the Delete vault window starts on, and the one the Backups window's
    /// delete goes by.
    pub overwrite: DeleteMode,
    /// Running core job id when `session` is `creating` or `importing`, so a
    /// window that did not start it (e.g. after a reload) can still watch
    /// progress and stop it.
    pub active_job: Option<String>,
    /// A file this vault needs that a newer Upriv wrote: its `vault_settings.toml`,
    /// its `persistence.json`, a header file, or `state.json`. The vault
    /// then needs a newer Upriv: a locked row offers only Info, and an
    /// unlocked one keeps its lock.
    pub too_new: Option<FileKind>,
}

/// One vault under a data folder (scan row before session/header enrichment).
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct VaultListEntry {
    pub id: String,
    pub display_name: String,
    pub order: i64,
    pub hidden: bool,
    pub storage_mode: VaultStorageMode,
    /// Absolute path to `vaults/<id>/`.
    pub vault_dir: PathBuf,
    pub settings: VaultSettings,
    /// A newer Upriv wrote the vault's `vault_settings.toml`: `settings` holds the
    /// defaults, with the folder's name as its id and name.
    pub settings_too_new: bool,
}

impl VaultListEntry {
    fn of(vault_dir: PathBuf, settings: VaultSettings) -> Self {
        Self {
            id: settings.vault.id.clone(),
            display_name: settings.vault.display_name.clone(),
            order: settings.vault.order,
            hidden: settings.vault.hidden,
            storage_mode: settings.storage_mode(),
            vault_dir,
            settings,
            settings_too_new: false,
        }
    }

    /// The row of a vault whose `vault_settings.toml` a newer Upriv wrote: its name,
    /// mode, and marks stay unread, and the folder's name stands for both
    /// its id and its name.
    fn too_new(vault_dir: PathBuf) -> Option<Self> {
        let id = vault_dir.file_name()?.to_str()?.to_string();
        let settings = crate::settings::vault_settings::default_recovered_settings(id.clone(), id);
        Some(Self {
            settings_too_new: true,
            ..Self::of(vault_dir, settings)
        })
    }
}

/// List vaults under `root` by scanning `.upriv/vaults/*/vault_settings.toml`.
///
/// A folder whose `vault_settings.toml` does not load comes back when that is safe
/// ([`recover_dir`]): renamed outside Upriv, or with a missing or broken
/// `vault_settings.toml`. Any other folder is skipped and logged.
/// Sort is by `[vault].order` ascending, then `display_name` (casefold), then `id`
/// (casefold) for a stable tie-break.
pub(crate) fn list_vault_entries(root: &DataFolder) -> Result<Vec<VaultListEntry>> {
    // Listed before any recovery rename, so a renamed folder is never visited
    // twice in one scan.
    let dirs = folders_through(&root.vaults_dir())?;

    let mut entries = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    for vault_dir in dirs {
        match load_vault_settings(&vault_dir) {
            Ok(settings) => {
                if seen_ids.insert(settings.vault.id.clone()) {
                    entries.push(VaultListEntry::of(vault_dir, settings));
                }
            }
            Err(UprivError::FileTooNew { .. }) => {
                if let Some(entry) = VaultListEntry::too_new(vault_dir) {
                    if seen_ids.insert(entry.id.clone()) {
                        entries.push(entry);
                    }
                }
            }
            Err(_) => {
                if let Some((recovered_dir, settings)) =
                    recover_dir::recover_vault_dir(root, &vault_dir)
                {
                    if seen_ids.insert(settings.vault.id.clone()) {
                        entries.push(VaultListEntry::of(recovered_dir, settings));
                    }
                    continue;
                }
                let id = vault_dir
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("?");
                crate::logging::log_event(
                    crate::logging::LogLevel::Warn,
                    "vault_skipped",
                    &[("id", id)],
                );
            }
        }
    }

    entries.sort_by(|a, b| {
        a.order
            .cmp(&b.order)
            .then_with(|| {
                a.display_name
                    .to_lowercase()
                    .cmp(&b.display_name.to_lowercase())
            })
            .then_with(|| a.id.to_lowercase().cmp(&b.id.to_lowercase()))
    });

    Ok(entries)
}

/// The vault's record as the list reads it: none when it cannot be read or a
/// newer Upriv wrote it, and then `true`. The read logs and quarantines on
/// its own.
fn listed_persistence(vault_dir: &std::path::Path) -> (Option<VaultPersistence>, bool) {
    match persistence::load_vault_persistence(vault_dir) {
        Ok(saved) => (saved, false),
        Err(UprivError::FileTooNew { .. }) => (None, true),
        Err(_) => (None, false),
    }
}

/// `persistence.json` recorded the header and sealed index from the last
/// successful close, and the `store/` there is a different one (an older folder
/// put back, including a backup unpacked over the live one, or a close cut off
/// before its record). Unlock opens that `store/`; the next close records its
/// hash.
///
/// Both index files gone under a header that is there is a different store
/// too: the open that follows finds the index lost and offers the rebuild.
/// A missing hash, or any other read error while hashing, is not a mismatch.
/// Chunk files are not part of the hash.
fn content_hash_mismatch(vault_dir: &Path, saved: Option<&str>) -> bool {
    let skipped = persistence::skipped_hash(vault_dir);
    let Some(saved) = skipped.as_deref().or(saved) else {
        return false;
    };
    let store = vault_dir.join(crate::paths::STORE_DIR_NAME);
    match content_hash_hex(&store) {
        Ok(now) => now != saved,
        Err(_) => crate::store::index_files_missing(&store),
    }
}

/// Plain-text records of each vault, as `state.json` holds them.
type RecordsByVault = std::collections::BTreeMap<String, Vec<crate::runtime_state::PlainRecord>>;

/// What `state.json` holds that the list shows: the vaults whose session is on
/// record as open, the plain-text records of each vault, the vaults with a
/// plain-text record that does not read, and the vaults whose create or store
/// copy has not finished. One read of the file gives all of it.
#[derive(Default)]
struct ListedState {
    recorded_open: HashSet<String>,
    records: RecordsByVault,
    unreadable_records: HashSet<String>,
    creates: BTreeMap<String, String>,
    /// A newer Upriv wrote `state.json`: every vault needs it, so none of
    /// them is offered.
    too_new: bool,
}

fn listed_state(root: &DataFolder) -> ListedState {
    let state = match crate::runtime_state::load_runtime_state(root) {
        Ok(state) => state,
        Err(error) => {
            return ListedState {
                too_new: matches!(error, UprivError::FileTooNew { .. }),
                ..ListedState::default()
            };
        }
    };
    let unreadable_records = state
        .vaults
        .iter()
        .filter(|(_, entry)| !entry.unreadable_plain.is_empty())
        .map(|(id, _)| id.clone())
        .collect();
    let recorded_open = state
        .vaults
        .iter()
        .filter(|(_, entry)| entry.session == RecordedSession::Open)
        .map(|(id, _)| id.clone())
        .collect();
    ListedState {
        recorded_open,
        too_new: false,
        creates: state
            .unfinished_creates
            .into_iter()
            .map(|record| (record.vault_id, record.token))
            .collect(),
        records: state
            .vaults
            .into_iter()
            .filter(|(_, entry)| !entry.plain.is_empty())
            .map(|(id, entry)| (id, entry.plain))
            .collect(),
        unreadable_records,
    }
}

fn list_item_from_entry(
    root: &DataFolder,
    entry: &VaultListEntry,
    listed: &ListedState,
) -> VaultListItem {
    let records = &listed.records;
    let (saved, persistence_too_new) = listed_persistence(&entry.vault_dir);
    let (header, header_too_new) =
        match probe_header(entry.vault_dir.join(crate::paths::STORE_DIR_NAME)) {
            Ok(header) => (header, false),
            Err(UprivError::FileTooNew { .. }) => (None, true),
            Err(_) => (None, false),
        };
    let too_new = [
        (entry.settings_too_new, FileKind::VaultSettings),
        (persistence_too_new, FileKind::Persistence),
        (header_too_new, FileKind::Header),
        (listed.too_new, FileKind::State),
    ]
    .into_iter()
    .find_map(|(newer, file)| newer.then_some(file));
    let password_change = header.map_or(PasswordChangeState::None, |probe| probe.password_change);
    // A vault not yet whole is never offered as one. One a create or a store
    // copy makes is recorded, and a cut-off one, with nothing to keep, is
    // removed by the launch sweep. One an import fills is marked
    // `[importing]`, and a cut-off one is in recovery: the person keeps what
    // got in or deletes it. While a create or a copy runs the row is
    // `creating`; while an import's session holds any vault (one it fills,
    // closed to the person meanwhile), or a marked vault is held, it is
    // `importing`. Neither is ever `open`.
    let making = listed
        .creates
        .get(&entry.id)
        .is_some_and(|token| unfinished::vault_creating_matches(&entry.vault_dir, token));
    let filling = entry.settings.importing.is_some();
    let held = (making || filling) && unfinished::import_running(root, &entry.id, &entry.vault_dir);
    let deleting = entry.settings.deleting.is_some();
    let plain_records = if is_vault_open_at(&entry.vault_dir) {
        Vec::new()
    } else {
        plain::plain_record_views(root, records.get(&entry.id).cloned().unwrap_or_default())
    };
    let plain_leftover = plain_records
        .iter()
        .any(|record| record.state == PlainRecordState::Leftover);
    let plain_record_unreadable = listed.unreadable_records.contains(&entry.id);
    // What refuses an unlock here until the person settles it.
    let plain_holds = plain_record_unreadable
        || plain_records
            .iter()
            .any(|record| record.state != PlainRecordState::Elsewhere);
    // Not while this process still closes it, or another one holds it. The
    // lock of a session core ended goes a moment after it.
    let ended = || {
        !is_vault_closing_at(&entry.vault_dir)
            && (is_letting_go(&entry.vault_dir) || !vault_is_live(root, &entry.id))
    };
    // A vault that needs a newer Upriv is closed to this one: only a session
    // that was open before its file turned newer shows, so it can lock.
    let session = if crate::session::is_vault_ingest_at(&entry.vault_dir) {
        Some("importing")
    } else if held {
        Some(if making { "creating" } else { "importing" })
    } else if is_vault_open_at(&entry.vault_dir) && !making {
        Some("open")
    } else if too_new.is_some() {
        None
    } else if making || deleting {
        Some("deleting")
    } else if filling
        || password_change != PasswordChangeState::None
        || header.is_none()
        || (plain_holds && ended())
    {
        Some("recovery")
    } else {
        None
    };
    let last_accessed_at = (session == Some("open"))
        .then(|| crate::session::vault_opened_at(&entry.vault_dir))
        .flatten()
        .or_else(|| saved.as_ref()?.last_close_ok_at.clone());
    let unclean_close = session.is_none()
        && too_new.is_none()
        && (listed.recorded_open.contains(&entry.id)
            || content_hash_mismatch(
                &entry.vault_dir,
                saved.as_ref().and_then(|item| item.content_hash.as_deref()),
            ))
        && ended();
    let import_unfinished = filling && session == Some("recovery");
    let outside_backups = saved
        .as_ref()
        .is_some_and(VaultPersistence::has_outside_backups);
    let active_job = if matches!(session, Some("creating" | "importing")) {
        crate::session::active_job_for_vault(
            &entry.id,
            &[
                crate::session::JobKind::VaultImport,
                crate::session::JobKind::VaultCreate,
            ],
        )
    } else {
        None
    };
    VaultListItem {
        id: entry.id.clone(),
        display_name: entry.display_name.clone(),
        session,
        unclean_close,
        storage_mode: entry.storage_mode,
        order: entry.order,
        hidden: entry.hidden,
        last_accessed_at,
        kdf: header.and_then(|probe| probe.kdf_cost),
        key_count: header.map_or(0, |probe| probe.keys),
        password_change,
        delete_unfinished: too_new.is_none()
            && deleting
            && !making
            && !is_vault_closing_at(&entry.vault_dir),
        delete_mode: entry.settings.deleting.map(|deleting| deleting.overwrite),
        import_unfinished,
        plain_leftover,
        plain_records,
        plain_record_unreadable,
        outside_backups,
        overwrite: entry.settings.security.overwrite,
        active_job,
        too_new,
    }
}

/// Public list: scan + persistence timestamps + session + the header's unlock effort.
pub fn list_vaults(root: &DataFolder) -> Result<Vec<VaultListItem>> {
    let _ = sweep_stale_mount_leaves(root);
    let entries = list_vault_entries(root)?;
    plain::adopt_orphans(root, &entries);
    plain::follow_records(root, &entries);
    let listed = listed_state(root);
    Ok(entries
        .iter()
        .map(|e| list_item_from_entry(root, e, &listed))
        .collect())
}

/// What a vault takes on disk, in bytes of regular files: its `store/`, the
/// blobs it moved to `unclaimed/`, and what waits in its waiting folder for
/// an overwrite (none when a folder is absent; other files left there are
/// not the vault's).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VaultDiskUsage {
    pub store_bytes: u64,
    pub unclaimed_bytes: u64,
    /// About what the vault's files hold, as its last close, create, or
    /// rebuild recorded it. `None` until one did.
    pub files_bytes: Option<u64>,
    /// Items of the waiting folder, which the next normal close overwrites.
    pub erasing_items: u64,
    /// The bytes those items take.
    pub erasing_bytes: u64,
}

/// [`VaultDiskUsage`] of a vault. Directory entries and symlink targets are
/// not included. File contents are not read.
pub fn vault_disk_usage(root: &DataFolder, vault_id: &str) -> Result<VaultDiskUsage> {
    let vault_dir = root.vault_dir(vault_id)?;
    if !vault_dir.host_is_dir() {
        return Err(UprivError::VaultNotFound(vault_dir));
    }
    let store = vault_dir.join(crate::paths::STORE_DIR_NAME);
    let meta = crate::host_fs::symlink_metadata(&store)?;
    if !meta.host_is_dir() {
        return Err(UprivError::VaultStoreInvalid {
            path: store,
            detail: "store directory is missing".into(),
        });
    }
    let erasing = crate::store::erasing_usage(&store)?;
    Ok(VaultDiskUsage {
        store_bytes: sum_regular_file_bytes(&store)?,
        unclaimed_bytes: crate::store::unclaimed_disk_bytes(&store)?,
        files_bytes: load_vault_persistence(&vault_dir)
            .ok()
            .flatten()
            .and_then(|persistence| persistence.files_bytes),
        erasing_items: erasing.items,
        erasing_bytes: erasing.bytes,
    })
}

/// The bytes of every file in the data folder's `.upriv` and in the
/// `upriv-backups/` beside it, for Info: links are not followed, and file
/// contents are not read. A missing `upriv-backups/` counts 0. See
/// [`sum_regular_file_bytes`].
pub fn data_folder_size(root: &DataFolder) -> Result<u64> {
    let upriv = sum_regular_file_bytes(&root.upriv_dir())?;
    let upriv_folder = root.backups_folder();
    let backups = match crate::host_fs::symlink_metadata(&upriv_folder) {
        Ok(meta) if meta.host_is_dir() => sum_regular_file_bytes(&upriv_folder)?,
        Ok(_) => 0,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
        Err(error) => return Err(error.into()),
    };
    Ok(upriv + backups)
}

/// The files of the data folder that did not parse and were renamed aside
/// (`<name>.corrupt.<stamp>`), by name, for Info: those in its `.upriv`, and
/// the data folder list's in the app home `home`. One listing of each
/// folder; no file is read. An app home that is gone holds none.
pub fn data_folder_quarantined_files(
    root: &DataFolder,
    home: Option<&Path>,
) -> Result<Vec<String>> {
    let mut names = crate::paths::quarantined_in(&root.upriv_dir(), None)?;
    if let Some(home) = home {
        let list = crate::folder_list::data_folder::DATA_FOLDER_LIST_FILE;
        match crate::paths::quarantined_in(home, Some(list)) {
            Ok(found) => names.extend(found),
            Err(UprivError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(names)
}

/// The files of the vault `vault_id` that did not parse and were renamed
/// aside (`<name>.corrupt.<stamp>`), by name, for Info. One listing of its
/// folder; no file is read.
pub fn vault_quarantined_files(root: &DataFolder, vault_id: &str) -> Result<Vec<String>> {
    let vault_dir = root.vault_dir(vault_id)?;
    if !vault_dir.host_is_dir() {
        return Err(UprivError::VaultNotFound(vault_dir));
    }
    crate::paths::quarantined_in(&vault_dir, None)
}

/// The bytes of every regular file under `root`, links not followed. The
/// folder may change while it is walked (a seal renames its index, a backup
/// its zip, a log rotates): a file or folder gone by the time it is reached is
/// not part of the size. Only `root` itself missing fails the walk.
pub(crate) fn sum_regular_file_bytes(root: &Path) -> Result<u64> {
    let gone = |error: &std::io::Error| error.kind() == std::io::ErrorKind::NotFound;
    let mut total: u64 = 0;
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        let entries = match crate::host_fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) if dir != root && gone(&error) => continue,
            Err(error) => return Err(error.into()),
        };
        for entry in entries {
            let entry = entry?;
            let file_type = entry.file_type()?;
            if file_type.is_symlink() {
                continue;
            }
            if file_type.host_is_dir() {
                pending.push(entry.path());
                continue;
            }
            if file_type.host_is_file() {
                let len = if let Some(len) = entry.known_len() {
                    len
                } else {
                    // Length from lstat. A symlink swapped in after the type check is skipped.
                    let meta = match crate::host_fs::symlink_metadata(entry.path()) {
                        Ok(meta) => meta,
                        Err(error) if gone(&error) => continue,
                        Err(error) => return Err(error.into()),
                    };
                    if meta.file_type().is_symlink() || !meta.host_is_file() {
                        continue;
                    }
                    meta.len()
                };
                total = total.saturating_add(len);
            }
        }
    }
    Ok(total)
}

/// One vault after a successful create — does not scan siblings.
pub fn vault_list_item(root: &DataFolder, vault_id: &str) -> Result<VaultListItem> {
    let vault_dir = root.vault_dir(vault_id)?;
    if !vault_dir.host_is_dir() {
        return Err(UprivError::VaultNotFound(vault_dir));
    }
    let settings = load_vault_settings(&vault_dir)?;
    Ok(list_item_from_entry(
        root,
        &VaultListEntry::of(vault_dir, settings),
        &listed_state(root),
    ))
}

/// [`UprivError::FileTooNew`] when a file the work on the vault at
/// `vault_dir` needs is one a newer Upriv wrote: its `vault_settings.toml`, its
/// `persistence.json`, either header file, or `state.json`. Every call on one
/// vault runs it before any key is derived or anything is written.
pub(crate) fn refuse_newer_vault_files(root: &DataFolder, vault_dir: &Path) -> Result<()> {
    crate::settings::tolerant::refuse_newer_toml(
        &crate::settings::vault_settings_path(vault_dir),
        FileKind::VaultSettings,
        crate::settings::vault_settings::VAULT_SETTINGS_FORMAT_VERSION,
    )?;
    crate::settings::tolerant::json_version_readable(
        &persistence::persistence_path(vault_dir),
        FileKind::Persistence,
        persistence::PERSISTENCE_FORMAT_VERSION,
    )?;
    crate::store::refuse_newer_header_files(&vault_dir.join(crate::paths::STORE_DIR_NAME))?;
    crate::settings::tolerant::json_version_readable(
        &root.state_path(),
        FileKind::State,
        crate::runtime_state::STATE_FORMAT_VERSION,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;
    use crate::store::VaultStorage;
    use crate::test_support::{
        data_folder_with, listed_session, quiet_settings, test_job_id, unlocked_rows, VaultSpec,
        FAST_KDF, OTHER_KDF,
    };

    #[test]
    fn disk_usage_sums_regular_files_only() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let store = root
            .vault_dir("notes")
            .unwrap()
            .join(crate::paths::STORE_DIR_NAME);
        crate::host_fs::create_dir_all(store.join("header")).unwrap();
        crate::host_fs::create_dir_all(store.join("data")).unwrap();
        crate::host_fs::write(store.join("header").join("vault.header"), vec![1u8; 10]).unwrap();
        crate::host_fs::write(store.join("data").join("a.blob"), vec![2u8; 25]).unwrap();
        crate::host_fs::write(store.join("DANGER-DO-NOT-EDIT.md"), b"note").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("/etc/passwd", store.join("data").join("escape")).unwrap();
        }
        assert_eq!(
            vault_disk_usage(&root, "notes").unwrap(),
            VaultDiskUsage {
                store_bytes: 10 + 25 + 4,
                unclaimed_bytes: 0,
                files_bytes: None,
                erasing_items: 0,
                erasing_bytes: 0,
            }
        );
        let unclaimed = root
            .vault_dir("notes")
            .unwrap()
            .join(crate::paths::UNCLAIMED_DIR_NAME);
        crate::host_fs::create_dir_all(&unclaimed).unwrap();
        crate::host_fs::write(
            unclaimed.join("00000000-0000-4000-8000-000000000001.blob"),
            vec![3u8; 64],
        )
        .unwrap();
        crate::host_fs::write(
            unclaimed.join("00000000-0000-4000-8000-000000000001.2.blob"),
            vec![3u8; 16],
        )
        .unwrap();
        // Files an OS file manager leaves there are not unclaimed data.
        crate::host_fs::write(unclaimed.join(".DS_Store"), vec![4u8; 6_000]).unwrap();
        crate::host_fs::write(unclaimed.join("notes.blob"), vec![4u8; 500]).unwrap();
        assert_eq!(
            vault_disk_usage(&root, "notes").unwrap().unclaimed_bytes,
            64 + 16
        );
    }

    /// A `vault_settings.toml` a newer Upriv wrote lists its folder by its name with
    /// `too_new`, and stays; one `state.json` a newer Upriv wrote holds every
    /// vault. Each refuses the work on its vault, and no byte changes.
    #[test]
    fn files_a_newer_upriv_wrote_hold_their_vaults_and_stay() {
        let (_tmp, root) = data_folder_with(&[
            VaultSpec::encrypted("notes", "Notes", 1),
            VaultSpec::encrypted("trip", "Trip", 2),
        ]);
        let notes = root.vault_dir("notes").unwrap();
        let trip = root.vault_dir("trip").unwrap();
        let settings = crate::settings::vault_settings_path(&notes);
        let newer_settings = "format_version = 2\n[vault]\nid = \"renamed\"\n";
        crate::host_fs::write(&settings, newer_settings).unwrap();

        let rows = list_vaults(&root).unwrap();
        let row = |id: &str| rows.iter().find(|row| row.id == id).unwrap().clone();
        assert_eq!(row("notes").display_name, "notes");
        assert_eq!(row("notes").too_new, Some(FileKind::VaultSettings));
        assert_eq!(row("trip").too_new, None);
        assert!(matches!(
            refuse_newer_vault_files(&root, &notes),
            Err(UprivError::FileTooNew {
                file: FileKind::VaultSettings,
                ..
            })
        ));
        refuse_newer_vault_files(&root, &trip).unwrap();
        assert_eq!(
            crate::host_fs::read_to_string(&settings).unwrap(),
            newer_settings
        );

        let newer_state = r#"{"format_version":2}"#;
        crate::host_fs::write(root.state_path(), newer_state).unwrap();
        let rows = list_vaults(&root).unwrap();
        assert_eq!(
            rows.iter()
                .find(|row| row.id == "trip")
                .and_then(|row| row.too_new),
            Some(FileKind::State)
        );
        assert!(matches!(
            refuse_newer_vault_files(&root, &trip),
            Err(UprivError::FileTooNew {
                file: FileKind::State,
                ..
            })
        ));
        assert_eq!(
            crate::host_fs::read_to_string(root.state_path()).unwrap(),
            newer_state
        );
    }

    #[test]
    fn disk_usage_counts_the_items_waiting_to_be_erased() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let vault_dir = root.vault_dir("notes").unwrap();
        crate::host_fs::create_dir_all(vault_dir.join(crate::paths::STORE_DIR_NAME)).unwrap();
        let waiting = vault_dir.join(crate::paths::ERASING_DIR_NAME);
        crate::host_fs::create_dir_all(&waiting).unwrap();
        crate::host_fs::write(
            waiting.join("00000000-0000-4000-8000-000000000001.blob"),
            vec![1u8; 300],
        )
        .unwrap();
        crate::host_fs::write(
            waiting.join("00000000-0000-4000-8000-000000000001.2.blob"),
            vec![1u8; 20],
        )
        .unwrap();
        // Only items count: no other name, and no link.
        crate::host_fs::write(waiting.join(".DS_Store"), vec![2u8; 6_000]).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            "/etc/passwd",
            waiting.join("00000000-0000-4000-8000-000000000002.blob"),
        )
        .unwrap();
        let usage = vault_disk_usage(&root, "notes").unwrap();
        assert_eq!((usage.erasing_items, usage.erasing_bytes), (2, 300 + 20));
        assert_eq!(usage.store_bytes, 0, "the waiting folder is not in store/");
    }

    #[test]
    fn the_data_folder_size_counts_upriv_and_the_backups_beside_it_and_follows_no_link() {
        let (tmp, root) = data_folder_with(&[]);
        let before = data_folder_size(&root).unwrap();
        assert!(before > 0, "app_settings.toml is in it");
        let upriv = root.upriv_dir();
        crate::host_fs::create_dir_all(upriv.join("vaults").join("a").join("store")).unwrap();
        crate::host_fs::write(
            upriv.join("vaults").join("a").join("store").join("x.blob"),
            vec![1u8; 300],
        )
        .unwrap();
        crate::host_fs::create_dir_all(upriv.join("logs")).unwrap();
        crate::host_fs::write(upriv.join("logs").join("one.log"), vec![2u8; 40]).unwrap();
        // The backups beside `.upriv` count; nothing else beside it does.
        let backups = root.backups_dir("a").unwrap();
        crate::host_fs::create_dir_all(backups.join("saves")).unwrap();
        crate::host_fs::write(backups.join("saves").join("b.zip"), vec![4u8; 70]).unwrap();
        crate::host_fs::write(tmp.path().join("outside.bin"), vec![3u8; 9_000]).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(tmp.path().join("outside.bin"), upriv.join("link.bin")).unwrap();
        assert_eq!(data_folder_size(&root).unwrap(), before + 300 + 40 + 70);

        crate::host_fs::remove_dir_all(&upriv).unwrap();
        assert!(data_folder_size(&root).is_err(), "a folder gone is no size");
    }

    #[test]
    fn info_names_the_files_renamed_aside_and_nothing_else() {
        let (tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let upriv = root.upriv_dir();
        let home = tmp.path().join("home");
        crate::host_fs::create_dir_all(&home).unwrap();
        let list = crate::folder_list::data_folder::DATA_FOLDER_LIST_FILE;
        let named = [
            (
                upriv.clone(),
                "state.json.corrupt.20261211120000".to_string(),
            ),
            (
                upriv.clone(),
                "app_settings.toml.corrupt.20261211120000_2".to_string(),
            ),
            (home.clone(), format!("{list}.corrupt.20261211120000")),
        ];
        for (dir, name) in &named {
            crate::host_fs::write(dir.join(name), b"x").unwrap();
        }
        // No name before the mark, nothing after it, a folder, and in the
        // app home a file that is not the list's.
        crate::host_fs::write(upriv.join(".corrupt.20261211120000"), b"x").unwrap();
        crate::host_fs::write(upriv.join("state.json.corrupt."), b"x").unwrap();
        crate::host_fs::create_dir_all(upriv.join("logs.corrupt.20261211120000")).unwrap();
        crate::host_fs::write(home.join("notes.toml.corrupt.20261211120000"), b"x").unwrap();
        let vault = root.vault_dir("notes").unwrap();
        crate::host_fs::write(
            vault.join("vault_settings.toml.corrupt.20261211120000"),
            b"x",
        )
        .unwrap();

        let [state, settings, list] = named.map(|(_, name)| name);
        assert_eq!(
            data_folder_quarantined_files(&root, Some(&home)).unwrap(),
            [&settings, &state, &list].map(String::as_str),
            "the data folder's by name, then the list's"
        );
        assert_eq!(
            data_folder_quarantined_files(&root, Some(&tmp.path().join("gone"))).unwrap(),
            [&settings, &state].map(String::as_str),
            "an app home that is gone holds none"
        );
        assert_eq!(
            vault_quarantined_files(&root, "notes").unwrap(),
            ["vault_settings.toml.corrupt.20261211120000"]
        );
        assert!(matches!(
            vault_quarantined_files(&root, "gone"),
            Err(UprivError::VaultNotFound(_))
        ));
    }

    #[test]
    fn lists_vaults_sorted_by_order() {
        let (_tmp, root) = data_folder_with(&[
            VaultSpec::plain_text("plain-folder-demo", "Plain Folder Demo", 3),
            VaultSpec::encrypted("my-encrypted-notes", "My Encrypted Notes", 4),
        ]);
        let entries = list_vault_entries(&root).expect("list");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].id, "plain-folder-demo");
        assert_eq!(entries[0].storage_mode, VaultStorageMode::PlainText);
        assert_eq!(entries[1].id, "my-encrypted-notes");
        assert_eq!(entries[1].storage_mode, VaultStorageMode::Encrypted);
        for window in entries.windows(2) {
            assert!(
                window[0].order <= window[1].order,
                "not sorted by order: {} then {}",
                window[0].id,
                window[1].id
            );
        }
    }

    #[test]
    fn an_unknown_storage_value_lists_the_vault_as_encrypted() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("good", "Good", 1)]);
        let other = root.vault_dir("other").unwrap();
        crate::host_fs::create_dir_all(&other).unwrap();
        crate::host_fs::write(
            other.join("vault_settings.toml"),
            r#"
[vault]
id = "other"
display_name = "Other"
order = 2
[storage]
mode = "not_a_mode"
"#,
        )
        .unwrap();
        let entries = list_vault_entries(&root).expect("list");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[1].id, "other");
        assert_eq!(entries[1].storage_mode, VaultStorageMode::Encrypted);
    }

    #[test]
    fn list_skips_invalid_persistence_json() {
        let (_tmp, root) = data_folder_with(&[
            VaultSpec::encrypted("good", "Good", 1),
            VaultSpec::encrypted("other", "Other", 2),
        ]);
        crate::host_fs::write(
            root.vault_dir("good").unwrap().join("persistence.json"),
            "{not-json",
        )
        .unwrap();
        let listed = list_vaults(&root).expect("bad persistence must not fail the list");
        assert_eq!(listed.len(), 2);
        let good = listed.iter().find(|item| item.id == "good").unwrap();
        assert_eq!(good.last_accessed_at, None);
    }

    #[test]
    fn vault_list_item_reads_created_vault_without_full_list() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let item = vault_list_item(&root, "notes").expect("item");
        assert_eq!(item.id, "notes");
        assert_eq!(item.display_name, "Notes");
        assert_eq!(item.kdf, Some(FAST_KDF));
    }

    #[test]
    fn a_vault_whose_row_path_does_not_validate_is_listed() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("good", "Good", 1)]);
        let bad_mount = root.vault_dir("rel-mount").unwrap();
        crate::host_fs::create_dir_all(&bad_mount).unwrap();
        crate::host_fs::write(
            bad_mount.join("vault_settings.toml"),
            r#"
[vault]
id = "rel-mount"
display_name = "Relative Mount"
[storage]
mode = "encrypted"
[unlocked_folder.devices.3e301fc022fc5185e12822bc2a251f64]
system = "linux"
order = [1]
next_number = 2
[[unlocked_folder.devices.3e301fc022fc5185e12822bc2a251f64.rows]]
number = 1
path = "not/absolute"
"#,
        )
        .unwrap();
        let entries = list_vault_entries(&root).expect("list");
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().any(|e| e.id == "rel-mount"));
        assert!(entries.iter().any(|e| e.id == "good"));
    }

    fn sample_settings(id: &str, name: &str) -> VaultSettings {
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

    #[test]
    fn create_open_close_empty_vault() {
        let (_tmp, root) = data_folder_with(&[]);
        let settings = sample_settings("notes", "Notes");
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).expect("create");
        let listed = list_vaults(&root).expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "notes");
        assert_eq!(listed[0].session, None);
        assert_eq!(listed[0].kdf, Some(FAST_KDF));
        let store = root.vault_store_dir("notes").unwrap();
        let opened = crate::store::open_store(&store, b"pass-word-ok").expect("decrypt");
        let expected = crate::store::seed_plaintext(opened.header.content_identity);
        let got = crate::store::read_logical_file(
            &store,
            &opened.keys,
            &opened.index,
            crate::store::SEED_LOGICAL_PATH,
        )
        .expect("seed");
        assert_eq!(got, expected);
        open_vault(&root, "notes", b"pass-word-ok").expect("open");
        let listed = list_vaults(&root).expect("list");
        assert_eq!(listed[0].session, Some("open"));
        close_vault(&root, "notes").expect("close");
        let listed = list_vaults(&root).expect("list");
        assert_eq!(listed[0].session, None);
        open_vault(&root, "notes", b"pass-word-ok").expect("reopen");
        close_vault(&root, "notes").expect("close2");
    }

    #[test]
    fn a_row_says_when_the_vault_was_unlocked_while_open_and_when_it_was_locked_after() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let listed = || vault_list_item(&root, "notes").unwrap().last_accessed_at;
        let tick = || std::thread::sleep(std::time::Duration::from_millis(5));
        let now = crate::time::utc_timestamp_iso_millis;

        tick();
        let before = now();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let unlocked = listed().unwrap();
        assert!(before <= unlocked && unlocked <= now());
        tick();
        assert_eq!(listed(), Some(unlocked), "every list says the same");

        let before = now();
        close_vault(&root, "notes").unwrap();
        let locked = listed().unwrap();
        assert!(before <= locked && locked <= now());
    }

    /// Upriv gone in the middle of a session of `notes`: its keys go with the
    /// lock, and nothing is written.
    fn end_without_locking(root: &DataFolder) {
        open_vault(root, "notes", b"pass-word-ok").unwrap();
        fs_write_file(root, "notes", "/kept.txt", b"kept").unwrap();
        let dir = root.vault_dir("notes").unwrap();
        drop(crate::session::take_session(&dir).unwrap());
    }

    #[test]
    fn a_vault_upriv_ended_without_locking_lists_as_locked_and_says_so_once() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        end_without_locking(&root);
        assert_eq!(listed_session(&root, "notes"), Some("unclean_close"));

        // Another Upriv that holds the vault has not ended.
        let lock = root.runtime_lock_path("notes").unwrap();
        let held = crate::lockfile::held_by_another_process(&lock);
        assert_eq!(listed_session(&root, "notes"), None);
        drop(held);
        assert_eq!(listed_session(&root, "notes"), Some("unclean_close"));

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(listed_session(&root, "notes"), Some("open"));
        let kept = fs_read_file(&root, "notes", "/kept.txt").unwrap();
        assert_eq!(&kept[..], b"kept");
        close_vault(&root, "notes").unwrap();
        assert_eq!(listed_session(&root, "notes"), None);
    }

    /// The work on a closed vault that unlocks and seals it settles the end
    /// before it, as an unlock does; work that changes nothing does not.
    #[test]
    fn a_change_of_the_locked_vault_settles_a_session_that_never_locked() {
        type Change = fn(&DataFolder) -> Result<()>;
        let changes: [(&str, Change); 3] = [
            ("password", |root| {
                let job = test_job_id();
                change_vault_password(root, "notes", b"pass-word-ok", b"another-pass", false, &job)
                    .map(|_| ())
            }),
            ("unlock effort", |root| {
                change_vault_kdf(root, "notes", b"pass-word-ok", OTHER_KDF, &test_job_id())
                    .map(|_| ())
            }),
            ("storage", |root| {
                let plain = VaultStorage {
                    mode: VaultStorageMode::PlainText,
                    ..VaultStorage::default()
                };
                change_vault_storage(root, "notes", b"pass-word-ok", plain, &test_job_id())
                    .map(|_| ())
            }),
        ];
        for (name, change) in changes {
            let (_tmp, root) = data_folder_with(&[]);
            create_vault(
                &root,
                sample_settings("notes", "Notes"),
                b"pass-word-ok",
                FAST_KDF,
            )
            .unwrap();
            end_without_locking(&root);
            let same = change_vault_kdf(&root, "notes", b"pass-word-ok", FAST_KDF, &test_job_id());
            assert!(matches!(same, Err(UprivError::KdfUnchanged)), "{name}");
            assert_eq!(
                listed_session(&root, "notes"),
                Some("unclean_close"),
                "{name}"
            );
            change(&root).unwrap();
            assert_eq!(listed_session(&root, "notes"), None, "{name}");
        }
    }

    /// The readable folder a crash leaves waits for the person, so the vault
    /// is in recovery and not only locked. The next unlock still says how the
    /// session ended.
    #[test]
    fn a_plain_text_vault_upriv_ended_without_locking_is_in_recovery_until_its_folder_goes() {
        let (tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.storage.mode = VaultStorageMode::PlainText;
        unlocked_rows(&mut settings, &[tmp.path()]);
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        end_without_locking(&root);
        assert_eq!(listed_session(&root, "notes"), Some("recovery"));
        assert!(matches!(
            open_vault(&root, "notes", b"pass-word-ok"),
            Err(UprivError::PlainLeftover)
        ));
        remove_plain_leftover(&root, "notes", &test_job_id()).unwrap();
        assert_eq!(listed_session(&root, "notes"), Some("unclean_close"));
    }

    #[test]
    fn create_open_blocks_root_switch_until_close() {
        let (_tmp, root) = data_folder_with(&[]);
        let settings = sample_settings("notes", "Notes");
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).expect("create");
        // Do not assert idle here: parallel tests may hold UNLOCK_GATE during Argon2.
        open_vault(&root, "notes", b"pass-word-ok").expect("open");
        assert!(crate::vault_activity_blocks_root_switch());
        close_vault(&root, "notes").expect("close");
        // Session gone; may still be busy if another test holds the unlock gate.
        assert!(!crate::session::is_vault_open_at(
            &root.vault_dir("notes").unwrap()
        ));
    }

    #[test]
    fn open_wrong_password() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        crate::session::clear_throttle_key_for_tests(&root.vault_dir("notes").unwrap());
        let err = open_vault(&root, "notes", b"nope-nope-n").unwrap_err();
        assert!(matches!(err, crate::error::UprivError::WrongPassword));
    }

    #[test]
    fn surface_throttle_blocks_open_vault_then_resets_on_process_maps() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let notes = root.vault_dir("notes").unwrap();
        crate::session::clear_throttle_key_for_tests(&notes);
        for i in 0..4 {
            let err = open_vault(&root, "notes", b"nope-nope-n").unwrap_err();
            assert!(
                matches!(err, crate::error::UprivError::WrongPassword),
                "attempt {i}: {err:?}"
            );
        }
        let fifth = open_vault(&root, "notes", b"nope-nope-n").unwrap_err();
        assert!(
            matches!(fifth, crate::error::UprivError::WrongPassword),
            "fifth attempt is still WrongPassword (block starts on the next check): {fifth:?}"
        );
        let sixth = open_vault(&root, "notes", b"nope-nope-n").unwrap_err();
        assert!(
            matches!(sixth, crate::error::UprivError::VaultUnlockBlocked { .. }),
            "sixth must be blocked without another useful guess: {sixth:?}"
        );
        crate::session::clear_throttle_key_for_tests(&notes);
        open_vault(&root, "notes", b"pass-word-ok")
            .expect("clearing process RAM throttle is a full bypass");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn open_store_bypasses_surface_throttle() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let notes = root.vault_dir("notes").unwrap();
        crate::session::clear_throttle_key_for_tests(&notes);
        for _ in 0..5 {
            let _ = open_vault(&root, "notes", b"nope-nope-n");
        }
        assert!(
            matches!(
                open_vault(&root, "notes", b"nope-nope-n"),
                Err(crate::error::UprivError::VaultUnlockBlocked { .. })
            ),
            "official open must be blocked"
        );
        let store = root.vault_store_dir("notes").unwrap();
        assert!(
            crate::store::open_store(&store, b"nope-nope-n").is_err(),
            "still wrong password"
        );
        crate::store::open_store(&store, b"pass-word-ok")
            .expect("direct store open ignores in-app throttle");
    }

    #[test]
    fn copied_vault_id_has_separate_throttle_bucket() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let notes = root.vault_dir("notes").unwrap();
        crate::session::clear_throttle_key_for_tests(&notes);
        for _ in 0..5 {
            let _ = open_vault(&root, "notes", b"nope-nope-n");
        }
        assert!(matches!(
            open_vault(&root, "notes", b"nope-nope-n"),
            Err(crate::error::UprivError::VaultUnlockBlocked { .. })
        ));

        let alias_dir = root.vaults_dir().join("notes2");
        copy_tree(&notes, &alias_dir);
        let settings = alias_dir.join("vault_settings.toml");
        let rewritten = crate::host_fs::read_to_string(&settings)
            .unwrap()
            .replace("id = \"notes\"", "id = \"notes2\"");
        crate::host_fs::write(&settings, rewritten).unwrap();

        open_vault(&root, "notes2", b"pass-word-ok")
            .expect("same ciphertext under a new folder id is a new throttle key (in-app only)");
        close_vault(&root, "notes2").unwrap();
    }

    fn copy_tree(src: &std::path::Path, dst: &std::path::Path) {
        crate::host_fs::create_dir_all(dst).unwrap();
        for entry in crate::host_fs::read_dir(src).unwrap() {
            let entry = entry.unwrap();
            let to = dst.join(entry.file_name());
            if entry.file_type().unwrap().host_is_dir() {
                copy_tree(&entry.path(), &to);
            } else {
                crate::host_fs::copy(entry.path(), to).unwrap();
            }
        }
    }

    #[test]
    fn corrupt_vault_settings_are_quarantined_and_recovered_as_encrypted() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        crate::host_fs::write(vault_dir.join("vault_settings.toml"), b"[vault\nbroken =").unwrap();

        let listed = list_vaults(&root).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "notes");
        assert_eq!(listed[0].display_name, "Notes");
        assert_eq!(listed[0].storage_mode, VaultStorageMode::Encrypted);

        assert_eq!(corrupt_copies(&vault_dir), 1);
        let set_aside = std::fs::read_dir(&vault_dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .find(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("vault_settings.toml.corrupt.")
            })
            .unwrap();
        assert_eq!(
            std::fs::read(set_aside.path()).unwrap(),
            b"[vault\nbroken ="
        );

        let recovered_cfg = load_vault_settings(&vault_dir).unwrap();
        assert_eq!(
            recovered_cfg.unlocked_folder.when_encrypted,
            crate::folder_list::unlocked::EncryptedSwitch::Off
        );

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn os_renamed_vault_folder_is_listed_and_unlockable() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();

        // Renamed to another id.
        let orig = root.vaults_dir().join("notes");
        let id_renamed = root.vaults_dir().join("work-notes");
        std::fs::rename(&orig, &id_renamed).unwrap();
        let listed = list_vaults(&root).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "work-notes");
        assert_eq!(listed[0].display_name, "work-notes");
        open_vault(&root, "work-notes", b"pass-word-ok").unwrap();
        close_vault(&root, "work-notes").unwrap();

        // Renamed with spaces and uppercase letters. The folder is whole
        // under either name, so a flush that fails holds nothing up.
        let free_renamed = root.vaults_dir().join("My Renamed Vault");
        std::fs::rename(&id_renamed, &free_renamed).unwrap();
        #[cfg(unix)]
        crate::paths::fail_next_name_flush_of(&root.vaults_dir());
        let listed = list_vaults(&root).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "my-renamed-vault");
        assert_eq!(listed[0].display_name, "My Renamed Vault");
        open_vault(&root, "my-renamed-vault", b"pass-word-ok").unwrap();
        close_vault(&root, "my-renamed-vault").unwrap();
    }

    /// A vault's name is kept as it was typed, and every name has a vault
    /// that opens, shows its folder, is backed up, copied, renamed, and
    /// deleted under the id of that name.
    #[test]
    fn a_vault_of_any_name_goes_through_everything_a_vault_does() {
        let password = b"pass-word-ok";
        for (name, id, file_name) in [
            ("写真", "写真", "写真"),
            ("한국", "한국", "한국"),
            ("c#", "c#", "c#"),
            ("!!!", "!!!", "!!!"),
            ("a & b", "a-&-b", "a & b"),
            ("❤️ Família", "_-familia", "_ Família"),
            ("📷", "_", "_"),
        ] {
            let (tmp, root) = data_folder_with(&[]);
            let mut settings = quiet_settings(id, name);
            settings.storage.mode = VaultStorageMode::PlainText;
            settings.storage.plain_files = crate::store::VaultPlainFiles::Whole;
            unlocked_rows(&mut settings, &[tmp.path()]);
            create_vault(&root, settings, password, FAST_KDF).unwrap();

            open_vault(&root, id, password).unwrap();
            fs_write_file(&root, id, "/a.txt", b"kept").unwrap();
            plain_sync(&root, id).unwrap();
            let unlocked = tmp.path().join("upriv-unlocked");
            let shown = crate::paths::listing::folders_in(&unlocked).unwrap();
            assert_eq!(shown.len(), 1, "{name}");
            assert_eq!(std::fs::read(shown[0].join("a.txt")).unwrap(), b"kept");
            close_vault(&root, id).unwrap();
            assert!(!shown[0].exists(), "{name}");

            let zip = back_up_now(&root, id, &test_job_id()).unwrap().entry;
            assert_eq!(zip.vault_id, id);
            let made = import_store(
                &root,
                sample_settings("copy", "Copy"),
                &format!("backup:{id}/{}", zip.key),
                None,
                false,
                &test_job_id(),
            );
            assert_eq!(made.unwrap().id, "copy", "{name}");

            let out = tempfile::tempdir().unwrap();
            let include = StoreExportInclude::default();
            let file = export_store_zip(&root, id, include, out.path(), &test_job_id()).unwrap();
            assert_eq!(file.path, out.path().join(format!("{file_name}-upriv.zip")));
            let chosen = file.path.to_str().unwrap();
            assert_eq!(
                probe_import_zip(&root, chosen)
                    .unwrap()
                    .vault_name
                    .as_deref(),
                Some(name)
            );

            assert_eq!(rename_vault(&root, id, "Other").unwrap().id, "other");
            assert_eq!(rename_vault(&root, "other", name).unwrap().id, id);
            assert_eq!(list_backups(&root, id).unwrap().len(), 1, "{name}");
            open_vault(&root, id, password).unwrap();
            assert_eq!(fs_read_file(&root, id, "/a.txt").unwrap(), b"kept");
            close_vault(&root, id).unwrap();

            let listed = list_vaults(&root).unwrap();
            assert_eq!(
                listed
                    .iter()
                    .find(|item| item.id == id)
                    .unwrap()
                    .display_name,
                name
            );
            delete_vault(&root, id, Default::default(), false, &test_job_id()).unwrap();
            assert!(!root.vault_dir(id).unwrap().exists());
            assert!(!root.backups_dir(id).unwrap().exists(), "{name}");
        }
    }

    /// Some drives give a name back with its accents apart from their
    /// letters, and Linux takes that for another name.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_vault_folder_whose_name_is_decomposed_is_listed_once_under_its_id() {
        let (_tmp, root) = data_folder_with(&[]);
        let settings = sample_settings("한국", "한국");
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let backups = root.backups_dir("한국").unwrap();
        std::fs::create_dir_all(backups.join("saves")).unwrap();
        std::fs::write(backups.join("saves/a.zip"), b"zip").unwrap();
        let decomposed = "\u{1112}\u{1161}\u{11ab}\u{1100}\u{116e}\u{11a8}";
        for dir in [root.vault_dir("한국").unwrap(), backups.clone()] {
            std::fs::rename(&dir, dir.with_file_name(decomposed)).unwrap();
        }
        for _ in 0..2 {
            let listed = list_vaults(&root).unwrap();
            assert_eq!(listed.len(), 1);
            assert_eq!(
                (listed[0].id.as_str(), listed[0].display_name.as_str()),
                ("한국", "한국")
            );
        }
        assert_eq!(std::fs::read(backups.join("saves/a.zip")).unwrap(), b"zip");
        open_vault(&root, "한국", b"pass-word-ok").unwrap();
        close_vault(&root, "한국").unwrap();
    }

    /// Whatever wrote the name, the one shown is a name of the folder's id: a
    /// name of another vault's never shows on this one.
    #[test]
    fn the_name_shown_is_always_one_of_the_folders_id() {
        let (_tmp, root) = data_folder_with(&[]);
        let settings = sample_settings("notes", "Notes");
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let dir = root.vault_dir("notes").unwrap();
        let shown = || list_vaults(&root).unwrap()[0].display_name.clone();
        let write_name = |name: &str| {
            let path = dir.join("vault_settings.toml");
            let text = std::fs::read_to_string(&path).unwrap();
            let line = text
                .lines()
                .find(|line| line.starts_with("display_name"))
                .unwrap();
            let edited = text.replace(line, &format!("display_name = \"{name}\""));
            std::fs::write(&path, edited).unwrap();
        };
        let record_name = |name: &str| {
            persistence::update_vault_persistence(&dir, "notes", |saved| {
                saved.display_name = name.into();
            })
            .unwrap();
        };

        // Edited by hand: another capital is the person's, another name is not.
        write_name("NOTES");
        assert_eq!(shown(), "NOTES");
        // A crash after the folder's rename: `persistence.json` has the new name.
        record_name("Nótes");
        write_name("Diary");
        assert_eq!(shown(), "Nótes");
        // A crash before that: the id is the name.
        record_name("Diary");
        assert_eq!(shown(), "notes");
        // A read writes nothing.
        let text = std::fs::read_to_string(dir.join("vault_settings.toml")).unwrap();
        assert!(text.contains("display_name = \"Diary\""));
    }

    /// A folder whose name is no id is never listed as it is, also when its
    /// settings hold no id to tell them apart.
    #[test]
    fn a_folder_named_by_hand_takes_the_id_of_its_name_or_a_number() {
        for (renamed, id) in [
            ("Meu Cofre", "meu-cofre"),
            ("Diary", "diary-2"),
            ("CON", "vault"),
            ("upriv backups", "upriv-backups-2"),
        ] {
            let (_tmp, root) = data_folder_with(&[]);
            for (id, name) in [("notes", "Notes"), ("diary", "Diary")] {
                let settings = sample_settings(id, name);
                create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
            }
            let dir = root.vault_dir("notes").unwrap();
            let path = dir.join("vault_settings.toml");
            let text = std::fs::read_to_string(&path).unwrap();
            std::fs::write(&path, text.replace("id = \"notes\"", "")).unwrap();
            let renamed_dir = root.vaults_dir().join(renamed);
            if renamed_dir.exists() {
                // This system holds no `Diary` beside a `diary`.
                continue;
            }
            std::fs::rename(&dir, renamed_dir).unwrap();
            let listed = list_vaults(&root).unwrap();
            let mut ids: Vec<&str> = listed.iter().map(|item| item.id.as_str()).collect();
            ids.sort();
            let mut expected = ["diary", id];
            expected.sort();
            assert_eq!(ids, expected, "{renamed}");
        }
    }

    #[test]
    fn non_vault_and_unfinished_create_dirs_are_not_auto_recovered() {
        let (_tmp, root) = data_folder_with(&[]);
        let stray = root.vaults_dir().join("random-dir");
        std::fs::create_dir_all(&stray).unwrap();

        let creating = root.vaults_dir().join("in-progress");
        std::fs::create_dir_all(creating.join("store")).unwrap();
        std::fs::write(creating.join(".upriv-creating"), b"token").unwrap();

        let listed = list_vaults(&root).unwrap();
        assert!(listed.is_empty());
        assert!(!stray.join("vault_settings.toml").exists());
        assert!(!creating.join("vault_settings.toml").exists());
    }

    fn corrupt_copies(vault_dir: &std::path::Path) -> usize {
        std::fs::read_dir(vault_dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| {
                entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.starts_with("vault_settings.toml.corrupt."))
            })
            .count()
    }

    #[cfg(unix)]
    #[test]
    fn settings_that_do_not_read_are_left_as_they_are() {
        use std::os::unix::fs::PermissionsExt;
        if crate::test_support::running_as_root() {
            return;
        }
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.vault.order = 7;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let path = vault_dir.join("vault_settings.toml");
        let before = std::fs::read(&path).unwrap();

        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
        let listed = list_vaults(&root);
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();

        assert!(
            listed.unwrap().is_empty(),
            "a vault whose settings did not read is skipped"
        );
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert_eq!(corrupt_copies(&vault_dir), 0);
        let listed = list_vaults(&root).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].order, 7);
    }

    #[test]
    fn a_vault_folder_copied_beside_its_original_stays_out_of_the_list() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let copy = root.vaults_dir().join("notes - Copy");
        copy_tree(&root.vault_dir("notes").unwrap(), &copy);
        let settings_before = std::fs::read(copy.join("vault_settings.toml")).unwrap();

        let listed = list_vaults(&root).unwrap();

        let ids: Vec<&str> = listed.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(ids, ["notes"]);
        assert!(copy.is_dir(), "the copy keeps its folder");
        assert!(!root.vaults_dir().join("notes-copy").exists());
        assert_eq!(
            std::fs::read(copy.join("vault_settings.toml")).unwrap(),
            settings_before
        );
    }

    #[test]
    fn a_copy_that_lists_another_vaults_outside_backups_stays_out() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        persistence::update_vault_persistence(&vault_dir, "notes", |saved| {
            saved.backup_folders.push(persistence::BackupFolderRef {
                reference: "row".into(),
                device: "desk".into(),
                system: crate::device::DeviceSystem::Linux,
                path: "/backups/upriv-backups/notes".into(),
                id: None,
            });
            saved.backups_written.push(persistence::WrittenZip {
                written_at: "2026-01-01T00:00:00.000Z".into(),
                pending: None,
                name: "20261201101500-notes.zip".into(),
                folder: "row".into(),
                index_hash: None,
                damaged: Vec::new(),
            });
        })
        .unwrap();
        let copy = root.vaults_dir().join("held copy");
        copy_tree(&vault_dir, &copy);
        // The original moves on: no folder answers to the copy's id now.
        rename::rename_vault(&root, "notes", "Work").unwrap();

        let listed = list_vaults(&root).unwrap();

        let ids: Vec<&str> = listed.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(ids, ["work"]);
        assert!(copy.is_dir());
        assert!(!root.vaults_dir().join("held-copy").exists());
    }

    #[test]
    fn a_folder_renamed_outside_upriv_takes_its_group_and_records_along() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        crate::settings::create_vault_group_with_sort(
            &root,
            "work",
            "Work",
            &["notes".to_string()],
            None,
            None,
            false,
        )
        .unwrap();
        crate::settings::update_app_settings(root.root(), |settings| {
            settings.ui.last_opened_vault = "notes".into();
        })
        .unwrap();
        crate::runtime_state::mark_session_open(&root, "notes", None).unwrap();

        std::fs::rename(
            root.vault_dir("notes").unwrap(),
            root.vaults_dir().join("Work Notes"),
        )
        .unwrap();
        let listed = list_vaults(&root).unwrap();

        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "work-notes");
        assert_eq!(listed[0].display_name, "Work Notes");
        let known = crate::settings::known_vault_ids(&root).unwrap();
        let groups = crate::settings::load_vault_groups(&root, &known).unwrap();
        assert_eq!(groups[0].vaults, ["work-notes"]);
        let loaded = crate::settings::load_app_settings_at(root.root()).unwrap();
        assert_eq!(loaded.settings.ui.last_opened_vault, "work-notes");
        let saved = persistence::load_vault_persistence(root.vault_dir("work-notes").unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(saved.vault_id, "work-notes");
        let state = crate::runtime_state::load_runtime_state(&root).unwrap();
        assert!(state.vaults.contains_key("work-notes"));
        assert!(!state.vaults.contains_key("notes"));
    }

    #[test]
    fn a_folder_renamed_outside_upriv_takes_its_backups_along_unless_its_new_id_has_some() {
        let (_tmp, root) = data_folder_with(&[]);
        for (id, name) in [("notes", "Notes"), ("diary", "Diary")] {
            create_vault(&root, sample_settings(id, name), b"pass-word-ok", FAST_KDF).unwrap();
            let backups = root.backups_dir(id).unwrap().join("rotating");
            crate::host_fs::create_dir_all(&backups).unwrap();
            crate::host_fs::write(backups.join(format!("{id}.zip")), id).unwrap();
        }
        let theirs = root.backups_dir("travel").unwrap();
        crate::host_fs::create_dir_all(&theirs).unwrap();
        crate::host_fs::write(theirs.join("theirs.zip"), "zip").unwrap();
        // An empty folder a deleted vault left holds nobody's backups.
        let empty = root.backups_dir("work-notes").unwrap().join("saves");
        crate::host_fs::create_dir_all(empty).unwrap();
        std::fs::rename(
            root.vault_dir("notes").unwrap(),
            root.vaults_dir().join("Work Notes"),
        )
        .unwrap();
        std::fs::rename(
            root.vault_dir("diary").unwrap(),
            root.vaults_dir().join("travel"),
        )
        .unwrap();
        let listed = list_vaults(&root).unwrap();
        let mut ids: Vec<&str> = listed.iter().map(|item| item.id.as_str()).collect();
        ids.sort();
        assert_eq!(ids, ["travel", "work-notes"]);

        let moved = root.backups_dir("work-notes").unwrap();
        assert_eq!(
            crate::host_fs::read(moved.join("rotating/notes.zip")).unwrap(),
            b"notes"
        );
        assert!(!root.backups_dir("notes").unwrap().exists());
        // `travel` already had a folder there: both stay as they are.
        assert!(root
            .backups_dir("diary")
            .unwrap()
            .join("rotating/diary.zip")
            .is_file());
        assert_eq!(
            crate::host_fs::read(theirs.join("theirs.zip")).unwrap(),
            b"zip"
        );
        assert_eq!(crate::host_fs::read_dir(&theirs).unwrap().count(), 1);
    }
}
