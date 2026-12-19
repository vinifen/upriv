import { describe, expect, it } from "vitest";
import { formatBytes, formatMemoryBytes } from "..";

describe("formatBytes", () => {
  it.each([
    [undefined, "—"],
    [Number.NaN, "—"],
    [-1, "—"],
    [0, "0 B"],
    [512, "512 B"],
    [999, "999 B"],
    [1000, "1.0 kB"],
    [2048, "2.0 kB"],
    [999_949, "999.9 kB"],
    [5 * 1024 * 1024, "5.2 MB"],
    [2 * 1024 * 1024 * 1024, "2.15 GB"],
    [2_214_592_512, "2.21 GB"],
    [1e12, "1.00 TB"],
    [3.5e15, "3500.00 TB"],
  ] as const)("formats %s as %s, in decimal units", (input, expected) => {
    expect(formatBytes(input)).toBe(expected);
  });

  it.each([
    [999_999, "1.0 MB"],
    [999_960_000, "1.00 GB"],
    [999_996_000_000, "1.00 TB"],
  ] as const)("moves %s up a unit once it rounds to 1000", (input, expected) => {
    expect(formatBytes(input)).toBe(expected);
  });
});

describe("formatMemoryBytes", () => {
  it.each([
    [undefined, "—"],
    [-1, "—"],
    [0, "0.0 MiB"],
    [2 ** 29, "512.0 MiB"],
    [256 * 2 ** 20, "256.0 MiB"],
    [2 ** 30, "1.00 GiB"],
    [1.5 * 2 ** 30, "1.50 GiB"],
    [8 * 2 ** 30, "8.00 GiB"],
  ] as const)("formats %s as %s, in binary units", (input, expected) => {
    expect(formatMemoryBytes(input)).toBe(expected);
  });

  it("moves to GiB once MiB rounds to 1024", () => {
    expect(formatMemoryBytes(2 ** 30 - 1000)).toBe("1.00 GiB");
  });
});
