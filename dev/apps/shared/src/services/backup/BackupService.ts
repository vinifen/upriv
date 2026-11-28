import type {
  BackupDeleteOutcome,
  VaultBackupEntry,
  VaultBackupListing,
  VaultBackupSaved,
} from "../../domain/backups";
import type { DeleteMode } from "../../domain/delete-mode";
import type { VaultPathWriteResult } from "./pathWriteResult";

/** A delete of backups (`backup_delete`), run as a job. */
export interface BackupDeleteInput {
  keys: readonly string[];
  /** How the zips whose delete starts now go; a Continue goes on with its own. */
  mode: DeleteMode;
  /** Delete now from the start: what is not overwritten yet goes with no overwrite. */
  now: boolean;
  /** The job the delete runs as (`newJobId`). */
  job: string;
}

/** A vault's backups, by key: `<folder>/[saves/]<file>`, never a path. */
export interface BackupService {
  /** One section per folder, each checked with its own limit. */
  listBackups(vaultId: string): Promise<VaultBackupListing>;
  /**
   * Delete backups of a closed vault, or one in recovery, as the job
   * `input.job` (`backup_delete`, on the delete lane). Each zip is recorded
   * and set aside before it is overwritten, so one a crash or a quit cut off
   * lists as not fully deleted until Continue or Delete now finishes it. A
   * quit stops it where it is (`job_cancelled`).
   */
  deleteBackups(vaultId: string, input: BackupDeleteInput): Promise<BackupDeleteOutcome>;
  promoteToSave(vaultId: string, key: string): Promise<void>;
  /** Name a backup, which pins it, or take its name away (`""`). Returns it as it is now. */
  renameBackup(vaultId: string, key: string, name: string): Promise<VaultBackupEntry>;
  /** Stop listing a folder that cannot be reached; its files stay where they are. */
  forgetFolder(vaultId: string, folder: string): Promise<void>;
  /**
   * Zip the closed vault straight into Saves where its backups go, as the job
   * `job`. Refused while it is open or busy. Rejects with `job_cancelled` after
   * `JobService.cancel`.
   */
  saveNow(vaultId: string, job: string): Promise<VaultBackupSaved>;
  /**
   * Copy the backups named by `keys` into the folder `destDir`, as the job
   * `job`: one keeps its file name, several become one zip of those files.
   * Core takes the next free number when the name is in the folder
   * (`backupExportFilename`). Rejects with `job_cancelled` after
   * `JobService.cancel`, and leaves no file.
   */
  exportTo(
    vaultId: string,
    keys: readonly string[],
    destDir: string,
    job: string,
  ): Promise<VaultPathWriteResult>;
}
