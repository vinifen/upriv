import { joinFolder } from "@upriv/shared";

/**
 * `ACTION_OPEN_DOCUMENT_TREE` result ids.
 *
 * Shared Documents stays on the phone after uninstall. Android deletes
 * app-specific storage with the app, including a Documents directory the app
 * created there with no prompt. The system screen is the grant for the shared
 * folder. `content://…/tree/primary%3ADocuments/document/…` grants the whole
 * Documents directory. `primary:Documents/Upriv` is the folder inside it.
 * Android 9 gives Documents as a storage of its own: `home:` is Documents,
 * and `home:Upriv` the folder inside it.
 */
function safTreeDocumentId(uri: string): string | null {
  const marker = "/tree/";
  const start = uri.indexOf(marker);
  if (start < 0) return null;
  let rest = uri.slice(start + marker.length);
  const end = rest.indexOf("/");
  if (end >= 0) rest = rest.slice(0, end);
  try {
    return decodeURIComponent(rest);
  } catch {
    return rest;
  }
}

/** The shared Documents directory itself, not a folder the user created inside it. */
export function isAndroidSharedDocumentsRoot(uri: string): boolean {
  const id = safTreeDocumentId(uri)?.replace(/\/+$/, "");
  return id === "primary:Documents" || id === "home:";
}

/**
 * Where the data folder a granted tree serves is: the `Upriv` folder inside
 * Documents, or the granted folder itself.
 */
export function dataFolderAddress(tree: string): string {
  return isAndroidSharedDocumentsRoot(tree) ? joinFolder("android", tree, "Upriv") : tree;
}

/** `Documents/Upriv`. */
export function isAndroidDocumentsUprivFolder(uri: string): boolean {
  const id = safTreeDocumentId(uri)?.replace(/\/+$/, "");
  return id === "primary:Documents/Upriv" || id === "home:Upriv";
}

/**
 * Grant used as the Android default: Documents itself (confirmed in one step,
 * `Upriv` created inside) or a tree that is already `Documents/Upriv`.
 */
export function isAndroidDocumentsDefaultGrant(uri: string): boolean {
  return isAndroidSharedDocumentsRoot(uri) || isAndroidDocumentsUprivFolder(uri);
}
