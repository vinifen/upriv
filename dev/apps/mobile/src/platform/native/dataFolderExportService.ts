import type { DataFolderExportService } from "@upriv/shared";
import { rpcDataFolderExport } from "@/lib/rpc";
import { nativePickedTrees } from "./pickedTrees";
import { withDataFolderChoice } from "./phoneDataFolder";

/**
 * Export data folder on the phone: Native → `upriv-ffi` `data_folder_export`.
 * The chosen data folder is reached as a delete reaches it, and the picked
 * folder at its tree's root, so Rust writes the zip straight into it.
 */
export const nativeDataFolderExportService: DataFolderExportService = {
  exportTo: (row, destDir, name, include, job) =>
    withDataFolderChoice(row, null, () =>
      nativePickedTrees.withPickedFolder(destDir, job, (dir) =>
        rpcDataFolderExport(row, dir, name, include, job),
      ),
    ),
};
