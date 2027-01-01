/**
 * Vault wire codes from `upriv-rpc` (`map_core_err`).
 *
 * Mid-session integrity (vault layer): `vault_not_found` when the root is valid
 * but `vaults/<id>` is gone — do **not** reopen DataFolderGate (root still OK).
 * See AGENT.md § mid-session integrity.
 */
export const VAULT_ERROR_CODES = {
  /** Mapped in Rust `UprivError::VaultNotFound`. */
  NOT_FOUND: "vault_not_found",
  WRONG_PASSWORD: "wrong_password",
  /** The password opens a header of this vault, but the files are newer: an earlier password. */
  PASSWORD_OUTDATED: "password_outdated",
  /**
   * A password change on this vault did not finish, and this password cannot
   * settle it: the unlock window asks for the new password.
   */
  PASSWORD_CHANGE_INTERRUPTED: "password_change_interrupted",
  /**
   * No header file reads, or every one is older than the files. The unlock
   * window offers the rebuild, which reads the header back from the files.
   */
  HEADER_UNREADABLE: "vault_header_unreadable",
  VAULT_ALREADY_OPEN: "vault_already_open",
  VAULT_NOT_OPEN: "vault_not_open",
  VAULT_ALREADY_EXISTS: "vault_already_exists",
  /** Something holds the name, or one with its folder form (`details`: `parseTakenVaultName`). */
  VAULT_NAME_TAKEN: "vault_name_taken",
  /** The data folder's drive was mounted without the letters of the name. */
  VAULT_NAME_NOT_ON_DRIVE: "vault_name_not_on_drive",
  VAULT_UNLOCK_BLOCKED: "vault_unlock_blocked",
  INSUFFICIENT_RAM: "insufficient_ram",
  /**
   * A vault made moments ago did not open from the disk with its password:
   * the device did not derive the same key twice. Nothing was kept.
   */
  KEY_NOT_REPRODUCIBLE: "key_not_reproducible",
  /** Portable `.7z` export could not keep logical bytes in RAM. */
  INSUFFICIENT_RAM_EXPORT: "insufficient_ram_export",
  /**
   * The free RAM cannot hold one worker of a `.7z` import (`details.needed`,
   * and `details.available`, `null` when the system reports none).
   */
  INSUFFICIENT_RAM_IMPORT: "insufficient_ram_import",
  VAULT_STORE_INVALID: "vault_store_invalid",
  /**
   * Work on this open vault panicked in core, so its session is not used
   * again. The close that answers this ended it with nothing saved: the vault
   * is in recovery.
   */
  VAULT_SESSION_BROKEN: "vault_session_broken",
  /**
   * The folder the work was in is not there anymore: its drive went away, came
   * back without something Upriv had written, or gave its place to another
   * one. Core ended the vault's session with nothing more written.
   */
  VAULT_DRIVE_LOST: "vault_drive_lost",
  /** A group change core refuses as it is: the window reads the groups again. */
  GROUPS_INVALID: "vault_groups_invalid",
  GROUP_NOT_FOUND: "vault_group_not_found",
  PLAIN_DESTINATION_INVALID: "plain_destination_invalid",
  PLAIN_LEFTOVER: "plain_leftover",
  /**
   * Another device still has a plain-text folder of this vault on record
   * (`details.device`, `details.system`, `details.path`): the vault cannot be deleted yet.
   */
  PLAIN_ELSEWHERE: "vault_plain_elsewhere",
  /** This device has no ID for this run: a plain-text vault does not open. */
  DEVICE_UNKNOWN: "device_unknown",
  PLAIN_NAMES_UNSUPPORTED: "plain_names_unsupported",
  PLAIN_SPACE_SHORT: "plain_space_short",
  PLAIN_FOLDER_UNWRITABLE: "plain_folder_unwritable",
  PLAIN_FOLDER_LOST: "plain_folder_lost",
  /** Settings save refused while session open / mid-close (edit-policy quiet targets). */
  SETTINGS_BUSY: "vault_settings_busy",
  /** The vault's `vault_settings.toml` does not parse, or a save sent settings core refuses. */
  SETTINGS_INVALID: "vault_settings_invalid",
  PATH_NOT_FOUND: "vault_path_not_found",
  PATH_EXISTS: "vault_path_exists",
  FILE_TOO_LARGE: "vault_file_too_large",
  /**
   * Part of a file's data is missing or damaged (`details.problem`). The file
   * stays in the vault, marked in the explorer; the rest of the vault works.
   */
  FILE_UNREADABLE: "vault_file_unreadable",
  /** No unclaimed file of that name can be put back: it was put back or deleted already. */
  UNCLAIMED_NOT_FOUND: "vault_unclaimed_not_found",
  /**
   * An unclaimed file is a copy of a file the vault holds under the same id
   * (a sync tool's copy, an earlier write): it goes back once that file is deleted.
   */
  UNCLAIMED_IN_USE: "vault_unclaimed_in_use",
  /**
   * The password opened the header, but neither index file opens: the tree
   * is lost and the files are not. The unlock window offers the rebuild.
   */
  INDEX_UNREADABLE: "vault_index_unreadable",
  /** A rebuild was asked for a vault whose header and index open. */
  REBUILD_NOT_NEEDED: "vault_rebuild_not_needed",
  /**
   * A password change needs room for its largest file, twice the index, and a
   * margin (`details.needed`, `details.available`).
   */
  PASSWORD_CHANGE_SPACE_SHORT: "password_change_space_short",
  /**
   * The disk could not read a file (`details.path`), so a password change or
   * Finish stopped before it rewrote it.
   */
  PASSWORD_CHANGE_FILE_UNREAD: "password_change_file_unread",
  /** The vault is being deleted, or a delete of it did not finish. */
  VAULT_DELETING: "vault_deleting",
  /** An import has not finished the vault: still filling it, or the launch sweep removes it. */
  VAULT_IMPORT_UNFINISHED: "vault_import_unfinished",
  /** The discard of an unfinished import named a vault no import is filling: it stays as it is. */
  VAULT_NOT_IMPORTING: "vault_not_importing",
  VAULT_OPEN_ELSEWHERE: "vault_open_elsewhere",
  MOUNT_FAILED: "vault_mount_failed",
  /** Windows directory mount needs NTFS or ReFS. exFAT and FAT cannot hold it. */
  MOUNT_UNSUPPORTED: "vault_mount_unsupported",
  /** The path of a dropped or picked `.zip`, `.7z`, or vault folder is missing, relative, or unreadable. */
  IMPORT_ARCHIVE_NOT_FOUND: "import_archive_not_found",
  /**
   * A chosen `.zip`, `.7z`, or vault folder an import cannot use: it is
   * damaged past what the import goes around, or what it holds cannot go into
   * a vault. What was chosen is at fault, not the vault it was for.
   */
  IMPORT_ARCHIVE_INVALID: "import_archive_invalid",
  /** File-manager OS path is relative, missing, a symlink, or inside `store/`. */
  IMPORT_SOURCE_UNREADABLE: "import_source_unreadable",
  /**
   * What the person chose holds items that cannot be imported, so nothing
   * was (`details.count`, `details.items`): `parseImportBlocked`.
   */
  IMPORT_BLOCKED: "import_blocked",
  /**
   * The chosen archive unpacks to far more than its size, so nothing was
   * imported before the person says so (`details.packed`, `details.bytes`,
   * `details.files`): `parseImportUnpacksLarge`.
   */
  IMPORT_UNPACKS_LARGE: "import_unpacks_large",
  /**
   * The data folder's drive cannot hold what an import would put in the
   * vault, checked before anything is written (`details.needed`,
   * `details.available`): `importSpaceShort`.
   */
  IMPORT_SPACE_SHORT: "import_space_short",
  /**
   * What the person chose to import stopped answering during the copy: its
   * drive was removed, or its share or tree went away. What got in stays.
   */
  IMPORT_SOURCE_GONE: "import_source_gone",
  /** Export, a password or Unlock effort change, or Finish refused while the vault is open or closing. */
  VAULT_MUST_BE_CLOSED: "vault_must_be_closed",
  /** Open refused while export, a password change, or an Unlock effort change holds the vault. */
  VAULT_BUSY: "vault_busy",
  /** New password matches the current one. Not a broken vault header. */
  PASSWORD_UNCHANGED: "password_unchanged",
  /** The unlock effort asked matches the header's. Not a broken vault header. */
  KDF_UNCHANGED: "kdf_unchanged",
  /** A Storage change asked for the value `vault_settings.toml` already shows; refused before the password. */
  STORAGE_UNCHANGED: "storage_unchanged",
  /** A plain-text `.zip` export into a folder where an interrupted one could not be identified and wiped. */
  PLAIN_EXPORT_RECOVERY_UNAVAILABLE: "plain_export_recovery_unavailable",
  PLAIN_EXPORT_CLEANUP_FAILED: "plain_export_cleanup_failed",
  /** A path of this device under an account folder Upriv cannot determine: nothing that keeps it is written. */
  ACCOUNT_FOLDER_UNKNOWN: "account_folder_unknown",
  /** A vault export or the data-folder export chose a folder inside a `.upriv`. */
  EXPORT_DESTINATION_RESERVED: "export_destination_reserved",
  /** The folder chosen for an export is gone, is no folder, or does not answer. */
  EXPORT_FOLDER_NOT_FOUND: "export_folder_not_found",
  /** The drive of the folder an export goes to has no room for its file. */
  EXPORT_SPACE_SHORT: "export_space_short",
  /** That drive's file system holds no file as large as the export (FAT32 stops at 4 GiB). */
  EXPORT_FILE_TOO_LARGE: "export_file_too_large",
  /** Delete or pin of a backup a copy is reading (a backup export, a create from a backup). */
  BACKUP_IN_USE: "backup_in_use",
  /** A folder list change core cannot apply as it is (a row number or a choice it does not know). */
  FOLDER_LIST_INVALID: "folder_list_invalid",
  /** A row path this device's system cannot hold, or an empty one (`details.path`). */
  FOLDER_PATH_INVALID: "folder_path_invalid",
  /** A row path inside a `.upriv` (`details.path`). */
  FOLDER_PATH_RESERVED: "folder_path_reserved",
  /** A row path already in the group, or a fixed choice's folder (`details.path`). */
  FOLDER_PATH_DUPLICATE: "folder_path_duplicate",
  /** A row inside a folder Upriv makes for another list (`details.path`). */
  FOLDER_OVERLAP: "folder_overlap",
  /** A row inside a folder Upriv makes for this same list (`details.path`). */
  FOLDER_INSIDE_UPRIV_FOLDER: "folder_inside_upriv_folder",
  /** An unlocked folder row a vault is open in cannot be deleted (`details.path`). */
  FOLDER_IN_USE: "folder_in_use",
  /**
   * A plain-text folder on record cannot be reached here (`details.device`,
   * `details.system`, `details.path`).
   */
  PLAIN_FOLDER_UNREACHABLE: "plain_folder_unreachable",
  /**
   * A plain-text record of this vault in `state.json` does not read: the
   * vault does not unlock or delete until the person forgets that record.
   */
  PLAIN_RECORD_UNREADABLE: "plain_record_unreadable",
  /**
   * A newer Upriv wrote a file this call needs (`details.file`,
   * `details.formatVersion`). Nothing touched it.
   */
  FILE_TOO_NEW: "file_too_new",
  /** A plain-text open with no unlocked folder in this device's lists. */
  UNLOCKED_FOLDER_UNSET: "unlocked_folder_unset",
  /** No choice of the unlocked folder chain can take this vault (`details.path`). */
  UNLOCKED_FOLDER_UNAVAILABLE: "unlocked_folder_unavailable",
  /** FUSE or WinFsp is not installed. */
  MOUNT_DRIVER_MISSING: "vault_mount_driver_missing",
  /** No backup folder of the chain, the data folder included, can take the zip (`details.reason`). */
  BACKUP_UNAVAILABLE: "backup_unavailable",
  /** A backup name that is too long or holds only characters a system refuses. */
  BACKUP_NAME_INVALID: "backup_name_invalid",
  /**
   * A backup name that does not fit in the zip's file name where it is, even
   * with no id (`details.room`: how many of its characters fit).
   */
  BACKUP_NAME_TOO_LONG: "backup_name_too_long",
} as const;

export type VaultErrorCode = (typeof VAULT_ERROR_CODES)[keyof typeof VAULT_ERROR_CODES];

const VAULT_ERROR_CODE_VALUES = new Set<string>(Object.values(VAULT_ERROR_CODES));

export function isVaultErrorCode(code: string): code is VaultErrorCode {
  return VAULT_ERROR_CODE_VALUES.has(code);
}
