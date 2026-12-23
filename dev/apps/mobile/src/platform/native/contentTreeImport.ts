import { isSafContentUri } from "@upriv/shared";
import { listGrantedImportFolder } from "@/features/vaults/file-manager/lib/osFileImport";
import {
  contentTreeFromFolderPick,
  contentTreeFromPickedFile,
  importContentTree,
  type ContentImportTree,
  type ContentTreeImportIo,
} from "./contentTreePlan";
import { releaseImportCache } from "./importCache";
import { nativePickedTrees } from "./pickedTrees";

export {
  contentTreeFromPickedFile,
  importContentTree,
  type ContentImportTree,
  type ContentTreeImportIo,
};

/** The documents of what the create window chose. */
interface Listing {
  tree: Promise<ContentImportTree>;
  failed: boolean;
}

/** What the create window chose, by its path, until a create takes it or the window drops it. */
const listings = new Map<string, Listing>();
const listingListeners = new Set<() => void>();

/** What each create took from the window, by its vault's id, until that create ends. */
const claims = new Map<string, { path: string; tree?: Promise<ContentImportTree> }>();

/** The new vaults a picked folder's import fills: made, with their files going in. */
let fillingVaults: readonly string[] = [];
const fillingListeners = new Set<() => void>();

/**
 * The new vaults a picked folder's import fills now, which read Importing…;
 * the same array until one starts or ends, for `useSyncExternalStore`.
 */
export function contentImportsFilling(): readonly string[] {
  return fillingVaults;
}

export function subscribeContentImportsFilling(listener: () => void): () => void {
  fillingListeners.add(listener);
  return () => {
    fillingListeners.delete(listener);
  };
}

/** The import of the new vault `vaultId` fills it (`on`), or ended. */
export function setContentImportFilling(vaultId: string, on: boolean): void {
  if (fillingVaults.includes(vaultId) === on) return;
  fillingVaults = on ? [...fillingVaults, vaultId] : fillingVaults.filter((id) => id !== vaultId);
  for (const listener of [...fillingListeners]) listener();
}

/** The chosen file is one document, with nothing to list. */
export function rememberContentTree(tree: ContentImportTree): void {
  listings.set(tree.directoryUri, { tree: Promise.resolve(tree), failed: false });
}

/**
 * List the chosen folder at `path`, once, while the window is still open: the
 * create that copies its files waits for it, and a folder that cannot be
 * listed is told there.
 */
export function startContentTreeListing(path: string, folderName: string): void {
  if (!isSafContentUri(path) || listings.has(path)) return;
  const tree = listGrantedImportFolder(path, folderName, true).then(contentTreeFromFolderPick);
  const listing: Listing = { tree, failed: false };
  listings.set(path, listing);
  tree.catch(() => {
    listing.failed = true;
    for (const listener of [...listingListeners]) listener();
  });
}

/** The chosen folder at `path` could not be listed. */
export function importFolderListingFailed(path: string): boolean {
  return listings.get(path)?.failed === true;
}

export function subscribeImportFolderListing(listener: () => void): () => void {
  listingListeners.add(listener);
  return () => {
    listingListeners.delete(listener);
  };
}

/** The create of `vaultId` takes what the window chose at `path`, and lets it go when it ends. */
export function claimPendingImport(vaultId: string, path: string): void {
  claims.set(vaultId, { path, tree: listings.get(path)?.tree });
  listings.delete(path);
}

/** The documents the create of `vaultId` copies in, once they are listed. */
export function contentTreeClaimedForCreate(
  vaultId: string,
): Promise<ContentImportTree> | undefined {
  return claims.get(vaultId)?.tree;
}

/** The create of `vaultId` ended, or never ran. Later calls for it do nothing. */
export function releaseClaimedImport(vaultId: string): void {
  const claim = claims.get(vaultId);
  if (!claim) return;
  claims.delete(vaultId);
  letGo(claim.path);
}

/** The window dropped its choice at `path`: something else was chosen, or it closed with no create. */
export function releasePendingImport(path: string): void {
  listings.delete(path);
  letGo(path);
}

/** Let one pick go: its hold on the picked folder, or its copy in the app's cache. */
function letGo(path: string): void {
  nativePickedTrees.release(path);
  // A copy that cannot be deleted goes when the system clears the app's cache.
  void releaseImportCache(path).catch(() => undefined);
}
