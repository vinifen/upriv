import { describe, expect, it } from "vitest";
import { edgeScrollBy } from "../edgeScroll";

describe("edgeScrollBy", () => {
  /** A pane from 100 to 700, one frame of 10 ms. */
  const at = (y: number) => edgeScrollBy(y, 100, 700, 10);

  it("scrolls only near an edge, up at the top and down at the bottom", () => {
    expect(at(400)).toBe(0);
    expect(at(160)).toBe(0);
    expect(at(640)).toBe(0);
    expect(at(120)).toBeLessThan(0);
    expect(at(680)).toBeGreaterThan(0);
  });

  it("goes faster closer to the edge, and no faster past it", () => {
    expect(at(690)).toBeGreaterThan(at(660));
    expect(at(700)).toBe(9);
    expect(at(2000)).toBe(9);
    expect(at(100)).toBe(-9);
    expect(at(-500)).toBe(-9);
  });

  it("moves at least a whole pixel once it scrolls", () => {
    expect(edgeScrollBy(645, 100, 700, 1)).toBe(1);
    expect(edgeScrollBy(155, 100, 700, 1)).toBe(-1);
  });

  it("keeps a still middle in a short pane, and leaves an unmeasured one alone", () => {
    expect(edgeScrollBy(45, 0, 90, 10)).toBe(0);
    expect(edgeScrollBy(300, 0, 0, 10)).toBe(0);
  });
});
