import { choiceNameLabel, folderShownName, type ListTranslate } from "../folder-lists";
import { fileNameOfPath } from "../format";
import type { BackupDestination, VaultBackupSection } from "./types";

/** The backups of `keys` that a move into `path` takes there: all but those it already holds. */
export function backupsMovedInto(
  path: string,
  keys: readonly string[],
  sections: readonly VaultBackupSection[],
): string[] {
  const elsewhere = new Set(
    sections
      .filter((section) => section.path !== path)
      .flatMap((section) => section.entries.map((entry) => entry.key)),
  );
  return keys.filter((key) => elsewhere.has(key));
}

/** The folders that can take a backup of `keys`. With none, Move is disabled. */
export function backupMoveDestinations(
  destinations: readonly BackupDestination[],
  keys: readonly string[],
  sections: readonly VaultBackupSection[],
): BackupDestination[] {
  return destinations.filter(({ path }) => backupsMovedInto(path, keys, sections).length > 0);
}

/**
 * What Move calls each of the folders it shows: its name in the folder lists.
 * The vault's list and the app's each number their own rows, so folders that
 * share a name also show the last part of the folder the person added
 * ("Folder 1 · USB"). The end of the full path would not tell them apart:
 * Upriv's own folder there has the same name in every one.
 */
export function backupDestinationLabels(
  destinations: readonly BackupDestination[],
  t: ListTranslate,
): string[] {
  const names = destinations.map(({ choice }) => choiceNameLabel(choice, t));
  return destinations.map(({ folder }, index) => {
    const name = names[index];
    const shared = names.filter((other) => other === name).length > 1;
    return shared && folder ? `${name} · ${fileNameOfPath(folderShownName(folder))}` : name;
  });
}
