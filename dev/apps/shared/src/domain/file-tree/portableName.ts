import { utf8ByteLength, utf8Prefix } from "../format/utf8";
import { LOGICAL_FILE_NAME_MAX_BYTES, persistLogicalFileName } from "./fileNameValidation";

/**
 * The names an import gives what it brings in, as `upriv-core` gives them
 * (`store/portable.rs`, `store/tree.rs`). Core names every file and folder
 * itself; these mirror it only for what the screen shows before core
 * answers, and both test the cases in `portable-name-cases.json`.
 */

/**
 * A character no system holds in a name: a separator, one Windows refuses,
 * a control character (Unicode `Cc`), or half of a surrogate pair alone.
 */
// eslint-disable-next-line no-control-regex -- control characters are what this matches.
const NOT_PORTABLE = /[\\/:*?"<>|\x00-\x1f\x7f-\x9f]|\p{Cs}/gu;

const WINDOWS_DEVICE_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/;

/**
 * The longest extension, its dot included, that a name cut to
 * `LOGICAL_FILE_NAME_MAX_BYTES` keeps at its end.
 */
const KEPT_EXTENSION_MAX_BYTES = 32;

const SEED_PATH = "upriv-seed.txt";
const WORKSPACE_FILE = ".upriv-workspace.json";
/**
 * Folder beside the vault folder in a package, holding what Upriv keeps about
 * the file (core `META_DIR`).
 */
const META_DIR = ".upriv-meta";
const PLAIN_PREFIX = ".upriv-plain";

/**
 * `raw` as a name every system can hold: `\ / : * ? " < > |` and control
 * characters become `_`; trailing whitespace and dots go; a Windows device
 * name takes `_` after its first part (`aux_.txt`); a name over 255 bytes of
 * UTF-8 is cut between characters, keeping an extension of at most 32 bytes;
 * and a name nothing is left of is `_`.
 */
export function portableName(raw: string): string {
  let name = markDevice(persistLogicalFileName(raw.replace(NOT_PORTABLE, "_")));
  if (utf8ByteLength(name) > LOGICAL_FILE_NAME_MAX_BYTES) {
    name = markDevice(persistLogicalFileName(cutKeepingExtension(name)));
  }
  return name || "_";
}

/**
 * `name` with the number `number` (`photo_2.jpg`; a folder's after its whole
 * name, `v1.0_2`), the part before the number cut so the whole fits 255
 * bytes.
 */
export function numberedName(name: string, number: number, folder: boolean): string {
  const suffix = `_${number}`;
  const dot = folder ? -1 : name.lastIndexOf(".");
  if (dot > 0) {
    const extension = name.slice(dot);
    const room = Math.max(
      0,
      LOGICAL_FILE_NAME_MAX_BYTES - suffix.length - utf8ByteLength(extension),
    );
    const stem = utf8Prefix(name.slice(0, dot), room);
    if (stem) return `${stem}${suffix}${extension}`;
  }
  return `${utf8Prefix(name, LOGICAL_FILE_NAME_MAX_BYTES - suffix.length)}${suffix}`;
}

/**
 * `base`, or the first `numberedName` of it that `taken` does not hold.
 */
export function firstFreeName(
  base: string,
  folder: boolean,
  taken: (candidate: string) => boolean,
): string {
  if (!taken(base)) return base;
  let number = 2;
  while (taken(numberedName(base, number, folder))) number += 1;
  return numberedName(base, number, folder);
}

/**
 * A path an import skips, at any depth: a plain-text folder's marker and
 * its temporary files, and the `.upriv-meta` folder of an unpacked export.
 */
export function isSkippedOnImport(path: string): boolean {
  return logicalParts(path).some((part) => part.startsWith(PLAIN_PREFIX) || part === META_DIR);
}

/**
 * A path of Upriv's own that a person's file or folder takes only with a
 * number, as a name already taken: the seed in the top folder, the
 * file-manager layout in any folder, and the `.upriv-meta` folder.
 */
export function isUprivName(path: string): boolean {
  const parts = logicalParts(path);
  if (parts.some((part) => part.startsWith(PLAIN_PREFIX))) return false;
  return (
    parts.join("/") === SEED_PATH ||
    parts[parts.length - 1] === WORKSPACE_FILE ||
    parts.includes(META_DIR)
  );
}

/** The names of `path`, with or without its leading `/`. */
function logicalParts(path: string): string[] {
  return path.split("/").filter(Boolean);
}

/** `name`, or a Windows device name with `_` after its first part. */
function markDevice(name: string): string {
  const dot = name.indexOf(".");
  const first = dot === -1 ? name : name.slice(0, dot);
  if (!WINDOWS_DEVICE_NAMES.test(first.replace(/[a-z]/g, (c) => c.toUpperCase()))) return name;
  return `${first}_${name.slice(first.length)}`;
}

/** `name` cut to 255 bytes, keeping a short extension. */
function cutKeepingExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot > 0) {
    const extension = name.slice(dot);
    const extensionBytes = utf8ByteLength(extension);
    if (extensionBytes <= KEPT_EXTENSION_MAX_BYTES) {
      return `${utf8Prefix(name.slice(0, dot), LOGICAL_FILE_NAME_MAX_BYTES - extensionBytes)}${extension}`;
    }
  }
  return utf8Prefix(name, LOGICAL_FILE_NAME_MAX_BYTES);
}
