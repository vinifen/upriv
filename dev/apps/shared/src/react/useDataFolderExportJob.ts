import { useCallback, useState } from "react";
import type { DataFolderExportInclude, DataFolderExportTarget } from "../domain";
import type { DataFolderExportService, JobService, VaultPathWriteResult } from "../services";
import { useCoreJob, type CoreJob } from "./useCoreJob";

/** The export in flight, with the choice of the data folder list it copies. */
export type DataFolderExportJob = CoreJob<{ target: DataFolderExportTarget }>;

/** Why the last export failed, with the choice it was copying. */
export interface DataFolderExportFailure {
  target: DataFolderExportTarget;
  error: unknown;
}

export interface DataFolderExportJobEvents {
  onExported: (result: VaultPathWriteResult) => void;
  onFailed: (error: unknown) => void;
  /** The export was stopped and left no file. */
  onCancelled: () => void;
  /** Core refused the stop: the zip is being put in place. */
  onStopRefused: (error: unknown) => void;
}

/**
 * Export data folder, owned by the vault list so it keeps running when its
 * window closes. While `job` is set the list shows one banner with its elapsed
 * time and Stop; while it copies the data folder in use (every export on a
 * phone), every row refuses Open and new vaults wait.
 *
 * `failure` is why the last export failed, until another one starts or
 * `clearFailure` drops it: its card shows it while its Export panel stays open.
 */
export function useDataFolderExportJob(
  service: DataFolderExportService | undefined,
  jobs: JobService,
  events: DataFolderExportJobEvents,
) {
  const [failure, setFailure] = useState<DataFolderExportFailure | null>(null);
  const {
    job,
    start: startJob,
    stop,
  } = useCoreJob<{ target: DataFolderExportTarget }, VaultPathWriteResult>(jobs, {
    onDone: (result) => events.onExported(result),
    onFailed: (error, { target }) => {
      setFailure({ target, error });
      events.onFailed(error);
    },
    onCancelled: () => events.onCancelled(),
    onStopRefused: (error) => events.onStopRefused(error),
  });

  /** Start an export of `target`'s data folder as `<name>.zip` into `destDir`. False while one runs. */
  const start = useCallback(
    (
      target: DataFolderExportTarget,
      destDir: string,
      name: string,
      include: DataFolderExportInclude,
    ): boolean => {
      if (!service) return false;
      const started = startJob({ target }, (id) =>
        service.exportTo(target.row, destDir, name, include, id),
      );
      if (started) setFailure(null);
      return started;
    },
    [service, startJob],
  );

  const clearFailure = useCallback(() => setFailure(null), []);

  return { job, failure, clearFailure, start, stop };
}
