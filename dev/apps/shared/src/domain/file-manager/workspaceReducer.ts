import { persistableOutlineWidth } from "./outlineWidth";
import type { PdfZoom } from "./pdfView";
import { markdownViewMode } from "./workspaceTypes";
import type {
  EditorDraft,
  MarkdownViewMode,
  PerFileWorkspaceState,
  UnsavedPromptAction,
  VaultWorkspaceState,
} from "./workspaceTypes";
import { ancestorFolderPaths, isAtOrUnder, remapLogicalPath } from "../file-tree/treeOps";

export type VaultWorkspaceAction =
  | { type: "toggle_folder"; path: string }
  | { type: "expand_folder"; path: string; force?: boolean }
  /** Focus one row and make the group that row alone. */
  | { type: "select_path"; path: string }
  /** Add or take out one row (Ctrl/⌘+click, a phone's checkbox); focus and anchor move to it. */
  | { type: "toggle_selected"; path: string }
  /**
   * A range or select-all, computed from the list's rows; `additive` keeps
   * the group (Ctrl/⌘+Shift). Focus moves to `focus`; the anchor stays.
   */
  | { type: "select_paths"; paths: string[]; focus: string; additive: boolean }
  /** Keep only the focused row (Esc, the end of a phone's selection mode). */
  | { type: "clear_selection" }
  /** Select the file on screen alone, or the focused row while none is. */
  | { type: "select_shown_file" }
  /** Take these paths, and what is under them, out of the selection alone. */
  | { type: "deselect_paths"; paths: readonly string[] }
  | { type: "open_file"; path: string }
  /** A file the user just made: opens in Code view with the outline hidden. */
  | { type: "open_new_file"; path: string }
  | { type: "request_close_tab"; path: string }
  | { type: "close_tab"; path: string }
  | { type: "request_close_tabs"; paths: string[] }
  | { type: "close_tabs"; paths: string[] }
  | { type: "request_active_tab"; path: string }
  | { type: "set_active_tab"; path: string }
  | { type: "reorder_tabs"; fromPath: string; toPath: string }
  | {
      type: "hydrate_persisted";
      openTabs: string[];
      activeTabPath: string | null;
      expandedPaths: string[];
      selectedPath: string | null;
      explorerCollapsed: boolean;
      explorerSearchOpen: boolean;
      explorerSearchQuery: string;
      fileStates?: Record<string, PerFileWorkspaceState>;
      treeSplitPercent?: number | null;
    }
  | { type: "tree_mutated"; revision: number }
  | { type: "clear_clean_drafts" }
  /** `base` is the text the file showed before this edit, read only when it starts a draft. */
  | { type: "set_editor_draft"; path: string; content: string; base: string }
  | { type: "mark_saved"; path: string; content: string }
  | { type: "mark_session_created"; paths: string[] }
  /** `newFile`: the first name of a file just created. */
  | { type: "start_rename"; path: string; newFile?: boolean }
  | { type: "cancel_rename" }
  /** The cursor goes to this file's text; `null` once it is there. */
  | { type: "write_in"; path: string | null }
  | { type: "set_context_menu"; menu: VaultWorkspaceState["contextMenu"] }
  | { type: "set_delete_targets"; targets: VaultWorkspaceState["deleteTargets"] }
  | { type: "set_unsaved_prompt"; prompt: UnsavedPromptAction | null }
  | { type: "set_drag"; source: string | null; target: string | null }
  | { type: "set_file_markdown_view"; path: string; view: MarkdownViewMode }
  | { type: "set_explorer_collapsed"; collapsed: boolean }
  | { type: "set_explorer_search_open"; open: boolean }
  | { type: "set_explorer_search_query"; query: string }
  | { type: "set_file_markdown_outline_open"; path: string; open: boolean }
  | { type: "set_file_markdown_outline_width"; path: string; width: number }
  | { type: "set_file_word_wrap"; path: string; wrap: boolean }
  | { type: "set_file_search_query"; path: string; query: string }
  | { type: "set_file_pdf_page"; path: string; page: number }
  | { type: "set_file_pdf_zoom"; path: string; zoom: PdfZoom }
  /** Where an audio or video file was, in whole seconds; 0 is its start. */
  | { type: "set_file_media_position"; path: string; seconds: number }
  | { type: "set_tree_split_percent"; percent: number }
  | { type: "remap_paths"; map: Record<string, string> }
  | { type: "remove_paths"; paths: string[] }
  | { type: "discard_unsaved_and"; next: VaultWorkspaceAction }
  | { type: "discard_all_dirty" }
  /** Drop one file's draft: the editor shows the file as it is. */
  | { type: "discard_draft"; path: string };

function mergeUniquePaths(existing: readonly string[], added: readonly string[]): string[] {
  if (added.length > 8) {
    const paths = new Set(existing);
    for (const path of added) if (path) paths.add(path);
    return [...paths];
  }
  const next = existing.slice();
  for (const path of added) {
    if (path && !next.includes(path)) next.push(path);
  }
  return next;
}

function remapPath(path: string, map: Record<string, string>): string {
  const froms = Object.keys(map).sort((a, b) => b.length - a.length);
  for (const from of froms) {
    const to = map[from];
    if (!to) continue;
    const next = remapLogicalPath(path, from, to);
    if (next !== path) return next;
  }
  return path;
}

function remapList(paths: string[], map: Record<string, string>): string[] {
  return mergeUniquePaths([], paths.map((p) => remapPath(p, map)).filter(Boolean));
}

/** Focus `path` and make the group that row alone, anchored there (none for `null`). */
function selectOnly(
  path: string | null,
): Pick<VaultWorkspaceState, "selectedPath" | "selectedPaths" | "selectionAnchor"> {
  return { selectedPath: path, selectedPaths: path ? [path] : [], selectionAnchor: path };
}

/** Move `fromPath` to the index of `toPath` in the open-tabs strip. */
export function reorderOpenTabs(
  tabs: readonly string[],
  fromPath: string,
  toPath: string,
): string[] | null {
  if (fromPath === toPath) return null;
  const from = tabs.indexOf(fromPath);
  const to = tabs.indexOf(toPath);
  if (from < 0 || to < 0) return null;
  const next = tabs.slice();
  next.splice(from, 1);
  next.splice(to, 0, fromPath);
  if (next.length === tabs.length && next.every((path, index) => path === tabs[index])) {
    return null;
  }
  return next;
}

function patchFileState<K extends keyof PerFileWorkspaceState>(
  state: VaultWorkspaceState,
  path: string,
  key: K,
  value: NonNullable<PerFileWorkspaceState[K]>,
): VaultWorkspaceState {
  const prev = state.fileStates[path];
  if (prev?.[key] === value) return state;
  return { ...state, fileStates: { ...state.fileStates, [path]: { ...prev, [key]: value } } };
}

function applyPathMap(
  state: VaultWorkspaceState,
  map: Record<string, string>,
): VaultWorkspaceState {
  const openTabs = remapList(state.openTabs, map);
  const activeTabPath = state.activeTabPath ? remapPath(state.activeTabPath, map) : null;
  const selectedPath = state.selectedPath ? remapPath(state.selectedPath, map) : null;
  const selectedPaths = remapList(state.selectedPaths, map);
  const selectionAnchor = state.selectionAnchor ? remapPath(state.selectionAnchor, map) : null;
  const renamingPath = state.renamingPath ? remapPath(state.renamingPath, map) : null;
  const expandedPaths = remapList(state.expandedPaths, map);
  const userCollapsedPaths = remapList(state.userCollapsedPaths, map);
  const editorDrafts: Record<string, EditorDraft> = {};
  for (const [path, content] of Object.entries(state.editorDrafts)) {
    editorDrafts[remapPath(path, map)] = content;
  }
  const fileStates: Record<string, PerFileWorkspaceState> = {};
  for (const [path, entry] of Object.entries(state.fileStates)) {
    fileStates[remapPath(path, map)] = entry;
  }
  const dirtyPaths = remapList(state.dirtyPaths, map);

  const remappedCreated = remapList(state.sessionCreatedPaths, map);
  const remappedModified = remapList(state.sessionModifiedPaths, map);
  /* Rename/move of a previously clean path counts as modified at the destination. */
  const destinations = Object.values(map);
  const createdSet = new Set(remappedCreated);
  const modifiedExtra = destinations.filter((p) => p && !createdSet.has(p));

  return {
    ...state,
    openTabs,
    activeTabPath,
    selectedPath,
    selectedPaths,
    selectionAnchor,
    renamingPath,
    expandedPaths,
    userCollapsedPaths,
    editorDrafts,
    fileStates,
    dirtyPaths,
    sessionCreatedPaths: remappedCreated,
    sessionModifiedPaths: mergeUniquePaths(remappedModified, modifiedExtra),
  };
}

/** Forget each path and everything under it: a deleted folder takes its files with it. */
/** The selection without the paths `gone` names, or anything under one of them. */
function selectionWithout(
  state: VaultWorkspaceState,
  gone: ReadonlySet<string>,
): Pick<VaultWorkspaceState, "selectedPath" | "selectedPaths" | "selectionAnchor"> {
  const left = (path: string | null) => (path !== null && isAtOrUnder(gone, path) ? null : path);
  return {
    selectedPath: left(state.selectedPath),
    selectedPaths: state.selectedPaths.filter((path) => !isAtOrUnder(gone, path)),
    selectionAnchor: left(state.selectionAnchor),
  };
}

function applyPathRemoval(state: VaultWorkspaceState, paths: string[]): VaultWorkspaceState {
  const gone = new Set(paths);
  const removed = (path: string) => isAtOrUnder(gone, path);
  const keep = (list: readonly string[]) => list.filter((path) => !removed(path));
  const openTabs = keep(state.openTabs);
  let activeTabPath = state.activeTabPath;
  if (activeTabPath && removed(activeTabPath)) {
    const closedIndex = state.openTabs.indexOf(activeTabPath);
    activeTabPath = openTabs[closedIndex] ?? openTabs[closedIndex - 1] ?? null;
  }
  const editorDrafts = { ...state.editorDrafts };
  for (const path of Object.keys(editorDrafts)) {
    if (removed(path)) delete editorDrafts[path];
  }
  const fileStates = { ...state.fileStates };
  for (const path of Object.keys(fileStates)) {
    if (removed(path)) delete fileStates[path];
  }
  return {
    ...state,
    openTabs,
    activeTabPath,
    ...selectionWithout(state, gone),
    renamingPath: state.renamingPath && removed(state.renamingPath) ? null : state.renamingPath,
    editorDrafts,
    fileStates,
    dirtyPaths: keep(state.dirtyPaths),
    sessionCreatedPaths: keep(state.sessionCreatedPaths),
    sessionModifiedPaths: keep(state.sessionModifiedPaths),
    expandedPaths: keep(state.expandedPaths),
    userCollapsedPaths: keep(state.userCollapsedPaths),
  };
}

function needsUnsavedPrompt(state: VaultWorkspaceState, path: string | null): boolean {
  return Boolean(path && state.dirtyPaths.includes(path));
}

function unsavedPromptPaths(state: VaultWorkspaceState): readonly string[] {
  const prompt = state.unsavedPrompt;
  switch (prompt?.type) {
    case "close_tab":
      return [prompt.path];
    case "close_tabs":
      return prompt.paths;
    case "dismiss_workspace":
      return state.dirtyPaths;
    default:
      return [];
  }
}

function expandUnlessUserCollapsed(state: VaultWorkspaceState, paths: readonly string[]): string[] {
  if (state.userCollapsedPaths.length === 0) return mergeExpanded(state.expandedPaths, paths);
  const blocked = new Set(state.userCollapsedPaths);
  return mergeExpanded(
    state.expandedPaths,
    paths.filter((path) => !blocked.has(path)),
  );
}

function activateTab(state: VaultWorkspaceState, path: string): VaultWorkspaceState {
  const expandedPaths = expandUnlessUserCollapsed(state, ancestorFolderPaths(path));
  return {
    ...state,
    activeTabPath: path,
    ...selectOnly(path),
    expandedPaths,
    unsavedPrompt: null,
  };
}

function mergeExpanded(existing: readonly string[], add: readonly string[]): string[] {
  const next = existing.slice();
  for (const path of add) {
    if (path && !next.includes(path)) next.push(path);
  }
  return next;
}

/** Drop clean saved drafts so fresh reads from core are never masked by an older save. */
function dropCleanDrafts(state: VaultWorkspaceState): VaultWorkspaceState {
  const dirty = new Set(state.dirtyPaths);
  const keys = Object.keys(state.editorDrafts);
  if (keys.every((path) => dirty.has(path))) return state;
  const editorDrafts: Record<string, EditorDraft> = {};
  for (const path of keys) {
    if (dirty.has(path)) editorDrafts[path] = state.editorDrafts[path];
  }
  return { ...state, editorDrafts };
}

function discardDirtyPaths(
  state: VaultWorkspaceState,
  paths: readonly string[],
): VaultWorkspaceState {
  const removeSet = new Set(paths);
  const editorDrafts = { ...state.editorDrafts };
  for (const path of paths) delete editorDrafts[path];
  return {
    ...state,
    editorDrafts,
    dirtyPaths: state.dirtyPaths.filter((p) => !removeSet.has(p)),
    unsavedPrompt: null,
  };
}

export function vaultWorkspaceReducer(
  state: VaultWorkspaceState,
  action: VaultWorkspaceAction,
): VaultWorkspaceState {
  switch (action.type) {
    case "toggle_folder": {
      const expanded = state.expandedPaths.includes(action.path);
      if (expanded) {
        const userCollapsedPaths = state.userCollapsedPaths.includes(action.path)
          ? state.userCollapsedPaths
          : [...state.userCollapsedPaths, action.path];
        return {
          ...state,
          expandedPaths: state.expandedPaths.filter((p) => p !== action.path),
          userCollapsedPaths,
        };
      }
      return {
        ...state,
        expandedPaths: [...state.expandedPaths, action.path],
        userCollapsedPaths: state.userCollapsedPaths.filter((p) => p !== action.path),
      };
    }
    case "expand_folder": {
      const userCollapsedPaths = action.force
        ? state.userCollapsedPaths.filter((p) => p !== action.path)
        : state.userCollapsedPaths;
      if (!action.force && userCollapsedPaths.includes(action.path)) return state;
      if (
        state.expandedPaths.includes(action.path) &&
        userCollapsedPaths === state.userCollapsedPaths
      ) {
        return state;
      }
      return {
        ...state,
        expandedPaths: state.expandedPaths.includes(action.path)
          ? state.expandedPaths
          : [...state.expandedPaths, action.path],
        userCollapsedPaths,
      };
    }
    case "select_path":
      if (
        state.selectedPath === action.path &&
        state.selectionAnchor === action.path &&
        state.selectedPaths.length === 1 &&
        state.selectedPaths[0] === action.path
      ) {
        return state;
      }
      return { ...state, ...selectOnly(action.path) };
    case "toggle_selected": {
      const selectedPaths = state.selectedPaths.includes(action.path)
        ? state.selectedPaths.filter((path) => path !== action.path)
        : [...state.selectedPaths, action.path];
      return {
        ...state,
        selectedPath: action.path,
        selectedPaths,
        selectionAnchor: action.path,
      };
    }
    case "select_paths":
      return {
        ...state,
        selectedPath: action.focus,
        selectedPaths: action.additive
          ? mergeUniquePaths(state.selectedPaths, action.paths)
          : mergeUniquePaths([], action.paths),
      };
    case "clear_selection":
      return { ...state, ...selectOnly(state.selectedPath) };
    case "select_shown_file":
      return { ...state, ...selectOnly(state.activeTabPath ?? state.selectedPath) };
    case "deselect_paths":
      return { ...state, ...selectionWithout(state, new Set(action.paths)) };
    case "open_file": {
      const openTabs = state.openTabs.includes(action.path)
        ? state.openTabs
        : [...state.openTabs, action.path];
      return {
        ...state,
        openTabs,
        activeTabPath: action.path,
        ...selectOnly(action.path),
        expandedPaths: expandUnlessUserCollapsed(state, ancestorFolderPaths(action.path)),
        unsavedPrompt: null,
      };
    }
    case "open_new_file": {
      const opened = vaultWorkspaceReducer(state, { type: "open_file", path: action.path });
      return {
        ...opened,
        fileStates: {
          ...opened.fileStates,
          [action.path]: {
            ...opened.fileStates[action.path],
            markdownView: "source",
            markdownOutlineOpen: false,
          },
        },
      };
    }
    case "request_close_tab":
      if (needsUnsavedPrompt(state, action.path)) {
        return { ...state, unsavedPrompt: { type: "close_tab", path: action.path } };
      }
      return vaultWorkspaceReducer(state, { type: "close_tab", path: action.path });
    case "close_tab": {
      const openTabs = state.openTabs.filter((p) => p !== action.path);
      let activeTabPath = state.activeTabPath;
      if (activeTabPath === action.path) {
        const closedIndex = state.openTabs.indexOf(action.path);
        const nextTab = openTabs[closedIndex] ?? openTabs[closedIndex - 1] ?? null;
        activeTabPath = nextTab;
      }
      const editorDrafts = { ...state.editorDrafts };
      delete editorDrafts[action.path];
      const selection =
        state.selectedPath === action.path
          ? selectOnly(activeTabPath)
          : {
              selectedPath: state.selectedPath,
              selectedPaths: state.selectedPaths,
              selectionAnchor: state.selectionAnchor,
            };
      return {
        ...state,
        openTabs,
        activeTabPath,
        ...selection,
        dirtyPaths: state.dirtyPaths.filter((p) => p !== action.path),
        editorDrafts,
        unsavedPrompt: null,
      };
    }
    case "request_close_tabs": {
      const paths = action.paths.filter((path) => state.openTabs.includes(path));
      if (paths.length === 0) return state;
      if (paths.some((path) => needsUnsavedPrompt(state, path))) {
        return { ...state, unsavedPrompt: { type: "close_tabs", paths } };
      }
      return vaultWorkspaceReducer(state, { type: "close_tabs", paths });
    }
    case "close_tabs":
      return action.paths.reduce(
        (next, path) => vaultWorkspaceReducer(next, { type: "close_tab", path }),
        state,
      );
    case "request_active_tab": {
      if (action.path === state.activeTabPath) return state;
      /* VS Code-style: dirty drafts stay in RAM; switching tabs never prompts. */
      return activateTab(state, action.path);
    }
    case "set_active_tab":
      return vaultWorkspaceReducer(state, { type: "request_active_tab", path: action.path });
    case "reorder_tabs": {
      const openTabs = reorderOpenTabs(state.openTabs, action.fromPath, action.toPath);
      if (!openTabs) return state;
      return { ...state, openTabs };
    }
    case "hydrate_persisted":
      return {
        ...state,
        openTabs: action.openTabs,
        activeTabPath: action.activeTabPath,
        expandedPaths: action.expandedPaths.length > 0 ? action.expandedPaths : ["/"],
        // The group is never saved: the saved focus comes back alone.
        ...selectOnly(action.selectedPath),
        explorerCollapsed: action.explorerCollapsed === true,
        explorerSearchOpen: action.explorerSearchOpen === true,
        explorerSearchQuery: action.explorerSearchQuery,
        fileStates: action.fileStates ? { ...action.fileStates } : state.fileStates,
        treeSplitPercent:
          action.treeSplitPercent !== undefined ? action.treeSplitPercent : state.treeSplitPercent,
      };
    case "tree_mutated":
      if (state.treeRevision === action.revision) return state;
      return { ...dropCleanDrafts(state), treeRevision: action.revision };
    case "clear_clean_drafts":
      return dropCleanDrafts(state);
    case "set_editor_draft": {
      const dirty = state.dirtyPaths.includes(action.path);
      const base = dirty ? state.editorDrafts[action.path]?.base : undefined;
      return {
        ...state,
        editorDrafts: {
          ...state.editorDrafts,
          [action.path]: { text: action.content, base: base ?? action.base },
        },
        dirtyPaths: dirty ? state.dirtyPaths : [...state.dirtyPaths, action.path],
      };
    }
    case "mark_saved": {
      const isCreated = state.sessionCreatedPaths.includes(action.path);
      const draft = state.editorDrafts[action.path];
      /* What was typed during the write stays unsaved, on top of what was written. */
      const text = draft?.text ?? action.content;
      return {
        ...state,
        editorDrafts: draft
          ? { ...state.editorDrafts, [action.path]: { text, base: action.content } }
          : state.editorDrafts,
        dirtyPaths:
          text === action.content
            ? state.dirtyPaths.filter((p) => p !== action.path)
            : state.dirtyPaths,
        /* Created stays green; only mark modified when the path was not new this session. */
        sessionModifiedPaths: isCreated
          ? state.sessionModifiedPaths
          : mergeUniquePaths(state.sessionModifiedPaths, [action.path]),
      };
    }
    case "mark_session_created": {
      // Individual completions mark one or two names. At the end of the
      // import the same action can carry the whole batch again.
      const created = mergeUniquePaths(state.sessionCreatedPaths, action.paths);
      const batch =
        state.sessionModifiedPaths.length && action.paths.length > 8 ? new Set(action.paths) : null;
      const modified = state.sessionModifiedPaths.filter(
        (path) => !(batch ? batch.has(path) : action.paths.includes(path)),
      );
      if (
        created.length === state.sessionCreatedPaths.length &&
        modified.length === state.sessionModifiedPaths.length
      )
        return state;
      return { ...state, sessionCreatedPaths: created, sessionModifiedPaths: modified };
    }
    case "start_rename": {
      /* Rename happens in the explorer row, so the row must be visible (e.g. rename from a tab). */
      const ancestors = ancestorFolderPaths(action.path);
      return {
        ...state,
        renamingPath: action.path,
        namingNewFile: action.newFile === true,
        contextMenu: null,
        expandedPaths: mergeExpanded(state.expandedPaths, ancestors),
        userCollapsedPaths: state.userCollapsedPaths.filter((p) => !ancestors.includes(p)),
        explorerCollapsed: false,
      };
    }
    case "cancel_rename":
      if (state.renamingPath === null) return state;
      return { ...state, renamingPath: null };
    case "write_in":
      if (state.writeInPath === action.path) return state;
      return { ...state, writeInPath: action.path };
    case "set_context_menu":
      if (state.contextMenu === action.menu) return state;
      return { ...state, contextMenu: action.menu };
    case "set_delete_targets": {
      const unchanged =
        state.deleteTargets === action.targets ||
        (state.deleteTargets.length === 0 && action.targets.length === 0);
      if (unchanged && state.contextMenu === null) return state;
      return { ...state, deleteTargets: action.targets, contextMenu: null };
    }
    case "set_unsaved_prompt":
      if (state.unsavedPrompt === action.prompt) return state;
      return { ...state, unsavedPrompt: action.prompt };
    case "set_drag":
      if (state.dragSourcePath === action.source && state.dropTargetPath === action.target) {
        return state;
      }
      return { ...state, dragSourcePath: action.source, dropTargetPath: action.target };
    case "set_file_markdown_view":
      return patchFileState(state, action.path, "markdownView", markdownViewMode(action.view));
    case "set_explorer_collapsed":
      if (state.explorerCollapsed === action.collapsed) return state;
      return { ...state, explorerCollapsed: action.collapsed, contextMenu: null };
    case "set_explorer_search_open":
      if (state.explorerSearchOpen === action.open) return state;
      return { ...state, explorerSearchOpen: action.open };
    case "set_explorer_search_query":
      if (state.explorerSearchQuery === action.query) return state;
      return { ...state, explorerSearchQuery: action.query };
    case "set_file_markdown_outline_open":
      return patchFileState(state, action.path, "markdownOutlineOpen", action.open);
    case "set_file_markdown_outline_width":
      return patchFileState(
        state,
        action.path,
        "markdownOutlineWidth",
        persistableOutlineWidth(action.width),
      );
    case "set_file_word_wrap":
      return patchFileState(state, action.path, "wordWrap", action.wrap);
    case "set_file_search_query":
      return patchFileState(state, action.path, "searchQuery", action.query);
    case "set_file_pdf_page":
      return patchFileState(state, action.path, "pdfPage", action.page);
    case "set_file_pdf_zoom":
      return patchFileState(state, action.path, "pdfZoom", action.zoom);
    case "set_file_media_position":
      return patchFileState(state, action.path, "mediaPosition", action.seconds);
    case "set_tree_split_percent":
      if (state.treeSplitPercent === action.percent) return state;
      return { ...state, treeSplitPercent: action.percent };
    case "remap_paths":
      return applyPathMap(state, action.map);
    case "remove_paths":
      return applyPathRemoval(state, action.paths);
    case "discard_unsaved_and": {
      const next = discardDirtyPaths(state, unsavedPromptPaths(state));
      return vaultWorkspaceReducer(next, action.next);
    }
    case "discard_draft":
      return { ...discardDirtyPaths(state, [action.path]), unsavedPrompt: state.unsavedPrompt };
    case "discard_all_dirty":
      return discardDirtyPaths(state, state.dirtyPaths);
    default:
      return state;
  }
}

export function resolveUnsavedPrompt(
  _state: VaultWorkspaceState,
  prompt: UnsavedPromptAction,
): VaultWorkspaceAction {
  switch (prompt.type) {
    case "close_tab":
      return { type: "close_tab", path: prompt.path };
    case "close_tabs":
      return { type: "close_tabs", paths: prompt.paths };
    case "dismiss_workspace":
    case "import_in_progress":
      return { type: "set_unsaved_prompt", prompt: null };
  }
}
