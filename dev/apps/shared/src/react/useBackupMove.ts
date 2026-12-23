import { useState } from "react";
import {
  backupDestinationLabels,
  backupMoveDestinations,
  backupsMovedInto,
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
  /** The folders of this device's lists (`useVaultBackups`). */
  destinations: BackupDestination[];
  close: () => void;
  onBusy: (busy: boolean) => void;
  done: () => void;
  fail: (error: unknown) => void;
}

/**
 * The Move panel of the Backups window: the folders that can take a chosen
 * backup, by name, and the move into the chosen one as a job. The window
 * opens it only while there is one (`backupMoveDestinations`).
 */
export function useBackupMove(
  service: BackupService,
  jobs: JobService,
  props: BackupMoveProps,
  t: ListTranslate,
) {
  const { id, keys, folders, destinations, done, onBusy, fail } = props;
  const [chosen, choose] = useState("");
  const [job, setJob] = useState<string | null>(null);
  const { progress } = useJobProgress(jobs, job);
  const offered = backupMoveDestinations(destinations, keys, folders);
  const labels = backupDestinationLabels(offered, t);
  const options = offered.map(({ path }, index) => ({ value: path, label: labels[index] }));
  const path = options.find((option) => option.value === chosen)?.value ?? options[0]?.value ?? "";
  const items = backupsMovedInto(path, keys, folders);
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
    /** The chosen folder. */
    path,
    choose,
    count: items.length,
    start,
    job,
    progress,
    stop: () => {
      if (job) void jobs.stop(job, "user").catch(fail);
    },
  };
}
