import { useCallback, useEffect, useRef, useState } from "react";
import {
  isRpcError,
  resolveVaultListStatus,
  UPRIV_WORKSPACE_PATH,
  VAULT_ERROR_CODES,
  workspaceSnapshotTooNew,
  type VaultListItem,
  type VaultPipelineListStatus,
} from "../domain";
import type { VaultFileSystemService } from "../services";
import { useFileManager, useFileManagerEntry } from "./FileManagerContext";

export type WorkspaceResetBlock = "too_new" | "importing" | "closed";

export interface WorkspaceResetState {
  /** True while the initial `/.upriv-workspace.json` check is running. */
  checking: boolean;
  /** Why Reset cannot run, or `null` when it is ready. */
  blocked: WorkspaceResetBlock | null;
  /** Open tabs with unsaved changes in RAM (`dirtyPaths.length`). */
  unsaved: number;
  /** True while the reset write is in flight. */
  resetting: boolean;
  /** Error from the last failed `reset()`, cleared on retry. */
  error: unknown;
  /** Write the default layout into the open vault and reset the file manager workspace. */
  reset: () => Promise<boolean>;
}

interface LayoutCheckState {
  checking: boolean;
  tooNew: boolean;
  readClosed: boolean;
}

/**
 * State and action for the Reset workspace confirmation modal.
 *
 * Subscribes reactively to the vault's file-manager entry (`importInFlight`,
 * `dirtyPaths`), checks `/.upriv-workspace.json` once for a newer format
 * version without calling `holdLayout` (so the file manager's one-time notice
 * still fires when opened), and writes the default layout before resetting RAM.
 */
export function useWorkspaceReset(
  vaultId: string,
  vault: VaultListItem | null,
  pipelineListStatus: VaultPipelineListStatus | undefined,
  fs: Pick<VaultFileSystemService, "getFileContent">,
): WorkspaceResetState {
  const { isLayoutHeld, resetWorkspace } = useFileManager();
  const entry = useFileManagerEntry(vaultId);

  const [check, setCheck] = useState<LayoutCheckState>(() => {
    const held = isLayoutHeld(vaultId);
    return { checking: !held, tooNew: held, readClosed: false };
  });
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const resettingRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    if (isLayoutHeld(vaultId)) {
      setCheck({ checking: false, tooNew: true, readClosed: false });
      return;
    }
    setCheck({ checking: true, tooNew: false, readClosed: false });
    void fs.getFileContent(vaultId, UPRIV_WORKSPACE_PATH).then(
      (file) => {
        if (cancelled) return;
        const tooNew = Boolean(file?.content && workspaceSnapshotTooNew(file.content));
        setCheck({ checking: false, tooNew: tooNew || isLayoutHeld(vaultId), readClosed: false });
      },
      (err: unknown) => {
        if (cancelled) return;
        if (isRpcError(err) && err.code === VAULT_ERROR_CODES.VAULT_NOT_OPEN) {
          setCheck({ checking: false, tooNew: false, readClosed: true });
          return;
        }
        setCheck({ checking: false, tooNew: isLayoutHeld(vaultId), readClosed: false });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [fs, isLayoutHeld, vaultId]);

  const statusOpen = vault !== null && resolveVaultListStatus(vault, pipelineListStatus) === "open";
  const blocked: WorkspaceResetBlock | null =
    !statusOpen || check.readClosed
      ? "closed"
      : isLayoutHeld(vaultId) || check.tooNew
        ? "too_new"
        : entry?.importInFlight
          ? "importing"
          : null;

  const unsaved = entry?.workspace.dirtyPaths.length ?? 0;

  const reset = useCallback(async (): Promise<boolean> => {
    if (resettingRef.current || check.checking || blocked !== null) return false;
    resettingRef.current = true;
    setResetting(true);
    setError(null);
    try {
      return await resetWorkspace(vaultId);
    } catch (err: unknown) {
      if (isRpcError(err) && err.code === VAULT_ERROR_CODES.VAULT_NOT_OPEN) {
        setCheck((prev) => ({ ...prev, checking: false, readClosed: true }));
      } else {
        setError(err);
      }
      return false;
    } finally {
      resettingRef.current = false;
      setResetting(false);
    }
  }, [blocked, check.checking, resetWorkspace, vaultId]);

  return {
    checking: check.checking,
    blocked,
    unsaved,
    resetting,
    error,
    reset,
  };
}
