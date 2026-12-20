import type { DataFolderExportInclude, DataFolderExportTarget } from "@upriv/shared";
import type { DataFolderExportJob, DataFolderExportWritten } from "@upriv/shared/react";
import type { ExportFolder } from "@/hooks/useExportFolder";

/** Export data folder, owned by the vault list so it keeps running while Data folder is closed. */
export interface DataFolderExportControls {
  /**
   * Every vault is closed or in recovery and no vault work runs
   * (`dataFolderCanExport`). On a phone it gates the export of every choice:
   * reaching another data folder's tree holds the whole process.
   */
  canStart: boolean;
  /** The export in flight, with the choice it copies. */
  job: DataFolderExportJob | null;
  /** The zip the last export wrote, until another one starts or `clearWritten`. */
  written: DataFolderExportWritten | null;
  /** The Data folder window opened or closed: its saved line goes. */
  clearWritten: () => void;
  /** True when the export of `target`'s data folder as `<name>.zip` started and took the folder. */
  onStart: (
    target: DataFolderExportTarget,
    destDir: string,
    name: string,
    include: DataFolderExportInclude,
  ) => boolean;
  onStop: () => void;
}

/**
 * Where the next zip goes, what it is called, and what it holds. The folder,
 * and its storage-access grant, stay while the vault list is up, across
 * exports and when the Data folder window closes; the name starts fresh.
 */
export interface DataFolderExportDestination {
  folder: ExportFolder;
  /** As typed. Starts as `upriv-<UTC stamp>`. */
  zipName: string;
  setZipName: (name: string) => void;
  /** A fresh `upriv-<UTC stamp>`: when the window opens and after each export. */
  resetZipName: () => void;
  /** Backup scope for this export. */
  includeBackups: import("@upriv/shared").DataFolderExportInclude["backups"];
  setIncludeBackups: (include: import("@upriv/shared").DataFolderExportInclude["backups"]) => void;
  /** Starts off. Off leaves the copy's logs folder empty. */
  includeLogs: boolean;
  setIncludeLogs: (include: boolean) => void;
}
