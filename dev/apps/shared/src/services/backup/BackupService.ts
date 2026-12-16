import type {
  BackupDeleteOutcome,
  VaultBackupEntry,
  VaultBackupListing,
  VaultBackupWritten,
} from "../../domain/backups";
import type { VaultPathWriteResult } from "./pathWriteResult";

/**
 * A delete of backups (`backup_delete`), run as a job. The zips whose delete
 * starts now go by the vault's Overwriting setting, which core reads; a
 * Continue goes on with the mode it began with.
 */
export interface BackupDeleteInput {
  keys: readonly string[];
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
   * quit stops it where it is (`job_stopped`).
   */
  deleteBackups(vaultId: string, input: BackupDeleteInput): Promise<BackupDeleteOutcome>;
  /** Pin a standard backup: it moves into Saves (`backup_save`). */
  save(vaultId: string, key: string): Promise<void>;
  /** Name a backup, which pins it, or take its name away (`""`). Returns it as it is now. */
  renameBackup(vaultId: string, key: string, name: string): Promise<VaultBackupEntry>;
  /** Stop listing a folder that cannot be reached; its files stay where they are. */
  confirmFolder?(vaultId: string, folder: string, activation: string): Promise<void>;
  forgetFolder(vaultId: string, folder: string): Promise<void>;
  /**
   * Zip the closed vault straight into Saves where its backups go, as the job
   * `job`. Refused while it is open or busy. Rejects with `job_stopped` after
   * `JobService.stop`.
   */
  saveNow(vaultId: string, job: string): Promise<VaultBackupWritten>;
  /**
   * Copy the backups named by `keys` into the folder `destDir`, as the job
   * `job`: one as a packaged zip named as `backupExportFilename` says,
   * several as one zip of those. With `folderLists`, each one's settings
   * take the vault's unlocked folder and backup lists of every device as they
   * are now. Core takes the next free number when the name is in the folder.
   * Rejects with `job_stopped` after `JobService.stop`, and leaves no file.
   */
  exportTo(
    vaultId: string,
    keys: readonly string[],
    folderLists: boolean,
    destDir: string,
    job: string,
  ): Promise<VaultPathWriteResult>;
}
