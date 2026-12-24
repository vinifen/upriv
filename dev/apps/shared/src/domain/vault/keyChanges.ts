import type { I18nKey } from "../../i18n/catalog";
import { isRpcError } from "../core-rpc/errors";
import { VAULT_ERROR_CODES } from "./errors/codes";

/**
 * Why a zip a flow writes before it changes `store/` was not written: the
 * switch was off, neither the data folder nor the folder in use had room, it
 * failed, or the person stopped it in the Backups window (a password change's
 * Back up first). The flow goes on without it.
 */
export type BackupSkip = "off" | "no_room" | "failed" | "stopped";

/** Where the key copies of a vault's files stand once a pass ends. */
export type KeyCopies = "done" | "waiting";

/** Where the blobs' sizes stand once the pass after an open ends: rounded, or not, as the vault says. */
export type Sizes = "done" | "waiting";

/**
 * Where the checks stand once the pass after an open ends: every file whose
 * data a close found changed on the disk outside Upriv was read through, or
 * some wait for the next open.
 */
export type Checks = "done" | "waiting";

/** What the pass after an open left (`vault_blobs_update`). */
export interface BlobsUpdate {
  keyCopies: KeyCopies;
  sizes: Sizes;
  checks: Checks;
}

/** What a password change did (`vault_change_password`). */
export interface PasswordChangeResult {
  /** The save written before the change, by its file name. */
  backup: string | null;
  /** Why no save was written. */
  backupSkipped: BackupSkip | null;
  /** Files with a part the vault could not read, or whose data is missing. */
  unreadable: number;
  keyCopies: KeyCopies;
}

/** What Finish did (`vault_change_password_finish`). */
export interface PasswordChangeFinishResult {
  unreadable: number;
  keyCopies: KeyCopies;
}

/** What an Unlock effort change did (`vault_change_kdf`). */
export interface KdfChangeResult {
  keyCopies: KeyCopies;
  /** Existing backups of this vault that open with less effort than the new one. */
  weakerUnlockBackups: number;
}

/** Where an open vault's keys stand (`vault_key_status`), for Info. */
export interface VaultKeyStatus {
  /** Files with a part on a key an unfinished password change left: what Finish rewrites. */
  filesWaiting: number;
  /** Some files' key copies are behind the vault's header. */
  keyCopiesDue: boolean;
  /** The job after the open updates them now. */
  keyCopiesUpdating: boolean;
}

/** The room a password change needs on the drive, and the room it has. */
export interface PasswordChangeSpace {
  needed: number;
  available: number;
}

export function parseBackupSkip(raw: unknown): BackupSkip | null {
  return raw === "off" || raw === "no_room" || raw === "failed" || raw === "stopped" ? raw : null;
}

function parseKeyCopies(raw: unknown): KeyCopies {
  return raw === "waiting" ? "waiting" : "done";
}

function parseSizes(raw: unknown): Sizes {
  return raw === "waiting" ? "waiting" : "done";
}

function parseChecks(raw: unknown): Checks {
  return raw === "waiting" ? "waiting" : "done";
}

function body(raw: unknown): Record<string, unknown> {
  return typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function parsePasswordChangeResult(raw: unknown): PasswordChangeResult {
  const record = body(raw);
  return {
    backup: typeof record.backup === "string" ? record.backup : null,
    backupSkipped: parseBackupSkip(record.backupSkipped),
    unreadable: count(record.unreadable),
    keyCopies: parseKeyCopies(record.keyCopies),
  };
}

export function parsePasswordChangeFinishResult(raw: unknown): PasswordChangeFinishResult {
  const record = body(raw);
  return { unreadable: count(record.unreadable), keyCopies: parseKeyCopies(record.keyCopies) };
}

export function parseKdfChangeResult(raw: unknown): KdfChangeResult {
  const record = body(raw);
  return {
    keyCopies: parseKeyCopies(record.keyCopies),
    weakerUnlockBackups: count(record.weakerUnlockBackups),
  };
}

/** `vault_blobs_update`: `{ keyCopies, sizes, checks }`. */
export function parseBlobsUpdate(raw: unknown): BlobsUpdate {
  const record = body(raw);
  return {
    keyCopies: parseKeyCopies(record.keyCopies),
    sizes: parseSizes(record.sizes),
    checks: parseChecks(record.checks),
  };
}

/** `vault_key_status`: null while the vault has no open session. */
export function parseVaultKeyStatus(raw: unknown): VaultKeyStatus | null {
  const record = body(raw);
  if (record.open !== true) return null;
  return {
    filesWaiting: count(record.filesWaiting),
    keyCopiesDue: record.keyCopiesDue === true,
    keyCopiesUpdating: record.keyCopiesUpdating === true,
  };
}

type Translate = (key: I18nKey, params?: Record<string, string>) => string;

/**
 * The toast of a password change or Finish that ended: what it did, whether
 * key copies wait for the next open, what became of its backup, and how many
 * files hold parts the vault could not read. No `result` means it was stopped.
 */
export function passwordChangeToast(
  kind: "change" | "finish",
  result: PasswordChangeResult | PasswordChangeFinishResult | null,
  name: string,
  tr: Translate,
): string {
  if (!result) {
    return kind === "finish"
      ? tr("vault.change_password.finish_stopped")
      : tr("toast.password_change_stopped", { name });
  }
  const lines = [
    tr(kind === "finish" ? "toast.password_change_finished" : "toast.password_changed", { name }),
  ];
  if (result.keyCopies === "waiting") lines.push(tr("toast.key_copies_waiting", { name }));
  if ("backup" in result) {
    if (result.backup) lines.push(tr("vault.change_password.backup_kept"));
    else if (result.backupSkipped !== null && result.backupSkipped !== "off") {
      lines.push(tr(`vault.change_password.backup_skipped.${result.backupSkipped}`));
    }
  }
  if (result.unreadable > 0) {
    lines.push(tr("vault.change_password.unreadable_count", { count: String(result.unreadable) }));
  }
  return lines.join(" ");
}

/** The toast of an Unlock effort change that ended. No `result` means it was stopped. */
export function kdfChangeToast(
  result: KdfChangeResult | null,
  name: string,
  tr: Translate,
): string {
  if (!result) return tr("toast.kdf_change_stopped", { name });
  const lines = [tr("toast.kdf_changed", { name })];
  if (result.keyCopies === "waiting") lines.push(tr("toast.key_copies_waiting", { name }));
  if (result.weakerUnlockBackups > 0) {
    lines.push(tr("toast.kdf_older_backups", { count: String(result.weakerUnlockBackups) }));
  }
  return lines.join(" ");
}

/**
 * The name of the file a `password_change_file_unread` refusal stopped at; null
 * for any other error.
 */
export function passwordChangeUnreadFile(error: unknown): string | null {
  if (!isRpcError(error) || error.code !== VAULT_ERROR_CODES.PASSWORD_CHANGE_FILE_UNREAD) {
    return null;
  }
  const { path } = body(error.details);
  return typeof path === "string" && path !== "" ? path : null;
}

/** The sizes of a `password_change_space_short` refusal; null for any other error. */
export function passwordChangeSpaceShort(error: unknown): PasswordChangeSpace | null {
  if (!isRpcError(error) || error.code !== VAULT_ERROR_CODES.PASSWORD_CHANGE_SPACE_SHORT) {
    return null;
  }
  const details = error.details;
  if (typeof details !== "object" || details === null) return null;
  const { needed, available } = details as { needed?: unknown; available?: unknown };
  if (typeof needed !== "number" || typeof available !== "number") return null;
  return { needed, available };
}
