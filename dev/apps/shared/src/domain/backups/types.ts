import type { DeleteMode } from "../delete-mode";
import type { DeviceRef } from "../device";
import type { ChoiceName, FolderState, FolderSwitch } from "../folder-lists";

/** One zip in the Backups window: the `backup_list` entry. */
export interface VaultBackupEntry {
  /** Selects this zip: `<folder>/rotating/<file>` or `<folder>/saves/<file>`, never a path. */
  key: string;
  /** When it was written, UTC `YYYYMMDDHHmmss`, from its `.upriv-meta/upriv-backup.json`. */
  stamp: string;
  /**
   * On-disk name: `<stamp>-<id>.zip`, or `<name>.zip` once named
   * (`<name>_2.zip` while that name is taken). Where `<stamp>-<id>.zip` would
   * pass Windows' path limit, the id is cut at its end, or left out
   * (`<stamp>.zip`).
   */
  fileName: string;
  /**
   * The file's name without `.zip`; empty while it has the form a backup is
   * written with. Naming a backup pins it.
   */
  name: string;
  /** The folder the zip's store sits in: the id of its vault when it was written. */
  vaultId: string;
  /** ISO-8601 from `stamp`. */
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
  /**
   * This data folder wrote it there, or recorded it since. One that is not on
   * record (the same vault in another data folder wrote it, for example) is
   * never deleted by rotation, and stays when a rename moves the others.
   */
  onRecord: boolean;
  /**
   * How long a name of it can be where naming it puts it; `null` when core
   * gave none, and then only `BACKUP_NAME_MAX_CHARS` caps the field.
   */
  nameRoom: BackupNameRoom | null;
}

/**
 * The room a backup's name has in its file name `<name>.zip` (core
 * `BackupNameRoom`), in UTF-16 units and in bytes of UTF-8: the path of its
 * folder and Windows' path limit set it, and file names hold at most 255
 * bytes. A name within both fits.
 */
export interface BackupNameRoom {
  units: number;
  bytes: number;
}

/** Which folder a section shows. */
export type BackupSectionKind =
  | "default"
  /** The folder this device writes to now, when it is not the default folder. */
  | "in_use"
  /** A folder that is not in use: Upriv writes nothing there, and deletes nothing on its own. */
  | "other";

/** One folder's backups, and what that folder can do now. */
export interface VaultBackupSection {
  /** `data`, a folder reference, or `use`: names the folder for `backup_folder_forget`. */
  folder: string;
  kind: BackupSectionKind;
  path: string;
  /** The device that wrote there; `null` for the default folder. */
  device: DeviceRef | null;
  status: FolderState;
  /** Its backups. A zip whose delete started is never one of them. */
  entries: VaultBackupEntry[];
  /** The zips whose delete started there and did not finish. */
  deleting: VaultBackupDeleting[];
  /** The zips there a newer Upriv wrote: counted, never listed. */
  tooNewCount: number;
  /** The zips there whose read failed: counted, never listed, and they hold an export back. */
  unreadableCount: number;
}

/**
 * A zip whose delete started (`backup_list` `deleting`): set aside as
 * `<name>.deleting`, or still under its name. A delete in the queue covers
 * it, or Continue and Delete now finish it.
 */
export interface VaultBackupDeleting {
  /** Selects it, with the zip's name: `<folder>/rotating/<file>` or `<folder>/saves/<file>`. */
  key: string;
  /** The zip's file name. */
  fileName: string;
  /** Its name, as `VaultBackupEntry.name` reads it. */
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

/** `backup_list`: one section per folder, the default folder first, then the folder in use. */
export interface VaultBackupListing {
  sections: VaultBackupSection[];
}

/** How many backups a folder holds. */
export interface BackupsInFolder {
  folder: string;
  count: number;
}

/** One folder Move offers (`backup_destinations`). */
export interface BackupDestination {
  /** The folder that holds the vault's zips there: what `backup_move` takes. */
  path: string;
  choice: ChoiceName;
  /** The folder the person added to the list; `null` for the default folder. */
  folder: string | null;
}

/** The file an export of backups wrote into the folder the person chose. */
export interface VaultBackupExported {
  path: string;
  size: number;
  /** How many parts of the backups were damaged. Each went in as it was. */
  partsDamaged: number;
}

/** A finished Back up now. */
export interface VaultBackupWritten {
  backup: VaultBackupEntry;
  /** The folder it went to is not the last backup's. */
  switched: FolderSwitch | null;
  /**
   * Zips of the vault are recorded outside the default folder once this one is,
   * as `vault_list` reads it: the row follows it with no reload.
   */
  outsideBackups: boolean;
}
