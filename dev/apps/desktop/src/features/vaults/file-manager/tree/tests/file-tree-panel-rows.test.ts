/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement, useReducer } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultWorkspaceState,
  vaultWorkspaceReducer,
  type FileTreeNode,
  type VaultWorkspaceState,
} from "@upriv/shared";
import {
  useExplorerProblems,
  useExplorerSearch,
  useExplorerSearchResults,
  type VaultUnclaimed,
} from "@upriv/shared/react";
import { createAsyncVaultFileSystemService } from "@upriv/shared/testing";
import { I18nProvider } from "@/i18n";
import type { FileManagerApi } from "../../hooks/useVaultFileManager";
import { FileTreePanel } from "../FileTreePanel";

const NOTHING: ReadonlySet<string> = new Set();
const FS = createAsyncVaultFileSystemService();
const NO_UNCLAIMED: VaultUnclaimed = {
  summary: null,
  open: false,
  show: () => undefined,
  working: NOTHING,
  putBack: async () => null,
  remove: async () => false,
};

/** What the panel's file manager did, for the selection tests. */
const calls = {
  openFile: vi.fn<(path: string) => void>(),
  requestDelete: vi.fn<(paths: readonly string[]) => void>(),
  workspace: createDefaultWorkspaceState(),
};

function Panel({
  tree,
  failedFolders,
  retryFolder,
  workspace: initial,
}: {
  tree: FileTreeNode;
  failedFolders: ReadonlySet<string>;
  retryFolder: (path: string) => void;
  workspace: VaultWorkspaceState;
}) {
  const [workspace, dispatch] = useReducer(vaultWorkspaceReducer, initial);
  calls.workspace = workspace;
  const explorerSearch = useExplorerSearch(workspace, dispatch);
  const explorerProblems = useExplorerProblems(
    FS,
    "rows",
    0,
    workspace,
    dispatch,
    explorerSearch.show,
  );
  const searchResults = useExplorerSearchResults(FS, "rows", "", 0);
  const fm = {
    vaultId: "rows",
    tree,
    displayTree: tree,
    treeStatus: "ready",
    workspace,
    dispatch,
    explorerSearch,
    explorerProblems,
    searchResults,
    failedFolders,
    retryFolder,
    unclaimed: NO_UNCLAIMED,
    folderPresence: null,
    pendingImportPaths: NOTHING,
    processingImportPaths: NOTHING,
    openFile: calls.openFile,
    requestDelete: calls.requestDelete,
  } as unknown as FileManagerApi;
  return createElement(FileTreePanel, { fm, splitPercent: 30, layout: "row" });
}

async function renderPanel(
  tree: FileTreeNode,
  workspace: Partial<VaultWorkspaceState> = {},
  failedFolders: ReadonlySet<string> = NOTHING,
  retryFolder: (path: string) => void = () => undefined,
) {
  render(
    createElement(I18nProvider, {
      locale: "en",
      children: createElement(Panel, {
        tree,
        failedFolders,
        retryFolder,
        workspace: { ...createDefaultWorkspaceState(), ...workspace },
      }),
    }),
  );
  await screen.findByRole("button", { name: "Find files and folders" });
}

describe("FileTreePanel rows", () => {
  afterEach(cleanup);

  it("draws a screen of rows for a folder of thousands", async () => {
    const files: FileTreeNode[] = Array.from({ length: 5_000 }, (_, at) => ({
      name: `file-${String(at).padStart(5, "0")}.txt`,
      type: "file",
    }));
    await renderPanel({ name: "Big", type: "folder", children: files });
    const drawn = document.querySelectorAll("[data-tree-row]").length;
    expect(drawn).toBeGreaterThan(0);
    expect(drawn).toBeLessThan(100);
    expect(screen.getByRole("button", { name: "file-00000.txt" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "file-04999.txt" })).toBeNull();
  });

  it("holds an open folder's first row with a skeleton until its listing lands", async () => {
    await renderPanel(
      { name: "Notes", type: "folder", children: [{ name: "docs", type: "folder" }] },
      { expandedPaths: ["/", "/docs"] },
    );
    const skeleton = screen.getByRole("status", { name: "Loading files…" });
    expect(skeleton.hasAttribute("data-tree-row")).toBe(true);
    expect(document.querySelectorAll("[data-tree-row]")).toHaveLength(2);
  });

  it("opens a folder known to be empty with no row under it", async () => {
    await renderPanel(
      { name: "Notes", type: "folder", children: [{ name: "bare", type: "folder", children: [] }] },
      { expandedPaths: ["/", "/bare"] },
    );
    expect(screen.queryByRole("status", { name: "Loading files…" })).toBeNull();
    expect(document.querySelectorAll("[data-tree-row]")).toHaveLength(1);
  });

  it("shows why an open folder could not be listed, with Retry", async () => {
    const retryFolder = vi.fn();
    await renderPanel(
      { name: "Notes", type: "folder", children: [{ name: "docs", type: "folder" }] },
      { expandedPaths: ["/", "/docs"] },
      new Set(["/docs"]),
      retryFolder,
    );
    expect(screen.getByRole("alert").textContent).toContain("Could not load this folder.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retryFolder).toHaveBeenCalledWith("/docs");
  });
});

describe("FileTreePanel group selection", () => {
  afterEach(() => {
    cleanup();
    calls.openFile.mockReset();
    calls.requestDelete.mockReset();
  });

  const TREE: FileTreeNode = {
    name: "Notes",
    type: "folder",
    children: ["a.md", "b.md", "c.md", "d.md"].map((name) => ({ name, type: "file" as const })),
  };
  const rowOf = (name: string) => screen.getByRole("button", { name });
  const pressed = () =>
    [...document.querySelectorAll<HTMLElement>("[data-tree-path][aria-pressed='true']")].map(
      (row) => row.dataset.treePath,
    );

  it("toggles a row into the group with Ctrl or ⌘ and opens nothing", async () => {
    await renderPanel(TREE);
    fireEvent.click(rowOf("a.md"));
    expect(calls.openFile).toHaveBeenCalledWith("/a.md");
    calls.openFile.mockReset();
    fireEvent.click(rowOf("c.md"), { ctrlKey: true });
    fireEvent.click(rowOf("d.md"), { metaKey: true });
    expect(calls.openFile).not.toHaveBeenCalled();
    expect(pressed()).toEqual(["/a.md", "/c.md", "/d.md"]);
    fireEvent.click(rowOf("c.md"), { ctrlKey: true });
    expect(pressed()).toEqual(["/a.md", "/d.md"]);
  });

  it("selects the range from the anchor with Shift, and adds one with Ctrl+Shift", async () => {
    await renderPanel(TREE);
    fireEvent.click(rowOf("d.md"));
    fireEvent.click(rowOf("b.md"), { shiftKey: true });
    expect(pressed()).toEqual(["/b.md", "/c.md", "/d.md"]);
    expect(calls.workspace.selectedPath).toBe("/b.md");

    fireEvent.click(rowOf("a.md"), { ctrlKey: true });
    fireEvent.click(rowOf("a.md"), { ctrlKey: true });
    fireEvent.click(rowOf("a.md"));
    fireEvent.click(rowOf("b.md"), { shiftKey: true, ctrlKey: true });
    expect(pressed()).toEqual(["/a.md", "/b.md"]);
  });

  it("keeps the group for a right-click inside it, and selects one row outside it", async () => {
    await renderPanel(TREE);
    fireEvent.click(rowOf("a.md"));
    fireEvent.click(rowOf("b.md"), { shiftKey: true });
    fireEvent.contextMenu(rowOf("a.md"));
    expect(pressed()).toEqual(["/a.md", "/b.md"]);
    expect(calls.workspace.contextMenu?.path).toBe("/a.md");

    fireEvent.contextMenu(rowOf("d.md"));
    expect(pressed()).toEqual(["/d.md"]);
  });

  it("moves with the arrows, extends with Shift, selects all, clears, and deletes the group", async () => {
    await renderPanel(TREE);
    fireEvent.click(rowOf("a.md"));
    fireEvent.keyDown(rowOf("a.md"), { key: "ArrowDown" });
    expect(pressed()).toEqual(["/b.md"]);
    expect(document.activeElement).toBe(rowOf("b.md"));
    fireEvent.keyDown(rowOf("b.md"), { key: "ArrowDown", shiftKey: true });
    expect(pressed()).toEqual(["/b.md", "/c.md"]);

    fireEvent.keyDown(rowOf("c.md"), { key: "Delete" });
    expect(calls.requestDelete).toHaveBeenCalledWith(["/b.md", "/c.md"]);

    fireEvent.keyDown(rowOf("c.md"), { key: "a", ctrlKey: true });
    expect(pressed()).toEqual(["/a.md", "/b.md", "/c.md", "/d.md"]);
    fireEvent.keyDown(rowOf("c.md"), { key: "Escape" });
    expect(pressed()).toEqual(["/c.md"]);
  });

  it("clears the folder drop highlight when a drag leaves the tree or ends outside it", async () => {
    const folders: FileTreeNode = {
      name: "Notes",
      type: "folder",
      children: [{ name: "photos", type: "folder", children: [] }],
    };
    await renderPanel(folders);
    const nav = screen.getByRole("navigation");
    const folderRow = rowOf("photos");

    fireEvent.dragOver(folderRow, { dataTransfer: { dropEffect: "" } });
    expect(calls.workspace.dropTargetPath).toBe("/photos");

    // Moving between rows inside the tree keeps the target; leaving the tree clears it.
    const innerLeave = new Event("dragleave", { bubbles: true });
    Object.defineProperty(innerLeave, "relatedTarget", { value: folderRow });
    fireEvent(nav, innerLeave);
    expect(calls.workspace.dropTargetPath).toBe("/photos");
    const outerLeave = new Event("dragleave", { bubbles: true });
    Object.defineProperty(outerLeave, "relatedTarget", { value: null });
    fireEvent(nav, outerLeave);
    expect(calls.workspace.dropTargetPath).toBeNull();

    // A missed dragleave (e.g. external drag cancelled off-window) clears on pointer activity.
    fireEvent.dragOver(folderRow, { dataTransfer: { dropEffect: "" } });
    expect(calls.workspace.dropTargetPath).toBe("/photos");
    fireEvent.pointerMove(window, { buttons: 0 });
    expect(calls.workspace.dropTargetPath).toBeNull();

    fireEvent.dragOver(folderRow, { dataTransfer: { dropEffect: "" } });
    expect(calls.workspace.dropTargetPath).toBe("/photos");
    fireEvent.dragEnd(window);
    expect(calls.workspace.dropTargetPath).toBeNull();
  });
});
