import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import type { ChoiceName } from "./switches";
import {
  APP_BACKUP_LIST,
  APP_UNLOCKED_LIST,
  type Choice,
  type DeviceGroup,
  type FolderListPolicy,
  type FolderRow,
} from "./types";

/** Any `t` of the UI. */
export type ListTranslate = (key: I18nKey, params?: I18nParams) => string;

const FIXED_CHOICE_KEYS: Record<string, I18nKey> = {
  default: "folder_list.choice.default",
  beside_data_folder: "folder_list.choice.beside_data_folder",
  inherit: "folder_list.choice.inherit",
  default_path: "folder_list.choice.default_path",
};

/** A row's label: its name, or "Folder N". */
export function rowLabel(row: Pick<FolderRow, "number" | "name">, t: ListTranslate): string {
  return row.name.trim() || t("folder_list.row.unnamed", { number: row.number });
}

/** A fixed choice's label. */
export function fixedChoiceLabel(choice: string, t: ListTranslate): string {
  const key = FIXED_CHOICE_KEYS[choice];
  return key ? t(key) : choice;
}

/** A choice as core names it. */
export function choiceNameLabel(choice: ChoiceName, t: ListTranslate): string {
  return choice.kind === "row" ? rowLabel(choice, t) : fixedChoiceLabel(choice.choice, t);
}

/** A choice of `group`: a row's label, or a fixed choice's. */
export function choiceLabel<F extends string>(
  choice: Choice<F>,
  group: DeviceGroup<F> | undefined,
  t: ListTranslate,
): string {
  if (typeof choice !== "number") return fixedChoiceLabel(choice, t);
  const row = group?.rows.find((candidate) => candidate.number === choice);
  return rowLabel(row ?? { number: choice, name: "" }, t);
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
