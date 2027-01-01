import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { vaultRowJobWork, type BackupsFollowWork } from "../domain";
import type { BackupService, JobService, VaultRenameResult } from "../services";
import { useCoreJob } from "./useCoreJob";

type BackupsFollow = {
  vaultId: string;
  previousId: string;
  /** Take the backups that are not on record here too. */
  takeOthers: boolean;
  /** The folders that wait for the new name, as the rename answered. */
  waiting: readonly string[];
  askedAt: number;
};

export interface BackupsFollowJobEvents {
  /** It ended, done or stopped: `waiting` are the folders that still have the old name. */
  onEnded: (waiting: readonly string[]) => void;
  onFailed: (error: unknown, waiting: readonly string[]) => void;
  /** Core refused the stop. */
  onStopRefused: (error: unknown) => void;
}

/**
 * After a vault's rename, the job that gives its folders of backups outside
 * the data folder the new name, owned by the vault list so it goes on once the
 * settings window closes. One at a time; another vault renamed meanwhile waits
 * its turn. A folder a stop or a failure left behind follows at the vault's
 * next backup. A quit starts nothing more (`paused`), and `dataFolderEpoch` is
 * bumped when the data folder is lost: what waits, which names its vaults, goes.
 */
export function useBackupsFollowJob(
  backupService: Pick<BackupService, "followRename">,
  jobs: JobService,
  events: BackupsFollowJobEvents,
  { paused, dataFolderEpoch }: { paused: boolean; dataFolderEpoch: number },
) {
  const eventsRef = useRef(events);
  eventsRef.current = events;
  const {
    job,
    start,
    stop: stopJob,
  } = useCoreJob<BackupsFollow, string[]>(jobs, {
    onDone: (waiting) => eventsRef.current.onEnded(waiting),
    onFailed: (error, { waiting }) => eventsRef.current.onFailed(error, waiting),
    onCancelled: ({ waiting }) => eventsRef.current.onEnded(waiting),
    onStopRefused: (error) => eventsRef.current.onStopRefused(error),
  });
  const [queue, setQueue] = useState<readonly BackupsFollow[]>([]);

  // `useCoreJob` reports how a job ended before it lets go of it, so the next
  // one starts here.
  useEffect(() => {
    const next = queue[0];
    if (job || paused || !next) return;
    const { vaultId, previousId, takeOthers } = next;
    const run = (id: string) => backupService.followRename(vaultId, previousId, takeOthers, id);
    if (start(next, run)) setQueue((asked) => asked.filter((one) => one !== next));
  }, [backupService, job, paused, queue, start]);

  const epochRef = useRef(dataFolderEpoch);
  useEffect(() => {
    if (epochRef.current === dataFolderEpoch) return;
    epochRef.current = dataFolderEpoch;
    setQueue([]);
  }, [dataFolderEpoch]);

  /** Start it for the rename `renamed`; nothing to do while the id stayed. */
  const follow = useCallback((renamed: VaultRenameResult, takeOthers: boolean) => {
    if (!renamed.idChanged) return;
    const { id, previousId, backupsWaiting } = renamed;
    setQueue((asked) => [
      ...asked,
      { vaultId: id, previousId, takeOthers, waiting: backupsWaiting, askedAt: Date.now() },
    ]);
  }, []);

  /** Stop it for the vault `vaultId`, or take it out of the queue. */
  const stop = useCallback(
    (vaultId: string) => {
      if (job?.vaultId === vaultId) {
        stopJob();
        return;
      }
      const waiting = queue.find((one) => one.vaultId === vaultId);
      if (!waiting) return;
      setQueue((asked) => asked.filter((one) => one !== waiting));
      eventsRef.current.onEnded(waiting.waiting);
    },
    [job, queue, stopJob],
  );

  /** What each row shows of it, by the vault's id. */
  const work = useMemo(() => {
    const rows = new Map<string, BackupsFollowWork>();
    for (const { vaultId, askedAt } of queue) {
      rows.set(vaultId, {
        askedAt,
        startedAt: null,
        timed: true,
        stop: "cancel",
        stoppingSince: null,
      });
    }
    if (job) {
      const { startedAt, stoppingSince, progress } = job;
      const stoppable = progress?.stoppable ?? true;
      rows.set(job.vaultId, {
        askedAt: job.askedAt,
        ...vaultRowJobWork({ startedAt, stoppingSince, stoppable }),
      });
    }
    return rows;
  }, [job, queue]);

  return { work, follow, stop };
}
