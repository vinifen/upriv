import type { DataFolderExportService } from "@upriv/shared";
import { rpcDataFolderExport } from "@/lib/rpc";

/** Desktop → daemon `data_folder_export`. Progress and stop go through the job service. */
export const desktopDataFolderExportService: DataFolderExportService = {
  exportTo: (destDir, name, includeBackups, job) =>
    rpcDataFolderExport(destDir, name, includeBackups, job),
};
