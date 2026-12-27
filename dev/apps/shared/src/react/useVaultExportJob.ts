import { useCallback, useState } from "react";
import type { VaultExportFormat, VaultExportRequest, VaultExportResult, VaultRow } from "../domain";
import type { JobService, VaultService } from "../services";
import { useCoreJob, type JobFailure } from "./useCoreJob";

/** What a vault export was started for. */
export interface VaultExportTarget {
  vaultId: string;
  displayName: string;
  format: VaultExportFormat;
  /** A `.7z` with no password. */
  archiveUnencrypted?: boolean;
}

export interface VaultExportJobEvents {
  onExported: (result: VaultExportResult, target: VaultExportTarget) => void;
  onFailed: (error: unknown, target: VaultExportTarget) => void;
  /** The export was stopped and left no file. */
  onCancelled: (target: VaultExportTarget) => void;
  /** Core refused the stop: the file is being put in place. */
  onStopRefused: (error: unknown, target: VaultExportTarget) => void;
}

/**
 * Vault export, owned by the vault list so it keeps running when the Export
 * window closes. One at a time. While `job` is set the list shows that vault
 * as `exporting` and refuses to open it.
 *
 * `failure` is why the last export failed, a refused password included, until
 * another one starts or `clearFailure` drops it: the Export window shows it.
 */
export function useVaultExportJob(
  vaultService: VaultService,
  jobs: JobService,
  events: VaultExportJobEvents,
) {
  const [failure, setFailure] = useState<JobFailure<VaultExportTarget> | null>(null);
  const {
    job,
    start: startJob,
    stop,
  } = useCoreJob<VaultExportTarget, VaultExportResult>(jobs, {
    onDone: (result, target) => events.onExported(result, target),
    onFailed: (error, target) => {
      setFailure({ target, error });
      events.onFailed(error, target);
    },
    onCancelled: (target) => events.onCancelled(target),
    onStopRefused: (error, target) => events.onStopRefused(error, target),
  });

  /** Export `vault` as `request` into `destDir`. False while an export runs. */
  const start = useCallback(
    (vault: VaultRow, request: VaultExportRequest, destDir: string): boolean => {
      const started = startJob(
        {
          vaultId: vault.id,
          displayName: vault.displayName,
          format: request.format,
          archiveUnencrypted: request.archiveUnencrypted,
        },
        (id) => vaultService.exportToFolder(vault, request, destDir, id),
      );
      if (started) setFailure(null);
      return started;
    },
    [startJob, vaultService],
  );

  const clearFailure = useCallback(() => setFailure(null), []);

  return { job, failure, clearFailure, start, stop };
}
