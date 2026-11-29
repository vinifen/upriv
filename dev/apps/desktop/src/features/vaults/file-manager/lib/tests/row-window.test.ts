import { describe, expect, it } from "vitest";
import { ROW_HEIGHT_ESTIMATE_PX, rowWindow } from "../rowWindow";

describe("rowWindow", () => {
  it("draws the rows in view and the overscan around them", () => {
    expect(rowWindow(10_000, 20, 2_000, 400, 10)).toEqual({
      start: 90,
      end: 131,
      before: 1_800,
      after: (10_000 - 131) * 20,
    });
  });

  it("starts at the first row at the top", () => {
    expect(rowWindow(10_000, 20, 0, 400, 10)).toEqual({
      start: 0,
      end: 31,
      before: 0,
      after: (10_000 - 31) * 20,
    });
  });

  it("draws every row of a short list", () => {
    expect(rowWindow(5, 20, 0, 400, 10)).toEqual({ start: 0, end: 5, before: 0, after: 0 });
  });

  it("stops at the last row when scrolled past the end", () => {
    const window = rowWindow(50, 20, 5_000, 400, 10);
    expect(window.end).toBe(50);
    expect(window.after).toBe(0);
    expect(window.start).toBe(50);
  });

  it("uses the estimate before a row is measured", () => {
    expect(rowWindow(100, 0, ROW_HEIGHT_ESTIMATE_PX * 10, 0, 0).start).toBe(10);
  });
});
