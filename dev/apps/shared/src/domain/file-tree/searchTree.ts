import { joinPath, type VisibleTreeRow } from "./treeUtils";
import type { FileTreeNode } from "./types";

interface SearchRowOptions {
  /** Its folders stay open, because a new file is named in its own row. */
  renamingPath?: string | null;
  /** Folders collapsed in these results. What is under them stays out. */
  collapsed?: ReadonlySet<string>;
}

/**
 * Rows for an explorer search from core's answer (`vault_fs_search`), which
 * holds only the matches and the folders that lead to them: every entry of it,
 * depth first, except what is under a folder collapsed for this search.
 */
export function searchResultRows(
  root: FileTreeNode,
  { renamingPath = null, collapsed }: SearchRowOptions = {},
): VisibleTreeRow[] {
  const rows: VisibleTreeRow[] = [];
  const walk = (folder: FileTreeNode, folderPath: string, depth: number) => {
    for (const child of folder.children ?? []) {
      const path = joinPath(folderPath, child.name);
      rows.push({ path, node: child, depth });
      if (child.type !== "folder") continue;
      const renamingInside = renamingPath?.startsWith(`${path}/`) === true;
      if (renamingInside || !collapsed?.has(path)) walk(child, path, depth + 1);
    }
  };
  if (root.type === "folder") walk(root, "/", 0);
  return rows;
}
