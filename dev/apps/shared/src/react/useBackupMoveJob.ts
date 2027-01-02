import { useCallback } from "react";
import type { BackupService, JobService } from "../services";
import { useCoreJob, type CoreJob } from "./useCoreJob";

type BackupMove = {
  vaultId: string;
  /** The backups being moved (`backupEntryKey`). */
  keys: readonly string[];
};

/** One move of backups in flight. */
export type BackupMoveJob = CoreJob<BackupMove>;

export interface BackupMoveJobEvents {
  onMoved: (count: number) => void;
  onFailed: (error: unknown) => void;
  /** The move was stopped: what was moved before stays moved. */
  onCancelled: () => void;
  /** Core refused the stop. */
  onStopRefused: (error: unknown) => void;
  /** It ended, whichever way: some of the backups may be in the new folder. */
  onEnded: () => void;
}

/**
 * The move of a vault's backups into another folder of this device's lists,
 * owned by the vault list so it keeps running when the Backups window closes
 * and that window shows it again when it reopens. One at a time, of any vault,
 * which opens and closes meanwhile.
 */
export function useBackupMoveJob(
  backupService: BackupService,
  jobs: JobService,
  events: BackupMoveJobEvents,
) {
  const {
    job,
    start: startJob,
    stop,
  } = useCoreJob<BackupMove, void>(jobs, {
    onDone: (_result, { keys }) => {
      events.onMoved(keys.length);
      events.onEnded();
    },
    onFailed: (error) => {
      events.onFailed(error);
      events.onEnded();
    },
    onCancelled: () => {
      events.onCancelled();
      events.onEnded();
    },
    onStopRefused: (error) => events.onStopRefused(error),
  });

  /** Start moving the backups `keys` into the folder `folder`. False while one runs. */
  const start = useCallback(
    (vaultId: string, keys: readonly string[], folder: string): boolean =>
      startJob({ vaultId, keys }, (id) => backupService.move(vaultId, keys, folder, id)),
    [backupService, startJob],
  );

  return { job, start, stop };
}
