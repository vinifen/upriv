import { useCallback } from "react";
import type { BackupService, JobService, VaultPathWriteResult } from "../services";
import { useCoreJob, type CoreJob } from "./useCoreJob";

/** One backup export in flight. */
export type BackupExportJob = CoreJob<{
  vaultId: string;
  /** The backups being copied (`backupEntryKey`). */
  keys: readonly string[];
}>;

export interface BackupExportJobEvents {
  onExported: (result: VaultPathWriteResult) => void;
  onFailed: (error: unknown) => void;
  /** The export was stopped and left no file. */
  onCancelled: () => void;
  /** Core refused the stop: the file is being put in place. */
  onStopRefused: (error: unknown) => void;
}

/**
 * Backup export, owned by the vault list so it keeps running when the Backups
 * window closes and that window shows it again when it reopens. One at a time,
 * of any vault. The vault stays free: a backup is a frozen file, so the row
 * shows the export as a mark beside its name, not as its status.
 */
export function useBackupExportJob(
  backupService: BackupService,
  jobs: JobService,
  events: BackupExportJobEvents,
) {
  const {
    job,
    start: startJob,
    stop,
  } = useCoreJob<{ vaultId: string; keys: readonly string[] }, VaultPathWriteResult>(jobs, {
    onDone: (result) => events.onExported(result),
    onFailed: (error) => events.onFailed(error),
    onCancelled: () => events.onCancelled(),
    onStopRefused: (error) => events.onStopRefused(error),
  });

  /**
   * Start copying the backups `keys` into `destDir`, each with the vault's
   * folder lists when `folderLists`. False while one runs.
   */
  const start = useCallback(
    (vaultId: string, keys: readonly string[], destDir: string, folderLists: boolean): boolean => {
      if (keys.length === 0) return false;
      return startJob({ vaultId, keys }, (id) =>
        backupService.exportTo(vaultId, keys, folderLists, destDir, id),
      );
    },
    [backupService, startJob],
  );

  return { job, start, stop };
}
