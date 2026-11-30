/**
 * Leading character on a fenced code block's info string (` ```* `, ` ```*name `,
 * ` ```* name `) that marks the block as hidden in Read view.
 */
export const SECRET_FENCE_PREFIX = "*";

/**
 * What Read view shows in place of a hidden block: the same mask whatever
 * the text's length or line count, so neither shows.
 */
export const SECRET_FENCE_MASK = "********";

export interface ParsedFenceInfo {
  /** Label candidate with the leading `*` removed, or `null` when absent. */
  label: string | null;
  /** The fence starts with `*`, so Read view masks its text. */
  secret: boolean;
}

/**
 * Split a CommonMark code fence's `lang` and `meta` into its display label
 * candidate (still unvalidated) and whether the block is hidden.
 *
 * - ` ```* ` -> `{ label: null, secret: true }`
 * - ` ```*name ` -> `{ label: "name", secret: true }`
 * - ` ```* name ` -> `{ label: "name", secret: true }`
 * - ` ```name ` -> `{ label: "name", secret: false }`
 */
export function parseFenceInfo(
  lang: string | null | undefined,
  meta?: string | null,
): ParsedFenceInfo {
  const head = lang?.trim() ?? "";
  if (!head) return { label: null, secret: false };
  if (!head.startsWith(SECRET_FENCE_PREFIX)) return { label: head, secret: false };
  const rest = head.slice(SECRET_FENCE_PREFIX.length);
  if (rest) return { label: rest, secret: true };
  const next = meta?.trim().split(/\s+/, 1)[0] ?? "";
  return { label: next || null, secret: true };
}
