import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import { switchMessage } from "../../domain/folder-lists";
import { PLAIN_TOAST_MS, plainCloseToast } from "../../domain/vault-plain";
import {
  BACKUP_CLOSE_TOAST_MS,
  backupCloseFailureToastKey,
  closeBackupReasonToastKey,
  persistenceSkippedToastKey,
  type CloseVaultOutcome,
} from "./VaultLifecycleService";

type Translate = (key: I18nKey, params?: I18nParams) => string;

export interface CloseToast {
  message: string;
  /** How long it shows; left out, a toast's own time. */
  durationMs?: number;
}

/**
 * What went on with the close's backup that the person should know, the most
 * important thing first. A Close all reports the backups that went to another
 * folder itself, in one toast.
 */
function backupLine(
  name: string,
  outcome: CloseVaultOutcome,
  t: Translate,
  inCloseAll: boolean,
): string | null {
  if (outcome.persistenceSkipped) {
    return t(persistenceSkippedToastKey(outcome.persistenceSkipped), { name });
  }
  if (outcome.backupFailed) return t(backupCloseFailureToastKey(outcome.backupFailure), { name });
  if (outcome.backupStopped) return t("toast.lock_backup_stopped", { name });
  if (outcome.backupKept > 0) return t("toast.backup_on_lock.kept_lost_data", { name });
  if (outcome.backupSwitched && !inCloseAll) return switchMessage(outcome.backupSwitched, t, name);
  return null;
}

/**
 * The toast of a vault that closed with something to say; null for an
 * ordinary close. Files left in its plain-text folder, or kept in the vault,
 * come first and never hide what happened to its backup. Why unchanged files
 * got a backup shows only on its own, and never in a Close all.
 */
export function closeToast(
  name: string,
  outcome: CloseVaultOutcome,
  t: Translate,
  {
    inCloseAll,
    shownPath = (path) => path,
  }: { inCloseAll: boolean; shownPath?: (path: string) => string },
): CloseToast | null {
  const plain = plainCloseToast(name, outcome.plain);
  const backup = backupLine(name, outcome, t, inCloseAll);
  if (plain) {
    const lines = [t(plain.key, plain.params), backup];
    return { message: lines.filter(Boolean).join(" "), durationMs: PLAIN_TOAST_MS };
  }
  if (backup) return { message: backup, durationMs: BACKUP_CLOSE_TOAST_MS };
  if (outcome.backupReason && !inCloseAll) {
    const folder = shownPath(outcome.backupFolder ?? "");
    return {
      message: t(closeBackupReasonToastKey(outcome.backupReason), { name, folder }),
      durationMs: BACKUP_CLOSE_TOAST_MS,
    };
  }
  return outcome.plain?.backupPinned ? { message: t("plain.close.pinned") } : null;
}
