import {
  createContext,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  createDefaultWorkspaceState,
  createFileManagerStore,
  fileManagerShell,
  isVaultFileManagerRetained,
  serializedLayoutSnapshot,
  serializeWorkspaceSnapshot,
  sameFileManagerShell,
  UPRIV_WORKSPACE_PATH,
  workspaceSnapshotFromState,
  type FileManagerEntry,
  type FileManagerShell,
  type FileManagerState,
  type JobStopBy,
  type VaultFileSystemService,
  type VaultListItem,
  type VaultWorkspaceAction,
  type VaultWorkspaceState,
} from "@upriv/shared";

/** Serialized JSON of a default workspace layout, written directly by Reset workspace. */
export const DEFAULT_WORKSPACE_SNAPSHOT_RAW = serializeWorkspaceSnapshot(
  workspaceSnapshotFromState(createDefaultWorkspaceState()),
);

export interface WriteLayoutOptions {
  /** Skip the write when this vault's `layoutGeneration` changed after scheduling. */
  expectedGeneration?: number;
  /** Skip the write when the serialized bytes match `current`, and update `current` on success. */
  lastWrittenRef?: { current: string | null };
  /** Optional filesystem adapter override (used by isolated hook tests). */
  fs?: Pick<VaultFileSystemService, "statPaths" | "setFileContent">;
}

/**
 * File-manager sessions and their actions. The object never changes, so
 * holding it does not draw again: read state with {@link useFileManagerSelector}
 * (or the hooks built on it) or, inside a handler, with `getEntry`.
 */
export interface FileManagerController {
  getState: () => FileManagerState;
  /** The entry as it is now, including a dispatch made since the last render. */
  getEntry: (vaultId: string) => FileManagerEntry | null;
  subscribe: (listener: () => void) => () => void;
  openFromVault: (vault: VaultListItem) => void;
  minimize: (vaultId: string) => void;
  maximize: (vaultId: string) => void;
  /** Hide file-manager UI and write its layout; vault stays open on the list. */
  dismiss: (vaultId: string) => void;
  /**
   * Flush layout into the open session: the file manager's own, or the write
   * a dismiss or reset started. Await this before `vault_close`.
   */
  flushWorkspaceSnapshot: (vaultId: string) => Promise<void>;
  /**
   * Serialize and write `workspace` into `/.upriv-workspace.json` on `vaultId`'s
   * per-vault write chain, skipping when layout writes are held or superseded
   * by a reset.
   */
  writeLayoutSnapshot: (
    vaultId: string,
    workspace: VaultWorkspaceState,
    options?: WriteLayoutOptions,
  ) => Promise<void>;
  /**
   * Write the default workspace layout into `vaultId`'s open session on its
   * serialized write chain, then reset the in-memory workspace entry (keeping
   * its surface, `treeRevision`, and session path marks) and bump
   * `layoutGeneration`.
   */
  resetWorkspace: (vaultId: string) => Promise<boolean>;
  /**
   * The file manager of `vaultId` puts what its workspace does not hold yet
   * (where a player is) into it with `flush`, run right before a dismiss or a
   * flush writes the layout. Returns the call that stops it.
   */
  handleLayoutFlush: (vaultId: string, flush: () => void) => () => void;
  /**
   * A newer Upriv wrote `vaultId`'s layout file: no layout is written there
   * until the vault closes. `true` the first time while it is open, so the
   * file manager says so once.
   */
  holdLayout: (vaultId: string) => boolean;
  /** True when a newer Upriv wrote `vaultId`'s layout file in this open session. */
  isLayoutHeld: (vaultId: string) => boolean;
  /** A completed read permits writes unless this session already found a newer layout. */
  allowLayout: (vaultId: string) => boolean;
  /**
   * Stop this vault's import: the files still waiting are dropped, and the
   * ones being written stop and leave nothing. `by` goes to core's log.
   */
  cancelImports: (vaultId: string, by?: JobStopBy) => void;
  /** The file manager of `vaultId` answers `cancelImports`. Returns the call that stops answering. */
  handleImportCancel: (vaultId: string, cancel: (by: JobStopBy) => void) => () => void;
  /**
   * Force a full sync and reload of every mounted file manager, and run an
   * immediate plain-folder sync for any other open vault IDs in `syncVaultIds`.
   */
  refreshAll: (syncVaultIds?: readonly string[]) => Promise<void>;
  /** Register `vaultId`'s file manager refresh handler. Returns the unregister call. */
  handleRefresh: (vaultId: string, refresh: () => Promise<void>) => () => void;
  /** Vault closed/deleted — tear down in-memory file session (do not write). */
  purgeForVaultClose: (vaultId: string) => void;
  /** Drop file-manager tabs for vaults that are gone or no longer open. */
  syncWithVaultList: (vaults: VaultListItem[]) => void;
  dispatchWorkspace: (vaultId: string, action: VaultWorkspaceAction) => void;
  setImportInFlight: (vaultId: string, inFlight: boolean) => void;
}

const FileManagerContext = createContext<FileManagerController | null>(null);

export function FileManagerProvider({
  fs,
  children,
}: {
  fs: VaultFileSystemService;
  children: ReactNode;
}) {
  const [store] = useState(() => createFileManagerStore());
  /** Serialized layout write chain per vault (`dismiss`, `flush`, debounced writes, and `resetWorkspace`). */
  const [layoutChains] = useState(() => new Map<string, Promise<void>>());
  /** Monotonic per-vault reset counter so writes queued before a reset never overwrite it. */
  const [resetCounts] = useState(() => new Map<string, number>());
  const [layoutFlushes] = useState(() => new Map<string, () => void>());
  /** A dismiss or close can arrive before the first layout read finishes. */
  const [layoutAccess] = useState(() => new Map<string, "writable" | "held">());
  const [importCancels] = useState(() => new Map<string, (by: JobStopBy) => void>());
  const [refreshHandlers] = useState(() => new Map<string, () => Promise<void>>());

  const controller = useMemo<FileManagerController>(() => {
    const getEntry = (vaultId: string) => store.getState().entries.get(vaultId) ?? null;

    const enqueueLayoutWrite = <T,>(vaultId: string, task: () => Promise<T>): Promise<T> => {
      const previous = layoutChains.get(vaultId) ?? Promise.resolve();
      const run = previous.then(task, task);
      const tail = run.then(
        () => undefined,
        () => undefined,
      );
      layoutChains.set(vaultId, tail);
      void tail.finally(() => {
        if (layoutChains.get(vaultId) === tail) layoutChains.delete(vaultId);
      });
      return run;
    };

    const writeLayout = (
      vaultId: string,
      workspace: VaultWorkspaceState,
      options?: WriteLayoutOptions & { bypassWritableCheck?: boolean; swallowErrors?: boolean },
    ): Promise<void> => {
      if (!options?.bypassWritableCheck && layoutAccess.get(vaultId) !== "writable") {
        return Promise.resolve();
      }
      const startResetCount = resetCounts.get(vaultId) ?? 0;
      const expectedGeneration = options?.expectedGeneration;
      const targetFs = options?.fs ?? fs;
      const queued = enqueueLayoutWrite(vaultId, async () => {
        if (layoutAccess.get(vaultId) === "held") return;
        if (!options?.bypassWritableCheck && layoutAccess.get(vaultId) !== "writable") return;
        if ((resetCounts.get(vaultId) ?? 0) !== startResetCount) return;
        if (expectedGeneration !== undefined) {
          const current = getEntry(vaultId);
          if (current && current.layoutGeneration !== expectedGeneration) return;
        }
        const raw = await serializedLayoutSnapshot(targetFs, vaultId, workspace);
        if (layoutAccess.get(vaultId) === "held") return;
        if ((resetCounts.get(vaultId) ?? 0) !== startResetCount) return;
        if (expectedGeneration !== undefined) {
          const current = getEntry(vaultId);
          if (current && current.layoutGeneration !== expectedGeneration) return;
        }
        if (options?.lastWrittenRef && options.lastWrittenRef.current === raw) return;
        await targetFs.setFileContent(vaultId, UPRIV_WORKSPACE_PATH, raw);
        if (options?.lastWrittenRef) options.lastWrittenRef.current = raw;
      });
      if (options?.swallowErrors) {
        return queued.then(
          () => undefined,
          () => {
            // Close must still run. Layout is also written while open, once edits pause.
          },
        );
      }
      return queued;
    };

    return {
      getState: store.getState,
      getEntry,
      subscribe: store.subscribe,
      // Show the shell now. Layout hydration reads the vault file after paint.
      openFromVault: (vault) => store.dispatch({ type: "open_from_vault", vault }),
      minimize: (vaultId) => store.dispatch({ type: "minimize", vaultId }),
      maximize: (vaultId) => store.dispatch({ type: "maximize", vaultId }),
      dismiss(vaultId) {
        layoutFlushes.get(vaultId)?.();
        const entry = getEntry(vaultId);
        const writable = layoutAccess.get(vaultId) === "writable";
        if (writable) layoutAccess.delete(vaultId);
        if (entry && writable) {
          void writeLayout(vaultId, entry.workspace, {
            bypassWritableCheck: true,
            expectedGeneration: entry.layoutGeneration,
            swallowErrors: true,
          });
        }
        store.dispatch({ type: "dismiss", vaultId });
      },
      async flushWorkspaceSnapshot(vaultId) {
        layoutFlushes.get(vaultId)?.();
        const entry = getEntry(vaultId);
        if (entry && layoutAccess.get(vaultId) === "writable") {
          await writeLayout(vaultId, entry.workspace, {
            expectedGeneration: entry.layoutGeneration,
            swallowErrors: true,
          });
          return;
        }
        await (layoutChains.get(vaultId) ?? Promise.resolve());
      },
      writeLayoutSnapshot(vaultId, workspace, options) {
        return writeLayout(vaultId, workspace, options);
      },
      async resetWorkspace(vaultId) {
        return enqueueLayoutWrite(vaultId, async () => {
          if (layoutAccess.get(vaultId) === "held" || getEntry(vaultId)?.importInFlight)
            return false;
          await fs.setFileContent(vaultId, UPRIV_WORKSPACE_PATH, DEFAULT_WORKSPACE_SNAPSHOT_RAW);
          resetCounts.set(vaultId, (resetCounts.get(vaultId) ?? 0) + 1);
          if (getEntry(vaultId)) {
            layoutAccess.set(vaultId, "writable");
            store.dispatch({ type: "reset_workspace", vaultId });
          }
          return true;
        });
      },
      handleLayoutFlush(vaultId, flush) {
        layoutFlushes.set(vaultId, flush);
        return () => {
          if (layoutFlushes.get(vaultId) === flush) layoutFlushes.delete(vaultId);
        };
      },
      holdLayout(vaultId) {
        if (layoutAccess.get(vaultId) === "held") return false;
        layoutAccess.set(vaultId, "held");
        return true;
      },
      isLayoutHeld(vaultId) {
        return layoutAccess.get(vaultId) === "held";
      },
      allowLayout(vaultId) {
        if (layoutAccess.get(vaultId) === "held") return false;
        layoutAccess.set(vaultId, "writable");
        return true;
      },
      cancelImports(vaultId, by = "user") {
        importCancels.get(vaultId)?.(by);
      },
      handleImportCancel(vaultId, cancel) {
        importCancels.set(vaultId, cancel);
        return () => {
          if (importCancels.get(vaultId) === cancel) importCancels.delete(vaultId);
        };
      },
      async refreshAll(syncVaultIds = []) {
        const tasks: Promise<unknown>[] = [...refreshHandlers.values()].map((refresh) => refresh());
        for (const vaultId of syncVaultIds) {
          if (!refreshHandlers.has(vaultId)) {
            tasks.push(fs.syncPlainFolder(vaultId).catch(() => undefined));
          }
        }
        await Promise.allSettled(tasks);
      },
      handleRefresh(vaultId, refresh) {
        refreshHandlers.set(vaultId, refresh);
        return () => {
          if (refreshHandlers.get(vaultId) === refresh) refreshHandlers.delete(vaultId);
        };
      },
      purgeForVaultClose(vaultId) {
        fs.resetSession(vaultId);
        layoutAccess.delete(vaultId);
        resetCounts.delete(vaultId);
        store.dispatch({ type: "purge_for_vault_close", vaultId });
      },
      syncWithVaultList(vaults) {
        const openIds = new Set(
          vaults.filter((vault) => isVaultFileManagerRetained(vault)).map((vault) => vault.id),
        );
        for (const vaultId of layoutAccess.keys()) {
          if (!openIds.has(vaultId)) layoutAccess.delete(vaultId);
        }
        for (const vaultId of resetCounts.keys()) {
          if (!openIds.has(vaultId)) resetCounts.delete(vaultId);
        }
        for (const vaultId of store.getState().order) {
          if (!openIds.has(vaultId)) {
            fs.resetSession(vaultId);
          }
        }
        store.dispatch({ type: "sync_with_vault_list", vaults });
      },
      dispatchWorkspace: (vaultId, action) =>
        store.dispatch({ type: "workspace", vaultId, action }),
      setImportInFlight: (vaultId, inFlight) =>
        store.dispatch({ type: "set_import_in_flight", vaultId, inFlight }),
    };
  }, [fs, store]);

  return <FileManagerContext.Provider value={controller}>{children}</FileManagerContext.Provider>;
}

export function useFileManager(): FileManagerController {
  const controller = useContext(FileManagerContext);
  if (!controller) {
    throw new Error("useFileManager must be used within FileManagerProvider");
  }
  return controller;
}

interface SelectionCache<T> {
  state: FileManagerState;
  select: (state: FileManagerState) => T;
  value: T;
}

/**
 * Draw again only when the selected value changes. `isEqual` keeps the
 * previous value when a new one matches it, so a selector may build objects.
 */
export function useFileManagerSelector<T>(
  select: (state: FileManagerState) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const { getState, subscribe } = useFileManager();
  const cache = useRef<SelectionCache<T> | null>(null);
  const getSnapshot = () => {
    const state = getState();
    const last = cache.current;
    if (last && last.state === state && last.select === select) return last.value;
    const value = select(state);
    const kept = last && isEqual(last.value, value) ? last.value : value;
    cache.current = { state, select, value: kept };
    return kept;
  };
  return useSyncExternalStore(subscribe, getSnapshot);
}

/** One vault's file manager. Another vault's edits do not draw it again. */
export function useFileManagerEntry(vaultId: string): FileManagerEntry | null {
  return useFileManagerSelector((state) => state.entries.get(vaultId) ?? null);
}

/** Open file managers without their workspaces: the dock and the modal frame. */
export function useFileManagerShell(): FileManagerShell {
  return useFileManagerSelector(fileManagerShell, sameFileManagerShell);
}
