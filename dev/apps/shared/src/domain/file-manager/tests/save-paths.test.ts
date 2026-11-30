import { describe, expect, it } from "vitest";
import { dirtyPathsUnder } from "../savePaths";

const dirty = ["/notes/a.md", "/ab.md", "/a/b.md", "/top.md"];

describe("dirtyPathsUnder", () => {
  it("answers a file that is itself unsaved", () => {
    expect(dirtyPathsUnder(dirty, ["/top.md"])).toEqual(["/top.md"]);
    expect(dirtyPathsUnder(dirty, ["/clean.md"])).toEqual([]);
  });

  it("answers every unsaved file under a folder", () => {
    expect(dirtyPathsUnder(dirty, ["/notes"])).toEqual(["/notes/a.md"]);
  });

  it("answers every unsaved file for the root, in the order they were edited", () => {
    expect(dirtyPathsUnder(dirty, ["/"])).toEqual(dirty);
  });

  it("does not take a sibling that only shares the folder's prefix", () => {
    expect(dirtyPathsUnder(dirty, ["/a"])).toEqual(["/a/b.md"]);
  });

  it("answers each file once for a group that overlaps", () => {
    expect(dirtyPathsUnder(dirty, ["/a", "/a/b.md", "/top.md"])).toEqual(["/a/b.md", "/top.md"]);
    expect(dirtyPathsUnder(dirty, [])).toEqual([]);
  });
});
