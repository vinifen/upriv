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
  type VaultHeld,
} from "@upriv/shared/react";
import { createAsyncVaultFileSystemService } from "@upriv/shared/testing";
import { I18nProvider } from "@/i18n";
import type { FileManagerApi } from "../../hooks/useVaultFileManager";
import { FileTreePanel } from "../FileTreePanel";

const NOTHING: ReadonlySet<string> = new Set();
const FS = createAsyncVaultFileSystemService();
const NO_HELD: VaultHeld = {
  summary: null,
  open: false,
  show: () => undefined,
  working: NOTHING,
  restore: async () => null,
  remove: async () => false,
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
    held: NO_HELD,
    folderPresence: null,
    pendingImportPaths: NOTHING,
    processingImportPaths: NOTHING,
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
