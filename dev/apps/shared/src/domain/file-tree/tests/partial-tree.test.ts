import { describe, expect, it } from "vitest";
import { parseFolderListings } from "../parse";
import {
  applyFolderListings,
  dropUnloaded,
  loadedFolderPresence,
  nodePresence,
  shownFolderPaths,
  treeOfPaths,
} from "../partialTree";
import { ensureNodeAtPath, importPlanFolders, planPendingImport } from "../pendingImport";
import { addChild } from "../treeOps";
import { visibleTreeRows } from "../treeUtils";
import type { FileTreeNode, FolderListing } from "../types";

const listing = (path: string, children: FileTreeNode[] | null): FolderListing => ({
  path,
  name: path === "/" ? "Notes" : path.slice(path.lastIndexOf("/") + 1),
  children,
});

const rootOnly: FileTreeNode = {
  name: "Notes",
  type: "folder",
  children: [
    { name: "docs", type: "folder" },
    { name: "a.md", type: "file" },
  ],
};

describe("shownFolderPaths", () => {
  it("is the root and each expanded folder whose ancestors are expanded", () => {
    expect(shownFolderPaths(["/docs", "/docs/old", "/hidden/inner", "/"])).toEqual([
      "/",
      "/docs",
      "/docs/old",
    ]);
  });
});

describe("applyFolderListings", () => {
  it("fills a folder with its children, leaving its child folders not loaded", () => {
    const tree = applyFolderListings(rootOnly, [
      listing("/docs", [
        { name: "old", type: "folder" },
        { name: "b.md", type: "file" },
      ]),
    ]);
    expect(tree.children?.[0]).toEqual({
      name: "docs",
      type: "folder",
      children: [
        { name: "old", type: "folder" },
        { name: "b.md", type: "file" },
      ],
    });
  });

  it("places a parent before its child in one answer", () => {
    const tree = applyFolderListings({ name: "", type: "folder" }, [
      listing("/docs", [{ name: "b.md", type: "file" }]),
      listing("/", [{ name: "docs", type: "folder" }]),
    ]);
    expect(tree).toEqual({
      name: "Notes",
      type: "folder",
      children: [{ name: "docs", type: "folder", children: [{ name: "b.md", type: "file" }] }],
    });
  });

  it("keeps what an open child folder holds when its parent is listed again", () => {
    const loaded = applyFolderListings(rootOnly, [
      listing("/docs", [{ name: "b.md", type: "file" }]),
    ]);
    const relisted = applyFolderListings(loaded, [
      listing("/", [
        { name: "docs", type: "folder" },
        { name: "new.md", type: "file" },
      ]),
    ]);
    expect(relisted.children?.[0]?.children).toEqual([{ name: "b.md", type: "file" }]);
    expect(relisted.children?.map((child) => child.name)).toEqual(["docs", "new.md"]);
  });

  it("takes what the listing says of a child folder that was emptied or filled", () => {
    const loaded = applyFolderListings(rootOnly, [
      listing("/docs", [{ name: "b.md", type: "file" }]),
    ]);
    const emptied = applyFolderListings(loaded, [
      listing("/", [{ name: "docs", type: "folder", children: [] }]),
    ]);
    expect(emptied.children?.[0]?.children).toEqual([]);
    const filled = applyFolderListings(emptied, [listing("/", [{ name: "docs", type: "folder" }])]);
    expect(filled.children?.[0]).toEqual({ name: "docs", type: "folder" });
  });

  it("changes nothing for a gone path or a folder whose parent is not loaded", () => {
    expect(applyFolderListings(rootOnly, [listing("/gone", null)])).toBe(rootOnly);
    expect(applyFolderListings(rootOnly, [listing("/docs/old/deep", [])])).toBe(rootOnly);
  });

  it("takes the marks of a vault of chosen files", () => {
    const tree = applyFolderListings(rootOnly, [
      { ...listing("/", [{ name: "docs", type: "folder", presence: "some" }]), inFolder: true },
    ]);
    expect(tree.inFolder).toBe(true);
    expect(tree.children?.[0]?.presence).toBe("some");
  });
});

describe("dropUnloaded", () => {
  it("lets go of what folders no longer shown hold, and keeps the rest as it was", () => {
    const tree = applyFolderListings(rootOnly, [
      listing("/docs", [{ name: "old", type: "folder" }]),
      listing("/docs/old", [{ name: "c.md", type: "file" }]),
    ]);
    const shown = new Set(["/", "/docs", "/docs/old"]);
    expect(dropUnloaded(tree, shown)).toBe(tree);
    const collapsed = dropUnloaded(tree, new Set(["/"]));
    expect(collapsed.children?.[0]).toEqual({ name: "docs", type: "folder" });
  });

  it("keeps a folder known to be empty loaded, so it opens with nothing to wait for", () => {
    const tree: FileTreeNode = {
      name: "Notes",
      type: "folder",
      children: [{ name: "bare", type: "folder", children: [] }],
    };
    expect(dropUnloaded(tree, new Set(["/"]))).toBe(tree);
    expect(visibleTreeRows(tree, ["/bare"])).toEqual([
      { path: "/bare", node: { name: "bare", type: "folder", children: [] }, depth: 0 },
    ]);
  });
});

describe("visibleTreeRows over a partial tree", () => {
  it("shows a status row under an expanded folder core has not listed", () => {
    const rows = visibleTreeRows(rootOnly, ["/docs"]);
    expect(rows).toEqual([
      { path: "/docs", node: { name: "docs", type: "folder" }, depth: 0 },
      { path: "/docs", depth: 1, status: "loading" },
      { path: "/a.md", node: { name: "a.md", type: "file" }, depth: 0 },
    ]);
    expect(visibleTreeRows(rootOnly, ["/docs"], new Set(["/docs"]))[1]).toEqual({
      path: "/docs",
      depth: 1,
      status: "failed",
    });
  });
});

describe("tree helpers never fill a folder that is not loaded", () => {
  it("addChild and ensureNodeAtPath leave it as it is", () => {
    expect(addChild(rootOnly, "/docs", { name: "x.md", type: "file" })).toBe(rootOnly);
    expect(ensureNodeAtPath(rootOnly, "/docs/inner/x.md", "file")).toBe(rootOnly);
  });

  it("ensureNodeAtPath makes new folders loaded and empty", () => {
    const tree = ensureNodeAtPath(rootOnly, "/new/x.md", "file");
    expect(tree.children?.[2]).toEqual({
      name: "new",
      type: "folder",
      children: [{ name: "x.md", type: "file" }],
    });
  });
});

describe("importPlanFolders", () => {
  it("names the target and each folder a batch lands in, skipping internal paths", () => {
    expect(
      importPlanFolders("/docs", [
        "Trip/day 1/a.jpg",
        "Trip/b.jpg",
        "c.txt",
        "Bad:name/d.txt",
        ".upriv-meta/config.toml",
        ".upriv-meta\\config.toml",
        "sub\\.upriv-plain-marker",
      ]),
    ).toEqual(["/docs", "/docs/Trip", "/docs/Trip/day 1", "/docs/Bad_name"]);
  });
});

describe("planPendingImport", () => {
  it("skips internal import paths with either path separator", () => {
    const plan = planPendingImport(
      "/",
      [
        ".upriv-meta/config.toml",
        ".upriv-meta\\config.toml",
        "sub\\.upriv-plain-marker",
        "notes/a.txt",
      ],
      1,
    );
    expect(plan.entries.map((entry) => entry.path)).toEqual(["/notes", "/notes/a.txt"]);
    expect(plan.filePaths).toEqual([null, null, null, "/notes/a.txt"]);
  });
});

describe("treeOfPaths", () => {
  it("builds the folders above each path", () => {
    expect(
      treeOfPaths("Notes", [
        { path: "/docs/old/a.pdf", type: "file" },
        { path: "/b.bin", type: "file" },
      ]),
    ).toEqual({
      name: "Notes",
      type: "folder",
      children: [
        {
          name: "docs",
          type: "folder",
          children: [{ name: "old", type: "folder", children: [{ name: "a.pdf", type: "file" }] }],
        },
        { name: "b.bin", type: "file" },
      ],
    });
  });
});

describe("presence of a vault of chosen files", () => {
  it("is null for a vault whose tree carries no marks", () => {
    expect(loadedFolderPresence(rootOnly)).toBeNull();
    expect(nodePresence({ name: "a.md", type: "file" })).toBeNull();
  });

  it("reads each loaded entry's mark, files by what the folder holds", () => {
    const tree: FileTreeNode = {
      name: "Notes",
      type: "folder",
      inFolder: true,
      presence: "some",
      children: [
        {
          name: "docs",
          type: "folder",
          inFolder: true,
          presence: "all",
          children: [{ name: "b.md", type: "file", inFolder: true }],
        },
        { name: "later", type: "folder", inFolder: false, presence: "none" },
        { name: "a.md", type: "file", inFolder: false },
      ],
    };
    const presence = loadedFolderPresence(tree);
    expect(presence && Object.fromEntries(presence)).toEqual({
      "/": "some",
      "/docs": "all",
      "/docs/b.md": "all",
      "/later": "none",
      "/a.md": "none",
    });
  });
});

describe("parseFolderListings", () => {
  it("opens a child folder core calls empty as loaded with nothing", () => {
    expect(
      parseFolderListings({
        revision: 1,
        problems: 0,
        folders: [
          {
            path: "/",
            name: "Notes",
            children: [
              { name: "bare", type: "folder", empty: true },
              { name: "full", type: "folder" },
            ],
          },
        ],
      }).folders[0]?.children,
    ).toEqual([
      { name: "bare", type: "folder", children: [] },
      { name: "full", type: "folder" },
    ]);
  });

  it("keeps each folder, a gone one as null, and the vault's problem count", () => {
    expect(
      parseFolderListings({
        revision: 7,
        problems: 1,
        folders: [
          { path: "/", name: "Notes", children: [{ name: "docs", type: "folder" }] },
          { path: "/gone", name: "gone", children: null },
        ],
      }),
    ).toEqual({
      revision: 7,
      problems: 1,
      folders: [
        { path: "/", name: "Notes", children: [{ name: "docs", type: "folder" }] },
        { path: "/gone", name: "gone", children: null },
      ],
    });
  });
});
