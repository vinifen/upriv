import { afterEach, describe, expect, it } from "vitest";
import {
  createAsyncVaultFileSystemService,
  resetVaultFileSession,
  seedVaultFileTree,
} from "../../../testing/fileSystem";
import { addChild, getParentPath } from "../treeOps";
import { searchResultRows } from "../searchTree";
import { joinPath } from "../treeUtils";
import type { FileTreeNode } from "../types";
import searchCases from "../tree-search-cases.json";

/** Core's answer for "report": the matches and the folders that lead to them. */
const answer: FileTreeNode = {
  name: "Notes",
  type: "folder",
  children: [
    {
      name: "docs",
      type: "folder",
      children: [
        { name: "Report.md", type: "file" },
        { name: "report-2.md", type: "file" },
      ],
    },
    { name: "report-old.txt", type: "file" },
  ],
};

describe("searchResultRows", () => {
  it("lays out every entry of core's answer, depth first", () => {
    const rows = searchResultRows(answer);
    expect(rows.map((row) => [row.path, row.depth])).toEqual([
      ["/docs", 0],
      ["/docs/Report.md", 1],
      ["/docs/report-2.md", 1],
      ["/report-old.txt", 0],
    ]);
  });

  it("leaves out what sits under a collapsed folder and keeps the folder", () => {
    const rows = searchResultRows(answer, { collapsed: new Set(["/docs"]) });
    expect(rows.map((row) => row.path)).toEqual(["/docs", "/report-old.txt"]);
  });

  it("keeps the entry being renamed inside a collapsed folder", () => {
    const rows = searchResultRows(answer, {
      renamingPath: "/docs/Report.md",
      collapsed: new Set(["/docs"]),
    });
    expect(rows.map((row) => row.path)).toEqual([
      "/docs",
      "/docs/Report.md",
      "/docs/report-2.md",
      "/report-old.txt",
    ]);
  });

  it("has no rows for an answer with no matches", () => {
    expect(searchResultRows({ name: "Notes", type: "folder", children: [] })).toEqual([]);
  });
});

interface SearchCase {
  name: string;
  folders: string[];
  files: string[];
  query: string;
  paths: string[];
}

const VAULT = "search-contract";

function treeOf(folders: string[], files: string[]): FileTreeNode {
  let tree: FileTreeNode = { name: "Vault", type: "folder", children: [] };
  for (const path of folders) {
    const ui = `/${path}`;
    tree = addChild(tree, getParentPath(ui), {
      name: ui.slice(ui.lastIndexOf("/") + 1),
      type: "folder",
      children: [],
    });
  }
  for (const path of files) {
    const ui = `/${path}`;
    tree = addChild(tree, getParentPath(ui), {
      name: ui.slice(ui.lastIndexOf("/") + 1),
      type: "file",
    });
  }
  return tree;
}

describe("the in-memory search", () => {
  afterEach(() => resetVaultFileSession(VAULT));

  it.each((searchCases as SearchCase[]).map((c) => [c.name, c] as const))(
    "follows the shared contract: %s",
    async (_name, searchCase) => {
      const fs = createAsyncVaultFileSystemService();
      seedVaultFileTree(VAULT, treeOf(searchCase.folders, searchCase.files));
      const result = await fs.searchTree(VAULT, searchCase.query);
      const paths: string[] = [];
      const walk = (node: FileTreeNode, base: string) => {
        for (const child of node.children ?? []) {
          const path = joinPath(base, child.name);
          paths.push(path);
          walk(child, path);
        }
      };
      walk(result.tree, "/");
      expect(paths).toEqual(searchCase.paths);
    },
  );
});
