import { describe, expect, it } from "vitest";
import { utf8ByteLength } from "../../format/utf8";
import cases from "../portable-name-cases.json";
import {
  firstFreeName,
  isSkippedOnImport,
  isUprivName,
  numberedName,
  portableName,
} from "../portableName";

type Pieces = [string, number][];

const PORTABLE = cases.portable as [string, string][];
const LONG = cases.long as unknown as { raw: Pieces; portable: Pieces }[];
const NUMBERED = cases.numbered as unknown as {
  name: Pieces;
  number: number;
  folder: boolean;
  numbered: Pieces;
}[];

/** A long name of the cases: each `[piece, times]` repeated, joined. */
function spelled(pieces: Pieces): string {
  return pieces.map(([piece, times]) => piece.repeat(times)).join("");
}

describe("portableName", () => {
  it.each(PORTABLE)("gives %j the name %j", (raw, portable) => {
    expect(portableName(raw)).toBe(portable);
  });

  it("cuts a long name as core does, between characters", () => {
    for (const { raw, portable } of LONG) {
      const name = portableName(spelled(raw));
      expect(name).toBe(spelled(portable));
      expect(utf8ByteLength(name)).toBeLessThanOrEqual(255);
    }
  });

  it("gives a name it gave the same name again", () => {
    const raws = [...PORTABLE.map(([raw]) => raw), ...LONG.map(({ raw }) => spelled(raw))];
    for (const raw of raws) {
      const name = portableName(raw);
      expect(portableName(name)).toBe(name);
    }
  });
});

describe("numberedName", () => {
  it("numbers a name as core does", () => {
    for (const { name, number, folder, numbered: expected } of NUMBERED) {
      expect(numberedName(spelled(name), number, folder)).toBe(spelled(expected));
    }
  });
});

describe("firstFreeName", () => {
  it("keeps a free name and numbers a taken one past every taken number", () => {
    const taken = new Set(["photo.jpg", "photo_2.jpg"]);
    expect(firstFreeName("notes.txt", false, (name) => taken.has(name))).toBe("notes.txt");
    expect(firstFreeName("photo.jpg", false, (name) => taken.has(name))).toBe("photo_3.jpg");
  });
});

describe("isSkippedOnImport and isUprivName", () => {
  it("skips what every import leaves out", () => {
    for (const path of cases.skipped) expect(isSkippedOnImport(path)).toBe(true);
    for (const path of cases.imported) expect(isSkippedOnImport(path)).toBe(false);
  });

  it("counts Upriv's own names as taken, and no other", () => {
    for (const path of cases.upriv) expect(isUprivName(path)).toBe(true);
    for (const path of cases.free) expect(isUprivName(path)).toBe(false);
    expect(isUprivName("/docs/.upriv-workspace.json")).toBe(true);
  });
});
