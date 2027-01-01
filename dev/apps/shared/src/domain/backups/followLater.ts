import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";

/**
 * What a rename says of the folders of backups that keep the old name until
 * the vault's next backup, a sentence each; `null` for none. `shownPath` names
 * a path core answered: a phone names a folder by where it is.
 */
export function backupsFollowLaterText(
  folders: readonly string[],
  t: (key: I18nKey, params?: I18nParams) => string,
  shownPath: (path: string) => string = (path) => path,
): string | null {
  if (folders.length === 0) return null;
  return folders
    .map((folder) => t("toast.backups_follow_later", { folder: shownPath(folder) }))
    .join(" ");
}
