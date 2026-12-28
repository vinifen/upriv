/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, useLayoutEffect, useReducer } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultWorkspaceState,
  serializeWorkspaceSnapshot,
  vaultWorkspaceReducer,
  workspaceSnapshotFromState,
  type FileTreeNode,
  type VaultWorkspaceState,
} from "@upriv/shared";
import {
  useExplorerProblems,
  useExplorerSearch,
  useExplorerSearchResults,
  type VaultUnclaimed,
} from "@upriv/shared/react";
import { createAsyncVaultFileSystemService, seedVaultFileTree } from "@upriv/shared/testing";
import { I18nProvider } from "@/i18n";
import type { FileManagerApi } from "../../hooks/useVaultFileManager";
import { FileTreePanel } from "../FileTreePanel";

const TREE: FileTreeNode = {
  name: "Notes",
  type: "folder",
  children: [
    { name: "docs", type: "folder", children: [{ name: "plan-b.md", type: "file" }] },
    { name: "plan.md", type: "file" },
    { name: "report.md", type: "file" },
  ],
};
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

const commitRename = vi.fn();
let latest = createDefaultWorkspaceState();
/** The file the layout would save right now. */
const savedLayout = () => serializeWorkspaceSnapshot(workspaceSnapshotFromState(latest));

interface PanelProps {
  workspace: VaultWorkspaceState;
  /** Open the search as soon as the panel is on screen, before its effects ran. */
  openAtOnce?: boolean;
}

function Panel({ workspace: initial, openAtOnce = false }: PanelProps) {
  const [workspace, dispatch] = useReducer(vaultWorkspaceReducer, initial);
  latest = workspace;
  const explorerSearch = useExplorerSearch(workspace, dispatch);
  const { show } = explorerSearch;
  useLayoutEffect(() => {
    if (openAtOnce) show(true);
  }, [openAtOnce, show]);
  const explorerProblems = useExplorerProblems(
    FS,
    "notes",
    0,
    workspace,
    dispatch,
    explorerSearch.show,
  );
  const searchResults = useExplorerSearchResults(
    FS,
    "notes",
    workspace.explorerSearchQuery,
    workspace.treeRevision,
  );
  const fm = {
    vaultId: "notes",
    tree: TREE,
    displayTree: TREE,
    treeStatus: "ready",
    workspace,
    dispatch,
    explorerSearch,
    explorerProblems,
    searchResults,
    failedFolders: NOTHING,
    retryFolder: () => undefined,
    unclaimed: NO_UNCLAIMED,
    folderPresence: null,
    pendingImportPaths: NOTHING,
    processingImportPaths: NOTHING,
    commitRename,
  } as unknown as FileManagerApi;
  return createElement(FileTreePanel, { fm, splitPercent: 30, layout: "row" });
}

const TOGGLE = { name: "Find files and folders" };

/** Resolves once the strings have loaded. */
async function renderPanel(patch: Partial<VaultWorkspaceState> = {}) {
  render(
    createElement(I18nProvider, {
      locale: "en",
      children: createElement(Panel, {
        workspace: { ...createDefaultWorkspaceState(), ...patch },
      }),
    }),
  );
  await screen.findByRole("button", TOGGLE);
}

const TOGGLE_AT_WORK = { name: "Find files and folders (search is on)" };

const toggle = () => screen.getByRole("button", TOGGLE);
const field = () => screen.queryByRole<HTMLInputElement>("textbox", { name: "Find files…" });
const row = (name: string) => screen.queryByRole("button", { name });

describe("FileTreePanel search", () => {
  beforeEach(() => seedVaultFileTree("notes", TREE));
  afterEach(cleanup);

  it("starts closed, with the button after the label and apart from the other four", async () => {
    await renderPanel();
    expect(field()).toBeNull();
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    const searchSlot = toggle().parentElement;
    expect(searchSlot?.previousElementSibling?.getAttribute("aria-label")).toBe("Hide explorer");
    expect(searchSlot?.nextElementSibling?.querySelectorAll("button")).toHaveLength(4);
  });

  it("opens from a hidden explorer, ready to type", async () => {
    let open: ((open: boolean) => void) | null = null;
    function Opener({ workspace: initial }: { workspace: VaultWorkspaceState }) {
      const [workspace, dispatch] = useReducer(vaultWorkspaceReducer, initial);
      const explorerSearch = useExplorerSearch(workspace, dispatch);
      const explorerProblems = useExplorerProblems(
        FS,
        "notes",
        0,
        workspace,
        dispatch,
        explorerSearch.show,
      );
      open = explorerSearch.show;
      if (workspace.explorerCollapsed) return null;
      const fm = {
        vaultId: "notes",
        tree: TREE,
        displayTree: TREE,
        treeStatus: "ready",
        workspace,
        dispatch,
        explorerSearch,
        explorerProblems,
        searchResults: {
          tree: null,
          truncated: false,
          pending: false,
          failed: false,
          retry: () => {},
        },
        failedFolders: NOTHING,
        retryFolder: () => undefined,
        unclaimed: NO_UNCLAIMED,
        folderPresence: null,
        pendingImportPaths: NOTHING,
        processingImportPaths: NOTHING,
      } as unknown as FileManagerApi;
      return createElement(FileTreePanel, { fm, splitPercent: 30, layout: "row" });
    }
    render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(Opener, {
          workspace: { ...createDefaultWorkspaceState(), explorerCollapsed: true },
        }),
      }),
    );
    await waitFor(() => expect(open).not.toBeNull());
    act(() => open?.(true));
    await waitFor(() => expect(field()).not.toBeNull());
    expect(document.activeElement).toBe(field());
  });

  it("opens from the button, ready to type", async () => {
    await renderPanel();
    fireEvent.click(toggle());
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(field());
  });

  it("is ready to type when opened the moment the explorer appears", async () => {
    render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(Panel, {
          workspace: createDefaultWorkspaceState(),
          openAtOnce: true,
        }),
      }),
    );
    await waitFor(() => expect(field()).not.toBeNull());
    expect(document.activeElement).toBe(field());
  });

  it("leaves focus alone when the layout restores it open", async () => {
    await renderPanel({ explorerSearchOpen: true });
    expect(field()).not.toBeNull();
    expect(document.activeElement).not.toBe(field());
  });

  it("keeps filtering with the bar closed, and the button says so", async () => {
    await renderPanel({ explorerSearchOpen: true });
    fireEvent.change(field()!, { target: { value: "plan" } });
    await waitFor(() => expect(row("plan.md")).not.toBeNull());
    expect(row("report.md")).toBeNull();

    fireEvent.click(toggle());
    expect(field()).toBeNull();
    expect(row("report.md")).toBeNull();
    expect(row("plan.md")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", TOGGLE_AT_WORK));
    expect(field()?.value).toBe("plan");
  });

  it("restores a saved search, closed bar included", async () => {
    render(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(Panel, {
          workspace: { ...createDefaultWorkspaceState(), explorerSearchQuery: "plan" },
        }),
      }),
    );
    await screen.findByRole("button", TOGGLE_AT_WORK);
    await waitFor(() => expect(row("plan.md")).not.toBeNull());
    expect(row("report.md")).toBeNull();
  });

  it("shows every row again once the text is cleared", async () => {
    await renderPanel({ explorerSearchOpen: true, explorerSearchQuery: "plan" });
    await waitFor(() => expect(row("report.md")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    await waitFor(() => expect(row("report.md")).not.toBeNull());
  });

  it("collapses a folder in the results and opens it again, saving no folder", async () => {
    await renderPanel({ explorerSearchOpen: true, explorerSearchQuery: "plan" });
    await waitFor(() => expect(row("plan-b.md")).not.toBeNull());
    const expanded = JSON.parse(savedLayout()).expanded_paths;

    fireEvent.click(row("docs")!);
    expect(row("plan-b.md")).toBeNull();
    expect(row("plan.md")).not.toBeNull();
    // The click selects the folder; the folders saved stay as they were.
    expect(JSON.parse(savedLayout())).toMatchObject({
      expanded_paths: expanded,
      selected_path: "/docs",
    });

    fireEvent.click(row("docs")!);
    expect(row("plan-b.md")).not.toBeNull();
    expect(JSON.parse(savedLayout()).expanded_paths).toEqual(expanded);
  });

  it("leaves the saved folders as they were once the search ends", async () => {
    await renderPanel({
      explorerSearchOpen: true,
      explorerSearchQuery: "plan",
      expandedPaths: ["/", "/docs"],
    });
    await waitFor(() => expect(row("plan-b.md")).not.toBeNull());
    fireEvent.click(row("docs")!);
    expect(row("plan-b.md")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    await waitFor(() => expect(row("report.md")).not.toBeNull());
    expect(row("plan-b.md")).not.toBeNull();
  });

  it("opens every folder again for a new search", async () => {
    await renderPanel({ explorerSearchOpen: true, explorerSearchQuery: "plan" });
    await waitFor(() => expect(row("plan-b.md")).not.toBeNull());
    fireEvent.click(row("docs")!);
    expect(row("plan-b.md")).toBeNull();

    fireEvent.change(field()!, { target: { value: "plan-" } });
    await waitFor(() => expect(row("plan-b.md")).not.toBeNull());
  });

  it("keeps a collapsed folder collapsed while the bar closes and opens", async () => {
    await renderPanel({ explorerSearchOpen: true, explorerSearchQuery: "plan" });
    await waitFor(() => expect(row("plan-b.md")).not.toBeNull());
    fireEvent.click(row("docs")!);

    fireEvent.click(toggle());
    expect(row("plan-b.md")).toBeNull();
    fireEvent.click(screen.getByRole("button", TOGGLE_AT_WORK));
    expect(row("plan-b.md")).toBeNull();
  });

  it("saves a folder toggled with no search running", async () => {
    await renderPanel();
    const layout = savedLayout();
    fireEvent.click(row("docs")!);
    expect(row("plan-b.md")).not.toBeNull();
    expect(savedLayout()).not.toBe(layout);
  });

  it("keeps a row being renamed that does not match", async () => {
    await renderPanel({
      explorerSearchOpen: true,
      explorerSearchQuery: "plan",
      renamingPath: "/report.md",
    });
    expect(await screen.findByDisplayValue("report.md")).not.toBeNull();
  });

  it("clears on the first Escape and closes on the next", async () => {
    await renderPanel({ explorerSearchOpen: true });
    fireEvent.change(field()!, { target: { value: "plan" } });
    fireEvent.keyDown(field()!, { key: "Escape" });
    expect(field()?.value).toBe("");

    fireEvent.keyDown(field()!, { key: "Escape" });
    expect(field()).toBeNull();
  });
});

describe("FileTreePanel name field", () => {
  beforeEach(() => seedVaultFileTree("notes", TREE));
  afterEach(() => {
    cleanup();
    commitRename.mockClear();
  });

  it.each([
    ["a new file", true, "report.md", "/report.md", "nota.md"],
    ["a file renamed", false, "report", "/report.md", "nota"],
  ])(
    "selects what typing replaces in the field of %s",
    async (_case, namingNewFile, over, path, name) => {
      await renderPanel({ renamingPath: "/report.md", namingNewFile });
      const input = await screen.findByDisplayValue<HTMLInputElement>("report.md");
      expect(input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0)).toBe(over);
      fireEvent.change(input, { target: { value: "nota" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(commitRename.mock.calls).toEqual([[path, name, namingNewFile]]);
    },
  );

  it("moves no cursor when the field of a new file is left without Enter", async () => {
    await renderPanel({ renamingPath: "/report.md", namingNewFile: true });
    fireEvent.blur(await screen.findByDisplayValue("report.md"));
    expect(commitRename.mock.calls).toEqual([["/report.md", "report.md", false]]);
  });
});
