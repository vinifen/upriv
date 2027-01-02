import type { DeviceSystem } from "../device";
import {
  BACKUPS_FOLDER_NAME,
  UNLOCKED_FOLDER_NAME,
  type FolderListKind,
  type FolderPathIssue,
} from "./types";

/**
 * Which paths a device group's rows may hold, and when two paths are the
 * same folder or one is inside another: core's `folder_list::path_rules`,
 * checked as text for the group's own system, so a Windows row is judged the
 * same way on a phone. Both test against `folder-path-cases.json`.
 */

/** Why `path` cannot be a row of a `list` list on a `system` device, or `null`. */
export function folderPathIssue(
  system: DeviceSystem,
  list: FolderListKind,
  path: string,
): FolderPathIssue | null {
  const trimmed = path.trim();
  if (!trimmed) return "empty";
  const parts = pathParts(system, trimmed);
  if (!parts) return "not_absolute";
  if (isUnderReservedUprivTree(trimmed)) return "reserved";
  const own = uprivFolderName(list);
  const others = [UNLOCKED_FOLDER_NAME, BACKUPS_FOLDER_NAME].filter((name) => name !== own);
  if (parts.segments.some((segment) => others.includes(segment))) return "overlap";
  return parts.segments.slice(0, -1).some((segment) => segment === own)
    ? "inside_upriv_folder"
    : null;
}

/** The folder Upriv makes in a row of a `list` list. A data folder's row has none to name. */
export function uprivFolderName(list: FolderListKind): string | null {
  switch (list) {
    case "unlocked_folder":
      return UNLOCKED_FOLDER_NAME;
    case "backup_folder":
      return BACKUPS_FOLDER_NAME;
    case "data_folder":
      return null;
  }
}

/** True when `a` and `b` name the same folder on a `system` device. */
export function sameFolderPath(system: DeviceSystem, a: string, b: string): boolean {
  const left = pathParts(system, a.trim());
  const right = pathParts(system, b.trim());
  return (
    !!left &&
    !!right &&
    left.root === right.root &&
    left.segments.length === right.segments.length &&
    left.segments.every((segment, index) => segment === right.segments[index])
  );
}

/** A Windows path, a Unix path, or a storage-access tree: some system can hold it. */
export function isAbsoluteAddress(path: string): boolean {
  const trimmed = path.trim();
  return (
    isContentUri(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\\\") ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  );
}

/** A phone's storage-access tree (`content://…`). */
export function isContentUri(path: string): boolean {
  return path.trim().toLowerCase().startsWith("content://");
}

/** An absolute path of a computer, which core reads with the OS: not a phone's tree. */
export function isAbsoluteOsFilesystemPath(path: string): boolean {
  return !isContentUri(path) && isAbsoluteAddress(path);
}

/**
 * The volume a storage-access id names, and the path in it
 * (`primary:Download/Upriv`). Documents given as a storage of its own
 * (`home:`, as Android 9 does) is the folder of the phone's storage it is.
 */
function volumeFolder(id: string): { volume: string; inside: string } {
  const colon = id.indexOf(":");
  const volume = colon < 0 ? id : id.slice(0, colon);
  const inside = colon < 0 ? "" : id.slice(colon + 1);
  return volume === "home"
    ? { volume: "primary", inside: inside ? `Documents/${inside}` : "Documents" }
    : { volume, inside };
}

/**
 * A folder as a list shows it. A phone's storage-access folder reads as
 * where it is: its folder in the phone's own storage (`Download/Upriv`), or
 * on another volume, such as a memory card, that volume's id first
 * (`1234-5678/Upriv`). Any other path shows as typed.
 */
export function folderShownName(path: string): string {
  const trimmed = path.trim();
  const id = contentFolderId(trimmed);
  return id === null ? trimmed : storageIdShown(id);
}

/** A storage-access id (`primary:Download/Upriv`) as {@link folderShownName} writes it. */
export function storageIdShown(id: string): string {
  const { volume, inside } = volumeFolder(id);
  const folder = inside.replace(/\/+$/, "");
  if (!folder) return volume;
  return volume === "primary" ? folder : `${volume}/${folder}`;
}

/**
 * The decoded id of the folder a storage-access address names
 * (`primary:Download/Upriv`): its document id, else its tree id. `null` for
 * any other path.
 */
function contentFolderId(uri: string): string | null {
  return contentFolder(uri)?.id ?? null;
}

/**
 * A storage-access address taken apart: its decoded authority, and the id
 * of the folder it names, its document id when it has one
 * (`…/tree/<tree id>/document/<document id>`), else its tree id. Split
 * before decoding: an id escapes its own `/`.
 */
function contentFolder(uri: string): { authority: string; id: string } | null {
  const trimmed = uri.trim();
  if (!isContentUri(trimmed)) return null;
  const rest = trimmed.slice("content://".length);
  const treeAt = rest.indexOf("/tree/");
  if (treeAt < 0) return null;
  const tree = rest.slice(treeAt + "/tree/".length);
  const documentAt = tree.indexOf("/document/");
  const raw = documentAt < 0 ? tree : tree.slice(documentAt + "/document/".length);
  if (!raw) return null;
  return { authority: percentDecoded(rest.slice(0, treeAt)), id: percentDecoded(raw) };
}

/**
 * The decoded document id of a picked file or folder in the phone's own
 * storage or a card, which says where it is. `null` for an address of any
 * other provider, whose ids are its own.
 */
export function storageDocumentId(uri: string): string | null {
  const trimmed = uri.trim();
  const provider = "content://com.android.externalstorage.documents/";
  if (!trimmed.startsWith(provider)) return null;
  const document = "document/";
  const rest = trimmed.slice(provider.length);
  return rest.startsWith(document)
    ? percentDecoded(rest.slice(document.length))
    : contentFolderId(trimmed);
}

/** Whether `path` has a `.upriv` segment, a storage-access tree checked decoded. */
export function isUnderReservedUprivTree(path: string): boolean {
  const trimmed = path.trim();
  if (isContentUri(trimmed)) {
    return percentDecoded(trimmed)
      .split(/[/\\]/)
      .some((segment) => {
        const tail = segment.split(":").pop() ?? segment;
        return segment.toLowerCase() === ".upriv" || tail.toLowerCase() === ".upriv";
      });
  }
  return trimmed.split(/[/\\]/).some((segment) => segment.toLowerCase() === ".upriv");
}

/** An absolute path taken apart: its root and its folders, case folded where the system ignores case. */
interface PathParts {
  root: string;
  segments: string[];
}

/** A stored address remains text on a foreign device. */
export function accountMarker(system: DeviceSystem, path: string) {
  if (system === "android" || system === "ios") return null;
  if (system === "linux" && /^\/(?:run\/)?media\/~(?:\/|$)/.test(path)) return "media";
  return (system === "windows" ? /^~(?:[\\/]|$)/ : /^~(?:\/|$)/).test(path) ? "home" : null;
}

function pathParts(system: DeviceSystem, path: string): PathParts | null {
  if (system !== "android" && system !== "ios") {
    const windows = system === "windows";
    const bases = system === "linux" ? ["~", "/media/~", "/run/media/~"] : ["~"];
    const root = bases.find(
      (base) =>
        path === base || path.startsWith(base + "/") || (windows && path.startsWith(base + "\\")),
    );
    if (root) {
      const tail = path.slice(root.length + 1);
      const segments = splitSegments(tail, windows ? /[\\/]/ : /\//, windows || system === "macos");
      if (
        tail.startsWith("/") ||
        (windows && (tail.startsWith("\\") || tail.includes(":"))) ||
        tail.includes("\0") ||
        segments.some((s) => s === "." || s === "..")
      )
        return null;
      return { root, segments };
    }
  }
  switch (system) {
    case "linux":
      return unixParts(path, false);
    case "macos":
    case "ios":
      return unixParts(path, true);
    case "windows":
      return windowsParts(path);
    case "android":
      return treeParts(path);
  }
}

function splitSegments(rest: string, separators: RegExp, fold: boolean): string[] {
  return rest
    .split(separators)
    .filter((segment) => segment.length > 0)
    .map((segment) => (fold ? segment.toLowerCase() : segment));
}

function unixParts(path: string, fold: boolean): PathParts | null {
  if (!path.startsWith("/")) return null;
  return { root: "/", segments: splitSegments(path.slice(1), /\//, fold) };
}

function windowsParts(path: string): PathParts | null {
  if (path.startsWith("\\\\") || path.startsWith("//")) {
    const segments = splitSegments(path.slice(2), /[\\/]/, true);
    if (segments.length < 2) return null;
    const share = segments.splice(0, 2);
    return { root: `\\\\${share.join("\\")}`, segments };
  }
  if (!/^[A-Za-z]:[\\/]/.test(path)) return null;
  return {
    root: path.slice(0, 2).toLowerCase(),
    segments: splitSegments(path.slice(3), /[\\/]/, true),
  };
}

/**
 * A storage-access folder, `content://<authority>/tree/<volume>:<path>` or a
 * folder inside such a tree (`…/document/<volume>:<path>`), compared on the
 * decoded volume and path of the folder it names.
 */
function treeParts(path: string): PathParts | null {
  const folder = contentFolder(path);
  if (!folder) return null;
  const { authority, id } = folder;
  const { volume, inside } = volumeFolder(id);
  if (!authority || !volume) return null;
  return { root: `${authority}/${volume}`, segments: splitSegments(inside, /\//, false) };
}

/** Percent escapes decoded, twice at most (a tree id escapes its document id once more). */
function percentDecoded(uri: string): string {
  let current = uri;
  for (let pass = 0; pass < 2; pass += 1) {
    const next = decodeOnce(current);
    if (next === current) break;
    current = next;
  }
  return current;
}

function decodeOnce(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    // A stray `%` that starts no escape stays as it is.
    return text.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
  }
}

/**
 * `folder` joined with `name` the way `system` writes paths, for showing a
 * folder Upriv makes. Inside a storage-access folder it is that folder's own
 * document address, as the system writes one.
 */
export function joinFolder(system: DeviceSystem, folder: string, name: string): string {
  const address = contentFolder(folder);
  if (address) {
    const [tree] = folder.trim().split("/document/");
    const parent = address.id.replace(/\/+$/, "");
    const id = parent.endsWith(":") ? parent + name : `${parent}/${name}`;
    return `${tree.replace(/\/+$/, "")}/document/${encodeURIComponent(id)}`;
  }
  const separator = system === "windows" ? "\\" : "/";
  return `${folder.trim().replace(/[\\/]+$/, "")}${separator}${name}`;
}

const PRIMARY_TREE = "content://com.android.externalstorage.documents/tree/primary%3A";

/** A relative path identifies primary storage. Keep pasted SAF addresses intact. */
export function phoneFolderAddress(text: string): string {
  if (!text || text.startsWith("content:") || text.includes("://")) return text;
  const path = text.replace(/^\//, "");
  if (path.split("/").some((part) => !part || part === "." || part === "..")) return text;
  try {
    return PRIMARY_TREE + encodeURIComponent(path);
  } catch {
    return text;
  }
}

/** Only abbreviate an editable address when the exact URI round-trips. */
export function phoneFolderInput(address: string): string {
  const shown = folderShownName(address);
  return phoneFolderAddress(shown) === address ? shown : address;
}
