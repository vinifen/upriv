import { SHARED_BACKUPS_CONTAINER } from "../folder-lists/types";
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
 * `{data folder}/.upriv` on POSIX; SAF URIs stay as the tree plus a logical `.upriv` label.
 */
export function dataFolderUprivDisplayPath(rootBase: string): string {
  const base = trimRootBase(rootBase);
  if (!base) return "";
  if (isSafContentUri(base)) return `${base} · .upriv`;
  return `${base}/.upriv`;
}

/**
 * Location the system file manager opens for `<inside>` of a data folder,
 * beside `.upriv`. A storage-access tree has no filesystem path, so it is the
 * logical path under {@link SAF_DATA_FOLDER}, which the app maps to that
 * tree's document.
 */
export function dataFolderOpenPath(rootBase: string, inside: string): string {
  const base = trimRootBase(rootBase);
  if (!base) return "";
  return `${isSafContentUri(base) ? SAF_DATA_FOLDER : base}/${inside}`;
}

/** Location the system file manager opens for `.upriv/<inside>` of a data folder. */
export function dataFolderUprivOpenPath(rootBase: string, inside: string): string {
  return dataFolderOpenPath(rootBase, `.upriv/${inside}`);
}

/** `{data folder}/.upriv/logs` — session logs live under the marker, not beside it. */
export function dataFolderLogsDisplayPath(rootBase: string): string {
  const base = trimRootBase(rootBase);
  if (!base) return "";
  if (isSafContentUri(base)) return `${base} · .upriv/logs`;
  return `${base}/.upriv/logs`;
}

/**
 * Diagnostic paths for Vault Info: `{root}/.upriv/vaults/<id>/store/` and
 * the Data folder choice's backups beside `.upriv`,
 * `{root}/upriv-backups/<id>/`. SAF `content://` URIs are not joined as
 * filesystem paths — Info shows the tree URI plus the logical leaf.
 */
export function vaultStoreDisplayPaths(
  rootBase: string,
  vaultId: string,
): { storePath: string; backupsPath: string } {
  const base = trimRootBase(rootBase);
  const store = `.upriv/vaults/${vaultId}/store`;
  const backups = `${SHARED_BACKUPS_CONTAINER}/${vaultId}`;
  if (isSafContentUri(base)) {
    return { storePath: `${base} · ${store}`, backupsPath: `${base} · ${backups}` };
  }
  return { storePath: `${base}/${store}/`, backupsPath: `${base}/${backups}/` };
}
