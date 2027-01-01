//! Upriv shared Rust core for desktop (`upriv-daemon`) and mobile (JNI/FFI).
//!
//! Current surface: `logging`, `time`, `app_version()`, `error`, `device`,
//! `folder_list` (the
//! per-device folder lists), `paths` (layout, launch
//! resolution, initialize), `settings` (app `app_settings.toml` + vault
//! `vault_settings.toml`), `store` (header + index + chunk I/O), `vault` (list /
//! create / open / close / fs / backup / delete / import / data folder).

mod calls;
pub mod clipboard;
pub mod device;
pub mod error;
mod failure;
pub mod folder_list;
pub mod folder_probe;
mod held_folder;
pub mod host_fs;
pub mod lockfile;
pub mod logging;
pub mod mount;
pub mod settings;

pub mod overwrite;
pub mod password;
pub mod paths;
mod renames;
pub mod runtime_state;
pub mod session;
pub mod store;
mod sys_memory;
pub mod time;
mod trace_cleanup;
pub mod vault;
mod volumes;
#[cfg(windows)]
mod windows_security;

#[cfg(test)]
mod test_support;

pub use calls::{give_ups, run_call, run_opening};
pub use device::{set_platform_identity, this_device, DeviceId, DeviceSystem, ThisDevice};
pub use error::{
    DataFolderDeleteRefusal, FolderWait, ImportBlockReason, ImportBlockedItem, NameHolder, Result,
    TakenName, UprivError,
};
pub use settings::{
    create_vault_group_with_sort, current_password_settings, delete_vault_group, known_vault_ids,
    load_app_settings, load_app_settings_at, load_vault_groups, load_vault_settings,
    quiet_targets_changed, refuse_settings_save_if_busy, remap_grouped_vault_id,
    reorder_vault_group_vaults, reorder_vault_groups, save_app_settings_at,
    save_app_settings_session, save_vault_settings, save_vault_settings_checked,
    update_vault_group, vault_groups_path, vault_settings_path, AppListChanges, AppSettings,
    ListsSaved, LoadedAppSettings, LoggingSettings, PasswordSettings, UiSettings,
    UpdateVaultGroupParams, VaultClipboardSection, VaultGroup, VaultGroupCreate, VaultGroupUpdate,
    VaultGroupsFile, VaultIdentitySection, VaultListChanges, VaultSettings,
    SETTINGS_SAVE_QUIET_TARGETS, VAULT_GROUPS_FILE_NAME,
};

pub use trace_cleanup::{hurry_trace_cleanup, wait_for_trace_cleanup};

pub use password::{
    generate_password, PASSWORD_LENGTH_MAX, PASSWORD_LENGTH_MIN, SEVEN_ZIP_PASSWORD_LENGTH,
    VAULT_PASSWORD_LENGTH,
};
pub use paths::{
    app_home_dir, chosen_data_folder, data_folder_lost, default_data_folder_anchor,
    detect_app_distribution, discover_data_folder_upward, distribution_str,
    env_default_data_folder_anchor, explicit_data_folder, init_app_distribution,
    initialize_data_folder, initialize_data_folder_with, inspect_data_folder_at,
    is_data_folder_marker, open_or_initialize_data_folder, resolve_data_folder,
    setup_default_data_folder_anchor, suggested_data_folder, validate_data_folder, AppDistribution,
    DataFolder, DataFolderContent, DataFolderSource, InitialAppSettings, OpenedDataFolder,
    ResolveDataFolder, ResolveDataFolderOptions, APP_SETTINGS_REL,
};
pub use runtime_state::sweep_stale_mount_leaves;
pub use session::{
    hurry_job, is_data_folder_delete_running, is_data_folder_export_running, is_unlock_in_flight,
    job_status, open_session_ids, skip_job_backup, stop_all_jobs, stop_job, take_ended_vaults,
    vault_activity_blocks_root_switch, ClosePhase, EndedVault, JobStatus, JobStop,
};
pub use store::{
    harden_process_memory, KdfCost, PasswordChangeState, VaultPlainFiles, VaultStorage,
    VaultStorageMode, STORE_FORMAT_VERSION, VAULT_FS_TEXT_MAX_BYTES,
};
pub use time::{utc_filename_stamp, utc_timestamp_iso_millis, utc_ymdhms};
pub use vault::{
    abort_import_vault, apply_data_folder, attach_unlocked_folder,
    attach_unlocked_folder_with_decision, back_up_now, backup_folder_in_use, backup_folder_list,
    backup_folders, backup_preview, change_vault_kdf, change_vault_password, change_vault_storage,
    close_all_vaults, close_all_vaults_now, close_state, close_vault, close_vault_auto,
    close_vault_now, create_vault, create_vault_as_job, data_folder_backup_preview,
    data_folder_backup_trees, data_folder_delete_probe, data_folder_quarantined_files,
    data_folder_size, data_folder_status, data_folder_view, delete_backups, delete_data_folder,
    delete_vault, device_trees, end_lost_sessions, enter_choice, export_backups,
    export_data_folder, export_logical_seven_zip, export_plain_zip, export_store_zip,
    finish_import_session, finish_password_change, folder_status, follow_vault_rename,
    forget_backup_folder, fs_create_file, fs_create_folder, fs_delete, fs_ensure_folder,
    fs_import_from_os_path, fs_list, fs_mkdir, fs_move, fs_os_path, fs_preview_fits, fs_problems,
    fs_read_file, fs_read_range, fs_rename, fs_search, fs_stat, fs_tree_revision, fs_truncate,
    fs_unclaimed_delete, fs_unclaimed_list, fs_unclaimed_put_back, fs_write_file,
    fs_write_from_reader, fs_write_range, give_up_data_folder, hurry_close, hurry_partials,
    hurry_quit, import_into_vault, import_logical_files_zip_path, import_logical_os_path,
    import_logical_seven_zip_path, import_room, import_store, ingest_import_file,
    leave_lost_data_folder, list_backups, list_vaults, load_vault_persistence, move_backups,
    open_import_session, open_vault, open_vault_as_job, pin_backup, plain_held_answer,
    plain_leftover, plain_record_forget, plain_send, plain_status, plain_sync, plain_unsend,
    probe_import_folder, probe_import_zip, probe_logical_seven_zip_path, rebuild_vault,
    remove_plain_leftover, rename_backup, rename_vault, returned_data_folder, search_data_folder,
    set_plain_observer, seven_zip_export_available, sweep_unfinished, taken_names,
    unlocked_destination, unlocked_folder_info, update_blobs, vault_disk_usage, vault_key_status,
    vault_list_item, vault_quarantined_files, vaults_lost_to_letters, wait_for_partials,
    wait_for_previous_app, waits_for_data_folder, ArchiveAnswers, AttachAnswer, AttachDecision,
    BackedUp, BackupDeleteOutcome, BackupDeletingEntry, BackupEntry, BackupFolder,
    BackupFolderDevice, BackupFolderInUse, BackupFolderListing, BackupFolders, BackupNameRoom,
    BackupPreview, BackupScope, BackupSkip, BlobsUpdate, BlockedItems, CarriedSettings,
    CarriedVaultSettings, Checks, ChosenItem, CloseState, CloseVaultOutcome, DataFolderApplied,
    DataFolderApply, DataFolderDeleteOutcome, DataFolderDeleteProbe, DataFolderDetails,
    DataFolderExport, DataFolderExportInclude, DataFolderReturned, DataFolderSearch,
    DataFolderStatus, DataFolderView, DeleteMode, ExportInclude, ExportedFile, FolderDetails,
    FolderStatus, FollowedRename, FsDeleted, FsMoved, ImportEnd, ImportExtras, ImportNote,
    ImportProbe, ImportProbeKind, ImportUnreadable, ImportedInto, ImportedStore, ImportedVault,
    KdfChangeResult, KeyCopies, KeyStatus, OsFolder, OutsideBackups, PasswordChangeFinishResult,
    PasswordChangeResult, PlainCloseSummary, PlainFolderClass, PlainHeldFiles, PlainKeptReason,
    PlainKeptWarning, PlainLeftover, PlainObserver, PlainRecordState, PlainRecordTarget,
    PlainRecordView, PlainStatus, PlainSyncReport, PlainTotals, PlainUnsend, PlainWipe, PreviewFit,
    PreviewKind, Sizes, StatusList, StorageChangeResult, StorageReset, StoreExportInclude,
    UnclaimedFile, UnclaimedItem, UnlockedDestination, UnlockedFolderConfirm, UnlockedFolderInfo,
    VaultDeleteOutcome, VaultDiskUsage, VaultListItem, VaultOpened, VaultPersistence, VaultRebuild,
    VaultRenameResult, VaultWelcome, BACKUP_NAME_MAX_CHARS, WELCOME_FILE_MAX_BYTES,
    WELCOME_README_LOGICAL_PATH,
};

/// Application version (from repo-root `VERSION`, set in build.rs).
pub fn app_version() -> &'static str {
    env!("UPRIV_APP_VERSION")
}
