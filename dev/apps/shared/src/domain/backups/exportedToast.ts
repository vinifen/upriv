import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import { fileNameOfPath } from "../format";
import type { VaultBackupExported } from "./types";

/**
 * The toast of an export of backups that ended: the file it wrote, and how
 * many parts of the backups were damaged and went in as they were.
 */
export function backupExportedToast(
  { path, partsDamaged }: VaultBackupExported,
  t: (key: I18nKey, params?: I18nParams) => string,
): { message: string; durationMs?: number } {
  const saved = t("toast.backup_export_saved", { name: fileNameOfPath(path) });
  if (partsDamaged === 0) return { message: saved };
  const damaged =
    partsDamaged === 1
      ? t("toast.backup_export_damaged_one")
      : t("toast.backup_export_damaged", { count: String(partsDamaged) });
  return { message: `${saved} ${damaged}`, durationMs: 8000 };
}
