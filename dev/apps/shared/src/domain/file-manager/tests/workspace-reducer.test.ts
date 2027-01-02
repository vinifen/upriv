import { describe, expect, it } from "vitest";
import { resolveUnsavedPrompt, vaultWorkspaceReducer } from "../workspaceReducer";
import {
  createDefaultWorkspaceState,
  fileEditorWordWrap,
  fileMarkdownOutlineOpen,
  fileMarkdownView,
  fileSearchQuery,
  hasUnsavedWorkspaceChanges,
  isPathDirty,
  sessionPathKind,
  type VaultWorkspaceState,
} from "../workspaceTypes";

describe("createDefaultWorkspaceState", () => {
  it("starts with root expanded and no dirty tabs", () => {
    const state = createDefaultWorkspaceState();
    expect(state.expandedPaths).toEqual(["/"]);
    expect(state.openTabs).toEqual([]);
    expect(state.sessionCreatedPaths).toEqual([]);
    expect(state.sessionModifiedPaths).toEqual([]);
    expect(state.fileStates).toEqual({});
    expect(hasUnsavedWorkspaceChanges(state)).toBe(false);
  });
});

describe("vaultWorkspaceReducer", () => {
  it("opens a file and selects it as active tab", () => {
    const state = vaultWorkspaceReducer(createDefaultWorkspaceState(), {
      type: "open_file",
      path: "/notes/nested.md",
    });
    expect(state.openTabs).toEqual(["/notes/nested.md"]);
    expect(state.activeTabPath).toBe("/notes/nested.md");
    expect(state.selectedPath).toBe("/notes/nested.md");
    expect(state.expandedPaths).toEqual(expect.arrayContaining(["/", "/notes"]));
  });

  it("opens a new file in Code view with the outline hidden, kept through its rename", () => {
    let state = vaultWorkspaceReducer(createDefaultWorkspaceState(), {
      type: "open_new_file",
      path: "/notes/New file",
    });
    expect(state.activeTabPath).toBe("/notes/New file");
    expect(state.expandedPaths).toEqual(expect.arrayContaining(["/", "/notes"]));
    expect(fileMarkdownView(state, "/notes/New file")).toBe("source");
    expect(fileMarkdownOutlineOpen(state, "/notes/New file")).toBe(false);

    state = vaultWorkspaceReducer(state, {
      type: "remap_paths",
      map: { "/notes/New file": "/notes/todo.md" },
    });
    expect(fileMarkdownView(state, "/notes/todo.md")).toBe("source");
    expect(fileMarkdownOutlineOpen(state, "/notes/todo.md")).toBe(false);
  });

  it("opens a file it never showed in Read view with the outline", () => {
    const state = vaultWorkspaceReducer(createDefaultWorkspaceState(), {
      type: "open_file",
      path: "/README.md",
    });
    expect(fileMarkdownView(state, "/README.md")).toBe("preview");
    expect(fileMarkdownOutlineOpen(state, "/README.md")).toBe(true);
  });

  it("keeps what was typed during a save unsaved, on top of what the save wrote", () => {
    const type = (state: VaultWorkspaceState, content: string, base: string) =>
      vaultWorkspaceReducer(state, { type: "set_editor_draft", path: "/a.md", content, base });
    let state = type(createDefaultWorkspaceState(), "one", "zero");
    state = type(state, "one two", "one");
    expect(state.editorDrafts["/a.md"]).toEqual({ text: "one two", base: "zero" });

    state = vaultWorkspaceReducer(state, { type: "mark_saved", path: "/a.md", content: "one" });
    expect(state.dirtyPaths).toEqual(["/a.md"]);
    expect(state.editorDrafts["/a.md"]).toEqual({ text: "one two", base: "one" });

    state = vaultWorkspaceReducer(state, { type: "mark_saved", path: "/a.md", content: "one two" });
    expect(state.dirtyPaths).toEqual([]);
    expect(type(state, "three", "one two").editorDrafts["/a.md"]).toEqual({
      text: "three",
      base: "one two",
    });
  });

  it("drops one file's draft and leaves the others", () => {
    let state = createDefaultWorkspaceState();
    for (const path of ["/a.md", "/b.md"]) {
      state = vaultWorkspaceReducer(state, {
        type: "set_editor_draft",
        path,
        content: "typed",
        base: "",
      });
    }
    state = vaultWorkspaceReducer(state, { type: "discard_draft", path: "/a.md" });
    expect(state.dirtyPaths).toEqual(["/b.md"]);
    expect(Object.keys(state.editorDrafts)).toEqual(["/b.md"]);
  });

  it("marks editor drafts dirty and clears on mark_saved as modified", () => {
    let state = vaultWorkspaceReducer(createDefaultWorkspaceState(), {
      type: "open_file",
      path: "/a.md",
    });
    state = vaultWorkspaceReducer(state, {
      type: "set_editor_draft",
      path: "/a.md",
      content: "hello",
      base: "",
    });
    expect(isPathDirty(state, "/a.md")).toBe(true);
    expect(sessionPathKind(state, "/a.md")).toBe("modified");
    expect(hasUnsavedWorkspaceChanges(state)).toBe(true);

    state = vaultWorkspaceReducer(state, {
      type: "mark_saved",
      path: "/a.md",
      content: "hello",
    });
    expect(isPathDirty(state, "/a.md")).toBe(false);
    expect(state.sessionModifiedPaths).toEqual(["/a.md"]);
    expect(sessionPathKind(state, "/a.md")).toBe("modified");
    expect(sessionPathKind(state, "/")).toBe("modified");
  });

  it("marks create/import as created and prefers created over modified on folders", () => {
    let state = createDefaultWorkspaceState();
    state = vaultWorkspaceReducer(state, {
      type: "mark_session_created",
      paths: ["/notes/new.md"],
    });
    state = vaultWorkspaceReducer(state, {
      type: "set_editor_draft",
      path: "/notes/old.md",
      content: "x",
      base: "",
    });
    expect(sessionPathKind(state, "/notes/new.md")).toBe("created");
    expect(sessionPathKind(state, "/notes/old.md")).toBe("modified");
    expect(sessionPathKind(state, "/notes")).toBe("created");
  });

  it("keeps created cue after save of a new file", () => {
    let state = createDefaultWorkspaceState();
    state = vaultWorkspaceReducer(state, {
      type: "mark_session_created",
      paths: ["/new.md"],
    });
    state = vaultWorkspaceReducer(state, {
      type: "set_editor_draft",
      path: "/new.md",
      content: "x",
      base: "",
    });
    state = vaultWorkspaceReducer(state, {
      type: "mark_saved",
      path: "/new.md",
      content: "x",
    });
    expect(sessionPathKind(state, "/new.md")).toBe("created");
    expect(state.sessionModifiedPaths).toEqual([]);
  });

  it("prompts before closing a dirty tab", () => {
    let state = vaultWorkspaceReducer(createDefaultWorkspaceState(), {
      type: "open_file",
      path: "/a.md",
    });
    state = vaultWorkspaceReducer(state, {
      type: "set_editor_draft",
      path: "/a.md",
      content: "x",
      base: "",
    });
    state = vaultWorkspaceReducer(state, { type: "request_close_tab", path: "/a.md" });
    expect(state.unsavedPrompt).toEqual({ type: "close_tab", path: "/a.md" });
    expect(state.openTabs).toContain("/a.md");
  });

  it("closes a clean tab without prompt", () => {
    let state = vaultWorkspaceReducer(createDefaultWorkspaceState(), {
      type: "open_file",
      path: "/a.md",
    });
    state = vaultWorkspaceReducer(state, { type: "request_close_tab", path: "/a.md" });
    expect(state.openTabs).toEqual([]);
    expect(state.unsavedPrompt).toBeNull();
    expect(state.selectedPath).toBeNull();
    expect(state.activeTabPath).toBeNull();
  });

  it("moves selectedPath to the next tab when the selected tab closes", () => {
    let state = createDefaultWorkspaceState();
    state = vaultWorkspaceReducer(state, { type: "open_file", path: "/a.md" });
    state = vaultWorkspaceReducer(state, { type: "open_file", path: "/b.md" });
    expect(state.selectedPath).toBe("/b.md");
    state = vaultWorkspaceReducer(state, { type: "close_tab", path: "/b.md" });
    expect(state.openTabs).toEqual(["/a.md"]);
    expect(state.activeTabPath).toBe("/a.md");
    expect(state.selectedPath).toBe("/a.md");
  });

  it("keeps a folder selection when an unrelated tab closes", () => {
    let state = vaultWorkspaceReducer(createDefaultWorkspaceState(), {
      type: "open_file",
      path: "/a.md",
    });
    state = vaultWorkspaceReducer(state, { type: "select_path", path: "/docs" });
    state = vaultWorkspaceReducer(state, { type: "close_tab", path: "/a.md" });
    expect(state.selectedPath).toBe("/docs");
  });

  it("switches tabs freely while the active tab is dirty (VS Code-style)", () => {
    let state = createDefaultWorkspaceState();
    state = vaultWorkspaceReducer(state, { type: "open_file", path: "/a.md" });
    state = vaultWorkspaceReducer(state, { type: "open_file", path: "/b.md" });
    state = vaultWorkspaceReducer(state, {
      type: "set_editor_draft",
      path: "/b.md",
      content: "dirty",
      base: "",
    });
    state = vaultWorkspaceReducer(state, { type: "request_active_tab", path: "/a.md" });
    expect(state.unsavedPrompt).toBeNull();
    expect(state.activeTabPath).toBe("/a.md");
    expect(isPathDirty(state, "/b.md")).toBe(true);
  });

  it("keeps a folder closed when import tries to expand it again", () => {
    let state = vaultWorkspaceReducer(createDefaultWorkspaceState(), {
      type: "expand_folder",
      path: "/docs",
    });
    state = vaultWorkspaceReducer(state, { type: "toggle_folder", path: "/docs" });
    expect(state.expandedPaths).not.toContain("/docs");
    state = vaultWorkspaceReducer(state, { type: "expand_folder", path: "/docs" });
    expect(state.expandedPaths).not.toContain("/docs");
    state = vaultWorkspaceReducer(state, { type: "open_file", path: "/docs/a.md" });
    expect(state.expandedPaths).not.toContain("/docs");
    expect(state.openTabs).toEqual(["/docs/a.md"]);
    state = vaultWorkspaceReducer(state, { type: "expand_folder", path: "/docs", force: true });
    expect(state.expandedPaths).toContain("/docs");
    state = vaultWorkspaceReducer(state, { type: "expand_folder", path: "/docs" });
    expect(state.expandedPaths).toContain("/docs");
  });

  it("toggles folder expansion without changing the selected path", () => {
    let state = createDefaultWorkspaceState();
    state = vaultWorkspaceReducer(state, { type: "open_file", path: "/a.md" });
    expect(state.selectedPath).toBe("/a.md");
    state = vaultWorkspaceReducer(state, { type: "toggle_folder", path: "/docs" });
    expect(state.expandedPaths).toContain("/docs");
    expect(state.selectedPath).toBe("/a.md");
    state = vaultWorkspaceReducer(state, { type: "toggle_folder", path: "/docs" });
    expect(state.expandedPaths).not.toContain("/docs");
    expect(state.selectedPath).toBe("/a.md");
  });

  it("remaps paths after rename and keeps session cues", () => {
    let state = vaultWorkspaceReducer(createDefaultWorkspaceState(), {
      type: "open_file",
      path: "/old.md",
    });
    state = vaultWorkspaceReducer(state, {
      type: "set_editor_draft",
      path: "/old.md",
      content: "x",
      base: "",
    });
    state = vaultWorkspaceReducer(state, {
      type: "mark_saved",
      path: "/old.md",
      content: "x",
    });
    state = vaultWorkspaceReducer(state, {
      type: "remap_paths",
      map: { "/old.md": "/new.md" },
    });
    expect(state.openTabs).toEqual(["/new.md"]);
    expect(state.activeTabPath).toBe("/new.md");
    expect(state.dirtyPaths).toEqual([]);
    expect(state.sessionModifiedPaths).toEqual(["/new.md"]);
    expect(state.editorDrafts["/new.md"]?.text).toBe("x");
  });

  it("remaps descendant tabs, drafts, dirty, and expanded paths when a folder moves", () => {
    let state = vaultWorkspaceReducer(createDefaultWorkspaceState(), {
      type: "open_file",
      path: "/notes/a.md",
    });
    state = vaultWorkspaceReducer(state, { type: "expand_folder", path: "/notes/sub" });
    state = vaultWorkspaceReducer(state, {
      type: "set_editor_draft",
      path: "/notes/a.md",
      content: "draft",
      base: "",
    });
    state = vaultWorkspaceReducer(state, {
      type: "remap_paths",
      map: { "/notes": "/docs" },
    });
    expect(state.openTabs).toEqual(["/docs/a.md"]);
    expect(state.activeTabPath).toBe("/docs/a.md");
    expect(state.selectedPath).toBe("/docs/a.md");
    expect(state.expandedPaths).toEqual(expect.arrayContaining(["/", "/docs", "/docs/sub"]));
    expect(state.expandedPaths).not.toContain("/notes");
    expect(state.expandedPaths).not.toContain("/notes/sub");
    expect(state.editorDrafts["/docs/a.md"]?.text).toBe("draft");
    expect(state.editorDrafts["/notes/a.md"]).toBeUndefined();
    expect(state.dirtyPaths).toEqual(["/docs/a.md"]);
    expect(state.sessionModifiedPaths).toEqual(expect.arrayContaining(["/docs"]));
  });

  it("discard_unsaved_and closes a dirty tab after discard", () => {
    let state = vaultWorkspaceReducer(createDefaultWorkspaceState(), {
      type: "open_file",
      path: "/a.md",
    });
    state = vaultWorkspaceReducer(state, {
      type: "set_editor_draft",
      path: "/a.md",
      content: "x",
      base: "",
    });
    state = vaultWorkspaceReducer(state, { type: "request_close_tab", path: "/a.md" });
    state = vaultWorkspaceReducer(state, {
      type: "discard_unsaved_and",
      next: resolveUnsavedPrompt(state, state.unsavedPrompt!),
    });
    expect(state.openTabs).toEqual([]);
    expect(hasUnsavedWorkspaceChanges(state)).toBe(false);
    expect(sessionPathKind(state, "/a.md")).toBeNull();
  });

  it("remove_paths drops tabs, drafts, and session markers", () => {
    let state = createDefaultWorkspaceState();
    state = vaultWorkspaceReducer(state, { type: "open_file", path: "/a.md" });
    state = vaultWorkspaceReducer(state, { type: "open_file", path: "/b.md" });
    state = vaultWorkspaceReducer(state, {
      type: "set_editor_draft",
      path: "/a.md",
      content: "x",
      base: "",
    });
    state = vaultWorkspaceReducer(state, {
      type: "mark_saved",
      path: "/a.md",
      content: "x",
    });
    state = vaultWorkspaceReducer(state, { type: "remove_paths", paths: ["/a.md"] });
    expect(state.openTabs).toEqual(["/b.md"]);
    expect(state.dirtyPaths).toEqual([]);
    expect(state.sessionModifiedPaths).toEqual([]);
    expect(state.editorDrafts["/a.md"]).toBeUndefined();
  });

  it("remove_paths of a folder drops everything under it, and only that", () => {
    let state = createDefaultWorkspaceState();
    for (const path of ["/docs/a.md", "/docs/sub/b.md", "/docs-old/c.md"]) {
      state = vaultWorkspaceReducer(state, { type: "open_file", path });
    }
    state = vaultWorkspaceReducer(state, {
      type: "set_editor_draft",
      path: "/docs/sub/b.md",
      content: "unsaved",
      base: "",
    });
    state = vaultWorkspaceReducer(state, { type: "expand_folder", path: "/docs/sub" });
    state = vaultWorkspaceReducer(state, { type: "remove_paths", paths: ["/docs"] });
    expect(state.openTabs).toEqual(["/docs-old/c.md"]);
    expect(state.activeTabPath).toBe("/docs-old/c.md");
    expect(state.editorDrafts["/docs/sub/b.md"]).toBeUndefined();
    expect(state.dirtyPaths).toEqual([]);
    expect(state.expandedPaths).not.toContain("/docs/sub");
  });

  it("deselect_paths takes a folder and what is under it out of the selection alone", () => {
    let state = createDefaultWorkspaceState();
    for (const path of ["/docs/a.md", "/notes.md"]) {
      state = vaultWorkspaceReducer(state, { type: "open_file", path });
    }
    state = vaultWorkspaceReducer(state, {
      type: "select_paths",
      paths: ["/docs", "/docs/a.md", "/notes.md"],
      focus: "/docs",
      additive: false,
    });
    state = vaultWorkspaceReducer(state, { type: "deselect_paths", paths: ["/docs"] });
    expect(state.selectedPaths).toEqual(["/notes.md"]);
    expect(state.selectedPath).toBeNull();
    expect(state.openTabs).toEqual(["/docs/a.md", "/notes.md"]);
  });

  it("select_shown_file selects the open file alone, or the focused row with no tab", () => {
    let state = vaultWorkspaceReducer(createDefaultWorkspaceState(), {
      type: "select_paths",
      paths: ["/docs", "/notes.md"],
      focus: "/docs",
      additive: false,
    });
    state = vaultWorkspaceReducer(state, { type: "select_shown_file" });
    expect(state.selectedPaths).toEqual(["/docs"]);

    state = vaultWorkspaceReducer(state, { type: "open_file", path: "/notes.md" });
    state = vaultWorkspaceReducer(state, { type: "toggle_selected", path: "/docs" });
    state = vaultWorkspaceReducer(state, { type: "select_shown_file" });
    expect(state.selectedPaths).toEqual(["/notes.md"]);
  });

  it("reorders open tabs by drag fromPath → toPath index", () => {
    let state = createDefaultWorkspaceState();
    for (const path of ["/a.md", "/b.md", "/c.md"]) {
      state = vaultWorkspaceReducer(state, { type: "open_file", path });
    }
    expect(state.openTabs).toEqual(["/a.md", "/b.md", "/c.md"]);

    state = vaultWorkspaceReducer(state, {
      type: "reorder_tabs",
      fromPath: "/a.md",
      toPath: "/c.md",
    });
    expect(state.openTabs).toEqual(["/b.md", "/c.md", "/a.md"]);
    expect(state.activeTabPath).toBe("/c.md");

    state = vaultWorkspaceReducer(state, {
      type: "reorder_tabs",
      fromPath: "/a.md",
      toPath: "/b.md",
    });
    expect(state.openTabs).toEqual(["/a.md", "/b.md", "/c.md"]);

    const same = vaultWorkspaceReducer(state, {
      type: "reorder_tabs",
      fromPath: "/a.md",
      toPath: "/a.md",
    });
    expect(same).toBe(state);
  });

  it("hydrate_persisted restores layout fields without drafts", () => {
    let state = createDefaultWorkspaceState();
    state = vaultWorkspaceReducer(state, {
      type: "set_editor_draft",
      path: "/tmp.md",
      content: "x",
      base: "",
    });
    state = vaultWorkspaceReducer(state, {
      type: "hydrate_persisted",
      openTabs: ["/a.md"],
      activeTabPath: "/a.md",
      expandedPaths: ["/", "/notes"],
      selectedPath: "/a.md",
      explorerCollapsed: true,
      explorerSearchOpen: true,
      explorerSearchQuery: "report",
      fileStates: { "/a.md": { markdownView: "source", markdownOutlineOpen: false } },
    });
    expect(state.openTabs).toEqual(["/a.md"]);
    expect(state.activeTabPath).toBe("/a.md");
    expect(state.expandedPaths).toEqual(["/", "/notes"]);
    expect(fileMarkdownView(state, "/a.md")).toBe("source");
    expect(fileMarkdownOutlineOpen(state, "/a.md")).toBe(false);
    expect(state.explorerCollapsed).toBe(true);
    expect(state.explorerSearchOpen).toBe(true);
    expect(state.explorerSearchQuery).toBe("report");
    expect(state.dirtyPaths).toEqual(["/tmp.md"]);
    // The group is never saved: the saved focus comes back alone.
    expect(state.selectedPaths).toEqual(["/a.md"]);
    expect(state.selectionAnchor).toBe("/a.md");
  });

  it("keeps the search text when the bar closes, and ignores a repeat", () => {
    const typed = vaultWorkspaceReducer(createDefaultWorkspaceState(), {
      type: "set_explorer_search_query",
      query: "report",
    });
    expect(typed.explorerSearchQuery).toBe("report");
    expect(
      vaultWorkspaceReducer(typed, { type: "set_explorer_search_query", query: "report" }),
    ).toBe(typed);
    const closed = vaultWorkspaceReducer(
      { ...typed, explorerSearchOpen: true },
      { type: "set_explorer_search_open", open: false },
    );
    expect(closed.explorerSearchQuery).toBe("report");
  });

  it("starts with the search bar closed, opens it, and ignores a repeat", () => {
    const initial = createDefaultWorkspaceState();
    expect(initial.explorerSearchOpen).toBe(false);
    const open = vaultWorkspaceReducer(initial, { type: "set_explorer_search_open", open: true });
    expect(open.explorerSearchOpen).toBe(true);
    expect(vaultWorkspaceReducer(open, { type: "set_explorer_search_open", open: true })).toBe(
      open,
    );
    const closed = vaultWorkspaceReducer(open, { type: "set_explorer_search_open", open: false });
    expect(closed.explorerSearchOpen).toBe(false);
  });

  it("keeps the markdown view per file and ignores a repeat", () => {
    const initial = createDefaultWorkspaceState();
    const action = { type: "set_file_markdown_view", path: "/a.md", view: "source" } as const;
    const source = vaultWorkspaceReducer(initial, action);
    expect(fileMarkdownView(source, "/a.md")).toBe("source");
    expect(fileMarkdownView(source, "/b.md")).toBe("preview");
    expect(vaultWorkspaceReducer(source, action)).toBe(source);
  });

  it("hides and shows the explorer and ignores a repeat", () => {
    const initial = createDefaultWorkspaceState();
    expect(initial.explorerCollapsed).toBe(false);
    const hidden = vaultWorkspaceReducer(
      { ...initial, contextMenu: { x: 1, y: 1, path: "/a.md" } },
      { type: "set_explorer_collapsed", collapsed: true },
    );
    expect(hidden.explorerCollapsed).toBe(true);
    expect(hidden.contextMenu).toBeNull();
    const again = vaultWorkspaceReducer(hidden, {
      type: "set_explorer_collapsed",
      collapsed: true,
    });
    expect(again).toBe(hidden);
    const shown = vaultWorkspaceReducer(hidden, {
      type: "set_explorer_collapsed",
      collapsed: false,
    });
    expect(shown.explorerCollapsed).toBe(false);
  });

  it("opens and closes the markdown outline per file and ignores a repeat", () => {
    const initial = createDefaultWorkspaceState();
    expect(fileMarkdownOutlineOpen(initial, "/a.md")).toBe(true);
    const action = { type: "set_file_markdown_outline_open", path: "/a.md", open: false } as const;
    const closed = vaultWorkspaceReducer(initial, action);
    expect(fileMarkdownOutlineOpen(closed, "/a.md")).toBe(false);
    expect(vaultWorkspaceReducer(closed, action)).toBe(closed);
    const open = vaultWorkspaceReducer(closed, { ...action, open: true });
    expect(fileMarkdownOutlineOpen(open, "/a.md")).toBe(true);
  });

  it("start_rename shows a hidden explorer so the name field is visible", () => {
    let state = createDefaultWorkspaceState();
    state = vaultWorkspaceReducer(state, { type: "open_file", path: "/a.md" });
    state = vaultWorkspaceReducer(state, { type: "set_explorer_collapsed", collapsed: true });
    state = vaultWorkspaceReducer(state, { type: "start_rename", path: "/a.md" });
    expect(state.explorerCollapsed).toBe(false);
    expect(state.renamingPath).toBe("/a.md");
  });

  it("knows the first name of a new file from a later rename", () => {
    let state = createDefaultWorkspaceState();
    state = vaultWorkspaceReducer(state, { type: "start_rename", path: "/a.md", newFile: true });
    expect(state.namingNewFile).toBe(true);
    state = vaultWorkspaceReducer(state, { type: "start_rename", path: "/a.md" });
    expect(state.namingNewFile).toBe(false);
  });

  it("closes other clean tabs and activates the kept one", () => {
    let state = createDefaultWorkspaceState();
    for (const path of ["/a.md", "/b.md", "/c.md"]) {
      state = vaultWorkspaceReducer(state, { type: "open_file", path });
    }
    state = vaultWorkspaceReducer(state, {
      type: "request_close_tabs",
      paths: ["/a.md", "/c.md"],
    });
    expect(state.openTabs).toEqual(["/b.md"]);
    expect(state.activeTabPath).toBe("/b.md");
    expect(state.unsavedPrompt).toBeNull();
  });

  it("prompts once before closing several tabs when one is dirty", () => {
    let state = createDefaultWorkspaceState();
    for (const path of ["/a.md", "/b.md", "/c.md"]) {
      state = vaultWorkspaceReducer(state, { type: "open_file", path });
    }
    state = vaultWorkspaceReducer(state, {
      type: "set_editor_draft",
      path: "/a.md",
      content: "x",
      base: "",
    });
    state = vaultWorkspaceReducer(state, {
      type: "request_close_tabs",
      paths: ["/a.md", "/b.md", "/c.md", "/gone.md"],
    });
    expect(state.unsavedPrompt).toEqual({
      type: "close_tabs",
      paths: ["/a.md", "/b.md", "/c.md"],
    });
    expect(state.openTabs).toHaveLength(3);

    state = vaultWorkspaceReducer(state, {
      type: "discard_unsaved_and",
      next: resolveUnsavedPrompt(state, state.unsavedPrompt!),
    });
    expect(state.openTabs).toEqual([]);
    expect(state.activeTabPath).toBeNull();
    expect(hasUnsavedWorkspaceChanges(state)).toBe(false);
  });

  it("start_rename expands the ancestors of the renamed path", () => {
    let state = createDefaultWorkspaceState();
    state = vaultWorkspaceReducer(state, { type: "open_file", path: "/notes/deep/a.md" });
    state = vaultWorkspaceReducer(state, { type: "toggle_folder", path: "/notes" });
    expect(state.expandedPaths).not.toContain("/notes");

    state = vaultWorkspaceReducer(state, { type: "start_rename", path: "/notes/deep/a.md" });
    expect(state.renamingPath).toBe("/notes/deep/a.md");
    expect(state.expandedPaths).toEqual(expect.arrayContaining(["/", "/notes", "/notes/deep"]));
    expect(state.userCollapsedPaths).not.toContain("/notes");
  });

  it("handles per-file markdown view, outline, and search with path remapping and removal", () => {
    let state = createDefaultWorkspaceState();
    expect(fileMarkdownView(state, "/a.md")).toBe("preview");
    expect(fileMarkdownOutlineOpen(state, "/a.md")).toBe(true);
    expect(fileSearchQuery(state, "/a.md")).toBe("");

    // Set per-file markdown view
    state = vaultWorkspaceReducer(state, {
      type: "set_file_markdown_view",
      path: "/notes/todo.md",
      view: "source",
    });
    expect(fileMarkdownView(state, "/notes/todo.md")).toBe("source");
    expect(fileMarkdownView(state, "/notes/other.md")).toBe("preview");

    // Set per-file outline
    state = vaultWorkspaceReducer(state, {
      type: "set_file_markdown_outline_open",
      path: "/notes/todo.md",
      open: false,
    });
    expect(fileMarkdownOutlineOpen(state, "/notes/todo.md")).toBe(false);
    expect(fileMarkdownOutlineOpen(state, "/notes/other.md")).toBe(true);

    // Set per-file search
    state = vaultWorkspaceReducer(state, {
      type: "set_file_search_query",
      path: "/notes/todo.md",
      query: "secret_password",
    });
    expect(fileSearchQuery(state, "/notes/todo.md")).toBe("secret_password");
    expect(fileSearchQuery(state, "/notes/other.md")).toBe("");

    // Remap paths on folder rename
    state = vaultWorkspaceReducer(state, {
      type: "remap_paths",
      map: { "/notes": "/archive" },
    });
    expect(fileMarkdownView(state, "/archive/todo.md")).toBe("source");
    expect(fileMarkdownOutlineOpen(state, "/archive/todo.md")).toBe(false);
    expect(fileSearchQuery(state, "/archive/todo.md")).toBe("secret_password");
    expect(state.fileStates["/notes/todo.md"]).toBeUndefined();

    // Remove paths on file delete
    state = vaultWorkspaceReducer(state, {
      type: "remove_paths",
      paths: ["/archive/todo.md"],
    });
    expect(state.fileStates["/archive/todo.md"]).toBeUndefined();
    expect(fileMarkdownView(state, "/archive/todo.md")).toBe("preview");

    // Remove folder purges child fileStates
    state = vaultWorkspaceReducer(state, {
      type: "set_file_markdown_view",
      path: "/folder/doc.md",
      view: "source",
    });
    expect(state.fileStates["/folder/doc.md"]).toBeDefined();
    state = vaultWorkspaceReducer(state, {
      type: "remove_paths",
      paths: ["/folder"],
    });
    expect(state.fileStates["/folder/doc.md"]).toBeUndefined();
  });

  it("keeps where an audio or video file was past its tab, through a rename, until a delete", () => {
    let state = vaultWorkspaceReducer(createDefaultWorkspaceState(), {
      type: "open_file",
      path: "/films/trip.mp4",
    });
    state = vaultWorkspaceReducer(state, {
      type: "set_file_media_position",
      path: "/films/trip.mp4",
      seconds: 754,
    });
    const once = state;
    state = vaultWorkspaceReducer(state, {
      type: "set_file_media_position",
      path: "/films/trip.mp4",
      seconds: 754,
    });
    expect(state).toBe(once);
    state = vaultWorkspaceReducer(state, { type: "close_tab", path: "/films/trip.mp4" });
    expect(state.fileStates["/films/trip.mp4"]?.mediaPosition).toBe(754);
    state = vaultWorkspaceReducer(state, { type: "remap_paths", map: { "/films": "/trips" } });
    expect(state.fileStates["/trips/trip.mp4"]?.mediaPosition).toBe(754);
    expect(state.fileStates["/films/trip.mp4"]).toBeUndefined();
    state = vaultWorkspaceReducer(state, { type: "remove_paths", paths: ["/trips/trip.mp4"] });
    expect(state.fileStates["/trips/trip.mp4"]).toBeUndefined();
  });

  it("sets the tree split percent per vault and ignores a repeat", () => {
    let state = createDefaultWorkspaceState();
    expect(state.treeSplitPercent).toBeNull();

    state = vaultWorkspaceReducer(state, { type: "set_tree_split_percent", percent: 35 });
    expect(state.treeSplitPercent).toBe(35);
    expect(vaultWorkspaceReducer(state, { type: "set_tree_split_percent", percent: 35 })).toBe(
      state,
    );
  });

  it("toggles word wrap per file, wrapped by default", () => {
    let state = createDefaultWorkspaceState();
    expect(fileEditorWordWrap(state, null)).toBe(true);
    expect(fileEditorWordWrap(state, "/note.txt")).toBe(true);

    state = vaultWorkspaceReducer(state, {
      type: "set_file_word_wrap",
      path: "/note.txt",
      wrap: false,
    });
    expect(fileEditorWordWrap(state, "/note.txt")).toBe(false);
    expect(fileEditorWordWrap(state, "/other.txt")).toBe(true);
  });
});

describe("group selection", () => {
  const ROWS = ["/a.md", "/b.md", "/c.md", "/d.md"];
  const run = (...actions: Parameters<typeof vaultWorkspaceReducer>[1][]) =>
    actions.reduce(vaultWorkspaceReducer, createDefaultWorkspaceState());

  it("selects one row, anchored there", () => {
    const state = run({ type: "select_path", path: "/b.md" });
    expect(state.selectedPath).toBe("/b.md");
    expect(state.selectedPaths).toEqual(["/b.md"]);
    expect(state.selectionAnchor).toBe("/b.md");
  });

  it("adds and takes out a row with a toggle, moving focus and anchor to it", () => {
    let state = run(
      { type: "select_path", path: "/a.md" },
      { type: "toggle_selected", path: "/c.md" },
    );
    expect(state.selectedPaths).toEqual(["/a.md", "/c.md"]);
    expect(state.selectedPath).toBe("/c.md");
    expect(state.selectionAnchor).toBe("/c.md");
    state = vaultWorkspaceReducer(state, { type: "toggle_selected", path: "/a.md" });
    expect(state.selectedPaths).toEqual(["/c.md"]);
    expect(state.selectedPath).toBe("/a.md");
  });

  it("selects a range from the anchor either way, and adds one with additive", () => {
    let state = run(
      { type: "select_path", path: "/c.md" },
      { type: "select_paths", paths: ROWS.slice(0, 3), focus: "/a.md", additive: false },
    );
    expect(state.selectedPaths).toEqual(["/a.md", "/b.md", "/c.md"]);
    expect(state.selectedPath).toBe("/a.md");
    expect(state.selectionAnchor).toBe("/c.md");
    state = vaultWorkspaceReducer(state, {
      type: "select_paths",
      paths: ["/c.md", "/d.md"],
      focus: "/d.md",
      additive: true,
    });
    expect(state.selectedPaths).toEqual(ROWS);
  });

  it("keeps only the focused row on clear", () => {
    const state = run(
      { type: "select_paths", paths: ROWS, focus: "/b.md", additive: false },
      { type: "clear_selection" },
    );
    expect(state.selectedPaths).toEqual(["/b.md"]);
    expect(state.selectionAnchor).toBe("/b.md");
  });

  it("follows a rename and a move, and drops what a delete took", () => {
    let state = run(
      { type: "select_path", path: "/docs" },
      { type: "toggle_selected", path: "/docs/a.md" },
      { type: "toggle_selected", path: "/b.md" },
    );
    state = vaultWorkspaceReducer(state, { type: "remap_paths", map: { "/docs": "/papers" } });
    expect(state.selectedPaths).toEqual(["/papers", "/papers/a.md", "/b.md"]);
    state = vaultWorkspaceReducer(state, { type: "remap_paths", map: { "/b.md": "/shelf/b.md" } });
    expect(state.selectedPaths).toEqual(["/papers", "/papers/a.md", "/shelf/b.md"]);
    expect(state.selectionAnchor).toBe("/shelf/b.md");
    state = vaultWorkspaceReducer(state, { type: "remove_paths", paths: ["/papers"] });
    expect(state.selectedPaths).toEqual(["/shelf/b.md"]);
    state = vaultWorkspaceReducer(state, { type: "remove_paths", paths: ["/shelf/b.md"] });
    expect(state.selectedPaths).toEqual([]);
    expect(state.selectionAnchor).toBeNull();
  });

  it("makes the group the file an open, a tab switch, or a close shows", () => {
    let state = run(
      { type: "open_file", path: "/a.md" },
      { type: "open_file", path: "/b.md" },
      { type: "select_paths", paths: ROWS, focus: "/b.md", additive: false },
    );
    state = vaultWorkspaceReducer(state, { type: "set_active_tab", path: "/a.md" });
    expect(state.selectedPaths).toEqual(["/a.md"]);
    state = vaultWorkspaceReducer(state, { type: "close_tab", path: "/a.md" });
    expect(state.selectedPath).toBe("/b.md");
    expect(state.selectedPaths).toEqual(["/b.md"]);
    state = vaultWorkspaceReducer(state, { type: "open_file", path: "/c.md" });
    expect(state.selectedPaths).toEqual(["/c.md"]);
  });

  it("keeps the group when a tab that is not focused closes", () => {
    const state = run(
      { type: "open_file", path: "/a.md" },
      { type: "select_paths", paths: ["/b.md", "/c.md"], focus: "/c.md", additive: false },
      { type: "close_tab", path: "/a.md" },
    );
    expect(state.selectedPaths).toEqual(["/b.md", "/c.md"]);
  });
});

describe("discard_all_dirty", () => {
  it("drops every unsaved draft", () => {
    let state = createDefaultWorkspaceState();
    state = vaultWorkspaceReducer(state, {
      type: "set_editor_draft",
      path: "/a.md",
      content: "x",
      base: "",
    });
    state = vaultWorkspaceReducer(state, {
      type: "set_unsaved_prompt",
      prompt: { type: "dismiss_workspace" },
    });
    state = vaultWorkspaceReducer(state, { type: "discard_all_dirty" });
    expect(state.dirtyPaths).toEqual([]);
    expect(state.editorDrafts).toEqual({});
    expect(state.unsavedPrompt).toBeNull();
  });
});

describe("resolveUnsavedPrompt", () => {
  it("maps prompt types to follow-up actions", () => {
    expect(
      resolveUnsavedPrompt(createDefaultWorkspaceState(), { type: "close_tab", path: "/a" }),
    ).toEqual({
      type: "close_tab",
      path: "/a",
    });
    expect(
      resolveUnsavedPrompt(createDefaultWorkspaceState(), { type: "close_tabs", paths: ["/a"] }),
    ).toEqual({ type: "close_tabs", paths: ["/a"] });
    expect(
      resolveUnsavedPrompt(createDefaultWorkspaceState(), { type: "dismiss_workspace" }),
    ).toEqual({ type: "set_unsaved_prompt", prompt: null });
    expect(
      resolveUnsavedPrompt(createDefaultWorkspaceState(), { type: "import_in_progress" }),
    ).toEqual({ type: "set_unsaved_prompt", prompt: null });
  });
});

describe("sessionPathKind", () => {
  /** The rule as a plain scan: the path itself, or a folder above a listed path. */
  function listed(paths: readonly string[], path: string): boolean {
    if (paths.includes(path)) return true;
    if (path === "/") return paths.some((p) => p !== "/");
    return paths.some((p) => p.startsWith(`${path}/`));
  }

  const lists: string[][] = [
    [],
    ["/"],
    ["/a"],
    ["/ab/c.txt"],
    ["/a/b/c.txt", "/a/d.md"],
    ["/x/y", "/x"],
  ];
  const queries = ["/", "/a", "/ab", "/a/b", "/a/b/c.txt", "/a/b/c", "/a/d.md", "/x", "/x/y", "/z"];

  it("matches the listed path and every folder above it", () => {
    for (const created of lists) {
      for (const modified of lists) {
        const state = {
          ...createDefaultWorkspaceState(),
          sessionCreatedPaths: [...created],
          sessionModifiedPaths: [...modified],
        };
        for (const path of queries) {
          const want = listed(created, path)
            ? "created"
            : listed(modified, path)
              ? "modified"
              : null;
          expect(sessionPathKind(state, path), `${created} | ${modified} | ${path}`).toBe(want);
        }
      }
    }
  });

  it("follows each new list the reducer makes", () => {
    let state = createDefaultWorkspaceState();
    expect(sessionPathKind(state, "/Photos")).toBeNull();
    state = vaultWorkspaceReducer(state, {
      type: "mark_session_created",
      paths: ["/Photos/day1/a.jpg"],
    });
    expect(sessionPathKind(state, "/Photos")).toBe("created");
    expect(sessionPathKind(state, "/Photos/day2")).toBeNull();
    state = vaultWorkspaceReducer(state, {
      type: "mark_session_created",
      paths: ["/Photos/day2/b.jpg"],
    });
    expect(sessionPathKind(state, "/Photos/day2")).toBe("created");
  });
});

describe("vaultWorkspaceReducer no-ops", () => {
  const state = {
    ...createDefaultWorkspaceState(),
    selectedPath: "/a.md",
    selectedPaths: ["/a.md"],
    selectionAnchor: "/a.md",
    treeRevision: 4,
    dragSourcePath: "/a.md",
    dropTargetPath: "/docs",
  };

  it.each([
    ["the same selection", { type: "select_path", path: "/a.md" }],
    ["the same tree revision", { type: "tree_mutated", revision: 4 }],
    ["a rename cancel with none running", { type: "cancel_rename" }],
    ["clearing a closed context menu", { type: "set_context_menu", menu: null }],
    ["clearing a closed delete prompt", { type: "set_delete_targets", targets: [] }],
    ["clearing a closed unsaved prompt", { type: "set_unsaved_prompt", prompt: null }],
    ["the same drag", { type: "set_drag", source: "/a.md", target: "/docs" }],
  ] as const)("keeps the state for %s", (_label, action) => {
    expect(vaultWorkspaceReducer(state, action)).toBe(state);
  });

  it("keeps the dirty list while the same file stays unsaved", () => {
    const typed = vaultWorkspaceReducer(state, {
      type: "set_editor_draft",
      path: "/a.md",
      content: "a",
      base: "",
    });
    const more = vaultWorkspaceReducer(typed, {
      type: "set_editor_draft",
      path: "/a.md",
      content: "ab",
      base: "",
    });
    expect(more.dirtyPaths).toBe(typed.dirtyPaths);
    expect(more.editorDrafts["/a.md"]?.text).toBe("ab");
  });

  it("drops clean saved drafts on tree_mutated and clear_clean_drafts while preserving dirty ones", () => {
    let next = vaultWorkspaceReducer(state, {
      type: "set_editor_draft",
      path: "/a.md",
      content: "saved-v1",
      base: "",
    });
    next = vaultWorkspaceReducer(next, {
      type: "mark_saved",
      path: "/a.md",
      content: "saved-v1",
    });
    next = vaultWorkspaceReducer(next, {
      type: "set_editor_draft",
      path: "/dirty.md",
      content: "unsaved",
      base: "",
    });

    const cleared = vaultWorkspaceReducer(next, { type: "clear_clean_drafts" });
    expect(cleared.editorDrafts["/a.md"]).toBeUndefined();
    expect(cleared.editorDrafts["/dirty.md"]?.text).toBe("unsaved");

    const mutated = vaultWorkspaceReducer(next, { type: "tree_mutated", revision: 5 });
    expect(mutated.treeRevision).toBe(5);
    expect(mutated.editorDrafts["/a.md"]).toBeUndefined();
    expect(mutated.editorDrafts["/dirty.md"]?.text).toBe("unsaved");
  });
});

it("merges the final import batch in order and ignores repeated completions", () => {
  const state = {
    ...createDefaultWorkspaceState(),
    sessionCreatedPaths: ["/b"],
    sessionModifiedPaths: ["/a", "/keep", "/f9"],
  };
  const small = { type: "mark_session_created" as const, paths: ["/a", "", "/b", "/c", "/a"] };
  const next = vaultWorkspaceReducer(state, small);
  expect(next.sessionCreatedPaths).toEqual(["/b", "/a", "/c"]);
  expect(next.sessionModifiedPaths).toEqual(["/keep", "/f9"]);
  expect(vaultWorkspaceReducer(next, small)).toBe(next);

  const largePaths = Array.from({ length: 10 }, (_, i) => `/f${i}`);
  const large = {
    type: "mark_session_created" as const,
    paths: [...largePaths, "/b", "", "/f0"],
  };
  const merged = vaultWorkspaceReducer(next, large);
  expect(merged.sessionCreatedPaths).toEqual(["/b", "/a", "/c", ...largePaths]);
  expect(merged.sessionModifiedPaths).toEqual(["/keep"]);
  expect(vaultWorkspaceReducer(merged, large)).toBe(merged);
});
