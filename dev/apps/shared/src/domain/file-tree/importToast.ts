import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import { importRenamedText, importStoppedOutText } from "../vault-create/importBlocked";

/**
 * The toast a batch that ran to its end shows: how many files got in, then
 * how many names core made portable, when it made any. `null` with no file in.
 */
export function formatImportOutcomeToast(
  imported: number,
  renamed: number,
  tr: (key: I18nKey, params?: I18nParams) => string,
): string | null {
  if (imported === 0) return null;
  return [
    tr("modal.file_manager.toast.imported", { count: imported }),
    importRenamedText(renamed, tr),
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * The toast a batch the person stopped ends with: how many files got in, and
 * how many did not (those the stop kept out and those that could not be
 * read), then how many names core made portable.
 */
export function formatStoppedImportToast(
  imported: number,
  notIn: number,
  renamed: number,
  tr: (key: I18nKey, params?: I18nParams) => string,
): string {
  const stopped = tr("modal.file_manager.toast.import_stopped", { count: String(imported) });
  return [stopped, importStoppedOutText(notIn, tr), importRenamedText(renamed, tr)]
    .filter(Boolean)
    .join(" ");
}
