import { describe, expect, it } from "vitest";
import { parseMovedPaths } from "../parse";
import { IMPORT_QUEUE_SLOT_NAME, IMPORT_WALK_SLOT_PREFIX } from "../pendingImport";
import {
  isSelectableRow,
  pathsActedOn,
  rangeBetween,
  selectableRowPaths,
  topMostPaths,
} from "../selection";
import type { ExplorerRow } from "../treeUtils";

const ROWS = ["/a", "/a/x.md", "/b.md", "/c.md"];

describe("rangeBetween", () => {
  it("takes the rows from the anchor to the target, both ways", () => {
    expect(rangeBetween(ROWS, "/a/x.md", "/c.md")).toEqual(["/a/x.md", "/b.md", "/c.md"]);
    expect(rangeBetween(ROWS, "/c.md", "/a/x.md")).toEqual(["/a/x.md", "/b.md", "/c.md"]);
  });

  it("is the target alone on the anchor itself, or when the anchor is not listed", () => {
    expect(rangeBetween(ROWS, "/b.md", "/b.md")).toEqual(["/b.md"]);
    expect(rangeBetween(ROWS, "/gone.md", "/b.md")).toEqual(["/b.md"]);
    expect(rangeBetween(ROWS, null, "/b.md")).toEqual(["/b.md"]);
    expect(rangeBetween(ROWS, "/a", "/gone.md")).toEqual([]);
  });
});

describe("topMostPaths", () => {
  it("drops a path under another one and repeats", () => {
    expect(topMostPaths(["/a/x.md", "/a", "/b.md", "/b.md", "/ab"])).toEqual([
      "/a",
      "/b.md",
      "/ab",
    ]);
  });

  it("reads a group of thousands in one pass", () => {
    const paths = Array.from({ length: 20_000 }, (_, index) => `/many/f${index}.txt`);
    const started = Date.now();
    expect(topMostPaths(paths)).toHaveLength(20_000);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("pathsActedOn", () => {
  it("acts on the group from one of its rows, and on the row alone otherwise", () => {
    expect(pathsActedOn("/b.md", ["/a", "/a/x.md", "/b.md"])).toEqual(["/a", "/b.md"]);
    expect(pathsActedOn("/c.md", ["/a", "/b.md"])).toEqual(["/c.md"]);
    expect(pathsActedOn("/a", ["/a"])).toEqual(["/a"]);
  });
});

describe("isSelectableRow", () => {
  const file = (path: string): ExplorerRow => ({
    path,
    depth: 0,
    node: { name: path.slice(1), type: "file" },
  });

  it("takes files and folders of the vault only", () => {
    expect(isSelectableRow(file("/a.md"), new Set())).toBe(true);
    expect(isSelectableRow(file("/"), new Set())).toBe(false);
    expect(isSelectableRow({ path: "/a", depth: 1, status: "loading" }, new Set())).toBe(false);
    expect(isSelectableRow(file("/a.md"), new Set(["/a.md"]))).toBe(false);
    expect(isSelectableRow(file(`/${IMPORT_QUEUE_SLOT_NAME}`), new Set())).toBe(false);
    expect(isSelectableRow(file(`/${IMPORT_WALK_SLOT_PREFIX}1`), new Set())).toBe(false);
  });

  it("lists the selectable rows in list order for select all", () => {
    const rows: ExplorerRow[] = [file("/b.md"), file("/pending.md"), file("/a.md")];
    expect(selectableRowPaths(rows, new Set(["/pending.md"]))).toEqual(["/b.md", "/a.md"]);
  });
});

describe("parseMovedPaths", () => {
  it("reads each pair and leaves out what is not one", () => {
    expect(
      parseMovedPaths({
        moved: [{ from: "/a", to: "/b/a" }, { from: "/x" }, "bad"],
        revision: 7,
      }),
    ).toEqual({ moved: [{ from: "/a", to: "/b/a" }], revision: 7 });
    expect(parseMovedPaths(null)).toEqual({ moved: [], revision: 0 });
  });
});
