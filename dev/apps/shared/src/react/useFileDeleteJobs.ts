import { useCallback, useMemo, useRef, useState } from "react";
import { newJobId } from "../domain";
import type { JobService } from "../services";
import { useJobProgress } from "./useJobProgress";

/** The file manager's deletes in flight, for its Deleting files… line. */
export interface FileDeleteWork {
  /** When core started the oldest one still running; `null` while it waits for its lane. */
  startedAt: number | null;
  /** When Stop was asked; `null` until then. */
  stoppingSince: number | null;
}

/** Run `work`, a delete that sends the job id it is given, as one of the file manager's deletes. */
export type FileDeleteRun = <T>(work: (job: string) => Promise<T>) => Promise<T>;

/**
 * The deletes of one vault's file manager as jobs (`vault_fs_delete`,
 * `vault_fs_held_delete` with `job`): each request carries its own job id, so
 * the Deleting files… line can show how long they run, and its Stop
 * (`job_cancel`) ends the overwrite of what they let go of. The delete itself
 * is sealed first and stays done; what the overwrite had not reached waits for
 * the next normal close. A delete core has not started yet is refused whole.
 * None has a time limit.
 */
export function useFileDeleteJobs(jobs: JobService) {
  const [running, setRunning] = useState<readonly string[]>([]);
  const runningRef = useRef<readonly string[]>([]);
  const [stoppingSince, setStoppingSince] = useState<number | null>(null);
  const track = useJobProgress(jobs, running[0] ?? null);

  const commit = useCallback((next: readonly string[]) => {
    runningRef.current = next;
    setRunning(next);
    if (next.length === 0) setStoppingSince(null);
  }, []);

  const run = useCallback<FileDeleteRun>(
    (work) => {
      const id = newJobId();
      commit([...runningRef.current, id]);
      return work(id).finally(() => commit(runningRef.current.filter((one) => one !== id)));
    },
    [commit],
  );

  /** Stop every delete in flight. Each one's own answer says how it ended. */
  const stop = useCallback(() => {
    if (runningRef.current.length === 0) return;
    setStoppingSince((since) => since ?? Date.now());
    for (const id of runningRef.current) {
      // A delete that already ended has nothing left to stop.
      void jobs.cancel(id, "user").catch(() => undefined);
    }
  }, [jobs]);

  const work = useMemo<FileDeleteWork | null>(
    () => (running.length === 0 ? null : { startedAt: track.startedAt, stoppingSince }),
    [running.length, stoppingSince, track.startedAt],
  );

  return { work, run, stop };
}
