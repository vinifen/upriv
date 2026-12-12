import type { VaultPathWriteResult } from "../backup/pathWriteResult";

/** The whole data folder as one zip: `<name>.zip`, unzipping to `<name>/.upriv/`. */
export interface DataFolderExportService {
  /**
   * Zip `.upriv` into the folder `destDir` as `<name>.zip` (`name` without the
   * extension, see `dataFolderZipNameIssue`), as the job `job`. Without
   * `includeBackups`, each vault's backups folder goes in empty. Resolves once
   * the zip is in place. Rejects with `job_stopped` after `JobService.stop`,
   * and with `data_folder_export_name_taken` when that zip is already there.
   */
  exportTo(
    destDir: string,
    name: string,
    includeBackups: boolean,
    job: string,
  ): Promise<VaultPathWriteResult>;
}
