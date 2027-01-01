import { fileNameOfPath } from "../format";
import {
  isAbsoluteAddress,
  isContentUri,
  storageDocumentId,
  storageIdShown,
} from "../folder-lists/paths";

export type ChosenKind = "file" | "folder";

/** A file or folder the person chose for a window that takes several at once. */
export interface ChosenItem {
  /** Where it is: a computer's path, or a phone's storage-access address. */
  path: string;
  name: string;
  kind: ChosenKind;
}

/** One line of the list of what was chosen. */
export interface ChosenItemRow {
  key: string;
  name: string;
  /** The folder it is in; empty when its address does not tell. */
  place: string;
  kind: ChosenKind;
  /** What is known about it, at the end of the line: its size. */
  detail?: string;
}

/** A path as Windows writes it: a drive's, or a share's. */
function isWindowsPath(address: string): boolean {
  return /^(?:[A-Za-z]:|\\\\)/.test(address);
}

/** A computer's path taken apart. A drive or a share chosen whole is in no folder. */
function computerItemShown(address: string): { name: string; place: string } {
  const windows = isWindowsPath(address);
  const separator = windows ? "\\" : "/";
  const path = windows ? address.replace(/\//g, separator) : address;
  const root = /^(?:\/|[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+)/.exec(path)?.[0] ?? "";
  const inside = path.slice(root.length).split(separator).filter(Boolean);
  const name = inside.pop();
  if (name === undefined) return { name: fileNameOfPath(path), place: "" };
  if (inside.length === 0) return { name, place: root };
  return { name, place: [root.replace(/[\\/]$/, ""), ...inside].join(separator) };
}

/**
 * The name of what is at `address`, and the folder it is in. `address` is a
 * computer's path, or a phone's storage-access address or document id
 * (`primary:Download/a.pdf`). A cloud provider's address tells no folder.
 */
export function chosenItemShown(address: string): { name: string; place: string } {
  if (isAbsoluteAddress(address) && !isContentUri(address)) return computerItemShown(address);
  const id = isContentUri(address) ? storageDocumentId(address) : address;
  if (id === null) return { name: "", place: "" };
  const shown = storageIdShown(id);
  const end = shown.lastIndexOf("/");
  return { name: shown.slice(end + 1), place: shown.slice(0, Math.max(0, end)) };
}

/** Tells one address from another: on Windows a path names the same item in any case and with either separator. */
function addressKey(address: string): string {
  const key = isWindowsPath(address) ? address.replace(/\\/g, "/").toLowerCase() : address;
  return key.length > 1 ? key.replace(/\/$/, "") : key;
}

/** True when `a` and `b` are the address of one item. */
export function sameChosenAddress(a: string, b: string): boolean {
  return addressKey(a) === addressKey(b);
}

/** `items` with what was just chosen after them. An item already there stays once. */
export function withChosenItems(
  items: readonly ChosenItem[],
  picked: readonly ChosenItem[],
): ChosenItem[] {
  const next = [...items];
  for (const item of picked) {
    if (!next.some(({ path }) => sameChosenAddress(path, item.path))) next.push(item);
  }
  return next;
}

/** The lines of `items`, each under the name it was chosen with. */
export function chosenItemRows(items: readonly ChosenItem[]): ChosenItemRow[] {
  return items.map(({ path, name, kind }) => ({
    key: path,
    name,
    place: chosenItemShown(path).place,
    kind,
  }));
}
