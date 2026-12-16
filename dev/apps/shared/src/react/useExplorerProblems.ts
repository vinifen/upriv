import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  treeFileProblems,
  type ProblemFileEntry,
  type TreeFileProblems,
  type VaultWorkspaceAction,
  type VaultWorkspaceState,
} from "../domain";
import type { VaultFileSystemService } from "../services";
import type { ExplorerSearch } from "./useExplorerSearch";

export interface ExplorerProblems {
  /** The files that cannot be read in full; null when every file reads. */
  problems: TreeFileProblems | null;
  /** The explorer shows only those files and the folders above them. */
  only: boolean;
  /** Show only those files, or every file again. */
  show: (only: boolean) => void;
  /** Fetch the problem list again when `problemCount > 0`. */
  reload: () => void;
}

/**
 * The files of one vault that cannot be read in full, and the explorer view
 * that shows only them. Core counts them in every listing (`problemCount`);
 * while any exists, their paths come from `vault_fs_problems`, once per
 * `revision`. A fetch that fails keeps the last list. Showing it opens the folders that hold them, so they
 * stay easy to find once the view ends, and closes the search bar; opening the
 * search bar ends it. It ends by itself once no file is marked.
 */
export function useExplorerProblems(
  fs: Pick<VaultFileSystemService, "listProblems">,
  vaultId: string,
  problemCount: number,
  workspace: Pick<VaultWorkspaceState, "explorerCollapsed" | "explorerSearchOpen" | "treeRevision">,
  dispatch: (action: VaultWorkspaceAction) => void,
  showSearch: ExplorerSearch["show"],
  layoutGeneration = 0,
): ExplorerProblems {
  const [files, setFiles] = useState<{ vaultId: string; files: ProblemFileEntry[] } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { treeRevision } = workspace;
  useEffect(() => {
    if (problemCount === 0) {
      setFiles(null);
      return;
    }
    let cancelled = false;
    fs.listProblems(vaultId).then(
      (next) => {
        if (!cancelled) setFiles({ vaultId, files: next });
      },
      () => {
        /* The last list stays until a fetch lands. */
      },
    );
    return () => {
      cancelled = true;
    };
  }, [attempt, fs, problemCount, treeRevision, vaultId]);
  const reload = useCallback(() => setAttempt((current) => current + 1), []);
  const listed = problemCount > 0 && files?.vaultId === vaultId ? files.files : null;
  const problems = useMemo(() => (listed ? treeFileProblems(listed) : null), [listed]);
  const [only, setOnly] = useState(false);
  const problemsRef = useRef(problems);
  problemsRef.current = problems;
  const collapsedRef = useRef(workspace.explorerCollapsed);
  collapsedRef.current = workspace.explorerCollapsed;

  const show = useCallback(
    (next: boolean) => {
      const current = problemsRef.current;
      if (next && current) {
        for (const path of current.folders) {
          dispatch({ type: "expand_folder", path, force: true });
        }
        if (collapsedRef.current) dispatch({ type: "set_explorer_collapsed", collapsed: false });
        showSearch(false);
      }
      setOnly(next && current !== null);
    },
    [dispatch, showSearch],
  );

  useEffect(() => {
    if (workspace.explorerSearchOpen) setOnly(false);
  }, [workspace.explorerSearchOpen]);

  useEffect(() => {
    setOnly(false);
  }, [layoutGeneration]);

  return { problems, only: only && problems !== null, show, reload };
}
