import { firstFreeName, isUprivName } from "./portableName";
import type { FileTreeNode } from "./types";
import { findNode, joinPath } from "./treeUtils";

export { findNode } from "./treeUtils";

function cloneFileTreeNode(node: FileTreeNode): FileTreeNode {
  return node.children ? { ...node, children: node.children.map(cloneFileTreeNode) } : { ...node };
}

export function getParentPath(path: string): string {
  if (path === "/") return "/";
  const segments = path.split("/").filter(Boolean);
  segments.pop();
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

/** Folder paths from `/` down to the parent of `path` (for reveal-in-explorer). */
export function ancestorFolderPaths(path: string): string[] {
  if (!path || path === "/") return ["/"];
  const segments = path.split("/").filter(Boolean);
  const folders: string[] = ["/"];
  for (let i = 0; i < segments.length - 1; i += 1) {
    folders.push(`/${segments.slice(0, i + 1).join("/")}`);
  }
  return folders;
}

export function siblingNames(root: FileTreeNode, parentPath: string): string[] {
  const parent = findNode(root, parentPath);
  return parent?.children?.map((child) => child.name) ?? [];
}

export function isDescendantPath(ancestor: string, candidate: string): boolean {
  if (ancestor === "/") return candidate !== "/";
  return candidate === ancestor || candidate.startsWith(`${ancestor}/`);
}

/** Whether `path` is one of `paths`, or under one of them. */
export function isAtOrUnder(paths: ReadonlySet<string>, path: string): boolean {
  return paths.has(path) || isUnder(paths, path);
}

/** Whether a folder above `path` is one of `paths`. */
export function isUnder(paths: ReadonlySet<string>, path: string): boolean {
  let at = path;
  while (at !== "/") {
    at = getParentPath(at);
    if (paths.has(at)) return true;
  }
  return false;
}

/**
 * `base`, or the first of `stem_2.ext`, `stem_3.ext`, … free in the folder
 * `parentPath`, whose children `existing` names: the number goes before the
 * extension (`photo_2.jpg`), and Upriv's own names count as taken, as core's
 * `unique_file_name`.
 */
export function uniqueName(existing: readonly string[], base: string, parentPath: string): string {
  return firstFreeName(base, false, (name) => takenIn(existing, parentPath, name));
}

/**
 * `base`, or the first of `base_2`, `base_3`, … free in the folder
 * `parentPath` (`Photos_2`), as core's `unique_folder_name`.
 */
export function uniqueFolderName(
  existing: readonly string[],
  base: string,
  parentPath: string,
): string {
  return firstFreeName(base, true, (name) => takenIn(existing, parentPath, name));
}

function takenIn(existing: readonly string[], parentPath: string, name: string): boolean {
  return existing.includes(name) || isUprivName(joinPath(parentPath, name));
}

/**
 * `root` with `child` added under `parentPath`. A folder core has not listed
 * (no `children`) gets nothing: its listing will hold what is really there.
 */
export function addChild(
  root: FileTreeNode,
  parentPath: string,
  child: FileTreeNode,
): FileTreeNode {
  const next = cloneFileTreeNode(root);
  const parent = findNode(next, parentPath);
  if (!parent || parent.type !== "folder" || !parent.children) return root;
  parent.children = [...parent.children, child];
  return next;
}

/** `root` without the nodes at `paths`, in one copy however many there are. */
export function removeNodes(root: FileTreeNode, paths: readonly string[]): FileTreeNode {
  const gone = new Set(paths);
  const without = (node: FileTreeNode, path: string): FileTreeNode => {
    if (!node.children) return node;
    const children: FileTreeNode[] = [];
    for (const child of node.children) {
      const childPath = joinPath(path, child.name);
      if (!gone.has(childPath)) children.push(without(child, childPath));
    }
    return { ...node, children };
  };
  return without(root, "/");
}

export function renameNode(root: FileTreeNode, path: string, newName: string): FileTreeNode {
  if (path === "/") return root;
  const next = cloneFileTreeNode(root);
  const node = findNode(next, path);
  if (!node) return root;
  node.name = newName;
  return next;
}

export function moveNode(root: FileTreeNode, fromPath: string, toFolderPath: string): FileTreeNode {
  if (fromPath === "/" || fromPath === toFolderPath) return root;
  if (isDescendantPath(fromPath, toFolderPath)) return root;

  const node = findNode(root, fromPath);
  if (!node) return root;

  const targetParent = findNode(root, toFolderPath);
  if (!targetParent || targetParent.type !== "folder") return root;

  const targetNames = targetParent.children?.map((c) => c.name) ?? [];
  if (targetNames.includes(node.name) && getParentPath(fromPath) !== toFolderPath) return root;

  let next = removeNodes(root, [fromPath]);
  next = addChild(next, toFolderPath, cloneFileTreeNode(node));
  return next;
}

export function collectFilePaths(root: FileTreeNode, base = "/"): string[] {
  if (root.type === "file") return [base];
  return (root.children ?? []).flatMap((child) =>
    collectFilePaths(child, joinPath(base, child.name)),
  );
}

/** Same prefix rule as vault FS: exact `from` or any `from/…` descendant. */
export function remapLogicalPath(path: string, fromPrefix: string, toPrefix: string): string {
  if (path === fromPrefix) return toPrefix;
  if (path.startsWith(`${fromPrefix}/`)) {
    return `${toPrefix}${path.slice(fromPrefix.length)}`;
  }
  return path;
}

export function remapContentPaths(
  contents: Record<string, string>,
  fromPrefix: string,
  toPrefix: string,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [path, value] of Object.entries(contents)) {
    next[remapLogicalPath(path, fromPrefix, toPrefix)] = value;
  }
  return next;
}

export function removeContentPaths(
  contents: Record<string, string>,
  prefix: string,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [path, value] of Object.entries(contents)) {
    if (path !== prefix && !path.startsWith(`${prefix}/`)) next[path] = value;
  }
  return next;
}
