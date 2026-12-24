import { describe, expect, it } from "vitest";
import {
  addChild,
  ancestorFolderPaths,
  collectFilePaths,
  getParentPath,
  isDescendantPath,
  moveNode,
  remapContentPaths,
  remapLogicalPath,
  removeContentPaths,
  removeNodes,
  renameNode,
  uniqueFolderName,
  uniqueName,
} from "../treeOps";
import { fileBaseName, findNode, joinPath, visibleTreeRows } from "../treeUtils";
import type { FileTreeNode } from "../types";

function rootWithNotes(): FileTreeNode {
  return {
    name: "",
    type: "folder",
    children: [
      {
        name: "notes",
        type: "folder",
        children: [{ name: "a.md", type: "file" }],
      },
      { name: "readme.md", type: "file" },
    ],
  };
}

describe("tree path helpers", () => {
  it("joins, splits, and finds nodes", () => {
    const root = rootWithNotes();
    expect(joinPath("/", "notes")).toBe("/notes");
    expect(joinPath("/notes", "a.md")).toBe("/notes/a.md");
    expect(getParentPath("/notes/a.md")).toBe("/notes");
    expect(getParentPath("/")).toBe("/");
    expect(fileBaseName("/notes/a.md")).toBe("a.md");
    expect(findNode(root, "/notes/a.md")?.type).toBe("file");
    expect(findNode(root, "/notes")?.type).toBe("folder");
  });

  it("treats a folder as ancestor of itself and its children", () => {
    expect(isDescendantPath("/notes", "/notes")).toBe(true);
    expect(isDescendantPath("/notes", "/notes/a.md")).toBe(true);
    expect(isDescendantPath("/", "/notes")).toBe(true);
    expect(isDescendantPath("/", "/")).toBe(false);
    expect(isDescendantPath("/notes", "/readme.md")).toBe(false);
  });

  it("lists ancestor folders for reveal-in-explorer", () => {
    expect(ancestorFolderPaths("/notes/a.md")).toEqual(["/", "/notes"]);
    expect(ancestorFolderPaths("/readme.md")).toEqual(["/"]);
    expect(ancestorFolderPaths("/")).toEqual(["/"]);
  });
});

describe("visibleTreeRows", () => {
  it("lists the root's children and what each expanded folder holds, depth first", () => {
    const root = rootWithNotes();
    expect(visibleTreeRows(root, ["/"]).map((row) => [row.path, row.depth])).toEqual([
      ["/notes", 0],
      ["/readme.md", 0],
    ]);
    expect(visibleTreeRows(root, ["/", "/notes"]).map((row) => [row.path, row.depth])).toEqual([
      ["/notes", 0],
      ["/notes/a.md", 1],
      ["/readme.md", 0],
    ]);
  });

  it("hides what sits under a collapsed folder, even when expanded itself", () => {
    const root: FileTreeNode = {
      name: "",
      type: "folder",
      children: [
        {
          name: "a",
          type: "folder",
          children: [{ name: "b", type: "folder", children: [{ name: "c.md", type: "file" }] }],
        },
      ],
    };
    expect(visibleTreeRows(root, ["/a/b"]).map((row) => row.path)).toEqual(["/a"]);
  });

  it("has no rows for an empty root", () => {
    expect(visibleTreeRows({ name: "", type: "folder", children: [] }, ["/"])).toEqual([]);
  });
});

describe("uniqueName", () => {
  it("puts the number after an underscore, before the last extension", () => {
    expect(uniqueName(["notes.md"], "notes.md", "/")).toBe("notes_2.md");
    expect(uniqueName(["notes.md", "notes_2.md"], "notes.md", "/")).toBe("notes_3.md");
    expect(uniqueName(["archive.tar.gz"], "archive.tar.gz", "/")).toBe("archive.tar_2.gz");
  });

  it("does not treat a leading-dot name as an extension split", () => {
    expect(uniqueName([".env"], ".env", "/")).toBe(".env_2");
  });

  it("keeps internal spaces in the stem when suffixing a collision", () => {
    expect(uniqueName(["My  Notes.md"], "My  Notes.md", "/")).toBe("My  Notes_2.md");
  });

  it("counts Upriv's own names as taken where they are Upriv's", () => {
    expect(uniqueName([], ".upriv-workspace.json", "/docs")).toBe(".upriv-workspace_2.json");
    expect(uniqueName([], "upriv-seed.txt", "/")).toBe("upriv-seed_2.txt");
    expect(uniqueName([], "upriv-seed.txt", "/docs")).toBe("upriv-seed.txt");
  });
});

describe("uniqueFolderName", () => {
  it("puts the number after an underscore, after the whole name", () => {
    expect(uniqueFolderName(["Notes"], "Notes", "/")).toBe("Notes_2");
    expect(uniqueFolderName(["Notes", "Notes_2"], "Notes", "/")).toBe("Notes_3");
    expect(uniqueFolderName(["v1.0"], "v1.0", "/")).toBe("v1.0_2");
  });

  it("keeps internal spaces when suffixing a collision", () => {
    expect(uniqueFolderName(["My  Notes"], "My  Notes", "/")).toBe("My  Notes_2");
  });

  it("counts the .upriv-meta folder as taken", () => {
    expect(uniqueFolderName([], ".upriv-meta", "/a")).toBe(".upriv-meta_2");
  });
});

describe("tree mutations", () => {
  it("addChild clones and leaves the original tree intact", () => {
    const root = rootWithNotes();
    const next = addChild(root, "/notes", { name: "b.md", type: "file" });
    expect(findNode(root, "/notes/b.md")).toBeNull();
    expect(findNode(next, "/notes/b.md")?.type).toBe("file");
  });

  it("refuses to add under a file", () => {
    const root = rootWithNotes();
    expect(addChild(root, "/readme.md", { name: "x", type: "file" })).toBe(root);
  });

  it("rename, remove, and collect file paths", () => {
    const root = rootWithNotes();
    const renamed = renameNode(root, "/readme.md", "intro.md");
    expect(findNode(renamed, "/intro.md")?.type).toBe("file");
    const removed = removeNodes(renamed, ["/notes/a.md"]);
    expect(collectFilePaths(removed)).toEqual(["/intro.md"]);
  });

  it("does not move a folder into itself", () => {
    const root = rootWithNotes();
    expect(moveNode(root, "/notes", "/notes")).toBe(root);
    expect(moveNode(root, "/notes", "/notes/a.md")).toBe(root);
  });

  it("moves a file into a folder", () => {
    const root = rootWithNotes();
    const moved = moveNode(root, "/readme.md", "/notes");
    expect(findNode(moved, "/readme.md")).toBeNull();
    expect(findNode(moved, "/notes/readme.md")?.type).toBe("file");
  });
});

describe("content path maps", () => {
  it("remaps a file and nested prefix", () => {
    const contents = { "/notes/a.md": "a", "/notes/b.md": "b", "/other.md": "c" };
    expect(remapContentPaths(contents, "/notes", "/docs")).toEqual({
      "/docs/a.md": "a",
      "/docs/b.md": "b",
      "/other.md": "c",
    });
    expect(remapLogicalPath("/notes/a.md", "/notes", "/docs")).toBe("/docs/a.md");
    expect(remapLogicalPath("/notes", "/notes", "/docs")).toBe("/docs");
    expect(remapLogicalPath("/notes2/a.md", "/notes", "/docs")).toBe("/notes2/a.md");
  });

  it("removes a prefix including the exact path", () => {
    const contents = { "/notes/a.md": "a", "/other.md": "c" };
    expect(removeContentPaths(contents, "/notes")).toEqual({ "/other.md": "c" });
    expect(removeContentPaths(contents, "/notes/a.md")).toEqual({ "/other.md": "c" });
  });
});
