import { folderShownName } from "../folder-lists/paths";
import type { DataFolderResolveResult } from "./types";

/**
 * Logical path the core uses while the Android data folder is a folder the
 * user picked. The bytes live in that folder's storage-access grant; this
 * path is not on disk. Must match `SAF_DATA_FOLDER` in `upriv-core` `host_fs`.
 */
export const SAF_DATA_FOLDER = "/upriv-saf-root";

/**
 * Folder that contains `.upriv/` (`vaults/<id>/store/`, `logs/`) and, beside
 * it, `upriv-backups/<id>/`. Wire `rootPath` from `data_folder_resolve` is
 * this folder — not `.upriv` itself. Prefer a successful resolve; `fallback`
 * is mock / last-resort only.
 */
export function dataFolderPathOf(root: DataFolderResolveResult, fallback: string): string {
  if (root.status === "found") {
    const trimmed = root.rootPath.trim();
    if (trimmed) return trimmed;
  }
  return fallback;
}

/** Android SAF tree (or mock SAF stub). Not a POSIX filesystem path. */
export function isSafContentUri(value: string): boolean {
  return value.trim().toLowerCase().startsWith("content://");
}

function trimRootBase(rootBase: string): string {
  return rootBase.trim().replace(/[/\\]+$/, "");
}

/**
 * Location the system file manager opens for `<inside>` of a data folder. A
 * storage-access tree has no filesystem path, so it is the logical path under
 * {@link SAF_DATA_FOLDER}, which the app maps to that tree's document.
 */
export function dataFolderOpenPath(rootBase: string, inside: string): string {
  const base = trimRootBase(rootBase);
  if (!base) return "";
  return `${isSafContentUri(base) ? SAF_DATA_FOLDER : base}/${inside}`;
}

/**
 * `<inside>` of a data folder as Info names it. A storage-access folder reads
 * as where it is (`Documents/Upriv/.upriv/logs`).
 */
export function dataFolderShownPath(rootBase: string, inside: string): string {
  const base = trimRootBase(rootBase);
  return base ? `${folderShownName(base)}/${inside}` : "";
}
