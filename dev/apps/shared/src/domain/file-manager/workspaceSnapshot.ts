import {
  clampCanonicalTreeSplitPercent,
  isMediaLanguage,
  vaultFileLanguageFromPath,
  type FileTreeNode,
  type PathKinds,
} from "../file-tree";
import { persistableOutlineWidth } from "./outlineWidth";
import { isPdfZoom } from "./pdfView";
import type { PerFileWorkspaceState, VaultWorkspaceState } from "./workspaceTypes";

/** Logical file at vault root — encrypted in `store/` with the rest of the vault. */
export const UPRIV_WORKSPACE_FILE_NAME = ".upriv-workspace.json";
export const UPRIV_WORKSPACE_PATH = `/${UPRIV_WORKSPACE_FILE_NAME}`;

export const WORKSPACE_SNAPSHOT_FORMAT_VERSION = 1 as const;

export interface WorkspaceSnapshot {
  format_version: typeof WORKSPACE_SNAPSHOT_FORMAT_VERSION;
  openTabs: string[];
  activeTabPath: string | null;
  expandedPaths: string[];
  selectedPath: string | null;
  /** Missing or anything but `true` loads as shown. */
  explorerCollapsed: boolean;
  /** Missing or anything but `true` loads as closed. */
  explorerSearchOpen: boolean;
  /** Missing or not a string loads as no search. */
  explorerSearchQuery: string;
  /**
   * Per-file view, outline and its width, word wrap, and search, a PDF's page
   * and zoom, and where an audio or video file was; defaults are left out.
   */
  files?: Record<string, PerFileWorkspaceState>;
  /** Vault-specific explorer/editor split percentage (4–65). */
  treeSplitPercent?: number | null;
}

export function isInternalVaultFileName(name: string): boolean {
  return name === UPRIV_WORKSPACE_FILE_NAME;
}

export function isInternalVaultPath(path: string): boolean {
  return path === UPRIV_WORKSPACE_PATH || path.endsWith(`/${UPRIV_WORKSPACE_FILE_NAME}`);
}

/** Strip reserved internal files from an explorer tree (source of truth stays on disk/session). */
export function omitInternalVaultNodes(node: FileTreeNode): FileTreeNode {
  if (node.type !== "folder" || !node.children?.length) return node;
  return {
    ...node,
    children: node.children
      .filter((child) => !isInternalVaultFileName(child.name))
      .map(omitInternalVaultNodes),
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isNonEmptyString);
}

function dedupePaths(paths: string[]): string[] {
  const out: string[] = [];
  for (const path of paths) {
    if (path && !out.includes(path)) out.push(path);
  }
  return out;
}

/** A PDF's page past the first and its zoom other than fit; anything else reads as the default. */
function cleanPdfState(entry: Record<string, unknown>): PerFileWorkspaceState {
  const state: PerFileWorkspaceState = {};
  const page = entry.pdfPage;
  if (typeof page === "number" && Number.isSafeInteger(page) && page > 1) state.pdfPage = page;
  if (typeof entry.pdfZoom === "number" && isPdfZoom(entry.pdfZoom)) {
    state.pdfZoom = entry.pdfZoom;
  }
  return state;
}

/** Where an audio or video file was, past its start, in whole seconds; anything else reads as the start. */
function cleanMediaState(entry: Record<string, unknown>): PerFileWorkspaceState | null {
  const seconds = entry.mediaPosition;
  return typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0
    ? { mediaPosition: seconds }
    : null;
}

/**
 * The fields that mean something for this file, without their defaults. An
 * image or binary file has none of them, a PDF only its page and zoom, an
 * audio or video file only where it was, and only a note keeps markdown
 * fields. `null` when nothing is left.
 */
function cleanFileState(
  path: string,
  entry: Record<string, unknown>,
): PerFileWorkspaceState | null {
  const language = vaultFileLanguageFromPath(path);
  if (language === "binary" || language === "image") return null;
  if (isMediaLanguage(language)) return cleanMediaState(entry);
  if (language === "pdf") {
    const pdf = cleanPdfState(entry);
    return Object.keys(pdf).length > 0 ? pdf : null;
  }
  const state: PerFileWorkspaceState = {};
  if (language === "markdown") {
    if (entry.markdownView === "source") state.markdownView = "source";
    if (entry.markdownOutlineOpen === false) state.markdownOutlineOpen = false;
    const width = entry.markdownOutlineWidth;
    if (typeof width === "number" && Number.isFinite(width)) {
      state.markdownOutlineWidth = persistableOutlineWidth(width);
    }
  }
  if (isNonEmptyString(entry.searchQuery)) state.searchQuery = entry.searchQuery;
  if (entry.wordWrap === false) state.wordWrap = false;
  return Object.keys(state).length > 0 ? state : null;
}

/** Per-file states from the file or from RAM, each cleaned (`cleanFileState`). */
function cleanFilesRecord(raw: unknown): Record<string, PerFileWorkspaceState> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, PerFileWorkspaceState> = {};
  for (const [path, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!isNonEmptyString(path) || isInternalVaultPath(path)) continue;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const state = cleanFileState(path, entry as Record<string, unknown>);
    if (state) out[path] = state;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseTreeSplitPercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  return clampCanonicalTreeSplitPercent(rounded);
}

/**
 * Parse raw JSON text. Corrupt / unknown versions → null (caller starts clean).
 * Does **not** check that paths exist — use `sanitizeWorkspaceSnapshot` for that.
 */
export function parseWorkspaceSnapshot(raw: string): WorkspaceSnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.format_version !== WORKSPACE_SNAPSHOT_FORMAT_VERSION) return null;

  const openTabs = dedupePaths(asStringArray(obj.openTabs).filter((p) => !isInternalVaultPath(p)));
  const expandedPaths = dedupePaths(asStringArray(obj.expandedPaths));
  const activeTabPath =
    obj.activeTabPath === null || obj.activeTabPath === undefined
      ? null
      : isNonEmptyString(obj.activeTabPath) && !isInternalVaultPath(obj.activeTabPath)
        ? obj.activeTabPath
        : null;
  const selectedPath =
    obj.selectedPath === null || obj.selectedPath === undefined
      ? null
      : isNonEmptyString(obj.selectedPath) && !isInternalVaultPath(obj.selectedPath)
        ? obj.selectedPath
        : null;

  const files = cleanFilesRecord(obj.files);
  const treeSplitPercent = parseTreeSplitPercent(obj.treeSplitPercent);

  return {
    format_version: WORKSPACE_SNAPSHOT_FORMAT_VERSION,
    openTabs,
    activeTabPath,
    expandedPaths,
    selectedPath,
    explorerCollapsed: obj.explorerCollapsed === true,
    explorerSearchOpen: obj.explorerSearchOpen === true,
    explorerSearchQuery: typeof obj.explorerSearchQuery === "string" ? obj.explorerSearchQuery : "",
    ...(files ? { files } : {}),
    ...(treeSplitPercent !== null ? { treeSplitPercent } : {}),
  };
}

export function serializeWorkspaceSnapshot(snapshot: WorkspaceSnapshot): string {
  const clean: Record<string, unknown> = {
    format_version: snapshot.format_version,
    openTabs: snapshot.openTabs,
    activeTabPath: snapshot.activeTabPath,
    expandedPaths: snapshot.expandedPaths,
    selectedPath: snapshot.selectedPath,
    explorerCollapsed: snapshot.explorerCollapsed,
    explorerSearchOpen: snapshot.explorerSearchOpen,
    explorerSearchQuery: snapshot.explorerSearchQuery,
  };
  if (snapshot.files && Object.keys(snapshot.files).length > 0) {
    clean.files = snapshot.files;
  }
  if (typeof snapshot.treeSplitPercent === "number") {
    clean.treeSplitPercent = snapshot.treeSplitPercent;
  }
  return `${JSON.stringify(clean, null, 2)}\n`;
}

function sanitizeFilesRecord(
  files: Record<string, PerFileWorkspaceState> | undefined,
  kinds: PathKinds,
): Record<string, PerFileWorkspaceState> | undefined {
  if (!files) return undefined;
  const out: Record<string, PerFileWorkspaceState> = {};
  for (const [path, state] of Object.entries(files)) {
    if (isInternalVaultPath(path)) continue;
    if (kinds.get(path) === "file") {
      out[path] = state;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The paths a snapshot names, so core can say what each one is now
 * (`vault_fs_stat`) before `sanitizeWorkspaceSnapshot`.
 */
export function workspaceSnapshotPaths(snapshot: WorkspaceSnapshot): string[] {
  const paths = new Set<string>([
    ...snapshot.openTabs,
    ...snapshot.expandedPaths,
    ...Object.keys(snapshot.files ?? {}),
  ]);
  if (snapshot.selectedPath) paths.add(snapshot.selectedPath);
  paths.delete("/");
  return [...paths].filter((path) => !isInternalVaultPath(path));
}

/**
 * Vault tree is source of truth: drop tabs, folders, selection, and per-file
 * states whose path no longer exists or is not that kind of node, by what
 * core says each path is (`kinds`, from `workspaceSnapshotPaths`). Always
 * keeps `/` in expandedPaths.
 */
export function sanitizeWorkspaceSnapshot(
  snapshot: WorkspaceSnapshot,
  kinds: PathKinds,
): WorkspaceSnapshot {
  const openTabs = dedupePaths(
    snapshot.openTabs.filter((path) => {
      if (isInternalVaultPath(path)) return false;
      return kinds.get(path) === "file";
    }),
  );

  let activeTabPath = snapshot.activeTabPath;
  if (!activeTabPath || !openTabs.includes(activeTabPath)) {
    activeTabPath = openTabs[openTabs.length - 1] ?? null;
  }

  const expandedPaths = dedupePaths(
    snapshot.expandedPaths.filter((path) => {
      if (path === "/") return true;
      if (isInternalVaultPath(path)) return false;
      return kinds.get(path) === "folder";
    }),
  );
  if (!expandedPaths.includes("/")) expandedPaths.unshift("/");

  let selectedPath = snapshot.selectedPath;
  if (selectedPath) {
    if (isInternalVaultPath(selectedPath) || !kinds.get(selectedPath)) {
      selectedPath = activeTabPath;
    }
  } else {
    selectedPath = activeTabPath;
  }

  const files = sanitizeFilesRecord(snapshot.files, kinds);

  return {
    format_version: WORKSPACE_SNAPSHOT_FORMAT_VERSION,
    openTabs,
    activeTabPath,
    expandedPaths,
    selectedPath,
    explorerCollapsed: snapshot.explorerCollapsed === true,
    explorerSearchOpen: snapshot.explorerSearchOpen === true,
    explorerSearchQuery: snapshot.explorerSearchQuery,
    ...(files ? { files } : {}),
    ...(typeof snapshot.treeSplitPercent === "number"
      ? { treeSplitPercent: snapshot.treeSplitPercent }
      : {}),
  };
}

export function workspaceSnapshotFromState(state: VaultWorkspaceState): WorkspaceSnapshot {
  const files = cleanFilesRecord(state.fileStates);

  return {
    format_version: WORKSPACE_SNAPSHOT_FORMAT_VERSION,
    openTabs: state.openTabs.filter((p) => !isInternalVaultPath(p)),
    activeTabPath:
      state.activeTabPath && !isInternalVaultPath(state.activeTabPath) ? state.activeTabPath : null,
    expandedPaths: state.expandedPaths.length > 0 ? state.expandedPaths : ["/"],
    selectedPath:
      state.selectedPath && !isInternalVaultPath(state.selectedPath) ? state.selectedPath : null,
    explorerCollapsed: state.explorerCollapsed,
    explorerSearchOpen: state.explorerSearchOpen,
    explorerSearchQuery: state.explorerSearchQuery,
    ...(files ? { files } : {}),
    ...(typeof state.treeSplitPercent === "number"
      ? { treeSplitPercent: state.treeSplitPercent }
      : {}),
  };
}

/** Compares cleaned records (`cleanFilesRecord`), where a default is never written out. */
function fileStatesEqual(
  a?: Record<string, PerFileWorkspaceState>,
  b?: Record<string, PerFileWorkspaceState>,
): boolean {
  const aKeys = Object.keys(a ?? {});
  const bKeys = Object.keys(b ?? {});
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const aVal = a?.[key];
    const bVal = b?.[key];
    if (!bVal) return false;
    if (
      aVal?.markdownView !== bVal.markdownView ||
      aVal?.markdownOutlineOpen !== bVal.markdownOutlineOpen ||
      aVal?.markdownOutlineWidth !== bVal.markdownOutlineWidth ||
      aVal?.wordWrap !== bVal.wordWrap ||
      aVal?.searchQuery !== bVal.searchQuery ||
      aVal?.pdfPage !== bVal.pdfPage ||
      aVal?.pdfZoom !== bVal.pdfZoom ||
      aVal?.mediaPosition !== bVal.mediaPosition
    ) {
      return false;
    }
  }
  return true;
}

export function snapshotsEqual(a: WorkspaceSnapshot, b: WorkspaceSnapshot): boolean {
  return (
    a.format_version === b.format_version &&
    a.activeTabPath === b.activeTabPath &&
    a.selectedPath === b.selectedPath &&
    a.openTabs.length === b.openTabs.length &&
    a.openTabs.every((path, index) => path === b.openTabs[index]) &&
    a.expandedPaths.length === b.expandedPaths.length &&
    a.expandedPaths.every((path, index) => path === b.expandedPaths[index]) &&
    a.explorerCollapsed === b.explorerCollapsed &&
    a.explorerSearchOpen === b.explorerSearchOpen &&
    a.explorerSearchQuery === b.explorerSearchQuery &&
    (a.treeSplitPercent ?? null) === (b.treeSplitPercent ?? null) &&
    fileStatesEqual(a.files, b.files)
  );
}

function fileLayoutIsCold(snapshot: WorkspaceSnapshot): boolean {
  return (
    snapshot.openTabs.length === 0 &&
    snapshot.activeTabPath === null &&
    snapshot.selectedPath === null &&
    snapshot.expandedPaths.length === 1 &&
    snapshot.expandedPaths[0] === "/"
  );
}

function sameFileLayout(a: WorkspaceSnapshot, b: WorkspaceSnapshot): boolean {
  return (
    a.activeTabPath === b.activeTabPath &&
    a.selectedPath === b.selectedPath &&
    a.openTabs.length === b.openTabs.length &&
    a.openTabs.every((path, index) => path === b.openTabs[index]) &&
    a.expandedPaths.length === b.expandedPaths.length &&
    a.expandedPaths.every((path, index) => path === b.expandedPaths[index])
  );
}

/**
 * Saved layout to apply, or null when tabs, folders, or selection already changed.
 *
 * Read/Code, hide explorer, the explorer search, and the outline can change
 * while the file is still loading. Those stay as the user left them. The saved
 * tabs are still applied, so that click does not replace the file with an empty
 * layout.
 */
export function workspaceSnapshotToHydrate(
  mount: WorkspaceSnapshot,
  current: WorkspaceSnapshot,
  loaded: WorkspaceSnapshot,
): WorkspaceSnapshot | null {
  if (!fileLayoutIsCold(current) || !sameFileLayout(mount, current)) return null;

  const mergedFiles = {
    ...(loaded.files ?? {}),
    ...(current.files ?? {}),
  };
  const treeSplitPercent =
    current.treeSplitPercent !== mount.treeSplitPercent
      ? current.treeSplitPercent
      : loaded.treeSplitPercent;

  const merged: WorkspaceSnapshot = {
    ...loaded,
    explorerCollapsed:
      current.explorerCollapsed !== mount.explorerCollapsed
        ? current.explorerCollapsed
        : loaded.explorerCollapsed,
    explorerSearchOpen:
      current.explorerSearchOpen !== mount.explorerSearchOpen
        ? current.explorerSearchOpen
        : loaded.explorerSearchOpen,
    explorerSearchQuery:
      current.explorerSearchQuery !== mount.explorerSearchQuery
        ? current.explorerSearchQuery
        : loaded.explorerSearchQuery,
    ...(Object.keys(mergedFiles).length > 0 ? { files: mergedFiles } : {}),
    ...(treeSplitPercent !== undefined && treeSplitPercent !== null ? { treeSplitPercent } : {}),
  };
  if (snapshotsEqual(current, merged)) return null;
  return merged;
}

/** The layout on screen, checked with core, as the text of `.upriv-workspace.json`. */
export async function serializedLayoutSnapshot(
  fs: { statPaths: (vaultId: string, paths: readonly string[]) => Promise<PathKinds> },
  vaultId: string,
  workspace: VaultWorkspaceState,
): Promise<string> {
  const snapshot = workspaceSnapshotFromState(workspace);
  const kinds = await fs.statPaths(vaultId, workspaceSnapshotPaths(snapshot));
  return serializeWorkspaceSnapshot(sanitizeWorkspaceSnapshot(snapshot, kinds));
}

/** Flush layout into the open vault session (dismiss / close). */
export async function persistWorkspaceSnapshot(
  fs: {
    statPaths: (vaultId: string, paths: readonly string[]) => Promise<PathKinds>;
    setFileContent: (vaultId: string, path: string, content: string) => number | Promise<number>;
  },
  vaultId: string,
  workspace: VaultWorkspaceState,
): Promise<string> {
  const raw = await serializedLayoutSnapshot(fs, vaultId, workspace);
  await fs.setFileContent(vaultId, UPRIV_WORKSPACE_PATH, raw);
  return raw;
}
