import { isVaultFileManagerEligible, isVaultFileManagerRetained, type VaultRow } from "../vault";
import { vaultWorkspaceReducer, type VaultWorkspaceAction } from "./workspaceReducer";
import {
  createDefaultWorkspaceState,
  hasUnsavedWorkspaceChanges,
  type UnsavedPromptAction,
  type VaultWorkspaceState,
} from "./workspaceTypes";

export type FileManagerSurface = "maximized" | "minimized";

export interface FileManagerEntry {
  vaultId: string;
  displayName: string;
  surface: FileManagerSurface;
  workspace: VaultWorkspaceState;
  /** True while an OS/in-app import session is still writing. RAM-only. */
  importInFlight: boolean;
  /** Bumped by `reset_workspace` so stale hydration or debounced writes are dropped. */
  layoutGeneration: number;
}

export interface FileManagerState {
  entries: ReadonlyMap<string, FileManagerEntry>;
  order: string[];
  maximizedVaultId: string | null;
  /** Last vault the user opened or brought to front — used for dock highlight when minimized. */
  focusedVaultId: string | null;
}

export type FileManagerAction =
  | { type: "open_from_vault"; vault: VaultRow }
  | { type: "minimize"; vaultId: string }
  | { type: "maximize"; vaultId: string }
  | { type: "dismiss"; vaultId: string }
  | { type: "purge_for_vault_close"; vaultId: string }
  | { type: "sync_with_vault_list"; vaults: readonly VaultRow[] }
  | { type: "workspace"; vaultId: string; action: VaultWorkspaceAction }
  | { type: "set_import_in_flight"; vaultId: string; inFlight: boolean }
  | { type: "reset_workspace"; vaultId: string };

export type FileManagerDismissIntent = "import_in_progress" | "unsaved" | "dismiss";

export function fileManagerDismissIntent(
  entry: Pick<FileManagerEntry, "importInFlight" | "workspace">,
): FileManagerDismissIntent {
  if (entry.importInFlight) return "import_in_progress";
  if (hasUnsavedWorkspaceChanges(entry.workspace)) return "unsaved";
  return "dismiss";
}

export function fileManagerBlockingPrompt(
  intent: FileManagerDismissIntent,
): UnsavedPromptAction | null {
  if (intent === "import_in_progress") return { type: "import_in_progress" };
  if (intent === "unsaved") return { type: "dismiss_workspace" };
  return null;
}

export function createEmptyFileManagerState(): FileManagerState {
  return {
    entries: new Map(),
    order: [],
    maximizedVaultId: null,
    focusedVaultId: null,
  };
}

/** `state` with `entry` as the entry of its vault. */
function withEntry(state: FileManagerState, entry: FileManagerEntry): FileManagerState {
  return { ...state, entries: new Map(state.entries).set(entry.vaultId, entry) };
}

function removeEntry(state: FileManagerState, vaultId: string): FileManagerState {
  if (!state.entries.has(vaultId)) return state;
  const entries = new Map(state.entries);
  entries.delete(vaultId);
  return {
    entries,
    order: state.order.filter((id) => id !== vaultId),
    maximizedVaultId: state.maximizedVaultId === vaultId ? null : state.maximizedVaultId,
    focusedVaultId: state.focusedVaultId === vaultId ? null : state.focusedVaultId,
  };
}

function minimizeEntry(state: FileManagerState, vaultId: string): FileManagerState {
  const existing = state.entries.get(vaultId);
  if (!existing) return state;
  return {
    ...withEntry(state, {
      ...existing,
      surface: "minimized",
      workspace: { ...existing.workspace, unsavedPrompt: null },
    }),
    maximizedVaultId: state.maximizedVaultId === vaultId ? null : state.maximizedVaultId,
  };
}

export function fileManagerReducer(
  state: FileManagerState,
  action: FileManagerAction,
): FileManagerState {
  switch (action.type) {
    case "open_from_vault": {
      if (!isVaultFileManagerEligible(action.vault)) return state;

      let next = state;
      if (state.maximizedVaultId && state.maximizedVaultId !== action.vault.id) {
        next = minimizeEntry(next, state.maximizedVaultId);
      }

      const existing = next.entries.get(action.vault.id);
      const entry: FileManagerEntry = {
        vaultId: action.vault.id,
        displayName: action.vault.displayName,
        surface: "maximized",
        workspace: existing?.workspace ?? createDefaultWorkspaceState(),
        importInFlight: existing?.importInFlight ?? false,
        layoutGeneration: existing?.layoutGeneration ?? 0,
      };

      return {
        ...withEntry(next, entry),
        order: next.order.includes(action.vault.id) ? next.order : [...next.order, action.vault.id],
        maximizedVaultId: action.vault.id,
        focusedVaultId: action.vault.id,
      };
    }
    case "minimize":
      return minimizeEntry(state, action.vaultId);
    case "maximize": {
      const target = state.entries.get(action.vaultId);
      if (!target || state.maximizedVaultId === action.vaultId) return state;

      let next = state;
      if (state.maximizedVaultId) {
        next = minimizeEntry(next, state.maximizedVaultId);
      }

      return {
        ...withEntry(next, { ...target, surface: "maximized" }),
        maximizedVaultId: action.vaultId,
        focusedVaultId: action.vaultId,
      };
    }
    case "dismiss":
      return removeEntry(state, action.vaultId);
    case "purge_for_vault_close":
      return removeEntry(state, action.vaultId);
    case "sync_with_vault_list": {
      const openIds = new Set(
        action.vaults.filter((vault) => isVaultFileManagerRetained(vault)).map((vault) => vault.id),
      );
      const knownIds = new Set(action.vaults.map((vault) => vault.id));
      let next = state;
      for (const vaultId of state.order) {
        if (!knownIds.has(vaultId) || !openIds.has(vaultId)) {
          next = removeEntry(next, vaultId);
        }
      }
      return next;
    }
    case "workspace": {
      const existing = state.entries.get(action.vaultId);
      if (!existing) return state;
      const workspace = vaultWorkspaceReducer(existing.workspace, action.action);
      // A no-op keeps the state, so nothing subscribed to it draws again.
      if (workspace === existing.workspace) return state;
      return withEntry(state, { ...existing, workspace });
    }
    case "set_import_in_flight": {
      const existing = state.entries.get(action.vaultId);
      if (!existing || existing.importInFlight === action.inFlight) return state;
      return withEntry(state, { ...existing, importInFlight: action.inFlight });
    }
    case "reset_workspace": {
      const existing = state.entries.get(action.vaultId);
      if (!existing) return state;
      const defaults = createDefaultWorkspaceState();
      return withEntry(state, {
        ...existing,
        layoutGeneration: existing.layoutGeneration + 1,
        workspace: {
          ...defaults,
          treeRevision: existing.workspace.treeRevision,
          sessionCreatedPaths: existing.workspace.sessionCreatedPaths,
          sessionModifiedPaths: existing.workspace.sessionModifiedPaths,
        },
      });
    }
    default:
      return state;
  }
}
