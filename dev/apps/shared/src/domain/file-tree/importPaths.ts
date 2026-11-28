import { sanitizeLogicalFileName } from "./fileNameValidation";
import { joinPath } from "./treeUtils";

export type EnsureFolderFn = (
  vaultId: string,
  parentPath: string,
  folderName: string,
) => string | null | Promise<string | null>;

/** Folder drag/input may use `\\` on Windows; treat both as path separators. */
export function importPathSegments(relativePath: string): string[] {
  return relativePath.replace(/\\/g, "/").split("/").filter(Boolean);
}

/**
 * The folder a dropped or picked file's chosen item sits in: its OS path
 * less the parts of its path in the batch. Core asks after it when the file
 * cannot be read, to tell a file gone from a source gone.
 */
export function sourceFolderOf(osPath: string, relativePath: string): string {
  const separator = osPath.includes("\\") && !osPath.includes("/") ? "\\" : "/";
  const parts = osPath.split(/[\\/]/);
  const depth = importPathSegments(relativePath).length;
  const folder = parts.slice(0, Math.max(1, parts.length - depth)).join(separator);
  if (/^[A-Za-z]:$/.test(folder)) return `${folder}\\`;
  return folder || separator;
}

export async function resolveImportDestination(
  vaultId: string,
  baseParentPath: string,
  relativePath: string,
  ensureFolder: EnsureFolderFn,
): Promise<{ parentPath: string; fileName: string } | null> {
  const segments = importPathSegments(relativePath);
  if (segments.length === 0) return null;

  const rawFileName = segments.pop();
  if (!rawFileName) return null;
  const fileName = sanitizeLogicalFileName(rawFileName, "file");

  let parentPath = baseParentPath;
  for (const segment of segments) {
    const folderName = sanitizeLogicalFileName(segment, "folder");
    const next = await ensureFolder(vaultId, parentPath, folderName);
    if (!next) return null;
    parentPath = next;
  }

  return { parentPath, fileName };
}

/** Unique folders to open for a whole drop, in first-seen order. */
export function foldersToExpandForImportBatch(
  baseParentPath: string,
  relativePaths: readonly string[],
): string[] {
  const folders = new Set<string>();
  for (const relativePath of relativePaths) {
    for (const folder of foldersToExpandOnImport(baseParentPath, relativePath)) {
      folders.add(folder);
    }
  }
  return [...folders];
}

export function foldersToExpandOnImport(baseParentPath: string, relativePath: string): string[] {
  const segments = importPathSegments(relativePath);
  if (segments.length <= 1) return [baseParentPath];

  const paths = [baseParentPath];
  let current = baseParentPath;
  for (const segment of segments.slice(0, -1)) {
    current = joinPath(current, sanitizeLogicalFileName(segment, "folder"));
    paths.push(current);
  }
  return paths;
}
