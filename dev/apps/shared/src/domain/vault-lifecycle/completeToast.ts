import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import {
  importLeftOutCount,
  importStoppedOutCount,
  importStoppedOutText,
  type ImportEnding,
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
 * The toast a create ends with. A stop that removed the new vault, because
 * no file got in, says so. A stop that kept it says the vault keeps what got
 * in, and counts the files that did not. One that left items out counts them
 * all: those the walk found, as the person chose, and the files its copy
 * could not read.
 */
export function createdVaultText(
  name: string,
  ending: ImportEnding,
  t: (key: I18nKey, params?: I18nParams) => string,
): string {
  if (ending.removed) return t("toast.pipeline_complete_create_removed", { name });
  if (ending.stopped) {
    const stopped = t("toast.pipeline_complete_create_stopped", { name });
    const out = importStoppedOutText(importStoppedOutCount(ending), t);
    return out ? `${stopped} ${out}` : stopped;
  }
  const leftOut = importLeftOutCount(ending);
  if (leftOut === 1) return t("toast.pipeline_complete_create_left_out_one", { name });
  if (leftOut > 1) {
    return t("toast.pipeline_complete_create_left_out", {
      name,
      count: String(leftOut),
    });
  }
  return t("toast.pipeline_complete_create", { name });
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
