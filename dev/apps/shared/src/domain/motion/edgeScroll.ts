/** A drag this close to an edge of its pane scrolls the pane. */
const EDGE_PX = 56;
/** The speed at the edge itself, and past it. */
const EDGE_SCROLL_PX_PER_MS = 0.9;

/**
 * How far the pane from `top` to `bottom` scrolls in `elapsedMs` while a drag
 * is at `y`: up near its top, down near its bottom, faster closer to the edge,
 * and 0 anywhere else. Whole pixels, since a pane may drop a fraction.
 */
export function edgeScrollBy(y: number, top: number, bottom: number, elapsedMs: number): number {
  // A short pane keeps a middle where nothing scrolls.
  const edge = Math.min(EDGE_PX, (bottom - top) / 3);
  const inside = y < top + edge ? y - top - edge : Math.max(0, y - bottom + edge);
  if (edge <= 0 || inside === 0) return 0;
  const by = Math.max(-1, Math.min(1, inside / edge)) * EDGE_SCROLL_PX_PER_MS * elapsedMs;
  return by < 0 ? Math.floor(by) : Math.ceil(by);
}
