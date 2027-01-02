import {
  isAbsoluteOsFilesystemPath,
  type ChosenKind,
  type CreateVaultImportShape,
} from "@upriv/shared";
import {
  droppedOsRootPaths,
  type OsDropSnapshot,
} from "@/features/vaults/file-manager/lib/osFileDrop";

/** One create-vault import chosen from an OS drop. */
export interface VaultListDropSource {
  fileName: string;
  absolutePath?: string;
  shape: CreateVaultImportShape;
}

function fileNameFromOsPath(osPath: string): string {
  const parts = osPath.split("/");
  const name = parts[parts.length - 1] ?? "";
  return name.trim();
}

async function kindOfDroppedPath(absolutePath: string): Promise<ChosenKind> {
  const api = typeof window === "undefined" ? undefined : window.upriv;
  if (!api || typeof api.classifyDroppedPath !== "function") return "file";
  try {
    return (await api.classifyDroppedPath(absolutePath)) === "directory" ? "folder" : "file";
  } catch {
    return "file";
  }
}

/**
 * Each file and folder of a drop, as the windows that take several list it.
 * Rejects when the drop tells no path.
 */
export async function droppedItems(
  snapshot: OsDropSnapshot,
): Promise<{ path: string; kind: ChosenKind }[]> {
  const paths = (await droppedOsRootPaths(snapshot)).filter(isAbsoluteOsFilesystemPath);
  if (paths.length === 0) throw new Error("the drop tells no path");
  return Promise.all(paths.map(async (path) => ({ path, kind: await kindOfDroppedPath(path) })));
}

/**
 * First dropped file or folder. A file inside a dropped folder is not its own import.
 * The daemon reads that path later — this does not walk the folder.
 */
export async function vaultListDropSource(
  snapshot: OsDropSnapshot,
): Promise<VaultListDropSource | null> {
  const roots = await droppedOsRootPaths(snapshot);
  for (const root of roots) {
    if (!isAbsoluteOsFilesystemPath(root)) continue;
    const fileName = fileNameFromOsPath(root);
    if (!fileName) continue;
    return {
      fileName,
      absolutePath: root,
      shape: (await kindOfDroppedPath(root)) === "folder" ? "directory" : "file",
    };
  }

  const named = snapshot.files.find((dropped) => dropped.file.name.trim().length > 0);
  if (!named) return null;
  return { fileName: named.file.name.trim(), shape: "file" };
}
