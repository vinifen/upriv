/**
 * How wide a window may grow, by what it is for. On a phone the widths count
 * on a tablet and on its side. Every window picks one of these names.
 */
export const MODAL_WIDTHS = {
  /** A short question, or one password. */
  question: 448,
  /** A question with a list or a form in it. */
  form: 576,
  /** A list to work in. */
  list: 672,
  /** Settings, and text to read. */
  page: 768,
  /** Log lines. */
  wide: 1024,
} as const;

export type ModalSize = keyof typeof MODAL_WIDTHS;
