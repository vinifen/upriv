import {
  parseSwitch,
  type AttachAnswer,
  type AttachDecision,
  type FolderSwitch,
} from "../../domain/folder-lists";
import type { JobProgress } from "../../domain/jobs";
import {
  parsePlainCloseSummary,
  type PlainCloseSummary,
  type PlainRecordForget,
} from "../../domain/vault-plain";
import type {
  VaultOpened,
  VaultPipelineError,
  VaultPipelineErrorCode,
  VaultPipelineKind,
} from "../../domain/vault-lifecycle";

export type { VaultPipelineKind };

/** `now` is Close now: no backup, no closing pass, and no overwrite of a plaintext folder. */
export type VaultCloseReason = "user" | "auto" | "now";

/** Outcome of `vault_close`. Close still succeeds if the optional close-backup copy fails. */
export type BackupFailureReason = "disk_full" | "permission" | "other";

/**
 * Why a close backed up files that did not change since this device's last
 * backup, or its first open of the vault. No backup in the folder in use holds
 * the vault as it is: the store was rewritten (a password change, an Unlock
 * effort change, a rebuild), the zips that hold it are in another folder, the
 * ones that held it are gone or hold parts of its files damaged that read
 * again, or this device has written none yet.
 */
const CLOSE_BACKUP_REASONS = ["rewritten", "moved", "missing", "incomplete", "first"] as const;
export type CloseBackupReason = (typeof CLOSE_BACKUP_REASONS)[number];

/**
 * Why a close left the vault's records as they were and wrote no backup: a
 * newer Upriv wrote them, or they could not be read.
 */
export type PersistenceSkipped = "too_new" | "io_error";

export interface CloseVaultOutcome {
  backupFailed: boolean;
  backupStopped?: boolean;
  /** Why the close backup was not written. Null when it succeeded or was skipped. */
  backupFailure: BackupFailureReason | null;
  /** The close's zip went to another folder than the last one. */
  backupSwitched: FolderSwitch | null;
  /** Why unchanged files got a zip; null for changed files, or no zip. */
  backupReason: CloseBackupReason | null;
  /** The backup folder that took the close's zip; null when it wrote none. */
  backupFolder: string | null;
  /**
   * Older backups the close's rotation kept as saves instead of deleting
   * them: they hold data the vault lost on the disk outside Upriv.
   */
  backupKept: number;
  plain: PlainCloseSummary | null;
  /**
   * Zips of the vault are recorded outside the data folder once the close is
   * done, as `vault_list` reads it: the row follows it with no reload.
   */
  outsideBackups: boolean | null;
  /** The close sealed the vault but skipped its records, the backup, and rotation. */
  persistenceSkipped: PersistenceSkipped | null;
}

export const BACKUP_CLOSE_TOAST_MS = 12000;

function parseBackupFailure(value: unknown): BackupFailureReason | null {
  if (value === "disk_full" || value === "permission" || value === "other") return value;
  return null;
}

function parseCloseBackupReason(value: unknown): CloseBackupReason | null {
  return CLOSE_BACKUP_REASONS.find((reason) => reason === value) ?? null;
}

/** `vault_close`'s answer. Anything unexpected reads as a close with nothing to report. */
export function parseCloseVaultOutcome(raw: unknown): CloseVaultOutcome {
  const body = (typeof raw === "object" && raw !== null ? raw : {}) as {
    backupFailed?: unknown;
    backupStopped?: unknown;
    backupFailure?: unknown;
    backupSwitched?: unknown;
    backupReason?: unknown;
    backupFolder?: unknown;
    backupKept?: unknown;
    plain?: unknown;
    outsideBackups?: unknown;
    persistenceSkipped?: unknown;
  };
  const backupFailed = body.backupFailed === true;
  return {
    backupFailed,
    ...(body.backupStopped === true ? { backupStopped: true } : {}),
    backupFailure: backupFailed ? (parseBackupFailure(body.backupFailure) ?? "other") : null,
    backupSwitched: parseSwitch(body.backupSwitched),
    backupReason: parseCloseBackupReason(body.backupReason),
    backupFolder: typeof body.backupFolder === "string" ? body.backupFolder : null,
    backupKept:
      typeof body.backupKept === "number" &&
      Number.isInteger(body.backupKept) &&
      body.backupKept > 0
        ? body.backupKept
        : 0,
    plain: parsePlainCloseSummary(body.plain),
    outsideBackups: typeof body.outsideBackups === "boolean" ? body.outsideBackups : null,
    persistenceSkipped:
      body.persistenceSkipped === "too_new" || body.persistenceSkipped === "io_error"
        ? body.persistenceSkipped
        : null,
  };
}

/** The toast of a close that skipped the vault's records and its backup. */
export function persistenceSkippedToastKey(
  skipped: PersistenceSkipped,
): "toast.lock_skipped_records.too_new" | "toast.lock_skipped_records.unreadable" {
  return skipped === "too_new"
    ? "toast.lock_skipped_records.too_new"
    : "toast.lock_skipped_records.unreadable";
}

/** The toast that says why a close backed up files that did not change. */
export function closeBackupReasonToastKey(
  reason: CloseBackupReason,
):
  | "toast.backup_on_lock.rewritten"
  | "toast.backup_on_lock.moved"
  | "toast.backup_on_lock.missing"
  | "toast.backup_on_lock.incomplete"
  | "toast.backup_on_lock.first" {
  return `toast.backup_on_lock.${reason}`;
}

export function backupCloseFailureToastKey(
  reason: BackupFailureReason | null,
):
  | "toast.backup_on_lock_failed.disk_full"
  | "toast.backup_on_lock_failed.permission"
  | "toast.backup_on_lock_failed" {
  if (reason === "disk_full") return "toast.backup_on_lock_failed.disk_full";
  if (reason === "permission") return "toast.backup_on_lock_failed.permission";
  return "toast.backup_on_lock_failed";
}

/** Vault unlock password handoff and open/close pipelines (mock or core). */
export interface VaultLifecycleService {
  setPasswordInSession(vaultId: string, password: string): void;
  clearPasswordInSession(vaultId: string): void;

  readonly openingStepCount: number;
  readonly closingStepCount: number;

  /**
   * Unlock as the job `job`. A stop rejects with `job_stopped` and leaves the
   * vault closed (a plaintext folder already being filled is wiped). Resolves
   * with the unlocked folder a plain-text open used when it is not the one
   * of last time, and whether the open reset the vault's storage value.
   */
  runOpeningPipeline(
    vaultId: string,
    onStep: (stepIndex: number) => void,
    job: string,
  ): Promise<VaultOpened>;
  /**
   * A close has no time limit; Close now (`hurryClose`) is its stop. `onStep`
   * also carries how far its backup's zip got, at each read while it runs.
   */
  runClosingPipeline(
    vaultId: string,
    onStep: (stepIndex: number, progress?: JobProgress | null) => void,
    reason?: VaultCloseReason,
  ): Promise<CloseVaultOutcome>;
  /** Tell the close running for this vault to finish the Close now way. False when none runs. */
  hurryClose(vaultId: string, backupOnly?: boolean): Promise<boolean>;

  /**
   * Mount an open encrypted vault's unlocked folder, as the job `job`, walking
   * its chain. Called after every encrypted open on desktop, outside the
   * open/close queue; core alone decides whether a folder is wanted. A close
   * stops it. Phones mount no unlocked folder and leave it out.
   */
  attachUnlockedFolder?(
    vaultId: string,
    job: string,
    decision?: AttachDecision,
  ): Promise<AttachAnswer>;

  /** Forget plain-text folders on record. Their files stay as they are. */
  forgetPlainRecord(vaultId: string, forget: PlainRecordForget): Promise<void>;

  /** Pre-flight password check before starting a lifecycle pipeline (mock or RPC-backed). */
  validateLifecyclePassword(password: string): boolean;

  isPipelineError(error: unknown): error is VaultPipelineError;
  pipelineErrorCode(error: VaultPipelineError): VaultPipelineErrorCode;
}
