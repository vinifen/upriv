import {
  dataFolderExportPending,
  dataFolderZipNameFromInput,
  type DataFolderExportTarget,
} from "@upriv/shared";
import type {
  DataFolderExportControls,
  DataFolderExportDestination,
} from "./dataFolderExportTypes";

/**
 * The name and folder are set, no pick is open, no export runs, and, for the
 * data folder in use, no vault work holds it back.
 */
export function dataFolderExportReady(
  controls: DataFolderExportControls,
  destination: DataFolderExportDestination,
  target: DataFolderExportTarget,
): boolean {
  return (
    (!target.inUse || controls.canStart) &&
    controls.job === null &&
    !destination.folder.picking &&
    dataFolderExportPending(destination.folder.path, destination.zipName) === null
  );
}

/**
 * Exports `target`'s data folder once ready: the panel's Export, and Enter in
 * the name field. The folder stays chosen for the next export; the name
 * starts over once this one is written.
 */
export function startDataFolderExport(
  controls: DataFolderExportControls,
  destination: DataFolderExportDestination,
  target: DataFolderExportTarget,
): void {
  if (!dataFolderExportReady(controls, destination, target)) return;
  controls.onStart(
    target,
    destination.folder.path.trim(),
    dataFolderZipNameFromInput(destination.zipName),
    { backups: destination.includeBackups, logs: destination.includeLogs },
  );
}
