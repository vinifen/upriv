import { describe, expect, it } from "vitest";
import {
  clampPdfPage,
  clampPdfZoom,
  isPdfZoom,
  PDF_ZOOM_MAX,
  PDF_ZOOM_MIN,
  PDF_ZOOM_STEPS,
  stepPdfZoom,
} from "../pdfView";

describe("PDF zoom", () => {
  it("steps to the next step in each direction", () => {
    expect(stepPdfZoom(1, 1)).toBe(1.1);
    expect(stepPdfZoom(1, -1)).toBe(0.9);
    expect(stepPdfZoom(1.03, 1)).toBe(1.1);
    expect(stepPdfZoom(1.03, -1)).toBe(1);
  });

  it("stays at the last step in that direction", () => {
    expect(stepPdfZoom(PDF_ZOOM_MAX, 1)).toBe(PDF_ZOOM_MAX);
    expect(stepPdfZoom(PDF_ZOOM_MIN, -1)).toBe(PDF_ZOOM_MIN);
    expect(stepPdfZoom(99, -1)).toBe(3);
  });

  it("keeps a scale within its bounds, to two decimals", () => {
    expect(clampPdfZoom(0.01)).toBe(PDF_ZOOM_MIN);
    expect(clampPdfZoom(12)).toBe(PDF_ZOOM_MAX);
    expect(clampPdfZoom(1.23456)).toBe(1.23);
    expect(clampPdfZoom(Number.NaN)).toBe(1);
  });

  it("knows the zooms a tab can keep", () => {
    expect(isPdfZoom("fit")).toBe(true);
    expect(isPdfZoom(1.5)).toBe(true);
    expect(isPdfZoom(PDF_ZOOM_MAX + 0.01)).toBe(false);
    expect(isPdfZoom("page")).toBe(false);
    expect(isPdfZoom(Number.POSITIVE_INFINITY)).toBe(false);
  });

  it("has steps in order within the bounds", () => {
    expect([...PDF_ZOOM_STEPS].sort((a, b) => a - b)).toEqual(PDF_ZOOM_STEPS);
    expect(PDF_ZOOM_STEPS[0]).toBe(PDF_ZOOM_MIN);
    expect(PDF_ZOOM_STEPS[PDF_ZOOM_STEPS.length - 1]).toBe(PDF_ZOOM_MAX);
  });
});

describe("clampPdfPage", () => {
  it("keeps a page among the document's pages", () => {
    expect(clampPdfPage(12, 5)).toBe(5);
    expect(clampPdfPage(0, 5)).toBe(1);
    expect(clampPdfPage(2.6, 5)).toBe(3);
    expect(clampPdfPage(3, 0)).toBe(1);
    expect(clampPdfPage(Number.NaN, 5)).toBe(1);
  });
});
