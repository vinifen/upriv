import { useEffect, useRef, useState } from "react";
import {
  backupDestinationLabels,
  newJobId,
  type BackupDestination,
  type ListTranslate,
  type VaultBackupSection,
} from "../domain";
import type { BackupService, JobService } from "../services";
import { useJobProgress } from "./useJobProgress";

export interface BackupMoveProps {
  id: string;
  keys: string[];
  folders: VaultBackupSection[];
  close: () => void;
  onBusy: (busy: boolean) => void;
  done: () => void;
  fail: (error: unknown) => void;
}

/**
 * The Move panel of the Backups window: the folders of this device's lists,
 * by name, without those that already hold every chosen backup, and the move
 * into the chosen one as a job.
 */
export function useBackupMove(
  service: BackupService,
  jobs: JobService,
  props: BackupMoveProps,
  t: ListTranslate,
) {
  const { id, keys, folders, done, onBusy, fail } = props;
  const failure = useRef(fail);
  failure.current = fail;
  const [destinations, setDestinations] = useState<BackupDestination[] | null>(null);
  const [chosen, choose] = useState("");
  const [job, setJob] = useState<string | null>(null);
  const { progress } = useJobProgress(jobs, job);
  useEffect(() => {
    let current = true;
    void service.destinations?.(id).then(
      (list) => {
        if (current) setDestinations(list);
      },
      (error) => {
        if (current) {
          setDestinations([]);
          failure.current(error);
        }
      },
    );
    return () => {
      current = false;
    };
  }, [id, service]);
  const sources = new Map(
    folders.flatMap((folder) => folder.entries.map((entry) => [entry.key, folder.path] as const)),
  );
  const moving = (path: string) =>
    keys.filter((key) => sources.has(key) && sources.get(key) !== path);
  const offered = (destinations ?? []).filter(({ path }) => moving(path).length > 0);
  const labels = backupDestinationLabels(offered, t);
  const options = offered.map(({ path }, index) => ({ value: path, label: labels[index] }));
  const path = options.find((option) => option.value === chosen)?.value ?? options[0]?.value ?? "";
  const items = moving(path);
  const start = async () => {
    if (!service.move || !path || job || !items.length) return;
    const token = newJobId();
    setJob(token);
    onBusy(true);
    try {
      await service.move(id, items, path, token);
    } catch (error) {
      fail(error);
    } finally {
      onBusy(false);
      done();
    }
  };
  return {
    options,
    /** The chosen folder; empty while none can take a backup. */
    path,
    choose,
    loading: destinations === null,
    count: items.length,
    start,
    job,
    progress,
    stop: () => {
      if (job) void jobs.stop(job, "user").catch(fail);
    },
  };
}
