import type { DeviceSystem } from "../device";

/**
 * Saved lists of folders, one group per device: the data folder, the
 * unlocked folders, and the backup folders. A list is its order: Upriv uses
 * the first choice whose folder works, from the top down, each time it needs
 * one, and never changes the order by itself. Core owns the lists and the
 * walk; this module holds their shape and the pure edits a draft makes.
 */

/** A device ID: 32 lowercase hex characters, core's `DeviceId`. */
export type DeviceId = string;

/** Which list a row belongs to: each keeps out of the folders Upriv makes for the others. */
export type FolderListKind = "data_folder" | "unlocked_folder" | "backup_folder";

/** Why a row's path is refused (core `PathIssue`). */
export type FolderPathIssue =
  | "empty"
  | "not_absolute"
  | "reserved"
  | "overlap"
  /** Inside the folder Upriv makes for this same list. */
  | "inside_upriv_folder";

/** The folder Upriv makes for unlocked folders inside a row. */
export const UNLOCKED_FOLDER_NAME = "upriv-unlocked";
/** The folder Upriv makes for backups inside a row, of the app's list and of a vault's. */
export const BACKUPS_FOLDER_NAME = "upriv-backups";
/** Longest row name, in characters. */
export const ROW_NAME_MAX_CHARS = 80;

/** A choice of a list: a row number, or a fixed choice. */
export type Choice<F extends string> = number | F;

/** A folder the person added to a device group. */
export interface FolderRow {
  /** Given when the row is made, never reused while its group exists. */
  number: number;
  /** Up to `ROW_NAME_MAX_CHARS`; empty shows "Folder N". */
  name: string;
  path: string;
  /** The folder Upriv made there, once the row used it. Core's alone: a save never sets it. */
  id?: string;
  /** The draft's alone: the person typed `name`, so a save gives it to the folder. */
  renamed?: true;
}

/** What one list keeps for one device. */
export interface DeviceGroup<F extends string> {
  membership?: string;
  system: DeviceSystem;
  /** Every choice this device may use, first to last. */
  order: Choice<F>[];
  next_number: number;
  /** The rows, in the order's own order. */
  rows: FolderRow[];
}

/** One list's device groups, keyed by device ID. */
export type DeviceGroups<F extends string> = Record<DeviceId, DeviceGroup<F>>;

/** What one list is: its fixed choices, and where its rows may be. */
export interface FolderListPolicy<F extends string> {
  kind: FolderListKind;
  /** Fixed choices. Below the rows, in this order, until the person moves them. */
  fixed: readonly F[];
  /** A fixed choice Upriv uses only once the person puts it in the list. */
  optional?: F;
}

export type DataFolderChoice = "default";
export type AppUnlockedChoice = "beside_data_folder";
export type VaultUnlockedChoice = "inherit";
export type AppBackupChoice = "default";
export type VaultBackupChoice = "inherit" | "default";

export const DATA_FOLDER_LIST: FolderListPolicy<DataFolderChoice> = {
  kind: "data_folder",
  fixed: ["default"],
};
export const APP_UNLOCKED_LIST: FolderListPolicy<AppUnlockedChoice> = {
  kind: "unlocked_folder",
  fixed: ["beside_data_folder"],
  optional: "beside_data_folder",
};
export const VAULT_UNLOCKED_LIST: FolderListPolicy<VaultUnlockedChoice> = {
  kind: "unlocked_folder",
  fixed: ["inherit"],
};
export const APP_BACKUP_LIST: FolderListPolicy<AppBackupChoice> = {
  kind: "backup_folder",
  fixed: ["default"],
};
export const VAULT_BACKUP_LIST: FolderListPolicy<VaultBackupChoice> = {
  kind: "backup_folder",
  fixed: ["inherit", "default"],
};

/** An encrypted vault's own choice for its unlocked folder, on every device, in screen order. */
export const ENCRYPTED_FOLDER_SWITCHES = ["inherit", "on", "off"] as const;

export type EncryptedFolderSwitch = (typeof ENCRYPTED_FOLDER_SWITCHES)[number];

/** `[unlocked_folders]` of `app_settings.toml`. */
export interface AppUnlockedFolders {
  /** Every device: encrypted vaults get an unlocked folder too. */
  when_encrypted: boolean;
  devices: DeviceGroups<AppUnlockedChoice>;
}

/** `[unlocked_folder]` of a vault's `vault_settings.toml`. */
export interface VaultUnlockedFolder {
  when_encrypted: EncryptedFolderSwitch;
  /** Copy of the sealed `VaultIndex::confirm_changes`; editable only while open. */
  confirm_changes: boolean;
  devices: DeviceGroups<VaultUnlockedChoice>;
}

/** `[backup_folders]` of `app_settings.toml`. */
export interface AppBackupFolders {
  devices: DeviceGroups<AppBackupChoice>;
}

/** What a save changes in one device group. A part left out did not change. */
export interface GroupChange<F extends string> {
  membership?: string;
  /** Another device's group goes. The current device's group goes row by row. */
  remove?: true;
  /** Every row of the group; `next_number` comes with it. */
  rows?: FolderRow[];
  /** The rows the person named. The others keep the name their folder has. */
  renamed?: number[];
  next_number?: number;
  /** Every choice of the group, first to last. */
  order?: Choice<F>[];
}

/** What a save changes in one list, per device group. */
export interface ListChanges<F extends string> {
  groups: Record<DeviceId, GroupChange<F>>;
}

/**
 * A changed row path is checked after this pause, so typing asks core once
 * the path settles rather than on every key.
 */
export const FOLDER_PATH_CHECK_DELAY_MS = 500;
