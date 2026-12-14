/** @vitest-environment jsdom */
import { act, renderHook as renderReactHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultWorkspaceState,
  serializeWorkspaceSnapshot,
  workspaceSnapshotFromState,
  type VaultFileSystemService,
  type VaultListItem,
  type VaultWorkspaceAction,
  type VaultWorkspaceState,
} from "@upriv/shared";
import {
  FileManagerProvider,
  useFileManager,
  useWorkspacePersistence,
  WORKSPACE_WRITE_DELAY_MS,
} from "@upriv/shared/react";

function renderHook<Result, Props>(
  hook: (props: Props) => Result,
  options?: { initialProps: Props },
  fs = stubFs(),
) {
  return renderReactHook(hook, {
    ...options,
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(FileManagerProvider, { fs, children }),
  });
}

function stubFs(overrides: Partial<VaultFileSystemService> = {}): VaultFileSystemService {
  return {
    resetSession: () => undefined,
    getTreeRevision: async () => 0,
    listFolders: async () => ({ revision: 0, problems: 0, folders: [] }),
    searchTree: async () => ({
      revision: 0,
      tree: { name: "", type: "folder", children: [] },
      truncated: false,
    }),
    listProblems: async () => [],
    statPaths: async (_vaultId, paths) =>
      new Map(paths.map((path) => [path, path === "/a.md" ? "file" : null])),
    getFileContent: async () => null,
    isFileEditable: () => true,
    isFileViewable: () => true,
    isFileImage: () => false,
    readsByRange: () => false,
    readRange: async () => new Uint8Array(),
    setFileContent: async () => 1,
    createFile: async () => null,
    importFile: async () => null,
    importFileFromBytes: async () => null,
    importFileFromOsPath: async () => null,
    importRoom: async () => null,
    createFolder: async () => null,
    ensureFolder: async () => null,
    renamePath: async () => null,
    deletePaths: async () => "failed",
    movePaths: async () => [],
    osPath: async () => {
      throw new Error("osPath not stubbed");
    },
    sendToFolder: async () => 0,
    removeFromFolder: async () => ({ removed: 0, kept: 0 }),
    syncPlainFolder: async () => undefined,
    getUnclaimed: async () => [],
    putBackUnclaimed: async () => ({ paths: [], revision: 0 }),
    deleteUnclaimed: async () => ({ revision: 0, stopped: false }),
    copyText: async () => undefined,
    previewFits: async () => ({ fits: true, size: 0, stamp: "" }),
    languageFromPath: () => "text",
    ...overrides,
  };
}

function hydrateCalls(dispatch: { mock: { calls: unknown[][] } }): VaultWorkspaceAction[] {
  return dispatch.mock.calls
    .map((call) => call[0] as VaultWorkspaceAction)
    .filter((action) => action.type === "hydrate_persisted");
}

/** Applies a layout change on fake timers and runs out the write delay. */
async function changePastWriteDelay(change: () => void): Promise<void> {
  vi.useFakeTimers();
  change();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(WORKSPACE_WRITE_DELAY_MS);
  });
  vi.useRealTimers();
}

describe("useWorkspacePersistence", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("restores a disk snapshot onto a cold-open layout", async () => {
    const empty = createDefaultWorkspaceState();
    const loaded = {
      ...empty,
      openTabs: ["/a.md"],
      activeTabPath: "/a.md",
      selectedPath: "/a.md",
    };
    const fs = stubFs({
      getFileContent: async () => ({
        language: "text",
        content: serializeWorkspaceSnapshot(workspaceSnapshotFromState(loaded)),
      }),
    });
    const dispatch = vi.fn();
    renderHook(() => useWorkspacePersistence({ vaultId: "notes", workspace: empty, fs, dispatch }));

    await waitFor(() => {
      expect(hydrateCalls(dispatch)).toHaveLength(1);
    });
    expect(hydrateCalls(dispatch)[0]).toMatchObject({
      type: "hydrate_persisted",
      openTabs: ["/a.md"],
      activeTabPath: "/a.md",
    });
  });

  it("restores saved tabs when the explorer is hidden during the load", async () => {
    const empty = createDefaultWorkspaceState();
    const hidden = { ...empty, explorerCollapsed: true };
    const loaded = {
      ...empty,
      openTabs: ["/a.md"],
      activeTabPath: "/a.md",
      selectedPath: "/a.md",
    };
    let resolveRead: (value: { content: string; language: "text" }) => void = () => undefined;
    const setFileContent = vi.fn(async () => 1);
    const fs = stubFs({
      getFileContent: () =>
        new Promise<{ content: string; language: "text" }>((resolve) => {
          resolveRead = resolve;
        }),
      setFileContent,
    });
    const dispatch = vi.fn();
    const { rerender } = renderHook(
      (props: { workspace: VaultWorkspaceState }) =>
        useWorkspacePersistence({
          vaultId: "notes",
          workspace: props.workspace,
          fs,
          dispatch,
        }),
      { initialProps: { workspace: empty } },
    );
    vi.useFakeTimers();
    rerender({ workspace: hidden });
    await act(async () => {
      resolveRead({
        language: "text",
        content: serializeWorkspaceSnapshot(workspaceSnapshotFromState(loaded)),
      });
    });
    // The load must not schedule a write of the layout it replaced.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WORKSPACE_WRITE_DELAY_MS);
    });
    vi.useRealTimers();
    expect(hydrateCalls(dispatch)).toHaveLength(1);
    expect(hydrateCalls(dispatch)[0]).toMatchObject({
      openTabs: ["/a.md"],
      explorerCollapsed: true,
    });
    expect(setFileContent).not.toHaveBeenCalled();
  });

  it("does not close an opened tab when dispatch identity changes mid-load", async () => {
    let resolveRead: (value: { content: string; language: "text" }) => void = () => undefined;
    const getFileContent = vi.fn(
      () =>
        new Promise<{ content: string; language: "text" }>((resolve) => {
          resolveRead = resolve;
        }),
    );
    const fs = stubFs({
      getFileContent: getFileContent as VaultFileSystemService["getFileContent"],
    });
    const dispatch = vi.fn();
    const empty = createDefaultWorkspaceState();
    const opened: VaultWorkspaceState = {
      ...empty,
      openTabs: ["/a.md"],
      activeTabPath: "/a.md",
      selectedPath: "/a.md",
    };

    const { rerender } = renderHook(
      (props: { workspace: VaultWorkspaceState; dispatch: typeof dispatch }) =>
        useWorkspacePersistence({
          vaultId: "teste",
          workspace: props.workspace,
          fs,
          dispatch: props.dispatch,
        }),
      { initialProps: { workspace: empty, dispatch } },
    );

    const dispatch2 = vi.fn();
    rerender({ workspace: opened, dispatch: dispatch2 });

    await act(async () => {
      resolveRead({
        language: "text",
        content: serializeWorkspaceSnapshot(workspaceSnapshotFromState(empty)),
      });
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(getFileContent.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(getFileContent.mock.calls.length).toBeLessThanOrEqual(2);
    expect(hydrateCalls(dispatch)).toHaveLength(0);
    expect(hydrateCalls(dispatch2)).toHaveLength(0);
  });

  it("does not write layout while a drop target is highlighted", async () => {
    const setFileContent = vi.fn(async () => 1);
    const getFileContent = vi.fn(async () => null);
    const fs = stubFs({ setFileContent, getFileContent });
    const empty = createDefaultWorkspaceState();
    const { rerender } = renderHook(
      (props: { workspace: VaultWorkspaceState }) =>
        useWorkspacePersistence({
          vaultId: "notes",
          workspace: props.workspace,
          fs,
          dispatch: vi.fn(),
        }),
      { initialProps: { workspace: empty } },
    );

    await waitFor(() => expect(getFileContent).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    setFileContent.mockClear();

    await changePastWriteDelay(() =>
      rerender({
        workspace: { ...empty, dropTargetPath: "/photos", expandedPaths: ["/", "/photos"] },
      }),
    );
    expect(setFileContent).not.toHaveBeenCalled();

    await changePastWriteDelay(() =>
      rerender({
        workspace: { ...empty, dropTargetPath: null, expandedPaths: ["/", "/photos"] },
      }),
    );
    await waitFor(() => expect(setFileContent).toHaveBeenCalled());
  });

  it("writes a burst of search keys once, with the last query", async () => {
    const setFileContent = vi.fn<VaultFileSystemService["setFileContent"]>(async () => 1);
    const getFileContent = vi.fn(async () => null);
    const fs = stubFs({ setFileContent, getFileContent });
    const empty = createDefaultWorkspaceState();
    const { rerender } = renderHook(
      (props: { workspace: VaultWorkspaceState }) =>
        useWorkspacePersistence({
          vaultId: "notes",
          workspace: props.workspace,
          fs,
          dispatch: vi.fn(),
        }),
      { initialProps: { workspace: empty } },
    );
    await waitFor(() => expect(getFileContent).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    setFileContent.mockClear();

    vi.useFakeTimers();
    for (const searchQuery of ["p", "pa", "pas", "pass"]) {
      rerender({ workspace: { ...empty, fileStates: { "/a.md": { searchQuery } } } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(WORKSPACE_WRITE_DELAY_MS - 1);
      });
    }
    expect(setFileContent).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WORKSPACE_WRITE_DELAY_MS * 2);
    });
    vi.useRealTimers();
    await waitFor(() => expect(setFileContent).toHaveBeenCalled());
    expect(setFileContent).toHaveBeenCalledTimes(1);
    expect(setFileContent.mock.calls[0]?.[2]).toContain('"search_query": "pass"');
  });

  it("writes explorerCollapsed when the explorer is hidden", async () => {
    const setFileContent = vi.fn<VaultFileSystemService["setFileContent"]>(async () => 1);
    const getFileContent = vi.fn(async () => null);
    const fs = stubFs({ setFileContent, getFileContent });
    const empty = createDefaultWorkspaceState();
    const { rerender } = renderHook(
      (props: { workspace: VaultWorkspaceState }) =>
        useWorkspacePersistence({
          vaultId: "notes",
          workspace: props.workspace,
          fs,
          dispatch: vi.fn(),
        }),
      { initialProps: { workspace: empty } },
    );

    await waitFor(() => expect(getFileContent).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    setFileContent.mockClear();

    await changePastWriteDelay(() =>
      rerender({ workspace: { ...empty, explorerCollapsed: true } }),
    );
    await waitFor(() => expect(setFileContent).toHaveBeenCalled());
    const written = setFileContent.mock.calls.at(-1)?.[2] ?? "";
    expect(written).toContain('"explorer_collapsed": true');
  });

  it.each<[string, Partial<VaultWorkspaceState>, string]>([
    [
      "a file's view",
      { fileStates: { "/a.md": { markdownView: "source" } } },
      '"markdown_view": "source"',
    ],
    [
      "a file's outline",
      { fileStates: { "/a.md": { markdownOutlineOpen: false } } },
      '"markdown_outline_open": false',
    ],
    [
      "a file's outline width",
      { fileStates: { "/a.md": { markdownOutlineWidth: 260 } } },
      '"markdown_outline_width": 260',
    ],
    ["a file's word wrap", { fileStates: { "/a.md": { wordWrap: false } } }, '"word_wrap": false'],
    ["the explorer split", { treeSplitPercent: 35 }, '"tree_split_percent": 35'],
    ["the explorer search bar", { explorerSearchOpen: true }, '"explorer_search_open": true'],
    [
      "the explorer search text",
      { explorerSearchQuery: "report" },
      '"explorer_search_query": "report"',
    ],
  ])("writes %s when it changes", async (_label, change, expected) => {
    const setFileContent = vi.fn<VaultFileSystemService["setFileContent"]>(async () => 1);
    const getFileContent = vi.fn(async () => null);
    const fs = stubFs({ setFileContent, getFileContent });
    const empty = createDefaultWorkspaceState();
    const { rerender } = renderHook(
      (props: { workspace: VaultWorkspaceState }) =>
        useWorkspacePersistence({
          vaultId: "notes",
          workspace: props.workspace,
          fs,
          dispatch: vi.fn(),
        }),
      { initialProps: { workspace: empty } },
    );

    await waitFor(() => expect(getFileContent).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    setFileContent.mockClear();

    await changePastWriteDelay(() => rerender({ workspace: { ...empty, ...change } }));
    await waitFor(() => expect(setFileContent).toHaveBeenCalled());
    const written = setFileContent.mock.calls.at(-1)?.[2] ?? "";
    expect(written).toContain(expected);
  });

  it.each<[string, string]>([
    [
      "stale and unknown entries",
      JSON.stringify({
        format_version: 1,
        open_tabs: ["/gone.md"],
        active_tab_path: "/gone.md",
        expanded_paths: ["/", "/missing"],
        selected_path: "/gone.md",
        explorer_collapsed: false,
        explorer_search_open: false,
        explorer_search_query: "",
        files: { "/gone.md": { markdown_view: "source" }, "/a.md": { word_wrap: true } },
        leftover: true,
      }),
    ],
    ["a file it cannot read", "{ not json"],
  ])("writes the layout again, clean, when the file holds %s", async (_label, content) => {
    const setFileContent = vi.fn<VaultFileSystemService["setFileContent"]>(async () => 1);
    const fs = stubFs({
      setFileContent,
      getFileContent: async () => ({ language: "text", content }),
    });
    renderHook(() =>
      useWorkspacePersistence({
        vaultId: "notes",
        workspace: createDefaultWorkspaceState(),
        fs,
        dispatch: vi.fn(),
      }),
    );

    await waitFor(() => expect(setFileContent).toHaveBeenCalledTimes(1));
    expect(setFileContent.mock.calls[0]?.[2]).toBe(
      serializeWorkspaceSnapshot(workspaceSnapshotFromState(createDefaultWorkspaceState())),
    );
  });

  it("does not flush the empty layout while saved tabs are being checked", async () => {
    const content = '{"open_tabs":["/a.md"],"active_tab_path":"/a.md"}';
    const write = vi.fn(async () => 1);
    let finish: () => void = () => {};
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const statPaths = vi.fn(async () => {
      await pending;
      return new Map<string, "file">([["/a.md", "file"]]);
    });
    const fs = stubFs({
      getFileContent: async () => ({ language: "text", content }),
      statPaths,
      setFileContent: write,
    });
    const workspace = createDefaultWorkspaceState();
    const { result, unmount } = renderHook(
      () => {
        useWorkspacePersistence({ vaultId: "notes", workspace, fs, dispatch: vi.fn() });
        return useFileManager();
      },
      undefined,
      fs,
    );
    const vault = { id: "notes", displayName: "Notes", session: "open" } as VaultListItem;
    act(() => result.current.openFromVault(vault));
    await waitFor(() => expect(statPaths).toHaveBeenCalledOnce());
    const flush = result.current.flushWorkspaceSnapshot("notes");
    act(() => result.current.dismiss("notes"));
    unmount();
    finish();
    await flush;
    expect(write).not.toHaveBeenCalled();
  });

  it("keeps a newer layout byte-identical on dismiss and close", async () => {
    const original = '{"format_version":2, "extra":"kept"}\n';
    let content = original;
    let finishRead: () => void = () => {};
    const fs = stubFs({
      getFileContent: () =>
        new Promise((resolve) => {
          finishRead = () => resolve({ language: "text", content });
        }),
      setFileContent: async (_id, _path, text) => {
        content = text;
        return 1;
      },
    });
    const onTooNew = vi.fn();
    const workspace = createDefaultWorkspaceState();
    const { result } = renderHook(
      () => {
        useWorkspacePersistence({ vaultId: "notes", workspace, fs, dispatch: vi.fn(), onTooNew });
        return useFileManager();
      },
      undefined,
      fs,
    );
    const vault = { id: "notes", displayName: "Notes", session: "open" } as VaultListItem;
    act(() => result.current.openFromVault(vault));
    await result.current.flushWorkspaceSnapshot("notes");
    expect(content).toBe(original);
    act(() => finishRead());
    await waitFor(() => expect(onTooNew).toHaveBeenCalledTimes(1));
    expect(result.current.allowLayout("notes")).toBe(false);
    await result.current.flushWorkspaceSnapshot("notes");
    expect(content).toBe(original);
    act(() => result.current.dismiss("notes"));
    await result.current.flushWorkspaceSnapshot("notes");
    expect(content).toBe(original);
  });

  it("leaves a newer Upriv's layout unread and unwritten, and says so once", async () => {
    const setFileContent = vi.fn<VaultFileSystemService["setFileContent"]>(async () => 1);
    const getFileContent = vi.fn(async () => ({
      language: "text" as const,
      content: '{"format_version":2,"open_tabs":["/a.md"]}',
    }));
    const fs = stubFs({ setFileContent, getFileContent });
    const dispatch = vi.fn();
    const onTooNew = vi.fn();
    const empty = createDefaultWorkspaceState();
    const { rerender, unmount } = renderHook(
      (props: { workspace: VaultWorkspaceState }) =>
        useWorkspacePersistence({
          vaultId: "notes",
          workspace: props.workspace,
          fs,
          dispatch,
          onTooNew,
        }),
      { initialProps: { workspace: empty } },
    );

    await waitFor(() => expect(onTooNew).toHaveBeenCalledTimes(1));
    await changePastWriteDelay(() =>
      rerender({ workspace: { ...empty, explorerCollapsed: true } }),
    );
    unmount();
    await act(async () => {
      await Promise.resolve();
    });
    expect(hydrateCalls(dispatch)).toHaveLength(0);
    expect(setFileContent).not.toHaveBeenCalled();
  });

  it("leaves a clean file alone after loading it", async () => {
    const setFileContent = vi.fn<VaultFileSystemService["setFileContent"]>(async () => 1);
    const getFileContent = vi.fn(async () => ({
      language: "text" as const,
      content: serializeWorkspaceSnapshot(
        workspaceSnapshotFromState(createDefaultWorkspaceState()),
      ),
    }));
    const fs = stubFs({ setFileContent, getFileContent });
    renderHook(() =>
      useWorkspacePersistence({
        vaultId: "notes",
        workspace: createDefaultWorkspaceState(),
        fs,
        dispatch: vi.fn(),
      }),
    );

    await waitFor(() => expect(getFileContent).toHaveBeenCalled());
    vi.useFakeTimers();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WORKSPACE_WRITE_DELAY_MS * 2);
    });
    vi.useRealTimers();
    expect(setFileContent).not.toHaveBeenCalled();
  });

  it("checks a write with core, keeping what exists and dropping what is gone", async () => {
    const setFileContent = vi.fn<VaultFileSystemService["setFileContent"]>(async () => 1);
    const getFileContent = vi.fn(async () => null);
    const statPaths = vi.fn<VaultFileSystemService["statPaths"]>(
      async (_vaultId, paths) =>
        new Map(paths.map((path) => [path, path === "/b.md" ? "file" : null])),
    );
    const fs = stubFs({ setFileContent, getFileContent, statPaths });
    const empty = createDefaultWorkspaceState();
    const { rerender } = renderHook(
      (props: { workspace: VaultWorkspaceState }) =>
        useWorkspacePersistence({
          vaultId: "notes",
          workspace: props.workspace,
          fs,
          dispatch: vi.fn(),
        }),
      { initialProps: { workspace: empty } },
    );
    await waitFor(() => expect(getFileContent).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });

    await changePastWriteDelay(() =>
      rerender({
        workspace: { ...empty, openTabs: ["/b.md", "/gone.md"], activeTabPath: "/b.md" },
      }),
    );
    await waitFor(() => expect(setFileContent).toHaveBeenCalled());
    const written = setFileContent.mock.calls.at(-1)?.[2] ?? "";
    expect(written).toContain('"/b.md"');
    expect(written).not.toContain("gone.md");
    expect(statPaths).toHaveBeenCalledWith("notes", expect.arrayContaining(["/b.md", "/gone.md"]));
  });

  it("writes again once the tree revision moves and core has the tab's file", async () => {
    const setFileContent = vi.fn<VaultFileSystemService["setFileContent"]>(async () => 1);
    const getFileContent = vi.fn(async () => null);
    let exists = false;
    const fs = stubFs({
      setFileContent,
      getFileContent,
      statPaths: async (_vaultId, paths) =>
        new Map(paths.map((path) => [path, exists && path === "/new.md" ? "file" : null])),
    });
    const opened = {
      ...createDefaultWorkspaceState(),
      openTabs: ["/new.md"],
      activeTabPath: "/new.md",
    };
    const { rerender } = renderHook(
      (props: { workspace: VaultWorkspaceState }) =>
        useWorkspacePersistence({
          vaultId: "notes",
          workspace: props.workspace,
          fs,
          dispatch: vi.fn(),
        }),
      { initialProps: { workspace: opened } },
    );
    await waitFor(() => expect(getFileContent).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    setFileContent.mockClear();

    exists = true;
    await changePastWriteDelay(() => rerender({ workspace: { ...opened, treeRevision: 1 } }));
    await waitFor(() => expect(setFileContent).toHaveBeenCalled());
    expect(setFileContent.mock.calls.at(-1)?.[2]).toContain('"/new.md"');
  });

  it("ignores a slow initial hydration read that lands after Reset workspace bumps layoutGeneration", async () => {
    let resolveRead!: (value: { language: "text"; content: string } | null) => void;
    const readPromise = new Promise<{ language: "text"; content: string } | null>((resolve) => {
      resolveRead = resolve;
    });
    const setFileContent = vi.fn<VaultFileSystemService["setFileContent"]>(async () => 1);
    const fs = stubFs({
      getFileContent: vi.fn(() => readPromise),
      setFileContent,
    });
    const dispatch = vi.fn();
    const empty = createDefaultWorkspaceState();
    const savedBeforeReset = {
      ...empty,
      openTabs: ["/a.md"],
      activeTabPath: "/a.md",
      selectedPath: "/a.md",
    };

    const { rerender } = renderHook(
      (props: { workspace: VaultWorkspaceState; layoutGeneration: number }) =>
        useWorkspacePersistence({
          vaultId: "notes",
          workspace: props.workspace,
          layoutGeneration: props.layoutGeneration,
          fs,
          dispatch,
        }),
      { initialProps: { workspace: empty, layoutGeneration: 0 } },
      fs,
    );

    // Reset happens while getFileContent is still in flight.
    rerender({ workspace: empty, layoutGeneration: 1 });

    // Stale read from before the reset finally lands: must not hydrate old tabs.
    await act(async () => {
      resolveRead({
        language: "text",
        content: serializeWorkspaceSnapshot(workspaceSnapshotFromState(savedBeforeReset)),
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hydrateCalls(dispatch)).toHaveLength(0);

    // Reopening /a.md after the reset still persists because lastWrittenRef synced to default.
    await changePastWriteDelay(() =>
      rerender({ workspace: savedBeforeReset, layoutGeneration: 1 }),
    );
    await waitFor(() => expect(setFileContent).toHaveBeenCalled());
    expect(setFileContent.mock.calls.at(-1)?.[2]).toContain('"/a.md"');
  });
});
