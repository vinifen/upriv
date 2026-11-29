import { useEffect, useMemo } from "react";
import {
  isRpcError,
  joinPath,
  loadedFolderPresence,
  nodePresence,
  VAULT_ERROR_CODES,
  type FileTreeNode,
  type FolderPresence,
} from "../domain";
import { scheduleInterval } from "./schedule";

/** The folder fills in the background and other apps change it, so no call reports either. */
const FOLDER_POLL_MS = 2000;

/**
 * What a vault of chosen files has in its folder, by path, for every entry the
 * explorer has from core: the loaded tree, and the search results when
 * `searchTree` is given. Null for any other vault. While it applies,
 * `syncTree` runs on a timer so the marks follow the folder. A poll that
 * fails waits for the next one. Once core says the vault is not open (a close
 * took its session, while the row still shows it closing), polling ends.
 */
export function useTreeFolderPresence(
  tree: FileTreeNode,
  syncTree: () => Promise<void>,
  searchTree: FileTreeNode | null = null,
) {
  const presence = useMemo(() => {
    const loaded = loadedFolderPresence(tree);
    if (!loaded || !searchTree) return loaded;
    addSearchPresence(loaded, searchTree);
    return loaded;
  }, [searchTree, tree]);
  const chosenFiles = presence !== null;

  useEffect(() => {
    if (!chosenFiles) return;
    const stop = scheduleInterval(() => {
      syncTree().catch((error: unknown) => {
        if (isRpcError(error) && error.code === VAULT_ERROR_CODES.VAULT_NOT_OPEN) stop();
      });
    }, FOLDER_POLL_MS);
    return stop;
  }, [chosenFiles, syncTree]);

  return presence;
}

function addSearchPresence(presence: Map<string, FolderPresence>, root: FileTreeNode): void {
  const walk = (folder: FileTreeNode, folderPath: string) => {
    for (const child of folder.children ?? []) {
      const path = joinPath(folderPath, child.name);
      const mark = nodePresence(child);
      if (mark && !presence.has(path)) presence.set(path, mark);
      walk(child, path);
    }
  };
  walk(root, "/");
}
