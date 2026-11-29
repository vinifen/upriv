import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  applyFolderListings,
  dropUnloaded,
  shownFolderPaths,
  type FileTreeNode,
  type FolderListings,
} from "../domain";
import type { VaultFileSystemService } from "../services";

type FileTreeLoadStatus = "loading" | "ready" | "error";

const EMPTY_FILE_TREE: FileTreeNode = { name: "", type: "folder", children: [] };

/**
 * Explorer tree for one vault, listed by core one folder at a time
 * (`vault_fs_list`): only `/` and the expanded folders the explorer shows are
 * loaded, so a vault of any size answers with what is on screen.
 *
 * - A folder that comes into view is listed with the others that came with it,
 *   in one call; one that leaves it lets go of what it held.
 * - Each `revision` lists every shown folder again in one call.
 * - Each folder keeps its newest request; an answer to an older one is dropped.
 * - `status` stays `loading` only until the root's first answer for this
 *   vault. Later listings keep the tree on screen, even when one fails: that
 *   folder shows as failed (`failedFolders`) until `retryFolder` lists it.
 */
export function useVaultFileTree(
  fs: Pick<VaultFileSystemService, "listFolders">,
  vaultId: string,
  revision: number,
  expandedPaths: readonly string[],
) {
  const [tree, setTree] = useState<FileTreeNode>(EMPTY_FILE_TREE);
  const [settled, setSettled] = useState<{ vaultId: string; failed: boolean } | null>(null);
  const [failedFolders, setFailedFolders] = useState<ReadonlySet<string>>(() => new Set());
  const [problemCount, setProblemCount] = useState(0);
  const [attempt, setAttempt] = useState(0);

  const shown = useMemo(() => shownFolderPaths(expandedPaths), [expandedPaths]);
  const shownKey = shown.join("\n");
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const treeRef = useRef(tree);
  treeRef.current = tree;
  /** Per folder: the newest request, and whether it is still on its way. */
  const latestRef = useRef(new Map<string, number>());
  const pendingRef = useRef(new Set<string>());
  const genRef = useRef(0);
  const vaultRef = useRef(vaultId);
  const fsRef = useRef(fs);
  fsRef.current = fs;

  const request = useCallback((paths: readonly string[]): Promise<FolderListings | null> => {
    if (paths.length === 0) return Promise.resolve(null);
    const gen = (genRef.current += 1);
    const forVault = vaultRef.current;
    for (const path of paths) {
      latestRef.current.set(path, gen);
      pendingRef.current.add(path);
    }
    const current = (path: string) => latestRef.current.get(path) === gen;
    const settle = (path: string) => {
      if (current(path)) pendingRef.current.delete(path);
    };
    return fsRef.current.listFolders(forVault, paths).then(
      (answer) => {
        if (vaultRef.current !== forVault) return null;
        const fresh = answer.folders.filter((folder) => current(folder.path));
        for (const path of paths) settle(path);
        setTree((prev) =>
          dropUnloaded(applyFolderListings(prev, fresh), new Set(shownRef.current)),
        );
        setFailedFolders((prev) => {
          if (!fresh.some((folder) => prev.has(folder.path))) return prev;
          const next = new Set(prev);
          for (const folder of fresh) next.delete(folder.path);
          return next;
        });
        setProblemCount(answer.problems);
        if (fresh.some((folder) => folder.path === "/")) {
          setSettled({ vaultId: forVault, failed: false });
        }
        return answer;
      },
      () => {
        if (vaultRef.current !== forVault) return null;
        const failed = paths.filter(current);
        for (const path of paths) settle(path);
        if (failed.length === 0) return null;
        setFailedFolders((prev) => new Set([...prev, ...failed]));
        if (failed.includes("/")) {
          setSettled((prev) =>
            prev?.vaultId === forVault && !prev.failed ? prev : { vaultId: forVault, failed: true },
          );
        }
        return null;
      },
    );
  }, []);

  // Another vault starts over.
  useEffect(() => {
    if (vaultRef.current === vaultId) return;
    vaultRef.current = vaultId;
    latestRef.current = new Map();
    pendingRef.current = new Set();
    setTree(EMPTY_FILE_TREE);
    setFailedFolders(new Set());
    setProblemCount(0);
  }, [vaultId]);

  // Every shown folder, at mount, on each revision, and on Retry.
  useEffect(() => {
    void request(shownRef.current);
  }, [request, vaultId, revision, attempt]);

  // Folders that came into view; those that left it let go of what they held.
  useEffect(() => {
    const shownSet = new Set(shownKey.split("\n"));
    setTree((prev) => dropUnloaded(prev, shownSet));
    const missing = [...shownSet].filter(
      (path) => !pendingRef.current.has(path) && !isLoaded(treeRef.current, path),
    );
    void request(missing);
  }, [request, shownKey]);

  const retry = useCallback(() => {
    setSettled(null);
    setFailedFolders(new Set());
    setAttempt((current) => current + 1);
  }, []);

  const retryFolder = useCallback(
    (path: string) => {
      setFailedFolders((prev) => {
        if (!prev.has(path)) return prev;
        const next = new Set(prev);
        next.delete(path);
        return next;
      });
      void request([path]);
    },
    [request],
  );

  /** List every shown folder again now; resolves to the answer, or null when it failed. */
  const reload = useCallback(() => request(shownRef.current), [request]);

  const status: FileTreeLoadStatus =
    settled?.vaultId !== vaultId ? "loading" : settled.failed ? "error" : "ready";

  return { tree, setTree, status, retry, failedFolders, retryFolder, reload, problemCount };
}

function isLoaded(root: FileTreeNode, path: string): boolean {
  if (path === "/") return root.children !== undefined;
  let node: FileTreeNode | undefined = root;
  for (const name of path.split("/").filter(Boolean)) {
    node = node?.children?.find((child) => child.name === name);
    if (!node) return false;
  }
  return node?.children !== undefined;
}
