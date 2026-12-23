import { useCallback, useEffect, useState } from "react";
import { exportFolderIssue } from "../domain";

/** What the step needs from a platform's export folder field. */
export interface BackupExportFolder {
  path: string;
  picking: boolean;
  /** A pick still open is let go when it answers. */
  cancelPick: () => void;
}

export interface UseBackupExportStepOptions {
  folder: BackupExportFolder;
  /** The Backups window is up. */
  open: boolean;
  /** Keys of the backups listed now: a step for one that left the list ends. */
  listed: readonly string[];
  /** A backup export is running, of any vault. */
  busy: boolean;
  onBusy: () => void;
  /** Export these backups into `destDir`. */
  onStart: (keys: readonly string[], destDir: string) => void;
}

/**
 * The folder step of a backup export in the Backups window. `begin` shows the
 * step for its backups. The field's own button opens the picker, and `confirm`
 * starts the export, so the person sees where the file goes.
 */
export function useBackupExportStep({
  folder,
  open,
  listed,
  busy,
  onBusy,
  onStart,
}: UseBackupExportStepOptions) {
  const [keys, setKeys] = useState<readonly string[] | null>(null);
  const { path, picking, cancelPick } = folder;

  const begin = useCallback(
    (chosen: readonly string[]) => {
      if (chosen.length === 0) return;
      if (busy) {
        onBusy();
        return;
      }
      setKeys([...chosen]);
    },
    [busy, onBusy],
  );

  /** Export into the folder in the field. Waits while it is missing or a pick is open. */
  const confirm = useCallback(() => {
    if (keys === null || picking || exportFolderIssue(path) !== null) return;
    setKeys(null);
    onStart(keys, path.trim());
  }, [keys, onStart, path, picking]);

  const cancel = useCallback(() => {
    setKeys(null);
    cancelPick();
  }, [cancelPick]);

  useEffect(() => {
    if (!open || (keys && (busy || keys.some((key) => !listed.includes(key))))) cancel();
  }, [busy, cancel, keys, listed, open]);

  return { keys, begin, confirm, cancel };
}
