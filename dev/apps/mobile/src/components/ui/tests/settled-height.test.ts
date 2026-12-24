import { expect, it } from "vitest";
import { settledHeight } from "../settledHeight";

/** Measures as a view would that is one pixel taller each time its height is the shorter one. */
function measureUntilStill(measures: readonly number[]): number {
  let height = 0;
  for (let round = 0; round < 10; round += 1) {
    const next = settledHeight(height, measures[round % measures.length]);
    if (round > measures.length && next === height) return round;
    height = next;
  }
  return Infinity;
}

it("stops once two measures differ by one pixel only", () => {
  // The two a window's body reports at 2.625 pixels per dp.
  expect(measureUntilStill([143.238, 143.619])).toBeLessThan(5);
  expect(settledHeight(143.238, 143.619)).toBe(143.619);
  expect(settledHeight(143.619, 143.238)).toBe(143.619);
});

it("follows a view that really grows or shrinks", () => {
  expect(settledHeight(120, 143.2)).toBe(143.2);
  expect(settledHeight(143.2, 120)).toBe(120);
  expect(settledHeight(0, 60)).toBe(60);
});
