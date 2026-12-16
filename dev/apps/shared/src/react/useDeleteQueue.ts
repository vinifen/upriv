import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  deleteNowAvailable,
  deleteQueueAccepts,
  deleteQueuePipeline,
  newJobId,
  type BackupDeleteItem,
  type BackupDeleteOutcome,
  type DeleteItem,
  type QueuedDelete,
  type RunningDelete,
  type VaultDeleteItem,
  type VaultDeleteOutcome,
} from "../domain";
import type { BackupService, JobService, VaultService } from "../services";
import { useCoreJob, type CoreJob } from "./useCoreJob";

/** A delete that ended done, with what core answered for its kind. */
export type DeleteDone =
  | { kind: "vault"; item: VaultDeleteItem; outcome: VaultDeleteOutcome }
  | { kind: "backups"; item: BackupDeleteItem; outcome: BackupDeleteOutcome };

export interface DeleteQueueEvents {
  onDone: (done: DeleteDone) => void;
  onFailed: (error: unknown, item: DeleteItem) => void;
  /** A quit stopped it where it was: its marks stay, and Continue finishes it later. */
  onStopped: (item: DeleteItem) => void;
}

export interface DeleteQueueOptions {
  /** From the quit on: nothing more starts, and the waiting deletes go. */
  paused: boolean;
  /** True while a data folder delete runs: queued vault and backup deletes wait until it ends. */
  blocked?: boolean;
  /** Bumped when the data folder is lost: the waiting deletes, which name its vaults, go. */
  dataFolderEpoch: number;
}

/** What the delete windows show of the queue. */
export interface DeleteQueueView {
  /** The delete core runs now, with its progress. */
  running: CoreJob<DeleteItem> | null;
  /** The deletes waiting their turn, in order. */
  waiting: readonly QueuedDelete[];
  /** Delete now applies to the running delete (`deleteNowAvailable`). */
  deleteNowOffered: boolean;
}

/**
 * The delete queue the vault list owns, for the deletes of vaults and of
 * their backups, so a delete outlives the window that asked for it. It is a
 * waiting list in front of one `useCoreJob`: deletes run one at a time,
 * first in first run. A waiting delete can be cancelled, since nothing was
 * touched for it; a running one ends only early, through Delete now, while
 * its mode overwrites. The queue lives in RAM: a quit drops what waits.
 */
export function useDeleteQueue(
  vaultService: Pick<VaultService, "deleteVault">,
  backupService: Pick<BackupService, "deleteBackups">,
  jobs: JobService,
  events: DeleteQueueEvents,
  { paused, blocked = false, dataFolderEpoch }: DeleteQueueOptions,
) {
  const eventsRef = useRef(events);
  eventsRef.current = events;
  /** The item started last, until its end is reported: what enqueue checks against. */
  const startedRef = useRef<DeleteItem | null>(null);
  const ended = useCallback(() => {
    startedRef.current = null;
  }, []);
  const { job, start } = useCoreJob<DeleteItem, DeleteDone>(jobs, {
    onDone: (done) => {
      ended();
      eventsRef.current.onDone(done);
    },
    onFailed: (error, item) => {
      ended();
      eventsRef.current.onFailed(error, item);
    },
    onCancelled: (item) => {
      ended();
      eventsRef.current.onStopped(item);
    },
    // A delete has no Stop: only a quit stops it.
    onStopRefused: () => {},
  });

  const [waiting, setWaitingState] = useState<readonly QueuedDelete[]>([]);
  const waitingRef = useRef(waiting);
  const setWaiting = useCallback((next: readonly QueuedDelete[]) => {
    waitingRef.current = next;
    setWaitingState(next);
  }, []);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const [askedFor, setAskedFor] = useState<string | null>(null);

  const run = useCallback(
    (item: DeleteItem, jobId: string): Promise<DeleteDone> =>
      item.kind === "vault"
        ? vaultService
            .deleteVault(item.vaultId, {
              mode: item.mode,
              outsideBackups: item.outsideBackups,
              now: item.now,
              job: jobId,
            })
            .then((outcome) => ({ kind: "vault", item, outcome }))
        : backupService
            .deleteBackups(item.vaultId, {
              keys: item.keys,
              now: item.now,
              job: jobId,
            })
            .then((outcome) => ({ kind: "backups", item, outcome })),
    [backupService, vaultService],
  );

  // The next delete starts once no job runs and nothing holds the delete lane.
  // `useCoreJob` reports how a job ended before it lets go of it, so this never
  // starts one from inside those reports.
  useEffect(() => {
    if (job || paused || blocked) return;
    const next = waiting[0];
    if (!next) return;
    const { id, ...item } = next;
    if (!start(item, (jobId) => run(item, jobId))) return;
    startedRef.current = item;
    setWaiting(waitingRef.current.filter((one) => one.id !== id));
  }, [blocked, job, paused, run, setWaiting, start, waiting]);

  useEffect(() => {
    if (paused) setWaiting([]);
  }, [paused, setWaiting]);

  const epochRef = useRef(dataFolderEpoch);
  useEffect(() => {
    if (epochRef.current === dataFolderEpoch) return;
    epochRef.current = dataFolderEpoch;
    setWaiting([]);
  }, [dataFolderEpoch, setWaiting]);

  /**
   * Put `item` in the queue. False when it overlaps a delete already in it,
   * running or waiting, or once the quit paused the queue.
   */
  const enqueue = useCallback(
    (item: DeleteItem): boolean => {
      if (pausedRef.current) return false;
      const queued = startedRef.current
        ? [startedRef.current, ...waitingRef.current]
        : waitingRef.current;
      if (!deleteQueueAccepts(item, queued)) return false;
      setWaiting([...waitingRef.current, { ...item, id: newJobId() }]);
      return true;
    },
    [setWaiting],
  );

  /** Take a waiting delete out of the queue. */
  const cancel = useCallback(
    (id: string) => {
      setWaiting(waitingRef.current.filter((one) => one.id !== id));
    },
    [setWaiting],
  );

  const running = useMemo<RunningDelete | null>(
    () =>
      job
        ? {
            item: job,
            startedAt: job.startedAt,
            deleteNowAsked: askedFor === job.id,
          }
        : null,
    [askedFor, job],
  );

  /** Delete now for the running delete, when it applies (`deleteNowAvailable`). */
  const deleteNow = useCallback(() => {
    if (!job || !running || !deleteNowAvailable(running)) return;
    const id = job.id;
    setAskedFor(id);
    // When core did not take it, it can be asked again.
    void jobs.hurry(id).catch(() => setAskedFor((asked) => (asked === id ? null : asked)));
  }, [job, jobs, running]);

  const pipeline = useMemo(() => deleteQueuePipeline(running, waiting), [running, waiting]);

  return {
    running: job,
    waiting,
    deleteNowOffered: deleteNowAvailable(running),
    enqueue,
    cancel,
    deleteNow,
    /** The vault list's pipeline fields for the queue. */
    pipeline,
  };
}
