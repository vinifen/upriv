import { BACKUPS_FOLDER_NAME, fixedChoiceLabel, type ListTranslate } from "../folder-lists";
import { fileNameOfPath } from "../format";
import {
  DEFAULT_BACKUP_FOLDER,
  type BackupFolder,
  type BackupFolderListing,
  type BackupFolders,
} from "./types";

/** The folder a backup key names, as `BackupFolder.folder`. */
export function backupKeyFolder(key: string): string {
  return key.slice(0, key.indexOf("/"));
}

/**
 * The folders worth asking for backups, in core's order: the one used last,
 * the default folder, those the vault's record names, and the one in use once
 * it is known. The rest of this device's lists hold none yet.
 */
export function backupFoldersToAsk(
  { folders }: BackupFolders,
  inUse: string | null,
): BackupFolder[] {
  return folders.filter(
    ({ folder, recorded }, index) =>
      index === 0 || recorded || folder === DEFAULT_BACKUP_FOLDER || folder === inUse,
  );
}

/** `folder` as it answered `listing`: where it is now, and the name it holds itself. */
export function answeredBackupFolder(
  folder: BackupFolder,
  listing: BackupFolderListing | null,
): BackupFolder {
  if (!listing) return folder;
  return { ...folder, path: listing.path || folder.path, name: listing.name ?? folder.name };
}

/**
 * The last part of the folder the person chose, which holds `upriv-backups`
 * (`USB` for `/media/usb/USB/upriv-backups/notes`). Upriv's own folders have
 * the same names in every one.
 */
function chosenFolderName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean).slice(0, -1);
  if (parts.length > 1 && parts[parts.length - 1] === BACKUPS_FOLDER_NAME) parts.pop();
  return parts.pop() ?? fileNameOfPath(path);
}

/**
 * What the Backups window calls each folder, by its key: its name, the
 * default folder's own label, or where it is when it has none ("Backups ·
 * USB"). Folders of one name show where they are too. `shownPath` names a
 * folder as the screen does.
 */
export function backupFolderTitles(
  folders: readonly Pick<BackupFolder, "folder" | "name" | "path">[],
  t: ListTranslate,
  shownPath: (path: string) => string = (path) => path,
): Map<string, string> {
  const isDefault = (folder: string) => folder === DEFAULT_BACKUP_FOLDER;
  const names = folders.map(
    ({ folder, name }) => name.trim() || (isDefault(folder) ? fixedChoiceLabel("default", t) : ""),
  );
  return new Map(
    folders.map(({ folder, path }, index) => {
      const name = names[index];
      const shared = names.filter((other) => other === name).length > 1;
      const title =
        name && (isDefault(folder) || !shared)
          ? name
          : `${name || t("modal.backup.title")} · ${chosenFolderName(shownPath(path))}`;
      return [folder, title];
    }),
  );
}

/** The backups of `keys` that a move into `folder` takes there: all but those it already holds. */
export function backupsMovedInto(folder: string, keys: readonly string[]): string[] {
  return keys.filter((key) => backupKeyFolder(key) !== folder);
}

/** The folders of `order` that can take a backup of `keys`. With none, Move is disabled. */
export function backupMoveFolders(order: readonly string[], keys: readonly string[]): string[] {
  return order.filter((folder) => backupsMovedInto(folder, keys).length > 0);
}
