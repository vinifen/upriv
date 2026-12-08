import { isSkippedOnImport, portableName } from "./portableName";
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
 * The folder a dropped or picked file came from, which core asks after when
 * the file cannot be read, to tell a file gone from the source gone: the
 * chosen folder itself for a file inside one (`/mnt/usb/Photos` for
 * `Photos/x/y.jpg`), as core's own import asks after the chosen item, and
 * the folder a chosen file sits in. A chosen file is never asked after
 * itself, or every file gone would read as the source gone.
 */
export function sourceFolderOf(osPath: string, relativePath: string): string {
  const separator = osPath.includes("\\") && !osPath.includes("/") ? "\\" : "/";
  const parts = osPath.split(/[\\/]/);
  const depth = importPathSegments(relativePath).length;
  // A path of two or more parts starts with the chosen folder; a file chosen
  // alone is one part, and its folder is the one it sits in.
  const above = Math.max(1, depth - 1);
  const folder = parts.slice(0, Math.max(1, parts.length - above)).join(separator);
  if (/^[A-Za-z]:$/.test(folder)) return `${folder}\\`;
  return folder || separator;
}

/**
 * Where a dropped or picked file lands under `baseParentPath`: each folder of
 * `relativePath` made by core (`ensureFolder`), which makes its name portable
 * and joins a folder of that name, and the file's own name as it reads,
 * which core makes portable when it streams the file. `null` when a folder
 * call answers none: that folder is gone.
 */
export async function resolveImportDestination(
  vaultId: string,
  baseParentPath: string,
  relativePath: string,
  ensureFolder: EnsureFolderFn,
): Promise<{ parentPath: string; fileName: string } | null> {
  const segments = importPathSegments(relativePath);
  const fileName = segments.pop() ?? "";

  let parentPath = baseParentPath;
  for (const segment of segments) {
    const next = await ensureFolder(vaultId, parentPath, segment);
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
    const segments = importPathSegments(relativePath);
    if (segments.length === 0 || isSkippedOnImport(segments.join("/"))) continue;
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
    current = joinPath(current, portableName(segment));
    paths.push(current);
  }
  return paths;
}
