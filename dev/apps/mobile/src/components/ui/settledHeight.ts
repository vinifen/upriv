/**
 * The height to keep once a view measured `next`: the taller of the two while
 * they are less than 1 dp apart.
 *
 * Android rounds a view's edges to whole pixels, so a view that moves half a
 * pixel can measure one pixel more or less. Where a measured height sets the
 * place of the view it came from (a window in the middle of the screen, a menu
 * above its button), taking each measure would draw the screen forever.
 */
export function settledHeight(current: number, next: number): number {
  return next < current && current - next <= 1 ? current : next;
}
