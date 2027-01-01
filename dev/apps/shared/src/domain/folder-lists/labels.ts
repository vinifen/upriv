import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import { folderShownName } from "./paths";
import type { ChoiceName } from "./switches";
import {
  APP_BACKUP_LIST,
  APP_UNLOCKED_LIST,
  type Choice,
  type DeviceGroup,
  type FolderListPolicy,
} from "./types";

/** Any `t` of the UI. */
export type ListTranslate = (key: I18nKey, params?: I18nParams) => string;

const FIXED_CHOICE_KEYS: Record<string, I18nKey> = {
  default: "folder_list.choice.default",
  beside_data_folder: "folder_list.choice.beside_data_folder",
  inherit: "folder_list.choice.inherit",
};

/** A row's label in its own list: its name, or "Folder N" by its place there. */
export function rowLabel(name: string, place: number, t: ListTranslate): string {
  return name.trim() || t("folder_list.row.unnamed", { place });
}

/**
 * A row's label where its list does not show: its name, or its place and its
 * path, since a place alone does not say which folder it is.
 */
function rowLabelElsewhere(
  { name, place, path }: { name: string; place: number; path: string },
  t: ListTranslate,
): string {
  const shown = folderShownName(path);
  return !shown || name.trim()
    ? rowLabel(name, place, t)
    : t("folder_list.row.unnamed_at", { place, path: shown });
}

/** A fixed choice's label. */
export function fixedChoiceLabel(choice: string, t: ListTranslate): string {
  const key = FIXED_CHOICE_KEYS[choice];
  return key ? t(key) : choice;
}

/** A choice as core names it, where its list does not show. */
export function choiceNameLabel(choice: ChoiceName, t: ListTranslate): string {
  return choice.kind === "row" ? rowLabelElsewhere(choice, t) : fixedChoiceLabel(choice.choice, t);
}

/** A choice of `group`, where its list does not show. */
export function choiceLabel<F extends string>(
  choice: Choice<F>,
  group: DeviceGroup<F> | undefined,
  t: ListTranslate,
): string {
  if (typeof choice !== "number") return fixedChoiceLabel(choice, t);
  const row = group?.rows.find((candidate) => candidate.number === choice);
  if (!group || !row) return String(choice);
  return rowLabelElsewhere({ ...row, place: group.order.indexOf(choice) + 1 }, t);
}

/** The app's lists: removing a device there also removes it from every vault's list of that kind. */
const APP_LISTS: readonly FolderListPolicy<string>[] = [APP_UNLOCKED_LIST, APP_BACKUP_LIST];

/**
 * The line under a device Remove device marked: what Save takes. Only the
 * setting for that device goes, never the device: it keeps working with the
 * list's own order.
 */
export function removeDeviceLine<F extends string>(
  policy: FolderListPolicy<F>,
  device: string,
  t: ListTranslate,
): string {
  return t(
    APP_LISTS.includes(policy)
      ? "folder_list.remove_device_marked_app"
      : "folder_list.remove_device_marked",
    { device },
  );
}
