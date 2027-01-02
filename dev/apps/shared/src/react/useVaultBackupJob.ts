import { useCallback, useEffect, useRef, useState } from "react";
import { newJobId, type VaultBackupWritten } from "../domain";
import type { BackupService, JobService } from "../services";
import { useCoreJob, type CoreJob } from "./useCoreJob";

/** A manual backup in the list or Backups window. Only waiting requests have queued set. */
export type VaultBackupJob = CoreJob<{ vaultId: string }> & { queued?: true };

export interface VaultBackupJobEvents {
  onBackedUp: (vaultId: string, written: VaultBackupWritten) => void;
  onFailed: (vaultId: string, error: unknown) => void;
  /** The backup was stopped and left no zip. */
  onCancelled: (vaultId: string) => void;
  /** Core refused the stop: the zip is being put in place. */
  onStopRefused: (vaultId: string, error: unknown) => void;
}

/**
 * Back up now, owned by the vault list so it keeps running when the Backups
 * window closes. Manual backups run in request order. A waiting request
 * holds its vault but has no core job to stop.
 */
export function useVaultBackupJob(
  backupService: BackupService,
  jobs: JobService,
  events: VaultBackupJobEvents,
  { dataFolderEpoch = 0, paused = false } = {},
) {
  const {
    job,
    start: startJob,
    stop: stopJob,
  } = useCoreJob<{ vaultId: string }, VaultBackupWritten>(jobs, {
    onDone: (written, { vaultId }) => events.onBackedUp(vaultId, written),
    onFailed: (error, { vaultId }) => events.onFailed(vaultId, error),
    onCancelled: ({ vaultId }) => events.onCancelled(vaultId),
    onStopRefused: (error, { vaultId }) => events.onStopRefused(vaultId, error),
  });

  // A delayed Stop from the previous vault must never stop its successor.
  const active = useRef(job);
  active.current = job;
  const stop = useCallback(() => {
    if (job && active.current?.id === job.id) stopJob();
  }, [job, stopJob]);

  const [waiting, setWaiting] = useState<readonly VaultBackupJob[]>([]);
  const queue = useRef(waiting);
  const epoch = useRef(dataFolderEpoch);
  const update = useCallback((next: readonly VaultBackupJob[]) => {
    queue.current = next;
    setWaiting(next);
  }, []);

  const start = useCallback(
    (vaultId: string): boolean => {
      if (
        paused ||
        active.current?.vaultId === vaultId ||
        queue.current.some((item) => item.vaultId === vaultId)
      ) {
        return false;
      }
      update([
        ...queue.current,
        {
          vaultId,
          id: newJobId(),
          queued: true,
          startedAt: null,
          progress: null,
          stoppingSince: null,
        },
      ]);
      return true;
    },
    [paused, update],
  );

  // Wait for useCoreJob to release the previous job, including after Stop or a failure.
  useEffect(() => {
    if (epoch.current !== dataFolderEpoch || paused) {
      epoch.current = dataFolderEpoch;
      if (queue.current.length) update([]);
      return;
    }
    const next = queue.current[0];
    if (job || !next) return;
    const { vaultId } = next;
    if (startJob({ vaultId }, (id) => backupService.backUpNow(vaultId, id))) {
      update(queue.current.slice(1));
    }
  }, [backupService, dataFolderEpoch, job, paused, startJob, update, waiting]);

  const cancel = useCallback(
    (id: string) => {
      update(queue.current.filter((item) => item.id !== id));
    },
    [update],
  );

  const forVault = (vaultId: string | null | undefined): VaultBackupJob | null =>
    job && job.vaultId === vaultId
      ? job
      : (waiting.find((item) => item.vaultId === vaultId) ?? null);

  return { job, start, stop, waiting, cancel, forVault };
}
