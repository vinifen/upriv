import { useEffect, useRef, useState } from "react";
import { newJobId, type VaultBackupSection } from "../domain";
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

export function useBackupMove(service: BackupService, jobs: JobService, props: BackupMoveProps) {
  const { id, keys, folders, done, onBusy, fail } = props;
  const failure = useRef(fail);
  failure.current = fail;
  const [paths, setPaths] = useState<string[] | null>(null);
  const [chosen, choose] = useState("");
  const [job, setJob] = useState<string | null>(null);
  const { progress } = useJobProgress(jobs, job);
  useEffect(() => {
    let current = true;
    void service.destinations?.(id).then(
      (list) => {
        if (current) setPaths(list);
      },
      (error) => {
        if (current) {
          setPaths([]);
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
  const options = (paths ?? [])
    .filter((path) => moving(path).length > 0)
    .map((value) => ({ value, label: value }));
  const path = options.find((o) => o.value === chosen)?.value ?? options[0]?.value ?? "";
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
    path,
    choose,
    loading: paths === null,
    count: items.length,
    start,
    job,
    progress,
    stop: () => {
      if (job) void jobs.stop(job, "user").catch(fail);
    },
  };
}
