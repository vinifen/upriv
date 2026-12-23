import { ContextMenu, type ContextMenuItem } from "@/components/ui";
import { useTranslation } from "@/i18n";
import {
  dirtyPathsUnder,
  getParentPath,
  isPathDirty,
  pathsActedOn,
  type FolderPresence,
} from "@upriv/shared";
import type { FileManagerApi } from "../hooks/useVaultFileManager";

/** Send to folder fits what the folder lacks; Remove from folder what it holds. */
function folderActions(presences: readonly (FolderPresence | undefined)[]) {
  return {
    send: presences.some((presence) => presence === "none" || presence === "some"),
    remove: presences.some((presence) => presence === "all" || presence === "some"),
  };
}

/**
 * The explorer's right-click menu. On a row of a group of 2 or more it is the
 * group's menu (Save all, the folder's Send and Remove, Copy paths, Delete);
 * on any other row it is that row's own. Copying a path, Open in terminal,
 * Refresh, Hide explorer, and Delete wait under More options.
 */
export function FileTreeContextMenu({ fm }: { fm: FileManagerApi }) {
  const { t } = useTranslation();
  const menu = fm.workspace.contextMenu;
  const node = menu ? fm.nodeAt(menu.path) : null;
  if (!menu || !node) return null;

  const { path } = menu;
  const close = () => fm.dispatch({ type: "set_context_menu", menu: null });
  const group = pathsActedOn(path, fm.workspace.selectedPaths);
  const items = group.length >= 2 ? groupItems(fm, group, t) : rowItems(fm, path, t);
  const title =
    group.length >= 2
      ? t("modal.file_manager.selection.count", { count: String(group.length) })
      : path === "/"
        ? t("modal.file_manager.explorer.title")
        : node.name;

  return <ContextMenu x={menu.x} y={menu.y} title={title} items={items} onClose={close} />;
}

type Translate = ReturnType<typeof useTranslation>["t"];

async function copyText(fm: FileManagerApi, text: string, copied: string, t: Translate) {
  try {
    await fm.copyText(text);
    fm.showToast(copied);
  } catch {
    fm.showToast(t("modal.file_manager.toast.copy_failed"));
  }
}

function groupItems(fm: FileManagerApi, group: string[], t: Translate): ContextMenuItem[] {
  const items: ContextMenuItem[] = [];
  const unsaved = dirtyPathsUnder(fm.workspace.dirtyPaths, group);
  if (unsaved.length > 0) {
    items.push({
      id: "save-all",
      icon: "save",
      label: t("modal.file_manager.context.save_all", { count: String(unsaved.length) }),
      onSelect: () => void fm.saveFiles(unsaved),
    });
  }
  const folder = folderActions(group.map((path) => fm.folderPresence?.get(path)));
  if (folder.send) {
    items.push({
      id: "send-to-folder",
      icon: "arrow-up",
      label: t("modal.file_manager.context.send_to_folder"),
      onSelect: () => void fm.sendToFolder(group),
    });
  }
  if (folder.remove) {
    items.push({
      id: "remove-from-folder",
      icon: "arrow-down",
      label: t("modal.file_manager.context.remove_from_folder"),
      onSelect: () => void fm.removeFromFolder(group),
    });
  }
  items.push(
    {
      id: "copy-paths",
      icon: "copy",
      label: t("modal.file_manager.context.copy_paths"),
      more: true,
      onSelect: () =>
        void copyText(
          fm,
          group.join("\n"),
          t("modal.file_manager.toast.paths_copied", { count: String(group.length) }),
          t,
        ),
    },
    {
      id: "delete",
      icon: "trash",
      label: t("modal.file_manager.context.delete_count", { count: String(group.length) }),
      onSelect: () => fm.requestDelete(group),
      danger: true,
      more: true,
    },
  );
  return items;
}

function rowItems(fm: FileManagerApi, path: string, t: Translate): ContextMenuItem[] {
  const node = fm.nodeAt(path);
  const isRoot = path === "/";
  const isFolder = node?.type === "folder";
  const parentForCreate = isFolder ? path : getParentPath(path);
  const presence = fm.folderPresence?.get(path);
  const onDisk = isRoot || presence !== "none";

  const items: ContextMenuItem[] = [];
  if (!isFolder && isPathDirty(fm.workspace, path)) {
    items.push({
      id: "save",
      icon: "save",
      label: t("modal.file_manager.context.save"),
      onSelect: () => void fm.saveFile(path),
    });
  }
  const unsavedUnder = isFolder ? dirtyPathsUnder(fm.workspace.dirtyPaths, [path]) : [];
  if (unsavedUnder.length > 0) {
    items.push({
      id: "save-all",
      icon: "save",
      label: t("modal.file_manager.context.save_all", { count: String(unsavedUnder.length) }),
      onSelect: () => void fm.saveFiles(unsavedUnder),
    });
  }
  if (isFolder) {
    items.push(
      {
        id: "new-file",
        icon: "file",
        label: t("modal.file_manager.context.new_file"),
        onSelect: () => fm.createFile(parentForCreate),
      },
      {
        id: "new-folder",
        icon: "folder",
        label: t("modal.file_manager.context.new_folder"),
        onSelect: () => fm.createFolder(parentForCreate),
      },
    );
  }
  if (!isRoot) {
    items.push({
      id: "rename",
      icon: "pencil",
      label: t("modal.file_manager.context.rename"),
      onSelect: () => fm.dispatch({ type: "start_rename", path }),
    });
  }
  items.push({
    id: "copy",
    icon: "copy",
    label: t("modal.file_manager.context.copy_path"),
    more: true,
    onSelect: () => void copyText(fm, path, t("modal.file_manager.toast.copied"), t),
  });
  const folder = folderActions([presence]);
  if (folder.send) {
    items.push({
      id: "send-to-folder",
      icon: "arrow-up",
      label: t("modal.file_manager.context.send_to_folder"),
      onSelect: () => void fm.sendToFolder([path]),
    });
  }
  if (folder.remove) {
    items.push({
      id: "remove-from-folder",
      icon: "arrow-down",
      label: t("modal.file_manager.context.remove_from_folder"),
      onSelect: () => void fm.removeFromFolder([path]),
    });
  }
  if (fm.osFolderAvailable && onDisk) {
    items.push(
      {
        id: "open-system",
        icon: "file-manager",
        label: t("modal.file_manager.context.show_in_unlocked_folder"),
        onSelect: () => void fm.openInSystemFileManager(path),
      },
      {
        id: "open-terminal",
        icon: "terminal",
        label: t("modal.file_manager.context.open_terminal"),
        more: true,
        onSelect: () => void fm.openInTerminal(path),
      },
    );
  }
  if (isRoot) {
    if (fm.osFolderAvailable) {
      items.push({
        id: "refresh",
        icon: "refresh",
        label: t("modal.file_manager.explorer.refresh"),
        more: true,
        onSelect: () => void fm.refreshExplorer(),
      });
    }
    items.push({
      id: "hide-explorer",
      icon: "sidebar",
      label: t("modal.file_manager.explorer.hide"),
      more: true,
      onSelect: () => fm.dispatch({ type: "set_explorer_collapsed", collapsed: true }),
    });
  } else {
    items.push({
      id: "delete",
      icon: "trash",
      label: t("modal.file_manager.context.delete"),
      onSelect: () => fm.requestDelete([path]),
      danger: true,
      more: true,
    });
  }
  return items;
}
