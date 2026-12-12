import {
  clampCanonicalTreeSplitPercent,
  isMediaLanguage,
  vaultFileLanguageFromPath,
  type FileTreeNode,
  type PathKinds,
} from "../file-tree";
import { persistableOutlineWidth } from "./outlineWidth";
import { isPdfZoom, type PdfZoom } from "./pdfView";
import type {
  MarkdownViewMode,
  PerFileWorkspaceState,
  VaultWorkspaceState,
} from "./workspaceTypes";

/** Logical file at vault root — encrypted in `store/` with the rest of the vault. */
export const UPRIV_WORKSPACE_FILE_NAME = ".upriv-workspace.json";
export const UPRIV_WORKSPACE_PATH = `/${UPRIV_WORKSPACE_FILE_NAME}`;

export const WORKSPACE_SNAPSHOT_FORMAT_VERSION = 1 as const;

/**
 * A file's saved view in `.upriv-workspace.json`: the fields of
 * `PerFileWorkspaceState` under the file's own names. Defaults are left out.
 */
export interface PerFileWorkspaceSnapshot {
  markdown_view?: MarkdownViewMode;
  markdown_outline_open?: boolean;
  /** Outline column width in px (`outlineWidth`). */
  markdown_outline_width?: number;
  search_query?: string;
  word_wrap?: boolean;
  /** The page a PDF shows (1-based). */
  pdf_page?: number;
  pdf_zoom?: PdfZoom;
  /** Where an audio or video file was, in whole seconds from its start. */
  media_position?: number;
}

/** `.upriv-workspace.json` as it is written: the layout of one vault's file manager. */
export interface WorkspaceSnapshot {
  format_version: typeof WORKSPACE_SNAPSHOT_FORMAT_VERSION;
  open_tabs: string[];
  active_tab_path: string | null;
  expanded_paths: string[];
  selected_path: string | null;
  /** Missing or anything but `true` loads as shown. */
  explorer_collapsed: boolean;
  /** Missing or anything but `true` loads as closed. */
  explorer_search_open: boolean;
  /** Missing or not a string loads as no search. */
  explorer_search_query: string;
  /**
   * Per-file view, outline and its width, word wrap, and search, a PDF's page
   * and zoom, and where an audio or video file was; defaults are left out.
   */
  files?: Record<string, PerFileWorkspaceSnapshot>;
  /** Vault-specific explorer/editor split percentage (4–65). */
  tree_split_percent?: number | null;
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
function cleanPdfState(entry: Record<string, unknown>): PerFileWorkspaceSnapshot {
  const saved: PerFileWorkspaceSnapshot = {};
  const page = entry.pdf_page;
  if (typeof page === "number" && Number.isSafeInteger(page) && page > 1) saved.pdf_page = page;
  if (typeof entry.pdf_zoom === "number" && isPdfZoom(entry.pdf_zoom)) {
    saved.pdf_zoom = entry.pdf_zoom;
  }
  return saved;
}

/** Where an audio or video file was, past its start, in whole seconds; anything else reads as the start. */
function cleanMediaState(entry: Record<string, unknown>): PerFileWorkspaceSnapshot | null {
  const seconds = entry.media_position;
  return typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0
    ? { media_position: seconds }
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
): PerFileWorkspaceSnapshot | null {
  const language = vaultFileLanguageFromPath(path);
  if (language === "binary" || language === "image") return null;
  if (isMediaLanguage(language)) return cleanMediaState(entry);
  if (language === "pdf") {
    const pdf = cleanPdfState(entry);
    return Object.keys(pdf).length > 0 ? pdf : null;
  }
  const saved: PerFileWorkspaceSnapshot = {};
  if (language === "markdown") {
    if (entry.markdown_view === "source") saved.markdown_view = "source";
    if (entry.markdown_outline_open === false) saved.markdown_outline_open = false;
    const width = entry.markdown_outline_width;
    if (typeof width === "number" && Number.isFinite(width)) {
      saved.markdown_outline_width = persistableOutlineWidth(width);
    }
  }
  if (isNonEmptyString(entry.search_query)) saved.search_query = entry.search_query;
  if (entry.word_wrap === false) saved.word_wrap = false;
  return Object.keys(saved).length > 0 ? saved : null;
}

/** Per-file entries as the file names them, each cleaned (`cleanFileState`). */
function cleanFilesRecord(raw: unknown): Record<string, PerFileWorkspaceSnapshot> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, PerFileWorkspaceSnapshot> = {};
  for (const [path, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!isNonEmptyString(path) || isInternalVaultPath(path)) continue;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const saved = cleanFileState(path, entry as Record<string, unknown>);
    if (saved) out[path] = saved;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** A file's state in RAM under the names the file gives its fields, before `cleanFileState`. */
function fileEntryOf(state: PerFileWorkspaceState): Record<string, unknown> {
  return {
    markdown_view: state.markdownView,
    markdown_outline_open: state.markdownOutlineOpen,
    markdown_outline_width: state.markdownOutlineWidth,
    search_query: state.searchQuery,
    word_wrap: state.wordWrap,
    pdf_page: state.pdfPage,
    pdf_zoom: state.pdfZoom,
    media_position: state.mediaPosition,
  };
}

/** A saved file's view as the file manager runs it. */
function fileStateOf(saved: PerFileWorkspaceSnapshot): PerFileWorkspaceState {
  const state: PerFileWorkspaceState = {};
  if (saved.markdown_view !== undefined) state.markdownView = saved.markdown_view;
  if (saved.markdown_outline_open !== undefined) {
    state.markdownOutlineOpen = saved.markdown_outline_open;
  }
  if (saved.markdown_outline_width !== undefined) {
    state.markdownOutlineWidth = saved.markdown_outline_width;
  }
  if (saved.search_query !== undefined) state.searchQuery = saved.search_query;
  if (saved.word_wrap !== undefined) state.wordWrap = saved.word_wrap;
  if (saved.pdf_page !== undefined) state.pdfPage = saved.pdf_page;
  if (saved.pdf_zoom !== undefined) state.pdfZoom = saved.pdf_zoom;
  if (saved.media_position !== undefined) state.mediaPosition = saved.media_position;
  return state;
}

/** The per-file states a snapshot holds, as the file manager runs them. */
export function workspaceFileStates(
  files: Record<string, PerFileWorkspaceSnapshot> | undefined,
): Record<string, PerFileWorkspaceState> | undefined {
  if (!files) return undefined;
  const out: Record<string, PerFileWorkspaceState> = {};
  for (const [path, saved] of Object.entries(files)) out[path] = fileStateOf(saved);
  return out;
}

function parseTreeSplitPercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  return clampCanonicalTreeSplitPercent(rounded);
}

/** The file's JSON object, or `null` when it does not parse as one. */
function workspaceObject(raw: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

/** Its `format_version`: none reads as 1, and `null` is one that does not read. */
function workspaceFormatVersion(obj: Record<string, unknown>): number | null {
  const version = obj.format_version;
  if (version === undefined) return 1;
  return typeof version === "number" && Number.isSafeInteger(version) && version >= 1
    ? version
    : null;
}

/**
 * A newer Upriv wrote the layout: it is not read, and nothing writes over it
 * while the vault is open.
 */
export function workspaceSnapshotTooNew(raw: string): boolean {
  const obj = workspaceObject(raw);
  const version = obj ? workspaceFormatVersion(obj) : null;
  return version !== null && version > WORKSPACE_SNAPSHOT_FORMAT_VERSION;
}

/** A path the snapshot may name as its active tab or selection; anything else reads as none. */
function optionalPath(value: unknown): string | null {
  return isNonEmptyString(value) && !isInternalVaultPath(value) ? value : null;
}

/**
 * Parse raw JSON text: `null` for a file that does not parse, whose
 * `format_version` does not read, or that a newer Upriv wrote
 * (`workspaceSnapshotTooNew` tells that one apart).
 * Does **not** check that paths exist — use `sanitizeWorkspaceSnapshot` for that.
 */
export function parseWorkspaceSnapshot(raw: string): WorkspaceSnapshot | null {
  const obj = workspaceObject(raw);
  if (!obj || workspaceFormatVersion(obj) !== WORKSPACE_SNAPSHOT_FORMAT_VERSION) return null;

  const files = cleanFilesRecord(obj.files);
  const treeSplitPercent = parseTreeSplitPercent(obj.tree_split_percent);

  return {
    format_version: WORKSPACE_SNAPSHOT_FORMAT_VERSION,
    open_tabs: dedupePaths(asStringArray(obj.open_tabs).filter((p) => !isInternalVaultPath(p))),
    active_tab_path: optionalPath(obj.active_tab_path),
    expanded_paths: dedupePaths(asStringArray(obj.expanded_paths)),
    selected_path: optionalPath(obj.selected_path),
    explorer_collapsed: obj.explorer_collapsed === true,
    explorer_search_open: obj.explorer_search_open === true,
    explorer_search_query:
      typeof obj.explorer_search_query === "string" ? obj.explorer_search_query : "",
    ...(files ? { files } : {}),
    ...(treeSplitPercent !== null ? { tree_split_percent: treeSplitPercent } : {}),
  };
}

export function serializeWorkspaceSnapshot(snapshot: WorkspaceSnapshot): string {
  const clean: Record<string, unknown> = {
    format_version: snapshot.format_version,
    open_tabs: snapshot.open_tabs,
    active_tab_path: snapshot.active_tab_path,
    expanded_paths: snapshot.expanded_paths,
    selected_path: snapshot.selected_path,
    explorer_collapsed: snapshot.explorer_collapsed,
    explorer_search_open: snapshot.explorer_search_open,
    explorer_search_query: snapshot.explorer_search_query,
  };
  if (snapshot.files && Object.keys(snapshot.files).length > 0) {
    clean.files = snapshot.files;
  }
  if (typeof snapshot.tree_split_percent === "number") {
    clean.tree_split_percent = snapshot.tree_split_percent;
  }
  return `${JSON.stringify(clean, null, 2)}\n`;
}

function sanitizeFilesRecord(
  files: Record<string, PerFileWorkspaceSnapshot> | undefined,
  kinds: PathKinds,
): Record<string, PerFileWorkspaceSnapshot> | undefined {
  if (!files) return undefined;
  const out: Record<string, PerFileWorkspaceSnapshot> = {};
  for (const [path, saved] of Object.entries(files)) {
    if (isInternalVaultPath(path)) continue;
    if (kinds.get(path) === "file") {
      out[path] = saved;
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
    ...snapshot.open_tabs,
    ...snapshot.expanded_paths,
    ...Object.keys(snapshot.files ?? {}),
  ]);
  if (snapshot.selected_path) paths.add(snapshot.selected_path);
  paths.delete("/");
  return [...paths].filter((path) => !isInternalVaultPath(path));
}

/**
 * Vault tree is source of truth: drop tabs, folders, selection, and per-file
 * states whose path no longer exists or is not that kind of node, by what
 * core says each path is (`kinds`, from `workspaceSnapshotPaths`). Always
 * keeps `/` in `expanded_paths`.
 */
export function sanitizeWorkspaceSnapshot(
  snapshot: WorkspaceSnapshot,
  kinds: PathKinds,
): WorkspaceSnapshot {
  const openTabs = dedupePaths(
    snapshot.open_tabs.filter((path) => {
      if (isInternalVaultPath(path)) return false;
      return kinds.get(path) === "file";
    }),
  );

  let activeTabPath = snapshot.active_tab_path;
  if (!activeTabPath || !openTabs.includes(activeTabPath)) {
    activeTabPath = openTabs[openTabs.length - 1] ?? null;
  }

  const expandedPaths = dedupePaths(
    snapshot.expanded_paths.filter((path) => {
      if (path === "/") return true;
      if (isInternalVaultPath(path)) return false;
      return kinds.get(path) === "folder";
    }),
  );
  if (!expandedPaths.includes("/")) expandedPaths.unshift("/");

  let selectedPath = snapshot.selected_path;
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
    open_tabs: openTabs,
    active_tab_path: activeTabPath,
    expanded_paths: expandedPaths,
    selected_path: selectedPath,
    explorer_collapsed: snapshot.explorer_collapsed === true,
    explorer_search_open: snapshot.explorer_search_open === true,
    explorer_search_query: snapshot.explorer_search_query,
    ...(files ? { files } : {}),
    ...(typeof snapshot.tree_split_percent === "number"
      ? { tree_split_percent: snapshot.tree_split_percent }
      : {}),
  };
}

export function workspaceSnapshotFromState(state: VaultWorkspaceState): WorkspaceSnapshot {
  const entries: Record<string, Record<string, unknown>> = {};
  for (const [path, fileState] of Object.entries(state.fileStates)) {
    entries[path] = fileEntryOf(fileState);
  }
  const files = cleanFilesRecord(entries);

  return {
    format_version: WORKSPACE_SNAPSHOT_FORMAT_VERSION,
    open_tabs: state.openTabs.filter((p) => !isInternalVaultPath(p)),
    active_tab_path:
      state.activeTabPath && !isInternalVaultPath(state.activeTabPath) ? state.activeTabPath : null,
    expanded_paths: state.expandedPaths.length > 0 ? state.expandedPaths : ["/"],
    selected_path:
      state.selectedPath && !isInternalVaultPath(state.selectedPath) ? state.selectedPath : null,
    explorer_collapsed: state.explorerCollapsed,
    explorer_search_open: state.explorerSearchOpen,
    explorer_search_query: state.explorerSearchQuery,
    ...(files ? { files } : {}),
    ...(typeof state.treeSplitPercent === "number"
      ? { tree_split_percent: state.treeSplitPercent }
      : {}),
  };
}

/** Compares cleaned records (`cleanFilesRecord`), where a default is never written out. */
function fileStatesEqual(
  a?: Record<string, PerFileWorkspaceSnapshot>,
  b?: Record<string, PerFileWorkspaceSnapshot>,
): boolean {
  const aKeys = Object.keys(a ?? {});
  const bKeys = Object.keys(b ?? {});
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const aVal = a?.[key];
    const bVal = b?.[key];
    if (!bVal) return false;
    if (
      aVal?.markdown_view !== bVal.markdown_view ||
      aVal?.markdown_outline_open !== bVal.markdown_outline_open ||
      aVal?.markdown_outline_width !== bVal.markdown_outline_width ||
      aVal?.word_wrap !== bVal.word_wrap ||
      aVal?.search_query !== bVal.search_query ||
      aVal?.pdf_page !== bVal.pdf_page ||
      aVal?.pdf_zoom !== bVal.pdf_zoom ||
      aVal?.media_position !== bVal.media_position
    ) {
      return false;
    }
  }
  return true;
}

export function snapshotsEqual(a: WorkspaceSnapshot, b: WorkspaceSnapshot): boolean {
  return (
    a.format_version === b.format_version &&
    sameFileLayout(a, b) &&
    a.explorer_collapsed === b.explorer_collapsed &&
    a.explorer_search_open === b.explorer_search_open &&
    a.explorer_search_query === b.explorer_search_query &&
    (a.tree_split_percent ?? null) === (b.tree_split_percent ?? null) &&
    fileStatesEqual(a.files, b.files)
  );
}

function fileLayoutIsCold(snapshot: WorkspaceSnapshot): boolean {
  return (
    snapshot.open_tabs.length === 0 &&
    snapshot.active_tab_path === null &&
    snapshot.selected_path === null &&
    snapshot.expanded_paths.length === 1 &&
    snapshot.expanded_paths[0] === "/"
  );
}

function sameFileLayout(a: WorkspaceSnapshot, b: WorkspaceSnapshot): boolean {
  return (
    a.active_tab_path === b.active_tab_path &&
    a.selected_path === b.selected_path &&
    a.open_tabs.length === b.open_tabs.length &&
    a.open_tabs.every((path, index) => path === b.open_tabs[index]) &&
    a.expanded_paths.length === b.expanded_paths.length &&
    a.expanded_paths.every((path, index) => path === b.expanded_paths[index])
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
    current.tree_split_percent !== mount.tree_split_percent
      ? current.tree_split_percent
      : loaded.tree_split_percent;

  const merged: WorkspaceSnapshot = {
    ...loaded,
    explorer_collapsed:
      current.explorer_collapsed !== mount.explorer_collapsed
        ? current.explorer_collapsed
        : loaded.explorer_collapsed,
    explorer_search_open:
      current.explorer_search_open !== mount.explorer_search_open
        ? current.explorer_search_open
        : loaded.explorer_search_open,
    explorer_search_query:
      current.explorer_search_query !== mount.explorer_search_query
        ? current.explorer_search_query
        : loaded.explorer_search_query,
    ...(Object.keys(mergedFiles).length > 0 ? { files: mergedFiles } : {}),
    ...(treeSplitPercent !== undefined && treeSplitPercent !== null
      ? { tree_split_percent: treeSplitPercent }
      : {}),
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
