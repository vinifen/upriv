import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import {
  importLeftOutCount,
  importNotesText,
  importStoppedOutCount,
  importStoppedOutText,
  type CreateEnding,
} from "../vault-create/importBlocked";

/** The toast an open or a close that ran in the background ends with. */
export function pipelineCompleteText(
  kind: "open" | "close",
  name: string,
  t: (key: I18nKey, params?: I18nParams) => string,
): string {
  return kind === "open"
    ? t("toast.pipeline_complete_open", { name })
    : t("toast.pipeline_complete_close", { name });
}

/**
 * What a copied vault came short of: the damaged parts of its files, which its
 * first unlock marks, and the backups that did not come in; empty when none.
 */
function copyShortText(
  ending: CreateEnding,
  t: (key: I18nKey, params?: I18nParams) => string,
): string {
  const { partsDamaged, backupsLeftOut } = ending;
  const parts =
    partsDamaged === 1
      ? t("toast.import_parts_damaged_one")
      : partsDamaged > 1
        ? t("toast.import_parts_damaged", { count: String(partsDamaged) })
        : "";
  const backups =
    backupsLeftOut === 1
      ? t("toast.import_backups_left_out_one")
      : backupsLeftOut > 1
        ? t("toast.import_backups_left_out", { count: String(backupsLeftOut) })
        : "";
  return [parts, backups].filter(Boolean).join(" ");
}

/**
 * The toast a create ends with. A stop that removed the new vault, because
 * no file got in, says so. A stop that kept it says the vault keeps what got
 * in, and counts the files that did not. One that left items out counts them
 * all: those the person chose to, and those its copy could not read. Each that
 * kept the vault ends with what to know of the files that got in
 * ({@link importNotesText}), and a copied vault with what it came short of.
 */
export function createdVaultText(
  name: string,
  ending: CreateEnding,
  t: (key: I18nKey, params?: I18nParams) => string,
): string {
  if (ending.removed) return t("toast.pipeline_complete_create_removed", { name });
  const notes = importNotesText(ending, t);
  if (ending.stopped) {
    const stopped = t("toast.pipeline_complete_create_stopped", { name });
    const out = importStoppedOutText(importStoppedOutCount(ending), t);
    return [stopped, out, notes].filter(Boolean).join(" ");
  }
  const leftOut = importLeftOutCount(ending);
  const ready =
    leftOut === 1
      ? t("toast.pipeline_complete_create_left_out_one", { name })
      : leftOut > 1
        ? t("toast.pipeline_complete_create_left_out", { name, count: String(leftOut) })
        : null;
  const more = [notes, copyShortText(ending, t)].filter(Boolean).join(" ");
  if (ready) return more ? `${ready} ${more}` : ready;
  if (more) return t("toast.pipeline_complete_create_then", { name, more });
  return t("toast.pipeline_complete_create", { name });
}

/**
 * How long that toast stays: longer for a stop, for what to know of the files
 * that got in, and for a copied vault that came short of something, which no
 * window lists. `undefined` is the usual time.
 */
export function createdVaultToastMs(ending: CreateEnding): number | undefined {
  const { stopped, renamed, changed, partsDamaged, backupsLeftOut } = ending;
  const noted = renamed + changed + partsDamaged + backupsLeftOut > 0;
  return stopped || noted ? 8000 : undefined;
}

/**
 * The toast once the launch sweep removed the vaults whose create or store
 * copy a crash cut off, which held nothing to keep, by name.
 */
export function unfinishedVaultsRemovedText(
  names: readonly string[],
  t: (key: I18nKey, params?: I18nParams) => string,
): string {
  if (names.length === 1) {
    return t("toast.unfinished_vault_removed_one", { name: names[0] ?? "" });
  }
  return t("toast.unfinished_vault_removed", { count: String(names.length) });
}
