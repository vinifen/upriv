import { isDescendantPath } from "../file-tree/treeOps";

/**
 * The unsaved files that are one of `paths` or sit under one of them (a
 * folder, the root `/` included), in `dirtyPaths` order: what Save all on a
 * folder or a group writes.
 */
export function dirtyPathsUnder(dirtyPaths: readonly string[], paths: readonly string[]): string[] {
  if (paths.length === 0) return [];
  return dirtyPaths.filter((dirty) => paths.some((path) => isDescendantPath(path, dirty)));
}
