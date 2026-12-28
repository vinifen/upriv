import { describe, expect, it } from "vitest";
import { renameSelection } from "../renameSelection";

describe("renameSelection", () => {
  it("selects the basename before the last extension", () => {
    expect(renameSelection("texto.txt", false)).toEqual({ start: 0, end: 5 });
    expect(renameSelection("archive.tar.gz", false)).toEqual({ start: 0, end: 11 });
  });

  it("selects the whole name when there is no extension", () => {
    expect(renameSelection("notes", false)).toEqual({ start: 0, end: 5 });
    expect(renameSelection(".env", false)).toEqual({ start: 0, end: 4 });
  });

  it("selects the whole name of a new file", () => {
    expect(renameSelection("untitled.md", true)).toEqual({ start: 0, end: 11 });
  });
});
