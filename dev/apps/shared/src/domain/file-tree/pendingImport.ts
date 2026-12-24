import { importPathSegments } from "./importPaths";
import { firstFreeName, isSkippedOnImport, isUprivName, portableName } from "./portableName";
import { getParentPath, isDescendantPath } from "./treeOps";
import type { FileTreeNode } from "./types";
import { fileBaseName, findNode, joinPath } from "./treeUtils";

export type PendingImportEntry = {
  path: string;
  type: "file" | "folder";
  sessionId: number;
  landed?: boolean;
};

/** Synthetic explorer rows while an OS folder drop is still listing files. */
export const IMPORT_WALK_SLOT_COUNT = 3;
/**
 * File rows, and folder rows, drawn as soon as their names are known, before
 * any write starts. A larger drop still imports everything. Past this many,
 * one queue row per folder stands in for the names that are not on screen yet.
 */
export const IMPORT_EXPLORER_SKELETON_ROWS = 200;
export const IMPORT_WALK_SLOT_PREFIX = ".upriv-import-walk-";
/** One explorer row per folder with queued items that have no row of their own. */
export const IMPORT_QUEUE_SLOT_NAME = ".upriv-import-queue";

export function isImportWalkPlaceholderName(name: string): boolean {
  return name.startsWith(IMPORT_WALK_SLOT_PREFIX);
}

export function isImportWalkPlaceholderPath(path: string): boolean {
  return isImportWalkPlaceholderName(fileBaseName(path));
}

export function isImportQueueSlotPath(path: string): boolean {
  return fileBaseName(path) === IMPORT_QUEUE_SLOT_NAME;
}

export function walkPlaceholderEntries(
  parentPath: string,
  sessionId: number,
): PendingImportEntry[] {
  return Array.from({ length: IMPORT_WALK_SLOT_COUNT }, (_, index) => ({
    path: joinPath(parentPath, `${IMPORT_WALK_SLOT_PREFIX}${sessionId}-${index}`),
    type: "file",
    sessionId,
  }));
}

function childrenAt(tree: FileTreeNode | undefined, parentPath: string): FileTreeNode[] {
  if (!tree) return [];
  if (parentPath === "/" || parentPath === "") return tree.children ?? [];
  return findNode(tree, parentPath)?.children ?? [];
}

type ImportPlan = {
  entries: PendingImportEntry[];
  filePaths: (string | null)[];
};

/**
 * Planned vault paths for a drop/picker batch, named as core names them, in
 * batch order: every name made portable (`portableName`), a folder joining
 * the folder of its name or numbered when a file or Upriv holds it (as
 * `fs_ensure_folder`), and a file numbered when its name is taken (as
 * `fs_import_os_file`). An existing file is not marked pending.
 */
export function planPendingImport(
  parentPath: string,
  relativePaths: readonly string[],
  sessionId: number,
  tree?: FileTreeNode,
): ImportPlan {
  const reserved = new Map<string, Set<string>>();
  const takenAt = (parent: string): Set<string> => {
    let names = reserved.get(parent);
    if (!names) {
      names = new Set(childrenAt(tree, parent).map((child) => child.name));
      reserved.set(parent, names);
    }
    return names;
  };
  const childKind = (parent: string, name: string): FileTreeNode["type"] | null =>
    childrenAt(tree, parent).find((child) => child.name === name)?.type ?? null;

  const byPath = new Map<string, PendingImportEntry>();
  // What the vault or this batch holds at a path.
  const kindAt = (parent: string, name: string): FileTreeNode["type"] | null =>
    childKind(parent, name) ?? byPath.get(joinPath(parent, name))?.type ?? null;
  const filePaths: (string | null)[] = [];
  for (const relative of relativePaths) {
    const segments = importPathSegments(relative);
    if (segments.length === 0 || isSkippedOnImport(segments.join("/"))) {
      filePaths.push(null);
      continue;
    }
    let current = parentPath;
    for (let index = 0; index < segments.length; index += 1) {
      const portable = portableName(segments[index] ?? "");
      if (index < segments.length - 1) {
        const folder = current;
        const name = firstFreeName(
          portable,
          true,
          (candidate) =>
            isUprivName(joinPath(folder, candidate)) || kindAt(folder, candidate) === "file",
        );
        const next = joinPath(current, name);
        if (kindAt(current, name) !== "folder") {
          byPath.set(next, { path: next, type: "folder", sessionId });
          takenAt(current).add(name);
        }
        current = next;
        continue;
      }
      const taken = takenAt(current);
      const name = firstFreeName(
        portable,
        false,
        (candidate) => taken.has(candidate) || isUprivName(joinPath(current, candidate)),
      );
      taken.add(name);
      current = joinPath(current, name);
      byPath.set(current, { path: current, type: "file", sessionId });
    }
    filePaths.push(current === parentPath ? null : current);
  }
  return { entries: [...byPath.values()], filePaths };
}

/** Explorer rows for a batch. The full pending list stays in memory for retry. */
export function pendingEntriesForExplorer(
  pending: readonly PendingImportEntry[],
  activePaths: ReadonlySet<string>,
): PendingImportEntry[] {
  const visible: PendingImportEntry[] = [];
  const drawn = { file: 0, folder: 0 };
  /** Folders with no row, and the folders on screen that hold more than they show. */
  const undrawn = new Set<string>();
  const holdingMore = new Set<string>();
  for (const entry of pending) {
    if (isImportWalkPlaceholderPath(entry.path)) {
      visible.push(entry);
      continue;
    }
    let parent = getParentPath(entry.path);
    // A file being written, or written, shows with the folders above it.
    const started = entry.landed || activePaths.has(entry.path);
    if (started || (drawn[entry.type] < IMPORT_EXPLORER_SKELETON_ROWS && !undrawn.has(parent))) {
      visible.push(entry);
      drawn[entry.type] += 1;
      continue;
    }
    if (entry.type === "folder") undrawn.add(entry.path);
    while (undrawn.has(parent)) parent = getParentPath(parent);
    holdingMore.add(parent);
  }
  const slots: PendingImportEntry[] = [...holdingMore].sort().map((parent) => ({
    path: joinPath(parent, IMPORT_QUEUE_SLOT_NAME),
    type: "file",
    sessionId: 0,
  }));
  return [...visible, ...slots];
}

/**
 * The folders a batch may land in that may already exist: `parentPath` and
 * each folder of the relative paths under it, named as the import names them.
 * Listing them first lets the plan pick the same free names as core.
 */
export function importPlanFolders(parentPath: string, relativePaths: readonly string[]): string[] {
  const folders = new Set<string>([parentPath]);
  for (const relative of relativePaths) {
    const segments = importPathSegments(relative);
    if (segments.length === 0 || isSkippedOnImport(segments.join("/"))) continue;
    let current = parentPath;
    for (const segment of segments.slice(0, -1)) {
      current = joinPath(current, portableName(segment));
      folders.add(current);
    }
  }
  return [...folders];
}

export function pendingEntriesFromRelativePaths(
  parentPath: string,
  relativePaths: readonly string[],
  sessionId: number,
  tree?: FileTreeNode,
): PendingImportEntry[] {
  return planPendingImport(parentPath, relativePaths, sessionId, tree).entries;
}

export function replaceSessionPending(
  pending: readonly PendingImportEntry[],
  sessionId: number,
  next: readonly PendingImportEntry[],
): PendingImportEntry[] {
  return [...pending.filter((entry) => entry.sessionId !== sessionId), ...next];
}

export function dropSessionPending(
  pending: readonly PendingImportEntry[],
  sessionId: number,
): PendingImportEntry[] {
  return pending.filter((entry) => entry.sessionId !== sessionId);
}

/** Without the entries at `path` or under it: that item was deleted. */
export function dropPendingUnder(
  pending: readonly PendingImportEntry[],
  path: string,
): PendingImportEntry[] {
  return pending.filter((entry) => !isDescendantPath(path, entry.path));
}

/**
 * `tree` with each entry's path and the folders above it, in one copy however
 * many there are. Nothing is added under a folder core has not listed: its
 * listing holds what is really there.
 */
export function mergePendingIntoTree(
  tree: FileTreeNode,
  pending: readonly Pick<PendingImportEntry, "path" | "type">[],
): FileTreeNode {
  type Copy = { node: FileTreeNode; children: Map<string, FileTreeNode> };
  const root = { ...tree };
  const copies = new Map<string, Copy | null>();
  let added = false;

  const copyOf = (node: FileTreeNode): Copy | null =>
    node.type === "folder" && node.children
      ? { node, children: new Map(node.children.map((child) => [child.name, child])) }
      : null;
  const folderAt = (path: string): Copy | null => {
    const held = copies.get(path);
    if (held !== undefined) return held;
    let copy: Copy | null = null;
    if (path === "/") {
      copy = copyOf(root);
    } else {
      const parent = folderAt(getParentPath(path));
      if (parent) {
        const name = fileBaseName(path);
        const there = parent.children.get(name);
        if (!there) added = true;
        const node: FileTreeNode = there ? { ...there } : { name, type: "folder", children: [] };
        parent.children.set(name, node);
        copy = copyOf(node);
      }
    }
    copies.set(path, copy);
    return copy;
  };

  for (const { path, type } of pending) {
    if (path === "/") continue;
    if (type === "folder") {
      folderAt(path);
      continue;
    }
    const parent = folderAt(getParentPath(path));
    const name = fileBaseName(path);
    if (!parent || parent.children.has(name)) continue;
    parent.children.set(name, { name, type });
    added = true;
  }
  if (!added) return tree;
  for (const copy of copies.values()) {
    if (copy) copy.node.children = [...copy.children.values()];
  }
  return root;
}

/** `root` with `path` and the folders above it, as {@link mergePendingIntoTree} adds them. */
export function ensureNodeAtPath(
  root: FileTreeNode,
  path: string,
  type: "file" | "folder",
): FileTreeNode {
  return mergePendingIntoTree(root, [{ path, type }]);
}

export function attachImportedPath(tree: FileTreeNode, path: string): FileTreeNode {
  return ensureNodeAtPath(tree, path, "file");
}

/** A file this session is encrypting now. Queued files are not added until they start. */
export type ActiveImportWrite = {
  sessionId: number;
  path: string;
  startedAt: number;
};

export function upsertActiveImportWrite(
  writes: readonly ActiveImportWrite[],
  next: ActiveImportWrite,
): ActiveImportWrite[] {
  const rest = writes.filter(
    (write) => write.sessionId !== next.sessionId || write.path !== next.path,
  );
  return [...rest, next];
}

export function dropActiveImportWritesForSession(
  writes: readonly ActiveImportWrite[],
  sessionId: number,
): ActiveImportWrite[] {
  return writes.filter((write) => write.sessionId !== sessionId);
}

export function dropActiveImportWritePath(
  writes: readonly ActiveImportWrite[],
  path: string,
  sessionId: number,
): ActiveImportWrite[] {
  return writes.filter((write) => write.path !== path || write.sessionId !== sessionId);
}

/** Without the writes at `path` or under it: that item was deleted. */
export function dropActiveImportWritesUnder(
  writes: readonly ActiveImportWrite[],
  path: string,
): ActiveImportWrite[] {
  return writes.filter((write) => !isDescendantPath(path, write.path));
}

export function activeImportWriteForPath(
  writes: readonly ActiveImportWrite[],
  path: string | null | undefined,
): ActiveImportWrite | undefined {
  if (!path) return undefined;
  return writes.find((write) => write.path === path);
}

export type LandedImport = {
  path: string;
  /** Planned row replaced by `path`, or `null` when no row remained for the file. */
  planned: string | null;
};

/** Apply one animation frame of a large import to `sessionId`'s rows.
 * A frame delivered after cancellation finds no rows for `sessionId` and leaves
 * `pending` unchanged so it cannot recreate rows or update a newer batch. */
export function applyImportFrame(
  pending: PendingImportEntry[],
  sessionId: number,
  landed: readonly LandedImport[],
  dropped: readonly string[] = [],
): PendingImportEntry[] {
  if (!pending.length || (!landed.length && !dropped.length)) return pending;

  const dropSet = dropped.length ? new Set(dropped) : null;
  const byPlanned = new Map<string, string>();
  const additions: string[] = [];
  let hasRenames = false;
  for (const item of landed) {
    if (item.planned === null) {
      additions.push(item.path);
    } else {
      byPlanned.set(item.planned, item.path);
      if (item.planned !== item.path) hasRenames = true;
    }
  }

  if (!dropSet && !hasRenames && !additions.length) {
    let next: PendingImportEntry[] | undefined;
    for (let index = 0; index < pending.length && byPlanned.size > 0; index++) {
      const entry = pending[index]!;
      if (entry.sessionId !== sessionId || entry.type !== "file") continue;
      if (!byPlanned.delete(entry.path) || entry.landed) continue;
      next ??= pending.slice();
      next[index] = { ...entry, landed: true };
    }
    return next ?? pending;
  }

  let hasSession = false;
  let hasFolders = false;
  let changed = false;
  let needsPrune = false;
  const kept: PendingImportEntry[] = [];
  const sessionFilePaths = new Set<string>();

  for (const entry of pending) {
    if (entry.sessionId !== sessionId) {
      kept.push(entry);
      continue;
    }
    hasSession = true;
    if (entry.type === "folder") {
      hasFolders = true;
      kept.push(entry);
      continue;
    }
    if (dropSet?.has(entry.path)) {
      changed = true;
      needsPrune = true;
      continue;
    }
    const landedPath = byPlanned.get(entry.path);
    if (landedPath !== undefined) {
      byPlanned.delete(entry.path);
      if (landedPath === entry.path) {
        if (!sessionFilePaths.has(entry.path)) {
          if (!entry.landed) {
            kept.push({ ...entry, landed: true });
            changed = true;
          } else {
            kept.push(entry);
          }
          sessionFilePaths.add(entry.path);
        } else {
          changed = true;
        }
      } else {
        changed = true;
        if (getParentPath(entry.path) !== getParentPath(landedPath)) {
          needsPrune = true;
        }
        if (!sessionFilePaths.has(landedPath)) {
          kept.push({ ...entry, path: landedPath, landed: true });
          sessionFilePaths.add(landedPath);
        } else {
          needsPrune = true;
        }
      }
      continue;
    }
    if (!sessionFilePaths.has(entry.path)) {
      kept.push(entry);
      sessionFilePaths.add(entry.path);
    } else {
      changed = true;
    }
  }

  if (!hasSession) return pending;

  for (const path of additions) {
    if (sessionFilePaths.has(path)) continue;
    kept.push({ path, type: "file", sessionId, landed: true });
    sessionFilePaths.add(path);
    changed = true;
  }

  if (!changed) return pending;
  if (!needsPrune || !hasFolders) return kept;
  return pruneEmptySessionFolders(kept, sessionId);
}

export function unresolvedPathsForImports(pending: readonly PendingImportEntry[]): Set<string> {
  const paths = new Set<string>();
  for (const entry of pending) {
    if (!entry.landed) paths.add(entry.path);
  }
  return paths;
}

function pruneEmptySessionFolders(
  entries: PendingImportEntry[],
  sessionId: number,
): PendingImportEntry[] {
  // Only folders with files in this session survive. Stop at the first shared
  // ancestor because its own parents have already been recorded.
  const needed = new Set<string>();
  for (const entry of entries) {
    if (entry.sessionId !== sessionId || entry.type !== "file") continue;
    let parent = getParentPath(entry.path);
    while (parent !== "/" && !needed.has(parent)) {
      needed.add(parent);
      parent = getParentPath(parent);
    }
  }
  return entries.filter(
    (entry) => entry.sessionId !== sessionId || entry.type === "file" || needed.has(entry.path),
  );
}

export function dropResolvedPending(
  pending: readonly PendingImportEntry[],
  resolvedPath: string,
  sessionId: number,
): PendingImportEntry[] {
  let hasFolders = false;
  const withoutFile = pending.filter((entry) => {
    if (entry.sessionId !== sessionId) return true;
    if (isImportWalkPlaceholderPath(entry.path)) return false;
    if (entry.type === "folder") {
      hasFolders = true;
      return true;
    }
    return entry.path !== resolvedPath;
  });
  if (!hasFolders) return withoutFile;
  return pruneEmptySessionFolders(withoutFile, sessionId);
}
