/**
 * A character no name holds, as core `is_refused_in_a_name`: a separator, one
 * Windows refuses, or a control character. Half of a surrogate pair is one
 * too: it is not text core can read.
 */
const REFUSED_IN_A_NAME = /[\\/:*?"<>|\p{Cc}\p{Cs}]/u;
const EVERY_REFUSED = new RegExp(REFUSED_IN_A_NAME.source, "gu");

export function hasRefusedCharacter(name: string): boolean {
  return REFUSED_IN_A_NAME.test(name);
}

/** `name` with `_` in the place of each character no name holds. */
export function replaceRefusedCharacters(name: string): string {
  return name.replace(EVERY_REFUSED, "_");
}
