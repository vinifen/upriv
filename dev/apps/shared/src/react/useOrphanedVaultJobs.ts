import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { vaultRowJobWork, type JobProgress, type VaultRow, type VaultRowWork } from "../domain";
import type { JobService } from "../services";
import { JOB_PROGRESS_POLL_MS } from "./useJobProgress";
import { scheduleInterval } from "./schedule";

interface OrphanEntry {
  vaultId: string;
  jobId: string;
}

interface TrackedOrphan {
  startedAt: number | null;
  progress: JobProgress | null;
  stoppingSince: number | null;
  seenRunning: boolean;
}

export interface OrphanedVaultJobsEvents {
  /** Called when an orphaned job disappears from `job_status` after being seen running. */
  onJobEnded?: () => void;
  /** Core refused the stop (`job_not_stoppable`). */
  onStopRefused?: (error: unknown) => void;
}

/**
 * Re-attaches progress and Stop to any `creating` or `importing` vault whose
 * core job (`vault.activeJob`) is running in core without an owner in this
 * window (for example after a renderer reload).
 */
export function useOrphanedVaultJobs(
  vaults: readonly VaultRow[],
  ownVaultIds: readonly string[],
  jobs: JobService,
  events: OrphanedVaultJobsEvents = {},
): {
  rowWork: ReadonlyMap<string, VaultRowWork>;
  stop: (vaultId: string) => boolean;
} {
  const orphans = useMemo<OrphanEntry[]>(() => {
    const owned = new Set(ownVaultIds);
    const list: OrphanEntry[] = [];
    for (const vault of vaults) {
      if (vault.session !== "creating" && vault.session !== "importing") continue;
      if (owned.has(vault.id)) continue;
      const jobId = typeof vault.activeJob === "string" ? vault.activeJob.trim() : "";
      if (!jobId) continue;
      list.push({ vaultId: vault.id, jobId });
    }
    return list;
  }, [ownVaultIds, vaults]);

  const orphanKey = orphans.map((item) => `${item.vaultId}:${item.jobId}`).join("|");
  const orphansRef = useRef(orphans);
  orphansRef.current = orphans;
  const eventsRef = useRef(events);
  eventsRef.current = events;

  const [tracked, setTracked] = useState<Record<string, TrackedOrphan>>({});
  const trackedRef = useRef(tracked);
  trackedRef.current = tracked;

  useEffect(() => {
    const activeJobIds = new Set(orphansRef.current.map((item) => item.jobId));
    setTracked((prev) => {
      let changed = false;
      const next: Record<string, TrackedOrphan> = {};
      for (const [id, entry] of Object.entries(prev)) {
        if (activeJobIds.has(id)) next[id] = entry;
        else changed = true;
      }
      return changed ? next : prev;
    });
    if (orphansRef.current.length === 0) return;

    let current = true;
    const asking = new Set<string>();

    const poll = () => {
      for (const { jobId } of orphansRef.current) {
        if (asking.has(jobId)) continue;
        asking.add(jobId);
        void jobs
          .status(jobId)
          .then(
            (progress) => {
              if (!current) return;
              if (!progress) {
                if (trackedRef.current[jobId]?.seenRunning) {
                  eventsRef.current.onJobEnded?.();
                }
                return;
              }
              setTracked((prev) => {
                const existing = prev[jobId];
                return {
                  ...prev,
                  [jobId]: {
                    startedAt: existing?.startedAt ?? Date.now(),
                    progress,
                    stoppingSince: existing?.stoppingSince ?? null,
                    seenRunning: true,
                  },
                };
              });
            },
            () => {
              /* The next poll may answer. */
            },
          )
          .finally(() => {
            asking.delete(jobId);
          });
      }
    };

    poll();
    const cancelInterval = scheduleInterval(poll, JOB_PROGRESS_POLL_MS);
    return () => {
      current = false;
      cancelInterval();
    };
  }, [jobs, orphanKey]);

  const stop = useCallback(
    (vaultId: string): boolean => {
      const target = orphansRef.current.find((item) => item.vaultId === vaultId);
      if (!target) return false;
      const { jobId } = target;
      if (trackedRef.current[jobId]?.stoppingSince != null) return true;
      const now = Date.now();
      setTracked((prev) => {
        const existing = prev[jobId];
        return {
          ...prev,
          [jobId]: {
            startedAt: existing?.startedAt ?? now,
            progress: existing?.progress ?? null,
            stoppingSince: now,
            seenRunning: existing?.seenRunning ?? false,
          },
        };
      });
      void jobs.stop(jobId, "user").catch((error: unknown) => {
        setTracked((prev) => {
          const existing = prev[jobId];
          if (!existing) return prev;
          return {
            ...prev,
            [jobId]: { ...existing, stoppingSince: null },
          };
        });
        eventsRef.current.onStopRefused?.(error);
      });
      return true;
    },
    [jobs],
  );

  const rowWork = useMemo(() => {
    const work = new Map<string, VaultRowWork>();
    for (const { vaultId, jobId } of orphans) {
      const entry = tracked[jobId];
      work.set(
        vaultId,
        vaultRowJobWork({
          startedAt: entry?.startedAt ?? null,
          stoppable: entry?.progress?.stoppable ?? true,
          stoppingSince: entry?.stoppingSince ?? null,
        }),
      );
    }
    return work;
  }, [orphans, tracked]);

  return { rowWork, stop };
}
