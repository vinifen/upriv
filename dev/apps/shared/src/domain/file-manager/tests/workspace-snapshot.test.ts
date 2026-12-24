import { describe, expect, it } from "vitest";
import { joinPath, type FileTreeNode, type PathKinds } from "../../file-tree";
import {
  omitInternalVaultNodes,
  parseWorkspaceSnapshot,
  sanitizeWorkspaceSnapshot,
  serializeWorkspaceSnapshot,
  snapshotsEqual,
  workspaceFileStates,
  workspaceSnapshotToHydrate,
  UPRIV_WORKSPACE_PATH,
  workspaceSnapshotFromState,
  workspaceSnapshotPaths,
  workspaceSnapshotTooNew,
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
      open_tabs: ["/a.md", "/b.md"],
      active_tab_path: "/b.md",
      expanded_paths: ["/", "/notes"],
      selected_path: "/b.md",
      explorer_collapsed: true,
      explorer_search_open: true,
      explorer_search_query: "report",
      files: { "/b.md": { markdown_view: "source" } },
    });
    const parsed = parseWorkspaceSnapshot(raw);
    expect(parsed?.open_tabs).toEqual(["/a.md", "/b.md"]);
    expect(parsed?.active_tab_path).toBe("/b.md");
    expect(parsed?.explorer_collapsed).toBe(true);
    expect(parsed?.explorer_search_open).toBe(true);
    expect(parsed?.explorer_search_query).toBe("report");
    expect(parsed?.files).toEqual({ "/b.md": { markdown_view: "source" } });
  });

  it("writes every key in snake_case", () => {
    const raw = serializeWorkspaceSnapshot({
      format_version: 1,
      open_tabs: ["/a.md"],
      active_tab_path: "/a.md",
      expanded_paths: ["/"],
      selected_path: "/a.md",
      explorer_collapsed: false,
      explorer_search_open: false,
      explorer_search_query: "",
      files: { "/a.md": { word_wrap: false } },
      tree_split_percent: 30,
    });
    expect(Object.keys(JSON.parse(raw) as object)).toEqual([
      "format_version",
      "open_tabs",
      "active_tab_path",
      "expanded_paths",
      "selected_path",
      "explorer_collapsed",
      "explorer_search_open",
      "explorer_search_query",
      "files",
      "tree_split_percent",
    ]);
  });

  it("loads a missing or non-string search query as no search", () => {
    expect(
      parseWorkspaceSnapshot('{"format_version":1,"open_tabs":[]}')?.explorer_search_query,
    ).toBe("");
    expect(
      parseWorkspaceSnapshot('{"format_version":1,"open_tabs":[],"explorer_search_query":7}')
        ?.explorer_search_query,
    ).toBe("");
  });

  it("loads a missing or non-true search flag as closed", () => {
    expect(
      parseWorkspaceSnapshot('{"format_version":1,"open_tabs":[]}')?.explorer_search_open,
    ).toBe(false);
    expect(
      parseWorkspaceSnapshot('{"format_version":1,"open_tabs":[],"explorer_search_open":"yes"}')
        ?.explorer_search_open,
    ).toBe(false);
  });

  it("loads a missing or non-true explorer flag as shown", () => {
    expect(parseWorkspaceSnapshot('{"format_version":1,"open_tabs":[]}')?.explorer_collapsed).toBe(
      false,
    );
    expect(
      parseWorkspaceSnapshot('{"format_version":1,"open_tabs":[],"explorer_collapsed":"yes"}')
        ?.explorer_collapsed,
    ).toBe(false);
  });

  it("drops per-file fields with invalid values and files left with none", () => {
    const parsed = parseWorkspaceSnapshot(
      JSON.stringify({
        format_version: 1,
        open_tabs: [],
        files: {
          "/a.md": { markdown_view: "nope", word_wrap: false },
          "/b.md": { markdown_view: "nope", markdown_outline_open: 1 },
        },
      }),
    );
    expect(parsed?.files).toEqual({ "/a.md": { word_wrap: false } });
  });

  it("reads no format_version as 1", () => {
    expect(parseWorkspaceSnapshot('{"open_tabs":["/a.md"]}')?.open_tabs).toEqual(["/a.md"]);
    expect(workspaceSnapshotTooNew('{"open_tabs":[]}')).toBe(false);
  });

  it("leaves a newer Upriv's layout unread, and tells it apart", () => {
    const newer = '{"format_version":2,"open_tabs":["/a.md"]}';
    expect(parseWorkspaceSnapshot(newer)).toBeNull();
    expect(workspaceSnapshotTooNew(newer)).toBe(true);
  });

  it("reads a layout with an invalid number as version one", () => {
    for (const raw of ['{"format_version":"x"}', '{"format_version":0}']) {
      expect(parseWorkspaceSnapshot(raw)?.format_version).toBe(1);
      expect(workspaceSnapshotTooNew(raw)).toBe(false);
    }
  });

  it("reads a file that does not parse as no layout", () => {
    for (const raw of ["not-json", "[]"]) {
      expect(parseWorkspaceSnapshot(raw)).toBeNull();
      expect(workspaceSnapshotTooNew(raw)).toBe(false);
    }
  });

  it("sanitizes against vault tree as source of truth", () => {
    const sanitized = sanitizeWorkspaceSnapshot(
      {
        format_version: 1,
        open_tabs: ["/a.md", "/gone.md", UPRIV_WORKSPACE_PATH, "/notes/nested.md"],
        active_tab_path: "/gone.md",
        expanded_paths: ["/", "/notes", "/missing"],
        selected_path: "/gone.md",
        explorer_collapsed: true,
        explorer_search_open: true,
        explorer_search_query: "nested",
      },
      kindsOf(tree),
    );
    expect(sanitized.open_tabs).toEqual(["/a.md", "/notes/nested.md"]);
    expect(sanitized.active_tab_path).toBe("/notes/nested.md");
    expect(sanitized.expanded_paths).toEqual(["/", "/notes"]);
    expect(sanitized.selected_path).toBe("/notes/nested.md");
    expect(sanitized.explorer_collapsed).toBe(true);
    expect(sanitized.explorer_search_open).toBe(true);
    expect(sanitized.explorer_search_query).toBe("nested");
  });

  it("names every path a layout holds, for core to check", () => {
    expect(
      workspaceSnapshotPaths({
        format_version: 1,
        open_tabs: ["/a.md", UPRIV_WORKSPACE_PATH],
        active_tab_path: "/a.md",
        expanded_paths: ["/", "/notes"],
        selected_path: "/notes/b.md",
        explorer_collapsed: false,
        explorer_search_open: false,
        explorer_search_query: "",
        files: { "/c.md": { word_wrap: false } },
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
      editorDrafts: { "/a.md": { text: "draft", base: "" } },
      selectedPaths: ["/a.md", "/notes"],
      selectionAnchor: "/notes",
    };
    const snap = workspaceSnapshotFromState(state);
    expect(snap.open_tabs).toEqual(["/a.md"]);
    expect(snap.files).toEqual({ "/a.md": { markdown_view: "source" } });
    expect(snap.explorer_collapsed).toBe(true);
    expect(snap).not.toHaveProperty("dirtyPaths");
    expect(snap).not.toHaveProperty("editorDrafts");
    // The group stays in RAM.
    expect(snap).not.toHaveProperty("selectedPaths");
    expect(snap).not.toHaveProperty("selectionAnchor");
  });

  it("gives a saved file's view back to the file manager under its own names", () => {
    expect(
      workspaceFileStates({
        "/a.md": { markdown_view: "source", markdown_outline_open: false, word_wrap: false },
        "/b.md": { markdown_outline_width: 240, search_query: "plan" },
        "/book.pdf": { pdf_page: 12, pdf_zoom: 1.5 },
        "/trip.mp4": { media_position: 754 },
      }),
    ).toEqual({
      "/a.md": { markdownView: "source", markdownOutlineOpen: false, wordWrap: false },
      "/b.md": { markdownOutlineWidth: 240, searchQuery: "plan" },
      "/book.pdf": { pdfPage: 12, pdfZoom: 1.5 },
      "/trip.mp4": { mediaPosition: 754 },
    });
    expect(workspaceFileStates(undefined)).toBeUndefined();
  });

  it("hydrates a disk snapshot only when memory is still the cold-open layout", () => {
    const empty = workspaceSnapshotFromState(createDefaultWorkspaceState());
    const loaded = {
      ...empty,
      open_tabs: ["/a.md"],
      active_tab_path: "/a.md",
      selected_path: "/a.md",
    };
    const edited = {
      ...empty,
      open_tabs: ["/b.md"],
      active_tab_path: "/b.md",
      selected_path: "/b.md",
    };
    const shouldHydratePersistedWorkspace = (
      mount: typeof empty,
      current: typeof empty,
      saved: typeof empty,
    ) => workspaceSnapshotToHydrate(mount, current, saved) != null;
    expect(shouldHydratePersistedWorkspace(empty, empty, loaded)).toBe(true);
    expect(shouldHydratePersistedWorkspace(loaded, loaded, loaded)).toBe(false);
    expect(shouldHydratePersistedWorkspace(empty, edited, loaded)).toBe(false);
    expect(shouldHydratePersistedWorkspace(edited, edited, empty)).toBe(false);
    const sourceOnly = { ...empty, files: { "/a.md": { markdown_view: "source" as const } } };
    expect(shouldHydratePersistedWorkspace(empty, empty, sourceOnly)).toBe(true);
    expect(shouldHydratePersistedWorkspace(empty, sourceOnly, sourceOnly)).toBe(false);
    const hiddenOnly = { ...empty, explorer_collapsed: true };
    expect(shouldHydratePersistedWorkspace(empty, empty, hiddenOnly)).toBe(true);
    expect(shouldHydratePersistedWorkspace(empty, hiddenOnly, hiddenOnly)).toBe(false);
    const outlineClosed = { ...empty, files: { "/a.md": { markdown_outline_open: false } } };
    expect(shouldHydratePersistedWorkspace(empty, empty, outlineClosed)).toBe(true);
    expect(shouldHydratePersistedWorkspace(empty, outlineClosed, outlineClosed)).toBe(false);
  });

  it("keeps a chrome toggle made while tabs are still loading", () => {
    const empty = workspaceSnapshotFromState(createDefaultWorkspaceState());
    const hidden = { ...empty, explorer_collapsed: true };
    const saved = {
      ...empty,
      open_tabs: ["/a.md"],
      active_tab_path: "/a.md",
      selected_path: "/a.md",
      files: { "/a.md": { markdown_view: "source" as const } },
    };
    expect(workspaceSnapshotToHydrate(empty, hidden, saved)).toEqual({
      ...saved,
      explorer_collapsed: true,
    });
  });

  it("restores the search bar, and keeps one opened or closed while tabs are loading", () => {
    const empty = workspaceSnapshotFromState(createDefaultWorkspaceState());
    const saved = {
      ...empty,
      open_tabs: ["/a.md"],
      active_tab_path: "/a.md",
      selected_path: "/a.md",
    };
    const savedOpen = { ...saved, explorer_search_open: true };
    expect(workspaceSnapshotToHydrate(empty, empty, savedOpen)?.explorer_search_open).toBe(true);

    const opened = { ...empty, explorer_search_open: true };
    expect(workspaceSnapshotToHydrate(empty, opened, saved)?.explorer_search_open).toBe(true);
    expect(workspaceSnapshotToHydrate(opened, empty, savedOpen)?.explorer_search_open).toBe(false);
  });

  it("restores the search text, and keeps what was typed while tabs are loading", () => {
    const empty = workspaceSnapshotFromState(createDefaultWorkspaceState());
    const saved = {
      ...empty,
      open_tabs: ["/a.md"],
      active_tab_path: "/a.md",
      selected_path: "/a.md",
    };
    const savedQuery = { ...saved, explorer_search_query: "report" };
    expect(workspaceSnapshotToHydrate(empty, empty, savedQuery)?.explorer_search_query).toBe(
      "report",
    );

    const typed = { ...empty, explorer_search_query: "plan" };
    expect(workspaceSnapshotToHydrate(empty, typed, savedQuery)?.explorer_search_query).toBe(
      "plan",
    );
  });

  it("counts the search bar and its text as layout changes", () => {
    const empty = workspaceSnapshotFromState(createDefaultWorkspaceState());
    expect(snapshotsEqual(empty, { ...empty, explorer_search_open: true })).toBe(false);
    expect(snapshotsEqual(empty, { ...empty, explorer_search_query: "report" })).toBe(false);
  });

  it("parses and sanitizes per-file states and tree_split_percent", () => {
    const raw = JSON.stringify({
      format_version: 1,
      open_tabs: ["/notes/a.md"],
      active_tab_path: "/notes/a.md",
      expanded_paths: ["/", "/notes"],
      selected_path: "/notes/a.md",
      explorer_collapsed: false,
      tree_split_percent: 28,
      files: {
        "/notes/a.md": {
          markdown_view: "source",
          markdown_outline_open: false,
          search_query: "password123",
          word_wrap: true,
        },
        "/deleted.md": {
          markdown_view: "source",
        },
        "/.upriv-workspace.json": {
          markdown_view: "source",
        },
      },
    });

    const parsed = parseWorkspaceSnapshot(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.tree_split_percent).toBe(28);
    // `word_wrap: true` is the default, so it is not kept.
    expect(parsed?.files?.["/notes/a.md"]).toEqual({
      markdown_view: "source",
      markdown_outline_open: false,
      search_query: "password123",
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
    expect(sanitized.files?.["/notes/a.md"]?.search_query).toBe("password123");
    expect(sanitized.files?.["/deleted.md"]).toBeUndefined();
    expect(sanitized.tree_split_percent).toBe(28);
  });

  it("keeps only the per-file fields that mean something for each file, without defaults", () => {
    const raw = JSON.stringify({
      format_version: 1,
      open_tabs: [],
      active_tab_path: null,
      expanded_paths: ["/"],
      selected_path: null,
      explorer_collapsed: false,
      files: {
        "/note.md": {
          markdown_view: "preview",
          markdown_outline_open: true,
          markdown_outline_width: 9_999,
          search_query: "",
          word_wrap: false,
          stale: "field",
        },
        "/plain.txt": { markdown_view: "source", markdown_outline_open: false, word_wrap: false },
        "/photo.png": { search_query: "x", word_wrap: false, media_position: 30 },
        "/clip.mp4": { search_query: "x", pdf_page: 2 },
        "/song.mp3": { word_wrap: false, pdf_zoom: 2 },
        "/old.wmv": { search_query: "x", media_position: 30 },
        "/bad.md": {
          markdown_view: "code",
          markdown_outline_open: "no",
          markdown_outline_width: "wide",
        },
        "/narrow.md": { markdown_outline_width: 10.6 },
        "/defaults.md": { markdown_view: "preview", markdown_outline_open: true, word_wrap: true },
      },
    });

    expect(parseWorkspaceSnapshot(raw)?.files).toEqual({
      "/note.md": { markdown_outline_width: 640, word_wrap: false },
      "/plain.txt": { word_wrap: false },
      "/narrow.md": { markdown_outline_width: 112 },
    });
  });

  it("keeps a PDF's page and zoom, and reads a bad or default one as page 1 and fit", () => {
    const raw = JSON.stringify({
      format_version: 1,
      open_tabs: [],
      active_tab_path: null,
      expanded_paths: ["/"],
      selected_path: null,
      explorer_collapsed: false,
      files: {
        "/book.pdf": { pdf_page: 12, pdf_zoom: 1.5, word_wrap: false, search_query: "x" },
        "/fit.pdf": { pdf_page: 3, pdf_zoom: "fit" },
        "/first.pdf": { pdf_page: 1, pdf_zoom: 2 },
        "/bad.pdf": { pdf_page: 2.5, pdf_zoom: 9 },
        "/worse.pdf": { pdf_page: -4, pdf_zoom: "wide" },
        "/note.md": { pdf_page: 3, pdf_zoom: 2, word_wrap: false },
      },
    });

    expect(parseWorkspaceSnapshot(raw)?.files).toEqual({
      "/book.pdf": { pdf_page: 12, pdf_zoom: 1.5 },
      "/fit.pdf": { pdf_page: 3 },
      "/first.pdf": { pdf_zoom: 2 },
      "/note.md": { word_wrap: false },
    });
  });

  it("keeps where an audio or video file was, in whole seconds past the start, and nothing else of it", () => {
    const raw = JSON.stringify({
      format_version: 1,
      open_tabs: [],
      active_tab_path: null,
      expanded_paths: ["/"],
      selected_path: null,
      explorer_collapsed: false,
      files: {
        "/trip.mp4": { media_position: 754, word_wrap: false, pdf_page: 2 },
        "/book.m4b": { media_position: 41_000 },
        "/start.mp3": { media_position: 0 },
        "/half.ogg": { media_position: 12.5 },
        "/back.webm": { media_position: -3 },
        "/word.wav": { media_position: "754" },
        "/note.md": { media_position: 30, word_wrap: false },
        "/book.pdf": { media_position: 30, pdf_page: 4 },
      },
    });

    expect(parseWorkspaceSnapshot(raw)?.files).toEqual({
      "/trip.mp4": { media_position: 754 },
      "/book.m4b": { media_position: 41_000 },
      "/note.md": { word_wrap: false },
      "/book.pdf": { pdf_page: 4 },
    });
  });

  it("writes where a player was, and leaves out a file back at its start", () => {
    const state = {
      ...createDefaultWorkspaceState(),
      fileStates: { "/trip.mp4": { mediaPosition: 754 }, "/song.mp3": { mediaPosition: 0 } },
    };

    expect(workspaceSnapshotFromState(state).files).toEqual({
      "/trip.mp4": { media_position: 754 },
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
      "/a.md": { markdown_outline_width: 240 },
    });
  });
});
