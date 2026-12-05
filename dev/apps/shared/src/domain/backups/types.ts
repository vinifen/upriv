import type { DeleteMode } from "../delete-mode";
import type { DeviceRef } from "../device";
import type { FolderState, FolderSwitch } from "../folder-lists";

/** One zip in the Backups window: the `backup_list` entry. */
export interface VaultBackupEntry {
  /** Selects this zip: `<folder>/<file>` or `<folder>/saves/<file>`, never a path. */
  key: string;
  stamp: string;
  /** On-disk name, `<stamp>-<id>.zip`, or `<stamp>-<id> <name>.zip` once named. */
  fileName: string;
  /** The name the person gave it; empty when it has none. Naming a backup pins it. */
  name: string;
  /** Vault id recorded inside this backup zip (`config.toml`), or the zip name's slug when absent. */
  vaultId: string;
  /** ISO-8601 from the stamp. */
  createdAt: string;
  sizeBytes: number;
  /** A pin under `saves/`: keep-last never deletes it. */
  saved: boolean;
  /** Where the zip is on this device. */
  path: string;
  /**
   * Its header opens with less effort than the vault's: less memory or fewer
   * passes. Someone who has the zip guesses the password at that lower cost.
   */
  weakerUnlock: boolean;
  /** Its header asks more memory or more passes than the vault's, and less of neither. */
  strongerUnlock: boolean;
  /** Its header carries a different password generation than the vault's current header. */
  differentPassword: boolean;
}

/** Which folder a section shows. */
export type BackupSectionKind =
  | "data_folder"
  /** The folder this device writes to now, when it is not the data folder. */
  | "in_use"
  /** A folder Upriv no longer writes to or deletes from on its own. */
  | "other";

/** One folder's backups, and what that folder can do now. */
export interface VaultBackupSection {
  /** `data`, a folder reference, or `use`: names the folder for `backup_folder_forget`. */
  folder: string;
  kind: BackupSectionKind;
  path: string;
  /** The device that wrote there; `null` for the data folder. */
  device: DeviceRef | null;
  status: FolderState;
  /** Its backups. A zip whose delete started is never one of them. */
  entries: VaultBackupEntry[];
  /** The zips whose delete started there and did not finish. */
  deleting: VaultBackupDeleting[];
}

/**
 * A zip whose delete started (`backup_list` `deleting`): set aside as
 * `<name>.deleting`, or still under its name. A delete in the queue covers
 * it, or Continue and Delete now finish it.
 */
export interface VaultBackupDeleting {
  /** Selects it, with the zip's name: `<folder>/<file>` or `<folder>/saves/<file>`. */
  key: string;
  stamp: string;
  /** The zip's name. */
  fileName: string;
  name: string;
  saved: boolean;
  /** Of the file found; `0` when its folder could not be read. */
  sizeBytes: number;
  /** The mode it goes on with. */
  mode: DeleteMode;
}

/** `backup_delete`. */
export interface BackupDeleteOutcome {
  /** The zips that are gone. */
  removed: number;
  /** The folders that did not answer: their zips stay listed as not fully deleted. */
  keptFolders: string[];
}

/** `backup_list`: one section per folder, the data folder first, then the folder in use. */
export interface VaultBackupListing {
  sections: VaultBackupSection[];
}

/** A finished Back up now, and the switches its folder needed. */
export interface VaultBackupSaved {
  backup: VaultBackupEntry;
  switches: FolderSwitch[];
  /**
   * Zips of the vault are recorded outside the data folder once this one is,
   * as `vault_list` reads it: the row follows it with no reload.
   */
  outsideBackups: boolean;
}
