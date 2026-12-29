import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import {
  importNotesText,
  importStoppedOutText,
  type ImportNotes,
} from "../vault-create/importBlocked";

/**
 * The toast a batch that ran to its end shows: how many files got in, then
 * what to know of them ({@link importNotesText}). `null` with no file in.
 */
export function formatImportOutcomeToast(
  imported: number,
  notes: ImportNotes,
  tr: (key: I18nKey, params?: I18nParams) => string,
): string | null {
  if (imported === 0) return null;
  return [tr("modal.file_manager.toast.imported", { count: imported }), importNotesText(notes, tr)]
    .filter(Boolean)
    .join(" ");
}

/** How long a batch's toast stays: longer with something to know of its files. */
export function importToastMs({ renamed, changed }: ImportNotes): number | undefined {
  return renamed + changed > 0 ? 8000 : undefined;
}

/**
 * The toast a batch the person stopped ends with: how many files got in, and
 * how many did not (those the stop kept out and those that could not be
 * read), then what to know of the files that did ({@link importNotesText}).
 */
export function formatStoppedImportToast(
  imported: number,
  notIn: number,
  notes: ImportNotes,
  tr: (key: I18nKey, params?: I18nParams) => string,
): string {
  const stopped = tr("modal.file_manager.toast.import_stopped", { count: String(imported) });
  return [stopped, importStoppedOutText(notIn, tr), importNotesText(notes, tr)]
    .filter(Boolean)
    .join(" ");
}
