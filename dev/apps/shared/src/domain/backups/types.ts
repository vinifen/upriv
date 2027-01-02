import type { DeleteMode } from "../delete-mode";
import type { DeviceRef } from "../device";
import type { FolderState, FolderSwitch } from "../folder-lists";

/** One zip in the Backups window: an entry of `backup_folder_list`. */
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
  /** In `saves/`: keep-last never deletes it. */
  pinned: boolean;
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

/** The key of the default folder, `upriv-backups/<id>/` beside `.upriv`. */
export const DEFAULT_BACKUP_FOLDER = "data";

/** A folder of a vault's backups, as its record and this device's lists say. */
export interface BackupFolder {
  /** Names it in backup keys and in every call about it: `data`, or core's own reference. */
  folder: string;
  path: string;
  /** The name the lists keep for it; empty when it has none. */
  name: string;
  /** The device that writes there; `null` for the default folder. */
  device: DeviceRef | null;
  /** The vault's record names a zip there, or a delete that did not finish. */
  recorded: boolean;
}

/** `backup_folders`, which asks no drive. */
export interface BackupFolders {
  /**
   * The one this device used last, the default folder, the others the vault's
   * record names, then the rest of this device's lists.
   */
  folders: BackupFolder[];
  /** The folders of this device's lists, in the order a backup tries them, by key. */
  order: string[];
}

/** `backup_folder_in_use`: where the vault's next backup goes, and whether it can take one. */
export interface BackupFolderInUse {
  folder: string;
  status: FolderState;
}

/** `backup_folder_list`: what one folder holds of the vault's backups. */
export interface BackupFolderListing {
  folder: string;
  /** Where the folder is now: a drive found at another letter or mount point counts. */
  path: string;
  /** The folder's own name, empty when it has none; `null` when it could not be read. */
  name: string | null;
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

/** A folder and what it answered. */
export interface BackupFolderRead {
  /** As it answered, once it did (`answeredBackupFolder`). */
  folder: BackupFolder;
  /** `null` until it answers the first time; kept while it is asked again. */
  listing: BackupFolderListing | null;
  /** Why the last call about it failed; `null` when it did not. */
  error: unknown;
  /** It is being asked. */
  reading: boolean;
}

/**
 * A zip whose delete started (`backup_folder_list` `deleting`): set aside as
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
  pinned: boolean;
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

/** How many backups a folder holds. */
export interface BackupsInFolder {
  folder: string;
  count: number;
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
