import { getParentPath, type FileTreeNode, type VaultWorkspaceState } from "@upriv/shared";

/**
 * Folder under the pointer, else the selected folder, else the vault's top folder.
 * `nodeAt` finds a path among what the explorer shows (`FileManagerApi.nodeAt`).
 */
export function osFileImportParentPath(
  nodeAt: (path: string) => FileTreeNode | null,
  workspace: VaultWorkspaceState,
): string {
  const hover = workspace.dropTargetPath;
  if (hover) return hover;
  const selected = workspace.selectedPath;
  if (!selected || selected === "/") return "/";
  const node = nodeAt(selected);
  if (node?.type === "folder") return selected;
  return getParentPath(selected);
}
