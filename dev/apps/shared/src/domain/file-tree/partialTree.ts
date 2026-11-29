import { ancestorFolderPaths } from "./treeOps";
import { joinPath } from "./treeUtils";
import type { FileTreeNode, FileTreeNodeType, FolderListing, FolderPresence } from "./types";

/**
 * The folders the explorer shows, so the ones core lists: `/` and every
 * expanded folder whose ancestors are all expanded too. A folder hidden under
 * a collapsed one is not listed, whatever its own state.
 */
export function shownFolderPaths(expandedPaths: readonly string[]): string[] {
  const expanded = new Set(expandedPaths);
  const shown = ["/"];
  for (const path of expanded) {
    if (path === "/") continue;
    if (ancestorFolderPaths(path).every((folder) => folder === "/" || expanded.has(folder))) {
      shown.push(path);
    }
  }
  return shown;
}

function depthOf(path: string): number {
  return path === "/" ? 0 : path.split("/").filter(Boolean).length;
}

/**
 * The tree with each listing's children in place of what its folder held. A
 * child folder that was loaded with something in it keeps what it holds while
 * the listing does not say what it holds now, so listing a parent never hides
 * an open folder under it; a child the listing calls empty is empty. A listing whose folder is not in the tree
 * (its parent was never listed) or whose path is gone (`children` null) changes
 * nothing: the parent's own listing drops a folder that is gone.
 */
export function applyFolderListings(
  root: FileTreeNode,
  listings: readonly FolderListing[],
): FileTreeNode {
  let next = root;
  const ordered = [...listings].sort((a, b) => depthOf(a.path) - depthOf(b.path));
  for (const listing of ordered) {
    if (!listing.children) continue;
    const children = listing.children;
    next = replaceAt(next, listing.path, (folder) => {
      const before = new Map((folder.children ?? []).map((child) => [child.name, child]));
      const merged = children.map((child) => {
        const kept = before.get(child.name);
        return child.type === "folder" &&
          child.children === undefined &&
          kept?.type === "folder" &&
          kept.children?.length
          ? { ...child, children: kept.children }
          : child;
      });
      const updated: FileTreeNode = {
        name: listing.path === "/" ? listing.name : folder.name,
        type: "folder",
        children: merged,
      };
      if (listing.inFolder !== undefined) updated.inFolder = listing.inFolder;
      if (listing.presence !== undefined) updated.presence = listing.presence;
      return updated;
    });
  }
  return next;
}

/** `root` with `update` applied to the folder at `path`; `root` itself when that folder is not there. */
function replaceAt(
  root: FileTreeNode,
  path: string,
  update: (folder: FileTreeNode) => FileTreeNode,
): FileTreeNode {
  if (path === "/") return root.type === "folder" ? update(root) : root;
  const segments = path.split("/").filter(Boolean);
  const walk = (node: FileTreeNode, at: number): FileTreeNode | null => {
    const name = segments[at];
    const children = node.children;
    if (!children) return null;
    const index = children.findIndex((child) => child.name === name);
    const child = index >= 0 ? children[index] : undefined;
    if (!child || child.type !== "folder") return null;
    const replaced = at === segments.length - 1 ? update(child) : walk(child, at + 1);
    if (!replaced) return null;
    const nextChildren = children.slice();
    nextChildren[index] = replaced;
    return { ...node, children: nextChildren };
  };
  return walk(root, 0) ?? root;
}

/**
 * The tree without what is listed under folders the explorer no longer shows:
 * a collapsed folder lets go of its children, so the tree holds only what is
 * on screen. A folder known to be empty stays loaded, so it opens with
 * nothing to wait for. Unchanged parts keep their objects.
 */
export function dropUnloaded(root: FileTreeNode, shown: ReadonlySet<string>): FileTreeNode {
  const walk = (node: FileTreeNode, path: string): FileTreeNode => {
    if (node.type !== "folder" || !node.children) return node;
    if (path !== "/" && !shown.has(path) && node.children.length > 0) {
      return withoutChildren(node);
    }
    let changed = false;
    const children = node.children.map((child) => {
      const next = walk(child, joinPath(path, child.name));
      if (next !== child) changed = true;
      return next;
    });
    return changed ? { ...node, children } : node;
  };
  return walk(root, "/");
}

function withoutChildren(folder: FileTreeNode): FileTreeNode {
  const next: FileTreeNode = { name: folder.name, type: folder.type };
  if (folder.inFolder !== undefined) next.inFolder = folder.inFolder;
  if (folder.presence !== undefined) next.presence = folder.presence;
  return next;
}

/** A tree holding these paths and the folders above them, each folder listed. */
export function treeOfPaths(
  rootName: string,
  entries: readonly { path: string; type: FileTreeNodeType }[],
): FileTreeNode {
  const root: FileTreeNode = { name: rootName, type: "folder", children: [] };
  for (const { path, type } of entries) {
    const segments = path.split("/").filter(Boolean);
    let folder = root;
    segments.forEach((name, at) => {
      const last = at === segments.length - 1;
      const children = (folder.children ??= []);
      let child = children.find((node) => node.name === name);
      if (!child) {
        child =
          last && type === "file" ? { name, type: "file" } : { name, type: "folder", children: [] };
        children.push(child);
      }
      folder = child;
    });
  }
  return root;
}

/** How much of this entry the plain-text folder holds; null outside a vault of chosen files. */
export function nodePresence(node: FileTreeNode): FolderPresence | null {
  if (node.type === "folder") return node.presence ?? null;
  if (node.inFolder === undefined) return null;
  return node.inFolder ? "all" : "none";
}

/**
 * Presence by path of every loaded entry of a vault of chosen files; null for
 * any other vault, whose tree carries no marks. The root has an entry only
 * when it holds files.
 */
export function loadedFolderPresence(root: FileTreeNode): Map<string, FolderPresence> | null {
  if (root.inFolder === undefined) return null;
  const presence = new Map<string, FolderPresence>();
  if (root.presence) presence.set("/", root.presence);
  const walk = (folder: FileTreeNode, folderPath: string) => {
    for (const child of folder.children ?? []) {
      const path = joinPath(folderPath, child.name);
      const mark = nodePresence(child);
      if (mark) presence.set(path, mark);
      if (child.type === "folder") walk(child, path);
    }
  };
  walk(root, "/");
  return presence;
}
