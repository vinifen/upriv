import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import type { FileDeleteTarget } from "./workspaceTypes";

/** How many names a group's delete window spells out before "and N more". */
export const DELETE_NAMES_SHOWN = 10;

/** The names a group's delete window spells out, in order, and how many it leaves out. */
export function deleteTargetNames(targets: readonly FileDeleteTarget[]): {
  names: string[];
  more: number;
} {
  return {
    names: targets.slice(0, DELETE_NAMES_SHOWN).map((target) => target.name),
    more: Math.max(0, targets.length - DELETE_NAMES_SHOWN),
  };
}

/**
 * What the delete window says: one row by its name and kind, or a group in
 * one sentence naming its first {@link DELETE_NAMES_SHOWN} items and counting
 * the rest.
 */
export function deleteTargetsBody(
  targets: readonly FileDeleteTarget[],
  t: (key: I18nKey, params?: I18nParams) => string,
): string {
  const [only] = targets;
  if (targets.length === 1 && only) {
    return t(
      only.isFolder
        ? "modal.file_manager.delete.body_folder"
        : "modal.file_manager.delete.body_file",
      { name: only.name },
    );
  }
  const { names, more } = deleteTargetNames(targets);
  const listed =
    more > 0
      ? [...names, t("modal.file_manager.delete.group_more", { count: String(more) })]
      : names;
  return t("modal.file_manager.delete.group_body", {
    count: String(targets.length),
    names: listed.join(", "),
  });
}
