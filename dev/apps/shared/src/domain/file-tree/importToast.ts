import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import { importRenamedText, importStoppedOutText } from "../vault-create/importBlocked";

export type ImportOutcomeToast = {
  primary: I18nKey;
  primaryCount: number;
  extra: { key: I18nKey; count: number }[];
};

/**
 * The toast a batch that ran to its end shows: what got in and what was
 * skipped, then how many names core made portable, when it made any.
 */
export function formatImportOutcomeToast(
  imported: number,
  renamed: number,
  skippedUnsupported: number,
  tr: (key: I18nKey, params?: I18nParams) => string,
): string | null {
  const outcome = importOutcomeToast(imported, skippedUnsupported);
  if (!outcome) return null;
  const parts = [tr(outcome.primary, { count: outcome.primaryCount })];
  for (const extra of outcome.extra) {
    parts.push(tr(extra.key, { count: extra.count }));
  }
  parts.push(importRenamedText(renamed, tr));
  return parts.filter(Boolean).join(" ");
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

/** Toast parts after an import batch — never treat skipped binaries as imported. */
export function importOutcomeToast(
  imported: number,
  skippedUnsupported: number,
): ImportOutcomeToast | null {
  if (imported === 0) {
    if (skippedUnsupported === 0) return null;
    return {
      primary: "modal.file_manager.toast.import_skipped_unsupported",
      primaryCount: skippedUnsupported,
      extra: [],
    };
  }
  return {
    primary: "modal.file_manager.toast.imported",
    primaryCount: imported,
    extra:
      skippedUnsupported > 0
        ? [
            {
              key: "modal.file_manager.toast.import_skipped_unsupported_suffix",
              count: skippedUnsupported,
            },
          ]
        : [],
  };
}
