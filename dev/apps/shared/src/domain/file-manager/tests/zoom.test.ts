import { describe, expect, it } from "vitest";
import { clampZoom, stepZoom, WHEEL_LINE_PX, WHEEL_ZOOM_PER_PX, wheelZoomFactor } from "../zoom";

describe("zoom", () => {
  it("rounds a scale to two decimals, then keeps it within its bounds", () => {
    expect(clampZoom(1.23456, 0.5, 2)).toBe(1.23);
    expect(clampZoom(0.1, 0.5, 2)).toBe(0.5);
    expect(clampZoom(9, 0.5, 2)).toBe(2);
    // A bound that is not two decimals still wins over the rounding.
    expect(clampZoom(0.3, 1 / 3, 2)).toBe(1 / 3);
  });

  it("steps to the next step in each direction and stays at the last one", () => {
    const steps = [0.5, 1, 2];
    expect(stepZoom(1, 1, steps)).toBe(2);
    expect(stepZoom(1, -1, steps)).toBe(0.5);
    expect(stepZoom(1.4, 1, steps)).toBe(2);
    expect(stepZoom(1.4, -1, steps)).toBe(1);
    expect(stepZoom(2, 1, steps)).toBe(2);
    expect(stepZoom(0.5, -1, steps)).toBe(0.5);
  });

  it("zooms in as the wheel turns away and out as it turns back, compounding", () => {
    expect(wheelZoomFactor(0, false)).toBe(1);
    expect(wheelZoomFactor(-100, false)).toBeCloseTo(Math.exp(100 * WHEEL_ZOOM_PER_PX));
    expect(wheelZoomFactor(100, false)).toBeCloseTo(1 / wheelZoomFactor(-100, false));
    expect(wheelZoomFactor(50, false) * wheelZoomFactor(50, false)).toBeCloseTo(
      wheelZoomFactor(100, false),
    );
  });

  it("reads a wheel that reports lines as that many lines of pixels", () => {
    expect(wheelZoomFactor(-3, true)).toBeCloseTo(wheelZoomFactor(-3 * WHEEL_LINE_PX, false));
  });
});
