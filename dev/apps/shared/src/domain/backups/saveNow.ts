import type { VaultPipelineListStatus, VaultRow } from "../vault/types";
import { vaultCanExport } from "../vault-list/export";
import { switchMessage, type ListTranslate } from "../folder-lists";
import type { VaultBackupWritten } from "./types";

/**
 * Backups → Back up now zips the vault's `store/` while nothing writes to it, the
 * same closed, idle vault a store-zip export needs. An open session, recovery,
 * a delete, and any open, close, create, export, backup, or password or
 * Unlock effort change of this vault keep it disabled.
 */
export function vaultCanSaveBackupNow(
  vault: Pick<VaultRow, "id" | "session">,
  pipeline: VaultPipelineListStatus = {},
): boolean {
  return !pipeline.deletingBackupsVaultIds?.includes(vault.id) && vaultCanExport(vault, pipeline);
}

/**
 * The toast of a Back up now that ended: the vault named `name` is backed up,
 * and where the zip went when that is not the last backup's folder.
 */
export function backupSavedToast(
  saved: Pick<VaultBackupWritten, "switched">,
  name: string,
  t: ListTranslate,
): { message: string; durationMs?: number } {
  const done = t("toast.backup_now_saved", { name });
  if (!saved.switched) return { message: done };
  return { message: `${done} ${switchMessage(saved.switched, t, name)}`, durationMs: 8000 };
}
