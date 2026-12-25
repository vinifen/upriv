import { useState } from "react";
import {
  backupDestinationLabels,
  backupMoveDestinations,
  backupsMovedInto,
  type BackupDestination,
  type ListTranslate,
  type VaultBackupSection,
} from "../domain";

export interface BackupMoveStepProps {
  keys: readonly string[];
  folders: readonly VaultBackupSection[];
  /** The folders of this device's lists (`useVaultBackups`). */
  destinations: readonly BackupDestination[];
}

/**
 * The Move panel of the Backups window: the folders that can take a chosen
 * backup, by name. The window opens it only while there is one
 * (`backupMoveDestinations`).
 */
export function useBackupMoveStep(
  { keys, folders, destinations }: BackupMoveStepProps,
  t: ListTranslate,
) {
  const [chosen, choose] = useState("");
  const offered = backupMoveDestinations(destinations, keys, folders);
  const labels = backupDestinationLabels(offered, t);
  const options = offered.map(({ path }, index) => ({ value: path, label: labels[index] }));
  const path = options.find((option) => option.value === chosen)?.value ?? options[0]?.value ?? "";
  return {
    options,
    /** The chosen folder. */
    path,
    choose,
    /** The chosen backups that are not in that folder yet. */
    items: backupsMovedInto(path, keys, folders),
  };
}
