import { describe, expect, it } from "vitest";
import {
  parseUnclaimedItems,
  unclaimedFileStanding,
  unclaimedSummary,
  type UnclaimedItem,
} from "../unclaimedFiles";

const piece = (name: string, size: number): UnclaimedItem => ({
  name,
  size,
  foundAt: 1,
  file: null,
});
const unclaimed = (
  name: string,
  modifiedAt: number,
  currentModifiedAt: number | null,
): UnclaimedItem => ({
  name,
  size: 100,
  foundAt: 1,
  file: { path: `/docs/${name}.txt`, size: 10, modifiedAt, currentModifiedAt },
});

describe("parseUnclaimedItems", () => {
  it("reads files and pieces and leaves out what it cannot read", () => {
    const items = parseUnclaimedItems({
      items: [
        {
          name: "a.blob",
          size: 300,
          foundAt: 9,
          file: { path: "/a.txt", size: 6, modifiedAt: 4, currentModifiedAt: 8 },
        },
        { name: "b.blob", size: 64, foundAt: 9, file: null },
        { name: "c.blob", size: 64, foundAt: 9, file: { path: "", size: 1, modifiedAt: 1 } },
        { name: "", size: 1, foundAt: 1 },
        { name: "d.blob", size: -1, foundAt: 1 },
        "e.blob",
      ],
    });
    expect(items).toEqual([
      {
        name: "a.blob",
        size: 300,
        foundAt: 9,
        file: { path: "/a.txt", size: 6, modifiedAt: 4, currentModifiedAt: 8 },
      },
      { name: "b.blob", size: 64, foundAt: 9, file: null },
      { name: "c.blob", size: 64, foundAt: 9, file: null },
    ]);
  });

  it("is empty for an answer without items", () => {
    expect(parseUnclaimedItems(null)).toEqual([]);
    expect(parseUnclaimedItems({ items: "x" })).toEqual([]);
  });
});

describe("unclaimedSummary", () => {
  it("is null while nothing is unclaimed", () => {
    expect(unclaimedSummary([])).toBeNull();
  });

  it("splits files from pieces and adds up the pieces", () => {
    const summary = unclaimedSummary([unclaimed("a", 2, null), piece("p", 64), piece("q", 36)]);
    expect(summary?.files.map((item) => item.name)).toEqual(["a"]);
    expect(summary?.pieces.map((item) => item.name)).toEqual(["p", "q"]);
    expect(summary?.pieceBytes).toBe(100);
  });
});

describe("unclaimedFileStanding", () => {
  it("compares the unclaimed copy with the file at its path now", () => {
    expect(unclaimedFileStanding(unclaimed("a", 5, null).file!)).toBe("absent");
    expect(unclaimedFileStanding(unclaimed("a", 5, 4).file!)).toBe("newer");
    expect(unclaimedFileStanding(unclaimed("a", 5, 5).file!)).toBe("same_time");
    expect(unclaimedFileStanding(unclaimed("a", 5, 9).file!)).toBe("older");
  });
});
