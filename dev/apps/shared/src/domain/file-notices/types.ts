/** A file core reads that a notice can name (wire `file`). */
export type NoticeFile =
  /** The data folder's `.upriv/app_settings.toml`. */
  | "app_settings"
  /** A vault's `vault_settings.toml`. */
  | "vault_settings"
  /** `.upriv/vault_groups.toml`. */
  | "groups"
  /** The data folder list in the app home. */
  | "data_folder_list"
  /** `.upriv/state.json`. */
  | "state"
  /** A vault's `persistence.json`. */
  | "persistence"
  /** An encrypted file of a vault's `store/data/`. */
  | "blob"
  /** A vault's backup. */
  | "backup";

/** What core found in a file it could not read, and what it did on its own. */
export type FileNoticeKind =
  /** The file did not parse and was renamed aside (`renamedTo`). */
  | "quarantined"
  /** The file was missing and was written again with its defaults. */
  | "missing"
  /** A record of unfinished work in `state.json` did not read; it stays as it is. */
  | "record_unreadable"
  /**
   * The disk could not read part of a vault's encrypted files; a copy or a
   * backup kept the rest.
   */
  | "disk_error"
  /**
   * The newest changes to files of an open vault were gone from the disk
   * before they were saved; those files are as they were at their last save.
   */
  | "changes_lost"
  /**
   * A renamed vault's folder of backups also held some that are not on record
   * in this data folder (`count`), and they stayed there (`folder`).
   */
  | "backups_stayed";

/**
 * One notice, carried once by `data_folder_resolve`, `vault_list`, or
 * `vault_sessions_ended` (`fileNotices`), and toasted once.
 */
export interface FileNotice {
  kind: FileNoticeKind;
  file: NoticeFile;
  /** For a vault's file. */
  vaultId?: string;
  /** The vault's name, when it reads. */
  vaultName?: string;
  /** For `quarantined`: the name the file was renamed to. */
  renamedTo?: string;
  /** For `backups_stayed`: the folder they are in. */
  folder?: string;
  /** For `backups_stayed`: how many. */
  count?: number;
}
