import { VAULT_DISPLAY_NAME_MAX_LENGTH } from "./constants";
import { hasRefusedCharacter } from "../format/nameCharacters";
import { normalizeStoredName } from "../format/storedName";
import { isWindowsReservedName } from "../format/windowsReserved";

export type DisplayNameValidationCode =
  "empty" | "invalid_chars" | "trailing" | "reserved" | "too_long";

/** What the name of a vault or of a group breaks. A vault's has more rules (`validateVaultName`). */
export function validateDisplayName(name: string): DisplayNameValidationCode | null {
  const stored = normalizeStoredName(name);
  if (!stored) return "empty";
  if (stored.length > VAULT_DISPLAY_NAME_MAX_LENGTH) return "too_long";
  if (hasRefusedCharacter(stored)) return "invalid_chars";
  if (stored.endsWith(".")) return "trailing";
  if (isWindowsReservedName(stored)) return "reserved";
  return null;
}

/** Inline field error while typing. `allowEmpty` for optional “new group” inputs.
 * Persist trims/collapses spaces — in-progress spaces are not errors. */
export function liveDisplayNameError(
  name: string,
  options?: { allowEmpty?: boolean },
): DisplayNameValidationCode | null {
  const code = validateDisplayName(name);
  if (!code) return null;
  if (options?.allowEmpty && code === "empty") return null;
  return code;
}

/** First character of a word, uppercased (any code point — not letters-only). */
function firstCharUpper(word: string): string {
  for (const ch of word) {
    const upper = ch.toLocaleUpperCase();
    for (const out of upper) return out;
  }
  return "";
}

/**
 * List avatar from the vault name: first character of the first word,
 * plus the first character of the second word when there is one.
 * Always uppercase. One word → one character (“Notes” → “N”).
 */
export function vaultDisplayLetters(displayName: string): string {
  const words = normalizeStoredName(displayName).split(" ").filter(Boolean);
  if (words.length === 0) return "";
  const first = firstCharUpper(words[0] ?? "");
  if (words.length === 1) return first;
  return `${first}${firstCharUpper(words[1] ?? "")}`;
}
