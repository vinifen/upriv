/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement, useReducer } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultWorkspaceState,
  vaultWorkspaceReducer,
  type FileTreeNode,
  type UnclaimedFileItem,
  type UnclaimedSummary,
  type VaultWorkspaceState,
} from "@upriv/shared";
import {
  useExplorerProblems,
  useExplorerSearch,
  useExplorerSearchResults,
  type FileDeleteWork,
  type VaultUnclaimed,
} from "@upriv/shared/react";
import { createAsyncVaultFileSystemService, seedVaultFileTree } from "@upriv/shared/testing";
import { I18nProvider } from "@/i18n";
import { pressStop } from "@/lib/tests/pressStop";
import type { FileManagerApi } from "../../hooks/useVaultFileManager";
import { FileTreePanel, FileWorkBars } from "../FileTreePanel";

if (typeof window.matchMedia !== "function") {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: () => ({
      matches: true,
      media: "",
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

const BROKEN: FileTreeNode = {
  name: "Notes",
  type: "folder",
  children: [
    {
      name: "docs",
      type: "folder",
      children: [
        { name: "gone.pdf", type: "file", problem: "missing" },
        { name: "fine.md", type: "file" },
      ],
    },
    { name: "bad.bin", type: "file", problem: "damaged" },
    { name: "plan.md", type: "file" },
  ],
};
const HEALTHY: FileTreeNode = {
  name: "Notes",
  type: "folder",
  children: [{ name: "plan.md", type: "file" }],
};
const NOTHING: ReadonlySet<string> = new Set();
const FS = createAsyncVaultFileSystemService();

/** How many files of `tree` core would count as unreadable. */
function problemCount(node: FileTreeNode): number {
  if (node.type === "file") return node.problem ? 1 : 0;
  return (node.children ?? []).reduce((sum, child) => sum + problemCount(child), 0);
}

let latest = createDefaultWorkspaceState();

function unclaimedWith(summary: UnclaimedSummary | null, show = vi.fn()): VaultUnclaimed {
  return {
    summary,
    open: false,
    show,
    working: NOTHING,
    putBack: async () => null,
    remove: async () => false,
  };
}

interface Deletes {
  work: FileDeleteWork | null;
  stop: () => void;
}

const NO_DELETES: Deletes = { work: null, stop: () => {} };

function Panel({
  tree,
  unclaimed,
  deletes,
  workspace: initial,
}: {
  tree: FileTreeNode;
  unclaimed: VaultUnclaimed;
  deletes: Deletes;
  workspace: VaultWorkspaceState;
}) {
  const [workspace, dispatch] = useReducer(vaultWorkspaceReducer, initial);
  latest = workspace;
  const explorerSearch = useExplorerSearch(workspace, dispatch);
  const explorerProblems = useExplorerProblems(
    FS,
    "notes",
    problemCount(tree),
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
    tree,
    displayTree: tree,
    treeStatus: "ready",
    workspace,
    dispatch,
    explorerSearch,
    explorerProblems,
    searchResults,
    failedFolders: NOTHING,
    retryFolder: () => undefined,
    unclaimed,
    deleteWork: deletes.work,
    stopDeletes: deletes.stop,
    folderPresence: null,
    pendingImportPaths: NOTHING,
    processingImportPaths: NOTHING,
  } as unknown as FileManagerApi;
  return createElement(FileTreePanel, { fm, splitPercent: 30, layout: "row" });
}

async function renderPanel(
  tree: FileTreeNode,
  unclaimed: VaultUnclaimed = unclaimedWith(null),
  deletes: Deletes = NO_DELETES,
) {
  seedVaultFileTree("notes", tree);
  render(
    createElement(I18nProvider, {
      locale: "en",
      children: createElement(Panel, {
        tree,
        unclaimed,
        deletes,
        workspace: createDefaultWorkspaceState(),
      }),
    }),
  );
  await screen.findByRole("button", { name: "Find files and folders" });
}

/** A row by the start of its name: a marked row also names its mark. */
const row = (name: string) => screen.queryByRole("button", { name: new RegExp(`^${name}`) });

describe("FileTreePanel files that cannot be read", () => {
  afterEach(cleanup);

  it("shows no bar and no mark while every file reads", async () => {
    await renderPanel(HEALTHY);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("img", { name: "Damaged" })).toBeNull();
  });

  it("counts them and marks each file and the folder above it", async () => {
    await renderPanel(BROKEN);
    expect((await screen.findByRole("status")).textContent).toContain("2 file(s) can't be read.");
    expect(screen.getByRole("img", { name: "Damaged" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Holds files that can't be read" })).toBeTruthy();
  });

  it("shows only them, opening their folders, and every file again after", async () => {
    await renderPanel(BROKEN);
    fireEvent.click(await screen.findByRole("button", { name: "Show" }));
    await waitFor(() => expect(row("gone.pdf")).not.toBeNull());
    expect(row("bad.bin")).not.toBeNull();
    expect(row("docs")).not.toBeNull();
    expect(row("plan.md")).toBeNull();
    expect(row("fine.md")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Showing only the 2 file(s)");

    fireEvent.click(screen.getByRole("button", { name: "Show all files" }));
    await waitFor(() => expect(row("plan.md")).not.toBeNull());
    // The folder that held one stays open, so the file is still easy to find.
    expect(row("fine.md")).not.toBeNull();
    expect(latest.expandedPaths).toContain("/docs");
  });

  it("ends when the search bar opens", async () => {
    await renderPanel(BROKEN);
    fireEvent.click(await screen.findByRole("button", { name: "Show" }));
    await waitFor(() => expect(row("plan.md")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Find files and folders" }));
    await waitFor(() => expect(row("plan.md")).not.toBeNull());
    expect(screen.getByRole("button", { name: "Show" })).toBeTruthy();
  });
});

describe("FileTreePanel unclaimed data", () => {
  afterEach(cleanup);

  const file = (name: string): UnclaimedFileItem => ({
    name,
    size: 300,
    foundAt: 1,
    file: { path: `/${name}.txt`, size: 6, modifiedAt: 1, currentModifiedAt: null },
  });

  it("counts the files and opens the review", async () => {
    const show = vi.fn();
    await renderPanel(
      HEALTHY,
      unclaimedWith({ files: [file("a"), file("b")], pieces: [], pieceBytes: 0 }, show),
    );
    expect(screen.getByRole("status").textContent).toContain("2 unclaimed file(s).");
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(show).toHaveBeenCalledWith(true);
  });

  it("gives the size when only pieces are unclaimed", async () => {
    await renderPanel(
      HEALTHY,
      unclaimedWith({
        files: [],
        pieces: [{ name: "p.blob", size: 2048, foundAt: 1, file: null }],
        pieceBytes: 2048,
      }),
    );
    expect(screen.getByRole("status").textContent).toContain(
      "2.0 kB of unclaimed data that can't be read.",
    );
  });
});

describe("FileTreePanel deletes", () => {
  afterEach(cleanup);

  const work = (patch: Partial<FileDeleteWork> = {}): FileDeleteWork => ({
    requestedAt: Date.now() - 3_000,
    startedAt: Date.now() - 2_000,
    stoppable: true,
    stoppingSince: null,
    ...patch,
  });

  it("stacks independent import and delete controls, including while an import stops", async () => {
    const stopImports = vi.fn();
    const stopDeletes = vi.fn();
    const startedAt = Date.now() - 3_000;
    const bars = (stoppingSince: number | null, deleteWork: FileDeleteWork | null) =>
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(FileWorkBars, {
          fm: {
            importWork: { startedAt, stoppingSince },
            deleteWork,
            stopImports,
            stopDeletes,
          } as unknown as FileManagerApi,
        }),
      });
    const { rerender } = render(bars(null, work({ startedAt: null })));
    const [deletion, importing] = await screen.findAllByRole("status");
    expect(deletion.textContent).toContain("Queued…");
    expect(importing.textContent).toContain("Importing files…");
    expect(within(importing).getByLabelText(/^Running for/)).toBeTruthy();
    pressStop(within(importing).getByRole("button", { name: "Stop" }));
    expect(stopImports).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();

    rerender(bars(Date.now() - 2000, work()));
    expect(screen.getAllByRole("status")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Stopping…" }).hasAttribute("disabled")).toBe(true);
    pressStop(screen.getByRole("button", { name: "Stop" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete now" }));
    expect(stopDeletes).toHaveBeenCalledOnce();
    expect(stopImports).toHaveBeenCalledOnce();
    rerender(bars(null, null));
    expect(screen.getByRole("status").textContent).toContain("Importing files…");
  });

  it("does not flash the import line for a quick import", async () => {
    const fm = {
      deleteWork: work(),
      importWork: { startedAt: Date.now(), stoppingSince: null },
    } as unknown as FileManagerApi;
    render(
      createElement(I18nProvider, { locale: "en", children: createElement(FileWorkBars, { fm }) }),
    );
    await screen.findByText("Deleting files…");
    expect(screen.queryByText("Importing files…")).toBeNull();
  });

  it("shows nothing for a delete that has run less than a second", async () => {
    await renderPanel(HEALTHY, unclaimedWith(null), {
      work: work({ requestedAt: Date.now(), startedAt: Date.now() }),
      stop: vi.fn(),
    });
    expect(screen.queryByText("Deleting files…")).toBeNull();
  });

  it("says Deleting files… with how long it has run, and asks before stopping the deletes", async () => {
    const stop = vi.fn();
    await renderPanel(HEALTHY, unclaimedWith(null), { work: work(), stop });
    const line = screen.getByRole("status");
    expect(line.className).toContain("flex-wrap");
    expect(line.textContent).toContain("Deleting files…");
    expect(within(line).getByText("Deleting files…").className).toContain("truncate");
    expect(within(line).getByLabelText(/^Running for/)).toBeTruthy();
    pressStop(within(line).getByRole("button", { name: "Stop" }));
    expect(stop).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Delete these files now?");
    expect(dialog.textContent).toContain("What has not been overwritten yet is deleted as it is.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete now" }));
    expect(stop).toHaveBeenCalledOnce();
  });

  it("says Queued while the delete waits for its lane, and Stopping… with a single clock once asked", async () => {
    await renderPanel(HEALTHY, unclaimedWith(null), {
      work: work({ startedAt: null }),
      stop: vi.fn(),
    });
    expect(screen.getByRole("status").textContent).toContain("Queued…");
    expect(screen.queryByLabelText(/^Running for/)).toBeNull();
    cleanup();

    await renderPanel(HEALTHY, unclaimedWith(null), {
      work: work({ stoppingSince: Date.now() - 2_000 }),
      stop: vi.fn(),
    });
    const line = screen.getByRole("status");
    expect(within(line).getAllByLabelText(/^Running for/)).toHaveLength(1);
    const stopping = within(line).getByRole("button", { name: "Stopping…" }) as HTMLButtonElement;
    expect(stopping.disabled).toBe(true);
  });

  it("disables Stop in the delete's last step", async () => {
    await renderPanel(HEALTHY, unclaimedWith(null), {
      work: work({ stoppable: false }),
      stop: vi.fn(),
    });
    const button = screen.getByRole("button", { name: "Stop" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toBe("It can't stop now: it is finishing.");
  });
});
