import { describe, expect, it } from "vitest";
import { joinPath, type FileTreeNode, type PathKinds } from "../../file-tree";
import {
  omitInternalVaultNodes,
  parseWorkspaceSnapshot,
  sanitizeWorkspaceSnapshot,
  serializeWorkspaceSnapshot,
  snapshotsEqual,
  workspaceSnapshotToHydrate,
  UPRIV_WORKSPACE_PATH,
  workspaceSnapshotFromState,
  workspaceSnapshotPaths,
} from "../workspaceSnapshot";
import { createDefaultWorkspaceState } from "../workspaceTypes";

const tree: FileTreeNode = {
  name: "",
  type: "folder",
  children: [
    { name: "a.md", type: "file" },
    { name: "b.md", type: "file" },
    {
      name: "notes",
      type: "folder",
      children: [{ name: "nested.md", type: "file" }],
    },
    { name: ".upriv-workspace.json", type: "file" },
  ],
};

/** What core's `vault_fs_stat` answers for every path of `root`. */
function kindsOf(root: FileTreeNode): PathKinds {
  const kinds = new Map<string, FileTreeNode["type"]>();
  const walk = (folder: FileTreeNode, folderPath: string) => {
    for (const child of folder.children ?? []) {
      const path = joinPath(folderPath, child.name);
      kinds.set(path, child.type);
      walk(child, path);
    }
  };
  walk(root, "/");
  return kinds;
}

describe("workspaceSnapshot", () => {
  it("parses and serializes v1", () => {
    const raw = serializeWorkspaceSnapshot({
      format_version: 1,
      openTabs: ["/a.md", "/b.md"],
      activeTabPath: "/b.md",
      expandedPaths: ["/", "/notes"],
      selectedPath: "/b.md",
      explorerCollapsed: true,
      explorerSearchOpen: true,
      explorerSearchQuery: "report",
      files: { "/b.md": { markdownView: "source" } },
    });
    const parsed = parseWorkspaceSnapshot(raw);
    expect(parsed?.openTabs).toEqual(["/a.md", "/b.md"]);
    expect(parsed?.activeTabPath).toBe("/b.md");
    expect(parsed?.explorerCollapsed).toBe(true);
    expect(parsed?.explorerSearchOpen).toBe(true);
    expect(parsed?.explorerSearchQuery).toBe("report");
    expect(parsed?.files).toEqual({ "/b.md": { markdownView: "source" } });
  });

  it("loads a missing or non-string search query as no search", () => {
    expect(parseWorkspaceSnapshot('{"format_version":1,"openTabs":[]}')?.explorerSearchQuery).toBe(
      "",
    );
    expect(
      parseWorkspaceSnapshot('{"format_version":1,"openTabs":[],"explorerSearchQuery":7}')
        ?.explorerSearchQuery,
    ).toBe("");
  });

  it("loads a missing or non-true search flag as closed", () => {
    expect(parseWorkspaceSnapshot('{"format_version":1,"openTabs":[]}')?.explorerSearchOpen).toBe(
      false,
    );
    expect(
      parseWorkspaceSnapshot('{"format_version":1,"openTabs":[],"explorerSearchOpen":"yes"}')
        ?.explorerSearchOpen,
    ).toBe(false);
  });

  it("loads a missing or non-true explorer flag as shown", () => {
    expect(parseWorkspaceSnapshot('{"format_version":1,"openTabs":[]}')?.explorerCollapsed).toBe(
      false,
    );
    expect(
      parseWorkspaceSnapshot('{"format_version":1,"openTabs":[],"explorerCollapsed":"yes"}')
        ?.explorerCollapsed,
    ).toBe(false);
  });

  it("drops per-file fields with invalid values and files left with none", () => {
    const parsed = parseWorkspaceSnapshot(
      JSON.stringify({
        format_version: 1,
        openTabs: [],
        files: {
          "/a.md": { markdownView: "nope", wordWrap: false },
          "/b.md": { markdownView: "nope", markdownOutlineOpen: 1 },
        },
      }),
    );
    expect(parsed?.files).toEqual({ "/a.md": { wordWrap: false } });
  });

  it("rejects corrupt or wrong version", () => {
    expect(parseWorkspaceSnapshot("not-json")).toBeNull();
    expect(parseWorkspaceSnapshot('{"format_version":99,"openTabs":[]}')).toBeNull();
  });

  it("sanitizes against vault tree as source of truth", () => {
    const sanitized = sanitizeWorkspaceSnapshot(
      {
        format_version: 1,
        openTabs: ["/a.md", "/gone.md", UPRIV_WORKSPACE_PATH, "/notes/nested.md"],
        activeTabPath: "/gone.md",
        expandedPaths: ["/", "/notes", "/missing"],
        selectedPath: "/gone.md",
        explorerCollapsed: true,
        explorerSearchOpen: true,
        explorerSearchQuery: "nested",
      },
      kindsOf(tree),
    );
    expect(sanitized.openTabs).toEqual(["/a.md", "/notes/nested.md"]);
    expect(sanitized.activeTabPath).toBe("/notes/nested.md");
    expect(sanitized.expandedPaths).toEqual(["/", "/notes"]);
    expect(sanitized.selectedPath).toBe("/notes/nested.md");
    expect(sanitized.explorerCollapsed).toBe(true);
    expect(sanitized.explorerSearchOpen).toBe(true);
    expect(sanitized.explorerSearchQuery).toBe("nested");
  });

  it("names every path a layout holds, for core to check", () => {
    expect(
      workspaceSnapshotPaths({
        format_version: 1,
        openTabs: ["/a.md", UPRIV_WORKSPACE_PATH],
        activeTabPath: "/a.md",
        expandedPaths: ["/", "/notes"],
        selectedPath: "/notes/b.md",
        explorerCollapsed: false,
        explorerSearchOpen: false,
        explorerSearchQuery: "",
        files: { "/c.md": { wordWrap: false } },
      }).sort(),
    ).toEqual(["/a.md", "/c.md", "/notes", "/notes/b.md"]);
  });

  it("omits internal file from explorer tree", () => {
    const visible = omitInternalVaultNodes(tree);
    expect(visible.children?.some((c) => c.name === ".upriv-workspace.json")).toBe(false);
    expect(visible.children?.some((c) => c.name === "a.md")).toBe(true);
  });

  it("snapshots the layout without drafts", () => {
    let state = createDefaultWorkspaceState();
    state = {
      ...state,
      openTabs: ["/a.md"],
      activeTabPath: "/a.md",
      selectedPath: "/a.md",
      expandedPaths: ["/", "/notes"],
      explorerCollapsed: true,
      fileStates: { "/a.md": { markdownView: "source" } },
      dirtyPaths: ["/a.md"],
      editorDrafts: { "/a.md": "draft" },
      selectedPaths: ["/a.md", "/notes"],
      selectionAnchor: "/notes",
    };
    const snap = workspaceSnapshotFromState(state);
    expect(snap.openTabs).toEqual(["/a.md"]);
    expect(snap.files).toEqual({ "/a.md": { markdownView: "source" } });
    expect(snap.explorerCollapsed).toBe(true);
    expect(snap).not.toHaveProperty("dirtyPaths");
    expect(snap).not.toHaveProperty("editorDrafts");
    // The group stays in RAM.
    expect(snap).not.toHaveProperty("selectedPaths");
    expect(snap).not.toHaveProperty("selectionAnchor");
  });

  it("hydrates a disk snapshot only when memory is still the cold-open layout", () => {
    const empty = workspaceSnapshotFromState(createDefaultWorkspaceState());
    const loaded = { ...empty, openTabs: ["/a.md"], activeTabPath: "/a.md", selectedPath: "/a.md" };
    const edited = { ...empty, openTabs: ["/b.md"], activeTabPath: "/b.md", selectedPath: "/b.md" };
    const shouldHydratePersistedWorkspace = (
      mount: typeof empty,
      current: typeof empty,
      saved: typeof empty,
    ) => workspaceSnapshotToHydrate(mount, current, saved) != null;
    expect(shouldHydratePersistedWorkspace(empty, empty, loaded)).toBe(true);
    expect(shouldHydratePersistedWorkspace(loaded, loaded, loaded)).toBe(false);
    expect(shouldHydratePersistedWorkspace(empty, edited, loaded)).toBe(false);
    expect(shouldHydratePersistedWorkspace(edited, edited, empty)).toBe(false);
    const sourceOnly = { ...empty, files: { "/a.md": { markdownView: "source" as const } } };
    expect(shouldHydratePersistedWorkspace(empty, empty, sourceOnly)).toBe(true);
    expect(shouldHydratePersistedWorkspace(empty, sourceOnly, sourceOnly)).toBe(false);
    const hiddenOnly = { ...empty, explorerCollapsed: true };
    expect(shouldHydratePersistedWorkspace(empty, empty, hiddenOnly)).toBe(true);
    expect(shouldHydratePersistedWorkspace(empty, hiddenOnly, hiddenOnly)).toBe(false);
    const outlineClosed = { ...empty, files: { "/a.md": { markdownOutlineOpen: false } } };
    expect(shouldHydratePersistedWorkspace(empty, empty, outlineClosed)).toBe(true);
    expect(shouldHydratePersistedWorkspace(empty, outlineClosed, outlineClosed)).toBe(false);
  });

  it("keeps a chrome toggle made while tabs are still loading", () => {
    const empty = workspaceSnapshotFromState(createDefaultWorkspaceState());
    const hidden = { ...empty, explorerCollapsed: true };
    const saved = {
      ...empty,
      openTabs: ["/a.md"],
      activeTabPath: "/a.md",
      selectedPath: "/a.md",
      files: { "/a.md": { markdownView: "source" as const } },
    };
    expect(workspaceSnapshotToHydrate(empty, hidden, saved)).toEqual({
      ...saved,
      explorerCollapsed: true,
    });
  });

  it("restores the search bar, and keeps one opened or closed while tabs are loading", () => {
    const empty = workspaceSnapshotFromState(createDefaultWorkspaceState());
    const saved = { ...empty, openTabs: ["/a.md"], activeTabPath: "/a.md", selectedPath: "/a.md" };
    const savedOpen = { ...saved, explorerSearchOpen: true };
    expect(workspaceSnapshotToHydrate(empty, empty, savedOpen)?.explorerSearchOpen).toBe(true);

    const opened = { ...empty, explorerSearchOpen: true };
    expect(workspaceSnapshotToHydrate(empty, opened, saved)?.explorerSearchOpen).toBe(true);
    expect(workspaceSnapshotToHydrate(opened, empty, savedOpen)?.explorerSearchOpen).toBe(false);
  });

  it("restores the search text, and keeps what was typed while tabs are loading", () => {
    const empty = workspaceSnapshotFromState(createDefaultWorkspaceState());
    const saved = { ...empty, openTabs: ["/a.md"], activeTabPath: "/a.md", selectedPath: "/a.md" };
    const savedQuery = { ...saved, explorerSearchQuery: "report" };
    expect(workspaceSnapshotToHydrate(empty, empty, savedQuery)?.explorerSearchQuery).toBe(
      "report",
    );

    const typed = { ...empty, explorerSearchQuery: "plan" };
    expect(workspaceSnapshotToHydrate(empty, typed, savedQuery)?.explorerSearchQuery).toBe("plan");
  });

  it("counts the search bar and its text as layout changes", () => {
    const empty = workspaceSnapshotFromState(createDefaultWorkspaceState());
    expect(snapshotsEqual(empty, { ...empty, explorerSearchOpen: true })).toBe(false);
    expect(snapshotsEqual(empty, { ...empty, explorerSearchQuery: "report" })).toBe(false);
  });

  it("parses and sanitizes per-file states and treeSplitPercent", () => {
    const raw = JSON.stringify({
      format_version: 1,
      openTabs: ["/notes/a.md"],
      activeTabPath: "/notes/a.md",
      expandedPaths: ["/", "/notes"],
      selectedPath: "/notes/a.md",
      explorerCollapsed: false,
      treeSplitPercent: 28,
      files: {
        "/notes/a.md": {
          markdownView: "source",
          markdownOutlineOpen: false,
          searchQuery: "password123",
          wordWrap: true,
        },
        "/deleted.md": {
          markdownView: "source",
        },
        "/.upriv-workspace.json": {
          markdownView: "source",
        },
      },
    });

    const parsed = parseWorkspaceSnapshot(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.treeSplitPercent).toBe(28);
    // `wordWrap: true` is the default, so it is not kept.
    expect(parsed?.files?.["/notes/a.md"]).toEqual({
      markdownView: "source",
      markdownOutlineOpen: false,
      searchQuery: "password123",
    });
    expect(parsed?.files?.["/.upriv-workspace.json"]).toBeUndefined();

    // Sanitize with a tree where /notes/a.md exists, but /deleted.md does not
    const tree: FileTreeNode = {
      name: "",
      type: "folder",
      children: [
        {
          name: "notes",
          type: "folder",
          children: [
            {
              name: "a.md",
              type: "file",
            },
          ],
        },
      ],
    };

    const sanitized = sanitizeWorkspaceSnapshot(parsed!, kindsOf(tree));
    expect(sanitized.files?.["/notes/a.md"]).toBeDefined();
    expect(sanitized.files?.["/notes/a.md"]?.searchQuery).toBe("password123");
    expect(sanitized.files?.["/deleted.md"]).toBeUndefined();
    expect(sanitized.treeSplitPercent).toBe(28);
  });

  it("keeps only the per-file fields that mean something for each file, without defaults", () => {
    const raw = JSON.stringify({
      format_version: 1,
      openTabs: [],
      activeTabPath: null,
      expandedPaths: ["/"],
      selectedPath: null,
      explorerCollapsed: false,
      files: {
        "/note.md": {
          markdownView: "preview",
          markdownOutlineOpen: true,
          markdownOutlineWidth: 9_999,
          searchQuery: "",
          wordWrap: false,
          stale: "field",
        },
        "/plain.txt": { markdownView: "source", markdownOutlineOpen: false, wordWrap: false },
        "/photo.png": { searchQuery: "x", wordWrap: false, mediaPosition: 30 },
        "/clip.mp4": { searchQuery: "x", pdfPage: 2 },
        "/song.mp3": { wordWrap: false, pdfZoom: 2 },
        "/old.wmv": { searchQuery: "x", mediaPosition: 30 },
        "/bad.md": {
          markdownView: "code",
          markdownOutlineOpen: "no",
          markdownOutlineWidth: "wide",
        },
        "/narrow.md": { markdownOutlineWidth: 10.6 },
        "/defaults.md": { markdownView: "preview", markdownOutlineOpen: true, wordWrap: true },
      },
    });

    expect(parseWorkspaceSnapshot(raw)?.files).toEqual({
      "/note.md": { markdownOutlineWidth: 640, wordWrap: false },
      "/plain.txt": { wordWrap: false },
      "/narrow.md": { markdownOutlineWidth: 112 },
    });
  });

  it("keeps a PDF's page and zoom, and reads a bad or default one as page 1 and fit", () => {
    const raw = JSON.stringify({
      format_version: 1,
      openTabs: [],
      activeTabPath: null,
      expandedPaths: ["/"],
      selectedPath: null,
      explorerCollapsed: false,
      files: {
        "/book.pdf": { pdfPage: 12, pdfZoom: 1.5, wordWrap: false, searchQuery: "x" },
        "/fit.pdf": { pdfPage: 3, pdfZoom: "fit" },
        "/first.pdf": { pdfPage: 1, pdfZoom: 2 },
        "/bad.pdf": { pdfPage: 2.5, pdfZoom: 9 },
        "/worse.pdf": { pdfPage: -4, pdfZoom: "wide" },
        "/note.md": { pdfPage: 3, pdfZoom: 2, wordWrap: false },
      },
    });

    expect(parseWorkspaceSnapshot(raw)?.files).toEqual({
      "/book.pdf": { pdfPage: 12, pdfZoom: 1.5 },
      "/fit.pdf": { pdfPage: 3 },
      "/first.pdf": { pdfZoom: 2 },
      "/note.md": { wordWrap: false },
    });
  });

  it("keeps where an audio or video file was, in whole seconds past the start, and nothing else of it", () => {
    const raw = JSON.stringify({
      format_version: 1,
      openTabs: [],
      activeTabPath: null,
      expandedPaths: ["/"],
      selectedPath: null,
      explorerCollapsed: false,
      files: {
        "/trip.mp4": { mediaPosition: 754, wordWrap: false, pdfPage: 2 },
        "/book.m4b": { mediaPosition: 41_000 },
        "/start.mp3": { mediaPosition: 0 },
        "/half.ogg": { mediaPosition: 12.5 },
        "/back.webm": { mediaPosition: -3 },
        "/word.wav": { mediaPosition: "754" },
        "/note.md": { mediaPosition: 30, wordWrap: false },
        "/book.pdf": { mediaPosition: 30, pdfPage: 4 },
      },
    });

    expect(parseWorkspaceSnapshot(raw)?.files).toEqual({
      "/trip.mp4": { mediaPosition: 754 },
      "/book.m4b": { mediaPosition: 41_000 },
      "/note.md": { wordWrap: false },
      "/book.pdf": { pdfPage: 4 },
    });
  });

  it("writes where a player was, and leaves out a file back at its start", () => {
    const state = {
      ...createDefaultWorkspaceState(),
      fileStates: { "/trip.mp4": { mediaPosition: 754 }, "/song.mp3": { mediaPosition: 0 } },
    };

    expect(workspaceSnapshotFromState(state).files).toEqual({
      "/trip.mp4": { mediaPosition: 754 },
    });
  });

  it("writes a layout from RAM the same way it reads one", () => {
    const state = {
      ...createDefaultWorkspaceState(),
      fileStates: {
        "/a.md": { markdownView: "preview" as const, markdownOutlineWidth: 240.4 },
        "/b.md": { wordWrap: true },
      },
    };

    expect(workspaceSnapshotFromState(state).files).toEqual({
      "/a.md": { markdownOutlineWidth: 240 },
    });
  });
});
