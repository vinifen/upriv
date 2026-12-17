import type { DataFolderExportInclude } from "../../domain/data-folder-export";
import type { VaultPathWriteResult } from "../backup/pathWriteResult";

/**
 * A whole data folder as one zip: `<name>.zip`, unzipping to `<name>/Upriv/`
 * with a README, `.upriv/`, and the backups beside it.
 */
export interface DataFolderExportService {
  /**
   * Zip the data folder that this device's row `row` names (`null`: Default)
   * into the folder `destDir` as `<name>.zip` (`name` without the extension,
   * see `dataFolderZipNameIssue`), as the job `job`. Without
   * `include.backups` no vault's backups go in; without `include.logs` the
   * copy's logs folder goes in empty. Resolves once the zip is in place.
   * Rejects with `job_stopped` after `JobService.stop`, and with
   * `data_folder_export_name_taken` when that zip is already there.
   */
  exportTo(
    row: number | null,
    destDir: string,
    name: string,
    include: DataFolderExportInclude,
    job: string,
  ): Promise<VaultPathWriteResult>;
}
