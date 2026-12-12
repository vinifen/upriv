import { useCallback, useMemo, useRef, useState } from "react";
import { newJobId } from "../domain";
import type { JobService } from "../services";
import { useJobProgress } from "./useJobProgress";

/** The file manager's deletes in flight, for its Deleting files… line. */
export interface FileDeleteWork {
  /**
   * When the oldest delete still in flight was asked for: the line shows once
   * it runs past `LOADING_APPEAR_DELAY_MS`, so a quick delete never flashes it.
   */
  requestedAt: number;
  /** When core started it; `null` while it waits for its lane (Queued, no clock). */
  startedAt: number | null;
  /** False in its last step: a stop is refused from then on. */
  stoppable: boolean;
  /** When Stop was asked; `null` until then. */
  stoppingSince: number | null;
}

/** Run `work`, a delete that sends the job id it is given, as one of the file manager's deletes. */
export type FileDeleteRun = <T>(work: (job: string) => Promise<T>) => Promise<T>;

interface InFlight {
  id: string;
  requestedAt: number;
}

/**
 * The deletes of one vault's file manager as jobs (`vault_fs_delete`,
 * `vault_fs_unclaimed_delete` with `job`): each request carries its own job id, so
 * the Deleting files… line can show how long they run, and its Stop
 * (`job_stop`) ends the overwrite of what they let go of. The delete itself
 * is sealed first and stays done; what the overwrite had not reached waits for
 * the next normal close. A delete core has not started yet is refused whole.
 * None has a time limit.
 */
export function useFileDeleteJobs(jobs: JobService) {
  const [running, setRunning] = useState<readonly InFlight[]>([]);
  const runningRef = useRef<readonly InFlight[]>([]);
  const [stoppingSince, setStoppingSince] = useState<number | null>(null);
  const oldest = running[0] ?? null;
  const track = useJobProgress(jobs, oldest?.id ?? null);

  const commit = useCallback((next: readonly InFlight[]) => {
    runningRef.current = next;
    setRunning(next);
    if (next.length === 0) setStoppingSince(null);
  }, []);

  const run = useCallback<FileDeleteRun>(
    (work) => {
      const id = newJobId();
      commit([...runningRef.current, { id, requestedAt: Date.now() }]);
      return work(id).finally(() => commit(runningRef.current.filter((one) => one.id !== id)));
    },
    [commit],
  );

  /** Stop every delete in flight. Each one's own answer says how it ended. */
  const stop = useCallback(() => {
    if (runningRef.current.length === 0) return;
    setStoppingSince((since) => since ?? Date.now());
    for (const { id } of runningRef.current) {
      // A delete that already ended, or is in its last step, has nothing left to stop.
      void jobs.stop(id, "user").catch(() => undefined);
    }
  }, [jobs]);

  const work = useMemo<FileDeleteWork | null>(
    () =>
      oldest === null
        ? null
        : {
            requestedAt: oldest.requestedAt,
            startedAt: track.startedAt,
            stoppable: track.progress?.stoppable !== false,
            stoppingSince,
          },
    [oldest, stoppingSince, track.progress?.stoppable, track.startedAt],
  );

  return { work, run, stop };
}
