import { utf8ByteLength } from "../format/utf8";
import { isWindowsReservedName } from "../format/windowsReserved";

/**
 * Longest file or folder name, in bytes of UTF-8, as core counts it
 * (`LOGICAL_NAME_MAX`). A name that fits holds at most as many UTF-16 units,
 * so it also bounds a name input's `maxLength`. A vault's own name has its
 * own limit (`VAULT_DISPLAY_NAME_MAX_LENGTH`).
 */
export const LOGICAL_FILE_NAME_MAX_BYTES = 255;

// eslint-disable-next-line no-control-regex -- OS-forbidden on Windows; Linux/macOS also reject NUL/`/`.
const FORBIDDEN_CHARS = /[\\/:*?"<>|\x00-\x1f\x7f-\x9f]/;

/** File/folder names never flag `trailing` — persist strips trailing space/dot. */
export type FileNameValidationResult = "empty" | "invalid_chars" | "reserved" | "too_long" | null;

/**
 * Keep the user’s spelling (internal spaces stay). Strip only trailing
 * whitespace and dots — Windows cannot store those, other OSes should match.
 */
export function persistLogicalFileName(raw: string): string {
  return raw.replace(/[\p{White_Space}.]+$/u, "");
}

export function validateFileName(name: string): FileNameValidationResult {
  const persisted = persistLogicalFileName(name);
  if (!persisted) return "empty";
  if (utf8ByteLength(persisted) > LOGICAL_FILE_NAME_MAX_BYTES) return "too_long";
  if (FORBIDDEN_CHARS.test(persisted)) return "invalid_chars";
  if (isWindowsReservedName(persisted)) return "reserved";
  return null;
}

/** Inline rename error. Trailing space/dot is stripped on persist, not flagged. */
export function liveFileNameError(name: string): FileNameValidationResult {
  return validateFileName(name);
}

/** Persist form, or `null` when the OS cannot store this as one path component. */
export function acceptedLogicalFileName(raw: string): string | null {
  const name = persistLogicalFileName(raw);
  if (!name || validateFileName(name)) return null;
  return name;
}
