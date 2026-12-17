import type { JobProgressCopy } from "../jobs/progress";
import { listHasVaultBlockingDataFolderChange } from "../vault/types";
import type { VaultPipelineListStatus, VaultRow } from "../vault/types";
import { exportFolderIssue, type ExportFolderIssue } from "../export-folder";
import { dataFolderZipNameFromInput, dataFolderZipNameIssue } from "./zipName";

/** Export data folder while its zip is written: bytes of the data folder done of the total. */
export const DATA_FOLDER_EXPORT_PROGRESS_COPY: JobProgressCopy = {
  measuring: "modal.data_folder_export.measuring",
  copying: "modal.data_folder_export.progress",
  finishing: "modal.data_folder_export.finishing",
};

/**
 * An export of the data folder in use (every export on a phone) copies the
 * vaults this process works on, so each one must be closed or in recovery
 * with no work running on it, and no open, close, create, or import may be on
 * its way. Core refuses the rest (`data_folder_export_busy`).
 */
export function dataFolderCanExport(
  vaults: readonly VaultRow[],
  pipeline: VaultPipelineListStatus = {},
): boolean {
  if (pipeline.dataFolderExporting) return false;
  const inFlight = [
    pipeline.openingVaultIds,
    pipeline.closingVaultIds,
    pipeline.creatingVaultIds,
    pipeline.importingVaultIds,
    pipeline.queuedVaultIds,
  ];
  if (inFlight.some((ids) => (ids?.length ?? 0) > 0)) return false;
  return !listHasVaultBlockingDataFolderChange(vaults, pipeline);
}

/** Extra process-wide work that blocks deleting the data folder in use (or any folder on a phone). */
export interface DataFolderDeleteBusyState {
  backupExporting?: boolean;
  dataFolderExporting?: boolean;
  dataFolderDeleting?: boolean;
  fileManagerImporting?: boolean;
  deleteQueueBusy?: boolean;
}

/**
 * Deleting the active data folder (or any data folder on Android) requires
 * every vault closed or in recovery, no pipeline/row work, no backup or data
 * folder export, no file manager import, and an empty delete queue.
 */
export function dataFolderCanDeleteInUse(
  vaults: readonly VaultRow[],
  pipeline: VaultPipelineListStatus = {},
  busy: DataFolderDeleteBusyState = {},
): boolean {
  if (
    busy.backupExporting ||
    busy.dataFolderExporting ||
    busy.dataFolderDeleting ||
    busy.fileManagerImporting ||
    busy.deleteQueueBusy
  ) {
    return false;
  }
  const extraWork = [
    pipeline.exportingVaultIds,
    pipeline.backingUpVaultIds,
    pipeline.backupJobVaultIds,
    pipeline.backupExportVaultIds,
    pipeline.importIntoVaultIds,
    pipeline.recoveringVaultIds,
    pipeline.passwordChangeVaultIds,
    pipeline.kdfChangeVaultIds,
    pipeline.storageChangeVaultIds,
    pipeline.deletingVaultIds,
    pipeline.deletingBackupsVaultIds,
  ];
  if (extraWork.some((ids) => (ids?.length ?? 0) > 0)) return false;
  return dataFolderCanExport(vaults, pipeline);
}

/** The step a data folder's Export panel still needs, first one first. */
export type DataFolderExportPending = ExportFolderIssue | "name";

/**
 * What a data folder's Export panel still needs before its Export can run.
 * While it is not `null` Export stays off. `typedName` is the name field as
 * typed.
 */
export function dataFolderExportPending(
  destDir: string | null,
  typedName: string,
): DataFolderExportPending | null {
  const folderIssue = exportFolderIssue(destDir);
  if (folderIssue) return folderIssue;
  if (dataFolderZipNameIssue(dataFolderZipNameFromInput(typedName))) return "name";
  return null;
}
