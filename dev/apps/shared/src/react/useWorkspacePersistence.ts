import { useEffect, useRef, useState } from "react";
import {
  parseWorkspaceSnapshot,
  sanitizeWorkspaceSnapshot,
  serializedLayoutSnapshot,
  serializeWorkspaceSnapshot,
  snapshotsEqual,
  workspaceSnapshotToHydrate,
  workspaceSnapshotTooNew,
  UPRIV_WORKSPACE_PATH,
  workspaceFileStates,
  workspaceSnapshotFromState,
  workspaceSnapshotPaths,
  type VaultFileSystemService,
  type VaultWorkspaceAction,
  type VaultWorkspaceState,
} from "@upriv/shared";
import { useFileManager } from "./FileManagerContext";
import { scheduleTimeout } from "./schedule";

interface UseWorkspacePersistenceOptions {
  vaultId: string;
  workspace: VaultWorkspaceState;
  fs: VaultFileSystemService;
  dispatch: (action: VaultWorkspaceAction) => void;
  /** Skip layout writes (import in flight — pending tabs are RAM-only). */
  suspend?: boolean;
  /** A newer Upriv wrote the layout: the file manager says so, once. */
  onTooNew?: () => void;
}

/**
 * Write the layout, checked with core (`vault_fs_stat`), unless it is what
 * was last written or a newer Upriv's layout is in the file.
 */
async function writeWorkspaceSnapshot(
  fs: VaultFileSystemService,
  vaultId: string,
  state: VaultWorkspaceState,
  lastWrittenRef: { current: string | null },
): Promise<void> {
  const raw = await serializedLayoutSnapshot(fs, vaultId, state);
  if (lastWrittenRef.current === raw) return;
  await fs.setFileContent(vaultId, UPRIV_WORKSPACE_PATH, raw);
  lastWrittenRef.current = raw;
}

/**
 * Layout changes are written once they pause this long. Typing in the find
 * field changes the layout on every key; one write per pause is enough.
 * Unmount and vault close write at once.
 */
export const WORKSPACE_WRITE_DELAY_MS = 500;

/**
 * Write layout after layout actions pause (skip if unchanged). Flush on unmount.
 * The file manager shell opens first; this effect hydrates tabs from the vault file.
 * A layout a newer Upriv wrote is not read, and nothing writes over it while
 * this vault is open, including dismiss and close.
 * Prefer `key={vaultId}` on the host.
 */
export function useWorkspacePersistence({
  vaultId,
  workspace,
  fs,
  dispatch,
  suspend = false,
  onTooNew,
}: UseWorkspacePersistenceOptions): void {
  const { holdLayout, allowLayout } = useFileManager();
  const hydratedRef = useRef(false);
  const lastWrittenRef = useRef<string | null>(null);
  const onTooNewRef = useRef(onTooNew);
  onTooNewRef.current = onTooNew;
  const [hydrateGen, setHydrateGen] = useState(0);
  /** Bound to this mount’s vault — unmount flush must not use a switched vault’s layout. */
  const layoutRef = useRef({ vaultId, workspace });
  layoutRef.current = { vaultId, workspace };
  const dispatchRef = useRef(dispatch);
  dispatchRef.current = dispatch;
  const fsRef = useRef(fs);
  fsRef.current = fs;

  useEffect(() => {
    let cancelled = false;
    hydratedRef.current = false;
    lastWrittenRef.current = null;
    let writable = false;
    const mountSnapshot = workspaceSnapshotFromState(layoutRef.current.workspace);
    let persistAfterDivergence = false;
    const activeFs = fsRef.current;
    const activeDispatch = dispatchRef.current;

    void (async () => {
      try {
        const file = await activeFs.getFileContent(vaultId, UPRIV_WORKSPACE_PATH);
        if (cancelled) return;
        if (file?.content && workspaceSnapshotTooNew(file.content)) {
          if (holdLayout(vaultId)) onTooNewRef.current?.();
          return;
        }
        if (!file?.content) {
          writable = allowLayout(vaultId);
          return;
        }
        const parsed = parseWorkspaceSnapshot(file.content);
        if (!parsed) {
          // Unreadable: the layout on screen replaces it.
          writable = allowLayout(vaultId);
          persistAfterDivergence = true;
          return;
        }

        const kinds = await activeFs.statPaths(vaultId, workspaceSnapshotPaths(parsed));
        if (cancelled) return;
        const sanitized = sanitizeWorkspaceSnapshot(parsed, kinds);
        const current = workspaceSnapshotFromState(layoutRef.current.workspace);
        const merged = workspaceSnapshotToHydrate(mountSnapshot, current, sanitized);
        // The bytes on disk count as written: a file holding stale, unknown,
        // or broken entries differs from the clean layout and is written again.
        lastWrittenRef.current = file.content;
        if (merged) {
          activeDispatch({
            type: "hydrate_persisted",
            openTabs: merged.open_tabs,
            activeTabPath: merged.active_tab_path,
            expandedPaths: merged.expanded_paths,
            selectedPath: merged.selected_path,
            explorerCollapsed: merged.explorer_collapsed,
            explorerSearchOpen: merged.explorer_search_open,
            explorerSearchQuery: merged.explorer_search_query,
            fileStates: workspaceFileStates(merged.files),
            treeSplitPercent: merged.tree_split_percent,
          });
        } else if (
          !snapshotsEqual(current, sanitized) ||
          file.content !== serializeWorkspaceSnapshot(sanitized)
        ) {
          persistAfterDivergence = true;
        }
        writable = allowLayout(vaultId);
      } catch {
        /* A failed restore must not replace the saved tabs with the initial layout. */
      } finally {
        if (!cancelled) {
          hydratedRef.current = writable;
          if (persistAfterDivergence) setHydrateGen((n) => n + 1);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
    // Only re-run on vault switch. Parent re-renders pass a new `dispatch` lambda
    // and must not recapture mount as the live layout (that clobbers open tabs).
  }, [allowLayout, holdLayout, vaultId]);

  useEffect(() => {
    if (!hydratedRef.current) return;
    const { vaultId: id, workspace: state } = layoutRef.current;
    if (id !== vaultId) return;
    if (state.dragSourcePath || state.dropTargetPath || suspend) return;
    return scheduleTimeout(() => {
      const latest = layoutRef.current;
      if (latest.vaultId !== id) return;
      void writeWorkspaceSnapshot(fsRef.current, id, latest.workspace, lastWrittenRef).catch(() => {
        /* Persist is best-effort while open. */
      });
    }, WORKSPACE_WRITE_DELAY_MS);
    // Persist layout fields only — skip while a drag is active so hover-expand
    // cannot race OS file import. A drag or import starting cancels the wait.
  }, [
    vaultId,
    hydrateGen,
    workspace.treeRevision,
    workspace.openTabs,
    workspace.activeTabPath,
    workspace.expandedPaths,
    workspace.selectedPath,
    workspace.explorerCollapsed,
    workspace.explorerSearchOpen,
    workspace.explorerSearchQuery,
    workspace.fileStates,
    workspace.treeSplitPercent,
    workspace.dragSourcePath,
    workspace.dropTargetPath,
    suspend,
  ]);

  useEffect(() => {
    const id = vaultId;
    return () => {
      if (!hydratedRef.current) return;
      const latest = layoutRef.current;
      if (latest.vaultId !== id) return;
      void writeWorkspaceSnapshot(fsRef.current, id, latest.workspace, lastWrittenRef).catch(() => {
        /* Vault may already be closed; layout is flushed before vault_close. */
      });
    };
  }, [vaultId]);
}
