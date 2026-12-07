import { utf8ByteLength, utf8Prefix } from "../format/utf8";
import { isWindowsReservedName } from "../format/windowsReserved";

/**
 * Longest file or folder name, in bytes of UTF-8, as core counts it
 * (`LOGICAL_NAME_MAX`). A name that fits holds at most as many UTF-16 units,
 * so it also bounds a name input's `maxLength`. A vault's own name has its
 * own limit (`VAULT_DISPLAY_NAME_MAX_LENGTH`).
 */
export const LOGICAL_FILE_NAME_MAX_BYTES = 255;

// eslint-disable-next-line no-control-regex -- OS-forbidden on Windows; Linux/macOS also reject NUL/`/`.
const FORBIDDEN_CHARS = /[\\/:*?"<>|\x00-\x1f]/;
const FORBIDDEN_CHARS_GLOBAL = new RegExp(FORBIDDEN_CHARS.source, "g");

/** File/folder names never flag `trailing` — persist strips trailing space/dot. */
export type FileNameValidationResult = "empty" | "invalid_chars" | "reserved" | "too_long" | null;

/**
 * Keep the user’s spelling (internal spaces stay). Strip only trailing space/dot
 * — Windows cannot store those, other OSes should match.
 */
export function persistLogicalFileName(raw: string): string {
  return raw.replace(/[\s.]+$/u, "");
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

/**
 * Import / OS export: keep the original name unless a filesystem cannot store it.
 * Forbidden characters → `_`; trailing space/dot stripped; reserved stems get `_`.
 */
export function sanitizeLogicalFileName(raw: string, fallback = "file"): string {
  let next = persistLogicalFileName(raw.replace(FORBIDDEN_CHARS_GLOBAL, "_"));
  if (utf8ByteLength(next) > LOGICAL_FILE_NAME_MAX_BYTES) {
    next = persistLogicalFileName(truncatePreservingExtension(next, LOGICAL_FILE_NAME_MAX_BYTES));
  }
  if (!next || next === "." || next === "..") return fallback;
  if (isWindowsReservedName(next)) {
    next = persistLogicalFileName(markReservedStem(next));
  }
  if (validateFileName(next)) return fallback;
  return next;
}

/** `name` cut to `maxBytes` of UTF-8 between code points, keeping an extension that fits. */
function truncatePreservingExtension(name: string, maxBytes: number): string {
  const dot = name.lastIndexOf(".");
  if (dot > 0) {
    const ext = name.slice(dot);
    const extBytes = utf8ByteLength(ext);
    if (extBytes < maxBytes) {
      return `${utf8Prefix(name.slice(0, dot), maxBytes - extBytes)}${ext}`;
    }
  }
  return utf8Prefix(name, maxBytes);
}

function markReservedStem(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot > 0) return `${name.slice(0, dot)}_${name.slice(dot)}`;
  return `${name}_`;
}
