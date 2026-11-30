import { isImportQueueSlotPath, isImportWalkPlaceholderPath } from "./pendingImport";
import { isDescendantPath } from "./treeOps";
import { isTreeStatusRow, type ExplorerRow } from "./treeUtils";

/**
 * The rows from `anchor` to `target`, both included, in the order the list
 * shows them, whichever comes first. An anchor the list no longer shows gives
 * the target alone.
 */
export function rangeBetween(
  rowPaths: readonly string[],
  anchor: string | null,
  target: string,
): string[] {
  const to = rowPaths.indexOf(target);
  if (to < 0) return [];
  const from = anchor === null ? -1 : rowPaths.indexOf(anchor);
  if (from < 0) return [target];
  return rowPaths.slice(Math.min(from, to), Math.max(from, to) + 1);
}

/**
 * What a group's action acts on: each path once, in order, without the paths
 * under another one of them, which go with that folder.
 */
export function topMostPaths(paths: readonly string[]): string[] {
  const top: string[] = [];
  for (const path of paths) {
    if (top.includes(path)) continue;
    if (paths.some((other) => other !== path && isDescendantPath(other, path))) continue;
    top.push(path);
  }
  return top;
}

/**
 * What an action on the row `path` acts on (its menu, a drag, Delete): the
 * group's top-most paths when `path` is in a group of 2 or more, else `path`
 * alone.
 */
export function pathsActedOn(path: string, group: readonly string[]): string[] {
  return group.length >= 2 && group.includes(path) ? topMostPaths(group) : [path];
}

/**
 * A row a group can hold: a file or folder of the vault. Never the root, a
 * status row, an import still on its way, a queue slot, or a placeholder.
 */
export function isSelectableRow(row: ExplorerRow, pendingPaths: ReadonlySet<string>): boolean {
  if (isTreeStatusRow(row) || row.path === "/") return false;
  return (
    !pendingPaths.has(row.path) &&
    !isImportQueueSlotPath(row.path) &&
    !isImportWalkPlaceholderPath(row.path)
  );
}

/** The paths of the rows a group can hold, in list order (select all). */
export function selectableRowPaths(
  rows: readonly ExplorerRow[],
  pendingPaths: ReadonlySet<string>,
): string[] {
  return rows.filter((row) => isSelectableRow(row, pendingPaths)).map((row) => row.path);
}
