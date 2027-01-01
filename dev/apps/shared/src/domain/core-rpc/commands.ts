/**
 * Rust RPC method names used by both desktop (`upriv-daemon`) and mobile (`upriv-ffi`).
 * DX only — handlers live in `upriv-rpc` (`handle_rpc`).
 * Keep string values in sync with `upriv-rpc` match arms.
 * Parity fixture (not runtime): `tests/rpc-methods.json` — TS + Rust tests only.
 */
export const CORE_RPC_COMMANDS = {
  APP_VERSION: "app_version",
  /** This device's ID when it has one, its system. */
  DEVICE_INFO: "device_info",
  DEVICE_RENAME: "device_rename",
  FOLDER_PATH_PREVIEW: "folder_path_preview",
  /**
   * The status of one row of a folder list: whether it answers and takes a
   * write, then what it holds. Each row is its own call, with its own limit.
   */
  FOLDER_STATUS: "folder_status",
  /** Read or set the choice to try first during this run. */
  FOLDER_SESSION: "folder_session",
  APP_SETTINGS_GET: "app_settings_get",
  APP_SETTINGS_SAVE: "app_settings_save",
  LOG_LIST: "log_list",
  LOG_GET: "log_get",
  LOG_DELETE: "log_delete",
  /**
   * Append a allowlisted event to the session log. UI events take no fields —
   * never send vault id, display name, paths, or stack traces.
   */
  LOG_EVENT: "log_event",
  /**
   * The data folder this device uses: `found`, `needs_setup` (the first run),
   * or `choice_failed` (the choice to open did not answer, at launch or once
   * the one in use was lost; `data_folder_search` looks for one that does).
   * Finding the one in use lost ends the vaults still open there,
   * and both answers name them (`ended`).
   */
  DATA_FOLDER_RESOLVE: "data_folder_resolve",
  /** The starting folder of Add folder's picker on desktop. */
  DATA_FOLDER_SUGGESTED_PATH: "data_folder_suggested_path",
  /** The data folder list: every device's group, and where Default is. */
  DATA_FOLDER_LIST: "data_folder_list",
  /**
   * The bytes of every file in the data folder's `.upriv`, for App Info. A
   * walk of every file: core runs it on the folder lane, off the line other
   * calls answer on.
   */
  DATA_FOLDER_SIZE: "data_folder_size",
  /**
   * The files Upriv renamed aside because they did not parse, by name, for
   * Info: a vault's (`vaultId`), or the data folder's and its list's. A
   * listing of folders: core runs it on the folder lane.
   */
  QUARANTINED_FILE_LIST: "quarantined_file_list",
  /**
   * Save the data folder list and open the choice asked for, or the first one
   * once the change put another there or took the one in use off the list. A
   * folder that holds none gets a data folder. After the data folder in use was lost,
   * it ends any vault still open there first; then it needs every vault idle.
   */
  DATA_FOLDER_APPLY: "data_folder_apply",
  /**
   * A job: open the first data folder of the list that answers after the one
   * to open did not (at launch, or once the one in use was lost), once no
   * close or open of the lost one runs. The list stays as it is.
   */
  DATA_FOLDER_SEARCH: "data_folder_search",
  /**
   * Whether a data folder above the one in use, which did not answer when
   * Upriv opened, is back. Core runs it on the folder lane.
   */
  DATA_FOLDER_RETURNED: "data_folder_returned",
  /**
   * The person gives up an opening that does not end, its drive stuck with no
   * error: the calls waiting for that data folder answer
   * `data_folder_unavailable`, and no later one waits for it. Answers from
   * memory, on the control lane.
   */
  DATA_FOLDER_GIVE_UP: "data_folder_give_up",
  VAULT_GROUP_LIST: "vault_group_list",
  VAULT_GROUP_CREATE: "vault_group_create",
  VAULT_GROUP_UPDATE: "vault_group_update",
  VAULT_GROUP_DELETE: "vault_group_delete",
  VAULT_GROUP_SET_COLLAPSED: "vault_group_set_collapsed",
  VAULT_GROUP_REORDER: "vault_group_reorder",
  VAULT_GROUP_REORDER_VAULTS: "vault_group_reorder_vaults",
  VAULT_LIST: "vault_list",
  /** The open vaults core ended by itself with their drive; asked while a vault is open. */
  VAULT_SESSIONS_ENDED: "vault_sessions_ended",
  VAULT_CREATE: "vault_create",
  VAULT_OPEN: "vault_open",
  /** Where an unlock would put a vault's files on this device, found before the password. */
  VAULT_UNLOCKED_DESTINATION: "vault_unlocked_destination",
  /** Leftover plaintext folder for recovery, or null. */
  VAULT_PLAIN_LEFTOVER: "vault_plain_leftover",
  /** Wipe a leftover plaintext folder (recovery Remove). */
  VAULT_PLAIN_LEFTOVER_REMOVE: "vault_plain_leftover_remove",
  /** One sync pass of an open plaintext folder. Mobile calls this on foreground. */
  VAULT_PLAIN_SYNC: "vault_plain_sync",
  VAULT_PLAIN_STATUS: "vault_plain_status",
  /** Apply or restore held mass deletions. */
  VAULT_PLAIN_HELD_ANSWER: "vault_plain_held_answer",
  /** Put chosen files in the folder. The sync thread writes them. */
  VAULT_PLAIN_SEND: "vault_plain_send",
  /** Wipe chosen files from the folder. The vault keeps them. */
  VAULT_PLAIN_UNSEND: "vault_plain_unsend",
  VAULT_CLOSE: "vault_close",
  /** A job: a new key for the closed vault, every file rewritten with it. */
  VAULT_CHANGE_PASSWORD: "vault_change_password",
  /** A job: the files an unfinished password change left on earlier keys, rewritten. */
  VAULT_CHANGE_PASSWORD_FINISH: "vault_change_password_finish",
  /** A job: a new Argon2id unlock cost for the closed vault. The password and keys stay. */
  VAULT_CHANGE_KDF: "vault_change_kdf",
  /** A job: the closed vault's storage value sealed with its password, then copied to `vault_settings.toml`. */
  VAULT_CHANGE_STORAGE: "vault_change_storage",
  /**
   * A job after each open: every blob in line with the vault, its key copy the
   * header's and its size rounded or not. Core decides whether any is due.
   */
  VAULT_BLOBS_UPDATE: "vault_blobs_update",
  /** A job: the header from the blobs' key copies, the tree from their records and the backups. */
  VAULT_REBUILD: "vault_rebuild",
  /**
   * Phase of an in-flight `vault_close` (`flush` | `erase` | `backup` | `rotate` | null).
   * Light; polled while closing.
   */
  VAULT_CLOSE_PHASE: "vault_close_phase",
  VAULT_CLOSE_HURRY: "vault_close_hurry",
  VAULT_SETTINGS_GET: "vault_settings_get",
  /**
   * Regular-file bytes under `store/` and `unclaimed/`. Metadata only; not the
   * vault list. A walk of every file: core runs it on the folder lane.
   */
  VAULT_DISK_USAGE: "vault_disk_usage",
  /** Where an open vault's keys stand (files waiting, key copies). Light; reads RAM only. */
  VAULT_KEY_STATUS: "vault_key_status",
  VAULT_SETTINGS_SAVE: "vault_settings_save",
  /** Deep rename: display name + folder/`[vault].id` migration (vault closed). */
  VAULT_RENAME: "vault_rename",
  /** A job on the delete lane: the vault's files go with the chosen mode, its folder last. */
  VAULT_DELETE: "vault_delete",
  VAULT_EXPORT: "vault_export",
  VAULT_UNFINISHED_SWEEP: "vault_unfinished_sweep",
  VAULT_EXPORT_CAPABILITIES: "vault_export_capabilities",
  /** The vault a `.zip` or a folder holds, copied as it is. */
  VAULT_IMPORT_STORE: "vault_import_store",
  VAULT_IMPORT_7Z: "vault_import_7z",
  /** Ordinary `.zip` of documents, or a plain-text `.zip` export. */
  VAULT_IMPORT_FILES_ZIP: "vault_import_files_zip",
  /** One OS file, or the children of one OS folder, streamed into a new vault. */
  VAULT_IMPORT_OS_PATH: "vault_import_os_path",
  /** One OS file or folder streamed into a closed vault, under its own name in its top folder. */
  VAULT_IMPORT_INTO: "vault_import_into",
  /**
   * The room on the data folder's drive for an import whose walk ran outside
   * core: the file manager's batch, or a phone's picked folder.
   */
  IMPORT_ROOM: "import_room",
  EXTERNAL_OVERWRITE: "external_overwrite",
  /** What a chosen file or folder holds, read before anything is made. */
  VAULT_IMPORT_PROBE: "vault_import_probe",
  VAULT_FS_LIST: "vault_fs_list",
  VAULT_FS_SEARCH: "vault_fs_search",
  VAULT_FS_PROBLEMS: "vault_fs_problems",
  VAULT_FS_STAT: "vault_fs_stat",
  /** Blobs the open vault moved to `unclaimed/`: files to put back, and pieces. */
  VAULT_FS_UNCLAIMED_LIST: "vault_fs_unclaimed_list",
  VAULT_FS_UNCLAIMED_PUT_BACK: "vault_fs_unclaimed_put_back",
  VAULT_FS_UNCLAIMED_DELETE: "vault_fs_unclaimed_delete",
  VAULT_FS_REVISION: "vault_fs_revision",
  VAULT_FS_PREVIEW_FITS: "vault_fs_preview_fits",
  VAULT_FS_READ: "vault_fs_read",
  VAULT_FS_READ_RANGE: "vault_fs_read_range",
  VAULT_FS_WRITE: "vault_fs_write",
  VAULT_FS_WRITE_RANGE: "vault_fs_write_range",
  /**
   * Stream an OS file into `store/` in the daemon (no JSON-RPC file bytes).
   * Desktop drop / picker with a real path; mobile `file://` cache copies.
   */
  VAULT_FS_IMPORT_OS_FILE: "vault_fs_import_os_file",
  VAULT_FS_TRUNCATE: "vault_fs_truncate",
  VAULT_FS_CREATE_FILE: "vault_fs_create_file",
  VAULT_FS_CREATE_FOLDER: "vault_fs_create_folder",
  VAULT_FS_ENSURE_FOLDER: "vault_fs_ensure_folder",
  VAULT_FS_DELETE: "vault_fs_delete",
  VAULT_FS_RENAME: "vault_fs_rename",
  VAULT_FS_MOVE: "vault_fs_move",
  /**
   * A copy made in an open vault's file manager: on the system clipboard
   * with the system's sensitive mark, cleared after the vault's timer when
   * enabled and at the vault's close while the clipboard still holds it.
   * `clipboard_unavailable` where core has no clipboard bridge.
   */
  VAULT_FS_CLIPBOARD_WRITE: "vault_fs_clipboard_write",
  /**
   * A copied password: on the system clipboard with the system's sensitive
   * mark, cleared after `[passwords].clipboard_clear_seconds` and on desktop
   * shutdown while the clipboard still holds it. `clipboard_unavailable` where
   * core has no clipboard bridge.
   */
  CLIPBOARD_WRITE_SENSITIVE: "clipboard_write_sensitive",
  /**
   * Check whether a tracked sensitive copy has passed its deadline (after
   * sleep or returning to the foreground on mobile) and clear it if still in place.
   */
  CLIPBOARD_CHECK_EXPIRED: "clipboard_check_expired",
  /** Generate a random password in core using the OS CSPRNG. */
  PASSWORD_GENERATE: "password_generate",
  /**
   * Where a logical item is in the OS: in a plain-text vault's folder or on
   * an encrypted vault's mounted unlocked folder. While the attach runs it
   * answers `attaching`; with no folder, why there is none.
   */
  VAULT_FS_OS_PATH: "vault_fs_os_path",
  /**
   * Mount an open encrypted vault's unlocked folder, walking its chain. A job:
   * the desktop calls it after each encrypted open, a close stops it.
   */
  VAULT_UNLOCKED_FOLDER_ATTACH: "vault_unlocked_folder_attach",
  /** A vault's unlocked folder on this device, for its Info window. */
  VAULT_UNLOCKED_FOLDER_INFO: "vault_unlocked_folder_info",
  /** Forget a plain-text folder on record; its files stay where they are. */
  PLAIN_RECORD_FORGET: "plain_record_forget",
  /** The folders that may hold a vault's backups, with no drive asked. */
  BACKUP_FOLDERS: "backup_folders",
  /** The folder a vault's next backup goes to: the first of its lists that works. */
  BACKUP_FOLDER_IN_USE: "backup_folder_in_use",
  /** The backups one folder holds, checked with its own limit. */
  BACKUP_FOLDER_LIST: "backup_folder_list",
  /** Name a backup, which pins it, or take its name away. */
  BACKUP_RENAME: "backup_rename",
  /** Stop listing a folder of backups that cannot be reached; its files stay. */
  BACKUP_FOLDER_FORGET: "backup_folder_forget",
  /**
   * A job on the delete lane: backups of a closed vault go with the chosen
   * mode. A delete that did not finish goes on with the mode it began with.
   */
  BACKUP_DELETE: "backup_delete",
  BACKUP_PREVIEW: "backup_preview",
  BACKUP_MOVE: "backup_move",
  /** A renamed vault's backups outside the data folder go to the folder of its new name. */
  BACKUP_FOLLOW_RENAME: "backup_follow_rename",
  BACKUP_PIN: "backup_pin",
  /** Zip the closed vault straight into `saves/` where its backups go. */
  BACKUP_WRITE: "backup_write",
  /** Copy one backup zip, or bundle several, into the chosen folder. The vault may be open. */
  BACKUP_EXPORT: "backup_export",
  /**
   * Zip the data folder of a choice of the list (a row, or Default) into
   * `<name>.zip` in the chosen folder: `.upriv`, and its vaults' backups
   * beside it when asked. Every vault of it must be closed or in recovery;
   * they stay held until the zip is written.
   */
  DATA_FOLDER_EXPORT: "data_folder_export",
  /** Strictly read-only summary of a data folder (or Default) for Delete data folder. */
  DATA_FOLDER_DELETE_PROBE: "data_folder_delete_probe",
  /**
   * A job on the delete lane: remove a data folder, its `.upriv` with its
   * vaults' backups beside it, with the chosen mode.
   */
  DATA_FOLDER_DELETE: "data_folder_delete",
  /**
   * Bytes done by the job a `vault_export`, `backup_write`, `backup_export`, or
   * `data_folder_export` request names, or `running: false`. Light; polled.
   */
  JOB_STATUS: "job_status",
  /**
   * Stop that job. Its request fails with `job_stopped` and leaves no file.
   * A job still waiting for its lane ends as soon as it starts.
   */
  JOB_STOP: "job_stop",
  /**
   * Stop the backup that job writes before its change (a password change's
   * Back up first); the job goes on without it. `stopping: false` when it
   * writes none now.
   */
  JOB_SKIP_BACKUP: "job_skip_backup",
  /**
   * Delete now for that job: what it has not overwritten yet goes with no
   * overwrite. `hurried: false` when no job runs under that id.
   */
  JOB_HURRY: "job_hurry",
} as const;

/**
 * Rust RPC methods only mobile (`upriv-ffi`) calls: the Android storage-access
 * data folder and imports streamed from `content://` trees.
 */
export const MOBILE_ONLY_RPC_COMMANDS = {
  /**
   * The phone's identity (`ANDROID_ID` and the device name). Kotlin sends it
   * once when the module starts, before JavaScript can call anything else.
   */
  DEVICE_IDENTITY_SET: "device_identity_set",
  /** The storage-access trees this phone's rows name, for Kotlin to mount. */
  DEVICE_TREES: "device_trees",
  /** The backup SAF trees recorded in a target data folder, for deleting its outside backups on Android. */
  DATA_FOLDER_BACKUP_TREES: "data_folder_backup_trees",
  /** Unlock a just-created vault for streaming. Does not mount a file manager. */
  VAULT_INGEST_OPEN: "vault_ingest_open",
  /** Drop a failed import session and delete the vault. No close backup. */
  VAULT_DISCARD_IMPORT: "vault_discard_import",
} as const;

/**
 * Electron main process — never sent to `upriv-daemon` (handled in `apps/electron/src/main.ts`).
 */
export const SHELL_ONLY_RPC_COMMANDS = {
  APP_EXIT: "app_exit",
  PICK_DIRECTORY: "pick_directory",
  PICK_FILE: "pick_file",
  /** Open the vault mount path in Finder / Explorer / the desktop file manager. */
  REVEAL_IN_FILE_MANAGER: "reveal_in_file_manager",
  /** Open an absolute OS path in Finder / Explorer / the desktop file manager. */
  REVEAL_OS_PATH: "reveal_os_path",
  /** Open a system terminal at the vault mount path (desktop only). */
  OPEN_IN_TERMINAL: "open_in_terminal",
  /** Open the third-party notices the desktop packages carry, in the system's text viewer. */
  OPEN_THIRD_PARTY_NOTICES: "open_third_party_notices",
  /** Windows: whether the WinFsp runtime DLL is already installed. */
  WINFSP_STATUS: "winfsp_status",
  /** Windows: install the bundled WinFsp runtime. Waits on the permission prompt. */
  WINFSP_INSTALL: "winfsp_install",
  /** Linux: whether `fusermount3` and `/dev/fuse` are already usable. */
  FUSE_STATUS: "fuse_status",
  /** Linux: install the distro `fuse3` package. Waits on the permission prompt. */
  FUSE_INSTALL: "fuse_install",
  /**
   * Play an audio or video file of an open vault: `{ id, path }` → `{ token, url }`,
   * an `upriv-media:` address that serves the file by range from RAM until closed.
   */
  MEDIA_STREAM_OPEN: "media_stream_open",
  /** Let go of a stream `media_stream_open` gave: `{ token }`. */
  MEDIA_STREAM_CLOSE: "media_stream_close",
} as const;

export type CoreRpcCommand = (typeof CORE_RPC_COMMANDS)[keyof typeof CORE_RPC_COMMANDS];
export type MobileOnlyRpcCommand =
  (typeof MOBILE_ONLY_RPC_COMMANDS)[keyof typeof MOBILE_ONLY_RPC_COMMANDS];
