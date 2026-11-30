import { describe, expect, it } from "vitest";
import { alignedRanges, PDF_RANGE_BYTES, readCoveringRange } from "../pdfRanges";

const MIB = PDF_RANGE_BYTES;

describe("alignedRanges", () => {
  it("reads a range inside one request from the start of that request", () => {
    expect(alignedRanges(MIB + 10, MIB + 20, 5 * MIB)).toEqual([{ offset: MIB, length: MIB }]);
  });

  it("reads a range across two requests as both", () => {
    expect(alignedRanges(MIB - 1, MIB + 1, 5 * MIB)).toEqual([
      { offset: 0, length: MIB },
      { offset: MIB, length: MIB },
    ]);
  });

  it("ends the last read at the file's end", () => {
    const size = 2 * MIB + 300;
    expect(alignedRanges(2 * MIB, size, size)).toEqual([{ offset: 2 * MIB, length: 300 }]);
    expect(alignedRanges(2 * MIB, 3 * MIB, size)).toEqual([{ offset: 2 * MIB, length: 300 }]);
  });

  it("covers a whole file in requests of the range size", () => {
    const size = 3 * MIB + 1;
    const ranges = alignedRanges(0, size, size);
    expect(ranges.map((range) => range.offset)).toEqual([0, MIB, 2 * MIB, 3 * MIB]);
    expect(ranges.reduce((sum, range) => sum + range.length, 0)).toBe(size);
    expect(ranges.every((range) => range.length <= PDF_RANGE_BYTES)).toBe(true);
  });

  it("reads nothing past the end or for an empty range", () => {
    expect(alignedRanges(10, 10, 100)).toEqual([]);
    expect(alignedRanges(200, 300, 100)).toEqual([]);
    expect(alignedRanges(0, 10, 0)).toEqual([]);
  });

  it("is a whole number of the store's 256 KiB chunks", () => {
    expect(PDF_RANGE_BYTES % (256 * 1024)).toBe(0);
  });
});

describe("readCoveringRange", () => {
  const file = (size: number) => Uint8Array.from({ length: size }, (_, i) => i % 251);
  const reader = (bytes: Uint8Array) => async (offset: number, length: number) =>
    bytes.slice(offset, offset + length);

  it("answers a request across reads as one buffer from its begin", async () => {
    const bytes = file(2 * MIB + 10);
    const out = await readCoveringRange(reader(bytes), MIB - 5, MIB + 7, bytes.length);
    expect(out).toEqual(bytes.slice(MIB - 5, MIB + 7));
  });

  it("stops at the file's end", async () => {
    const bytes = file(MIB + 3);
    const out = await readCoveringRange(reader(bytes), MIB, 2 * MIB, bytes.length);
    expect(out).toEqual(bytes.slice(MIB));
  });

  it("fails when a read comes back short", async () => {
    const bytes = file(MIB + 3);
    const short = async (offset: number, length: number) =>
      bytes.slice(offset, offset + length - 1);
    await expect(readCoveringRange(short, 0, MIB, bytes.length)).rejects.toThrow("pdf_range_short");
  });
});
