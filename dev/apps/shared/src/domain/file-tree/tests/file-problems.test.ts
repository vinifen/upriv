import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import {
  editorFileProblem,
  fileProblemMark,
  fileProblemOfError,
  fileProblemRows,
  treeFileProblems,
  treeMarkBehindRead,
} from "../fileProblems";
import { parseFileTreeNode, parseProblemFiles } from "../parse";

describe("editorFileProblem and treeMarkBehindRead", () => {
  const problems = treeFileProblems([{ path: "/gone.txt", problem: "missing" }]);

  it("shows the tree's mark until a read lands, and a read's own problem", () => {
    expect(editorFileProblem(problems, "/gone.txt", undefined)).toBe("missing");
    expect(editorFileProblem(problems, "/fine.txt", undefined)).toBeNull();
    expect(
      editorFileProblem(problems, "/fine.txt", {
        state: "failed",
        revision: 1,
        problem: "damaged",
      }),
    ).toBe("damaged");
    expect(editorFileProblem(problems, "/gone.txt", { state: "failed", revision: 1 })).toBe(
      "missing",
    );
  });

  it("lets a viewer that reads by range try a file the disk failed to read once", () => {
    const marked = treeFileProblems([
      { path: "/a.pdf", problem: "disk_error" },
      { path: "/b.pdf", problem: "damaged" },
    ]);
    const ranged = { state: "ranged", revision: 1, size: 10, stamp: "1" } as const;
    expect(editorFileProblem(marked, "/a.pdf", undefined)).toBe("disk_error");
    expect(editorFileProblem(marked, "/a.pdf", ranged)).toBeNull();
    expect(editorFileProblem(marked, "/b.pdf", ranged)).toBe("damaged");
  });

  it("lets a file that read in full show, and says the tree is behind", () => {
    const loaded = { state: "loaded", text: "back", revision: 2 } as const;
    expect(editorFileProblem(problems, "/gone.txt", loaded)).toBeNull();
    expect(treeMarkBehindRead(problems, { "/gone.txt": loaded })).toBe(true);
    expect(treeMarkBehindRead(problems, { "/fine.txt": loaded })).toBe(false);
    expect(treeMarkBehindRead(null, { "/gone.txt": loaded })).toBe(false);
  });
});

describe("treeFileProblems", () => {
  it("is null while every file reads", () => {
    expect(treeFileProblems([])).toBeNull();
  });

  it("lists each marked file and every folder above it, not the root", () => {
    const problems = treeFileProblems([
      { path: "/docs/old/gone.pdf", problem: "missing" },
      { path: "/bad.bin", problem: "damaged" },
    ]);
    expect(problems && [...problems.files]).toEqual([
      ["/docs/old/gone.pdf", "missing"],
      ["/bad.bin", "damaged"],
    ]);
    expect(problems && [...problems.folders].sort()).toEqual(["/docs", "/docs/old"]);
  });
});

describe("fileProblemMark", () => {
  const problems = treeFileProblems([{ path: "/docs/gone.pdf", problem: "missing" }]);

  it("marks the file with its problem and the folders above it as holding one", () => {
    expect(fileProblemMark(problems, "/docs/gone.pdf")).toBe("missing");
    expect(fileProblemMark(problems, "/docs")).toBe("inside");
    expect(fileProblemMark(problems, "/other.txt")).toBeNull();
    expect(fileProblemMark(null, "/docs")).toBeNull();
  });
});

describe("fileProblemRows", () => {
  const problems = treeFileProblems([
    { path: "/docs/gone.pdf", problem: "missing" },
    { path: "/bad.bin", problem: "damaged" },
  ]);

  it("lays out only the marked files and the folders that lead to them", () => {
    expect(problems).not.toBeNull();
    if (!problems) return;
    const rows = fileProblemRows("Notes", problems, ["/docs"]);
    expect(rows.map((row) => row.path)).toEqual(["/docs", "/docs/gone.pdf", "/bad.bin"]);
  });

  it("follows the explorer's own expanded folders", () => {
    if (!problems) return;
    const rows = fileProblemRows("Notes", problems, []);
    expect(rows.map((row) => row.path)).toEqual(["/docs", "/bad.bin"]);
  });
});

describe("fileProblemOfError", () => {
  it("reads the problem core names for an unreadable file", () => {
    const missing = new RpcError("vault_file_unreadable", "x", { problem: "missing" });
    const damaged = new RpcError("vault_file_unreadable", "x", { problem: "damaged" });
    expect(fileProblemOfError(missing)).toBe("missing");
    expect(fileProblemOfError(damaged)).toBe("damaged");
    const disk = new RpcError("vault_file_unreadable", "x", { problem: "disk_error" });
    expect(fileProblemOfError(disk)).toBe("disk_error");
  });

  it("treats an unreadable file without details as damaged", () => {
    expect(fileProblemOfError(new RpcError("vault_file_unreadable", "x"))).toBe("damaged");
  });

  it("is null for any other failure", () => {
    expect(fileProblemOfError(new RpcError("vault_not_open", "x"))).toBeNull();
    expect(fileProblemOfError(new Error("boom"))).toBeNull();
  });
});

describe("parseFileTreeNode", () => {
  it("keeps a known problem on a file and drops anything else", () => {
    const parsed = parseFileTreeNode({
      name: "Notes",
      type: "folder",
      children: [
        { name: "gone.pdf", type: "file", problem: "missing" },
        { name: "odd.txt", type: "file", problem: "unheard-of" },
      ],
    });
    expect(parsed.children?.[0]).toEqual({ name: "gone.pdf", type: "file", problem: "missing" });
    expect(parsed.children?.[1]).toEqual({ name: "odd.txt", type: "file" });
  });
});

describe("parseProblemFiles", () => {
  it("keeps each file with a known problem", () => {
    expect(
      parseProblemFiles({
        revision: 3,
        files: [
          { path: "/a.txt", problem: "damaged" },
          { path: "/b.txt", problem: "odd" },
          { problem: "missing" },
        ],
      }),
    ).toEqual({ revision: 3, files: [{ path: "/a.txt", problem: "damaged" }] });
  });
});
