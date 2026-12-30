/**
 * A file core keeps in its set of files a newer Upriv wrote (wire `file`):
 * the data folder's and the vaults' own files.
 */
export type TooNewFileKind =
  /** The data folder list in the app home. */
  | "data_folder_list"
  /** The data folder's `.upriv/app_settings.toml`. */
  | "app_settings"
  /** `.upriv/state.json`. */
  | "state"
  /** `.upriv/vault_groups.toml`. */
  | "groups"
  /** A vault's `vault_settings.toml`. */
  | "vault_settings"
  /** A vault's `persistence.json`. */
  | "persistence"
  /** A vault's header files. */
  | "header";

/** One file of `tooNew`, as `vault_list` and `data_folder_resolve` answer it. */
export interface TooNewFile {
  file: TooNewFileKind;
  /** The vault a vault's file belongs to. */
  vaultId?: string;
  /** The number the file holds. */
  formatVersion: number;
  /** The highest number this Upriv reads of that file. */
  readsUpTo: number;
}

/**
 * The file that keeps a vault row from doing anything but Info (wire
 * `tooNew` of a row): one of its own, or `state.json`.
 */
export type VaultTooNew = "vault_settings" | "persistence" | "header" | "state";
