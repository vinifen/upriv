/** Rows drawn past each edge of the explorer's view, so a quick scroll never shows a gap. */
export const ROW_WINDOW_OVERSCAN = 10;

/** The explorer's row height before one is measured: `py-1` around `text-xs`. */
export const ROW_HEIGHT_ESTIMATE_PX = 24;

/** The rows to draw, `start` up to (not including) `end`, and the room the rows above and below take. */
export interface RowWindow {
  start: number;
  end: number;
  before: number;
  after: number;
}

/**
 * Which of `count` rows of `rowHeight` the explorer draws while its view shows
 * `viewportHeight` pixels from `scrollTop`: those in view and `overscan` more
 * on each side. The rest are room only, so a vault of any size draws a screen
 * of rows. A row taller than the others (a rename with its error) only pushes
 * the rows under it; the overscan covers the difference.
 */
export function rowWindow(
  count: number,
  rowHeight: number,
  scrollTop: number,
  viewportHeight: number,
  overscan = ROW_WINDOW_OVERSCAN,
): RowWindow {
  const height = rowHeight > 0 ? rowHeight : ROW_HEIGHT_ESTIMATE_PX;
  const first = Math.floor(Math.max(0, scrollTop) / height);
  const shown = Math.ceil(Math.max(0, viewportHeight) / height) + 1;
  const start = Math.min(count, Math.max(0, first - overscan));
  const end = Math.min(count, first + shown + overscan);
  return { start, end, before: start * height, after: (count - end) * height };
}
