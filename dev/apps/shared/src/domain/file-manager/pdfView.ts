/** A PDF tab's zoom: the page width fitted to the pane, or a scale (1 is 100%). */
export type PdfZoom = "fit" | number;

export const PDF_ZOOM_MIN = 0.25;
export const PDF_ZOOM_MAX = 4;

/** The scales zoom − and + step through. */
export const PDF_ZOOM_STEPS: readonly number[] = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4,
];

/** `scale` within {@link PDF_ZOOM_MIN} and {@link PDF_ZOOM_MAX}, to two decimals. */
export function clampPdfZoom(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  const kept = Math.min(PDF_ZOOM_MAX, Math.max(PDF_ZOOM_MIN, scale));
  return Math.round(kept * 100) / 100;
}

/**
 * The step after `scale` toward larger pages (`1`) or smaller ones (`-1`); the
 * last step in that direction stays where it is.
 */
export function stepPdfZoom(scale: number, direction: 1 | -1): number {
  const current = clampPdfZoom(scale);
  const steps = direction > 0 ? PDF_ZOOM_STEPS : [...PDF_ZOOM_STEPS].reverse();
  const next = steps.find((step) => (direction > 0 ? step > current : step < current));
  return next ?? current;
}

/** Whether a tab can keep `value` as its zoom. */
export function isPdfZoom(value: unknown): value is PdfZoom {
  return (
    value === "fit" ||
    (typeof value === "number" &&
      Number.isFinite(value) &&
      value >= PDF_ZOOM_MIN &&
      value <= PDF_ZOOM_MAX)
  );
}

/** `page` among the document's `count` pages (1-based). */
export function clampPdfPage(page: number, count: number): number {
  if (count < 1) return 1;
  if (!Number.isFinite(page)) return 1;
  return Math.min(count, Math.max(1, Math.round(page)));
}
