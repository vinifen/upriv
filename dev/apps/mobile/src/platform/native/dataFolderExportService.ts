import type { DataFolderExportService } from "@upriv/shared";
import { rpcDataFolderExport } from "@/lib/rpc";
import { nativePickedTrees } from "./pickedTrees";

/**
 * Export data folder on the phone: Native → `upriv-ffi` `data_folder_export`.
 * A picked folder is reached at its tree's root, so Rust writes the zip
 * straight into it.
 */
export const nativeDataFolderExportService: DataFolderExportService = {
  exportTo: (destDir, name, includeBackups, job) =>
    nativePickedTrees.withPickedFolder(destDir, job, (dir) =>
      rpcDataFolderExport(dir, name, includeBackups, job),
    ),
};
