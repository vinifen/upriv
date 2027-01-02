import { useState } from "react";
import { backupMoveFolders, backupsMovedInto, type BackupFolders } from "../domain";

export interface BackupMoveStepProps {
  keys: readonly string[];
  /** Every folder of the vault's backups (`useVaultBackups`). */
  folders: BackupFolders;
  /** What the window calls each folder (`backupFolderTitles`). */
  titles: ReadonlyMap<string, string>;
}

/**
 * The Move panel of the Backups window: the folders of this device's lists
 * that can take a chosen backup, by name. The window opens it only while
 * there is one (`backupMoveFolders`).
 */
export function useBackupMoveStep({ keys, folders, titles }: BackupMoveStepProps) {
  const [chosen, choose] = useState("");
  const offered = backupMoveFolders(folders.order, keys);
  const folder = offered.includes(chosen) ? chosen : (offered[0] ?? "");
  return {
    options: offered.map((value) => ({ value, label: titles.get(value) ?? value })),
    /** The chosen folder, by key. */
    folder,
    /** Where it is. */
    path: folders.folders.find((known) => known.folder === folder)?.path ?? "",
    choose,
    /** The chosen backups that are not in that folder yet. */
    items: backupsMovedInto(folder, keys),
  };
}
