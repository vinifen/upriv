/** Ctrl and the wheel zoom by this much per pixel of travel, compounding. */
export const WHEEL_ZOOM_PER_PX = 0.002;
/** A wheel that reports lines moves about this many pixels per line. */
export const WHEEL_LINE_PX = 33;

/** The factor one wheel turn zooms by: above 1 toward larger, below 1 toward smaller. */
export function wheelZoomFactor(deltaY: number, inLines: boolean): number {
  const pixels = inLines ? deltaY * WHEEL_LINE_PX : deltaY;
  return Math.exp(-pixels * WHEEL_ZOOM_PER_PX);
}

/** `scale` rounded to two decimals, then kept within `min` and `max`. */
export function clampZoom(scale: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(scale * 100) / 100));
}

/**
 * The step after `scale` toward larger (`1`) or smaller (`-1`); the last step
 * in that direction stays where it is.
 */
export function stepZoom(scale: number, direction: 1 | -1, steps: readonly number[]): number {
  const ordered = direction > 0 ? steps : [...steps].reverse();
  const next = ordered.find((step) => (direction > 0 ? step > scale : step < scale));
  return next ?? scale;
}
