import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import type { FileNotice } from "./types";

/** A notice's toast: its text and what fills it. */
interface FileNoticeToast {
  key: I18nKey;
  params: I18nParams;
}

/**
 * The toast of one notice. `{name}` is the name the file was renamed to,
 * `{vault}` the vault, by its name or, when that did not read, its ID, and
 * `{folder}` a folder as `shownPath` names it.
 * `null` for a notice core does not send (a missing file other than the
 * settings, an encrypted file moved aside), so nothing shows that core did
 * not do.
 */
export function fileNoticeToast(
  notice: FileNotice,
  shownPath: (path: string) => string = (path) => path,
): FileNoticeToast | null {
  const vault = notice.vaultName ?? notice.vaultId ?? "";
  switch (notice.kind) {
    case "quarantined": {
      const name = notice.renamedTo ?? "";
      switch (notice.file) {
        case "vault_settings":
        case "persistence":
          return { key: `toast.file_quarantined.${notice.file}`, params: { name, vault } };
        case "blob":
        case "backup":
          return null;
        default:
          return { key: `toast.file_quarantined.${notice.file}`, params: { name } };
      }
    }
    case "missing":
      switch (notice.file) {
        case "app_settings":
          return { key: "toast.file_missing.app_settings", params: {} };
        case "vault_settings":
          return { key: "toast.file_missing.vault_settings", params: { vault } };
        default:
          return null;
      }
    case "record_unreadable":
      return { key: "toast.state_record_unreadable", params: {} };
    case "disk_error":
      return notice.file === "blob" ? { key: "toast.vault_disk_error", params: { vault } } : null;
    case "changes_lost":
      return notice.file === "blob" ? { key: "toast.vault_changes_lost", params: { vault } } : null;
    case "backups_stayed": {
      if (!notice.folder || !notice.count) return null;
      const folder = shownPath(notice.folder);
      return notice.count === 1
        ? { key: "toast.backups_stayed_one", params: { folder } }
        : { key: "toast.backups_stayed", params: { count: notice.count, folder } };
    }
  }
}

/** One toast for what an answer carried: each notice's sentence, in order. `null` for none. */
export function fileNoticesMessage(
  notices: readonly FileNotice[],
  t: (key: I18nKey, params?: I18nParams) => string,
  shownPath?: (path: string) => string,
): string | null {
  const parts = notices.flatMap((notice) => {
    const toast = fileNoticeToast(notice, shownPath);
    return toast ? [t(toast.key, toast.params)] : [];
  });
  return parts.length > 0 ? parts.join(" ") : null;
}
