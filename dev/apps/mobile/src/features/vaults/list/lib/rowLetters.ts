import { VAULT_ROW_MIN_PADDING_Y, vaultRowHeight } from "@upriv/shared";

/** What the status keeps above and below its word. */
export const STATUS_BADGE_PADDING_Y = 3.5;
/** Between the name and the line of the status, around the status, and above a date below it. */
const BETWEEN_LINES = 4 + 2 * STATUS_BADGE_PADDING_Y + 2;

interface RowDensity {
  paddingY: number;
  titleSize: number;
}

/**
 * How much the phone's letter size may enlarge a row's texts, so that the name, the status, and a
 * date below it still fit in that height.
 */
export function vaultRowLetterLimit(density: RowDensity, narrow: boolean): number {
  const lines = density.titleSize * 1.2 + (narrow ? 11 + 14 : 13 + 16);
  const room = vaultRowHeight(density) - 2 * VAULT_ROW_MIN_PADDING_Y - BETWEEN_LINES;
  return Math.max(1, room / lines);
}
