import { useCallback, useEffect, useState } from "react";
import { EXPLORER_SEARCH_DELAY_MS, type FileTreeNode } from "../domain";
import type { VaultFileSystemService } from "../services";
import { scheduleTimeout } from "./schedule";

export interface ExplorerSearchResults {
  /** Core's answer for the query on screen, or the last one while a new one is on its way; null before any. */
  tree: FileTreeNode | null;
  /** More entries match than the answer names. */
  truncated: boolean;
  /** The answer on screen is not for this query yet. */
  pending: boolean;
  /** The last search failed and no answer is on screen. */
  failed: boolean;
  retry: () => void;
}

interface Answer {
  vaultId: string;
  query: string;
  tree: FileTreeNode | null;
  truncated: boolean;
  failed: boolean;
}

/**
 * The explorer search of one vault, run by core (`vault_fs_search`):
 * `EXPLORER_SEARCH_DELAY_MS` after the last change of `query`, and again on
 * each `revision`. A blank query searches nothing. An answer for an older
 * query, revision, or vault is dropped; until the new one lands the last stays
 * on screen. A search that fails keeps what is on screen.
 */
export function useExplorerSearchResults(
  fs: Pick<VaultFileSystemService, "searchTree">,
  vaultId: string,
  query: string,
  revision: number,
): ExplorerSearchResults {
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [attempt, setAttempt] = useState(0);
  const blank = query.trim().length === 0;

  useEffect(() => {
    if (blank) {
      setAnswer(null);
      return;
    }
    let cancelled = false;
    const stop = scheduleTimeout(() => {
      fs.searchTree(vaultId, query).then(
        (result) => {
          if (cancelled) return;
          setAnswer({
            vaultId,
            query,
            tree: result.tree,
            truncated: result.truncated,
            failed: false,
          });
        },
        () => {
          if (cancelled) return;
          setAnswer((prev) =>
            prev?.vaultId === vaultId && prev.tree
              ? { ...prev, query }
              : { vaultId, query, tree: null, truncated: false, failed: true },
          );
        },
      );
    }, EXPLORER_SEARCH_DELAY_MS);
    return () => {
      cancelled = true;
      stop();
    };
  }, [attempt, blank, fs, query, revision, vaultId]);

  const retry = useCallback(() => setAttempt((current) => current + 1), []);
  const mine = answer?.vaultId === vaultId && !blank ? answer : null;
  return {
    tree: mine?.tree ?? null,
    truncated: mine?.truncated ?? false,
    pending: !blank && mine?.query !== query,
    failed: mine?.failed === true && mine.query === query,
    retry,
  };
}
