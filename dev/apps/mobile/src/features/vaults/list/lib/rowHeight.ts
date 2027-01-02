/** What a row keeps above and below its lines when it needs all its height. */
export const ROW_MIN_PADDING_Y = 8;
/** What the status keeps above and below its word. */
export const STATUS_BADGE_PADDING_Y = 3.5;
/** Between the name and the line of the status, around the status, and above a date below it. */
const BETWEEN_LINES = 4 + 2 * STATUS_BADGE_PADDING_Y + 2;

interface RowDensity {
  paddingY: number;
  titleSize: number;
}

/** A row's height, the same at every letter size of the phone and for a date beside or below the status. */
export function vaultRowHeight({ paddingY, titleSize }: RowDensity): number {
  return 2 * paddingY + Math.max(44, titleSize * 1.2 + 25);
}

/**
 * How much the phone's letter size may enlarge a row's texts, so that the name, the status, and a
 * date below it still fit in that height.
 */
export function vaultRowLetterLimit(density: RowDensity, narrow: boolean): number {
  const lines = density.titleSize * 1.2 + (narrow ? 11 + 14 : 13 + 16);
  const room = vaultRowHeight(density) - 2 * ROW_MIN_PADDING_Y - BETWEEN_LINES;
  return Math.max(1, room / lines);
}
