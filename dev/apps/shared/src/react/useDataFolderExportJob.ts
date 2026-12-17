import { useCallback, useState } from "react";
import type { DataFolderExportInclude, DataFolderExportTarget } from "../domain";
import type { DataFolderExportService, JobService, VaultPathWriteResult } from "../services";
import { useCoreJob, type CoreJob } from "./useCoreJob";

/** The export in flight, with the choice of the data folder list it copies. */
export type DataFolderExportJob = CoreJob<{ target: DataFolderExportTarget }>;

/** The zip an export wrote, with the choice it copied. */
export type DataFolderExportWritten = VaultPathWriteResult & { target: DataFolderExportTarget };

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
 * `written` is the last zip until another export starts or `clearWritten`
 * drops it: the Data folder window drops it when it opens and when it closes,
 * so its saved line belongs to the window that saw the export finish.
 */
export function useDataFolderExportJob(
  service: DataFolderExportService | undefined,
  jobs: JobService,
  events: DataFolderExportJobEvents,
) {
  const [written, setWritten] = useState<DataFolderExportWritten | null>(null);
  const {
    job,
    start: startJob,
    stop,
  } = useCoreJob<{ target: DataFolderExportTarget }, VaultPathWriteResult>(jobs, {
    onDone: (result, { target }) => {
      setWritten({ ...result, target });
      events.onExported(result);
    },
    onFailed: (error) => events.onFailed(error),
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
      if (started) setWritten(null);
      return started;
    },
    [service, startJob],
  );

  const clearWritten = useCallback(() => setWritten(null), []);

  return { job, written, clearWritten, start, stop };
}
