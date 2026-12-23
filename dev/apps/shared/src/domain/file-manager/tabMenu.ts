import type { I18nKey } from "../../i18n/catalog";
import type { IconName } from "../icons";
import type { VaultWorkspaceAction } from "./workspaceReducer";

export type FileTabMenuItemId =
  "save" | "save_all" | "close" | "close_others" | "close_all" | "rename" | "delete";

export interface FileTabMenuItem {
  id: FileTabMenuItemId;
  icon: IconName;
  labelKey: I18nKey;
  danger?: boolean;
  /** It waits under More options, as the explorer's Delete does. */
  more?: boolean;
}

const FILE_TAB_MENU_ITEMS = {
  save: { id: "save", icon: "save", labelKey: "modal.file_manager.tabs.menu.save" },
  save_all: { id: "save_all", icon: "save", labelKey: "modal.file_manager.tabs.menu.save_all" },
  close: { id: "close", icon: "close", labelKey: "modal.file_manager.tabs.menu.close" },
  close_others: {
    id: "close_others",
    icon: "file",
    labelKey: "modal.file_manager.tabs.menu.close_others",
  },
  close_all: {
    id: "close_all",
    icon: "layers",
    labelKey: "modal.file_manager.tabs.menu.close_all",
  },
  rename: { id: "rename", icon: "pencil", labelKey: "modal.file_manager.context.rename" },
  delete: {
    id: "delete",
    icon: "trash",
    labelKey: "modal.file_manager.context.delete",
    danger: true,
    more: true,
  },
} as const satisfies Record<FileTabMenuItemId, FileTabMenuItem>;

/** What a tab's menu needs to know about its tab and the others. */
export interface FileTabMenuOptions {
  /** The tab is an import still on its way. */
  pending: boolean;
  /** The tab has unsaved changes. */
  dirty: boolean;
  /** How many open files have unsaved changes. */
  dirtyCount: number;
}

/**
 * Menu on an open-file tab (desktop right-click, mobile double-tap). Save
 * comes first while the tab is unsaved, then Save all while 2 or more files
 * are. Pending imports cannot be renamed or deleted yet, same as the
 * explorer menu.
 */
export function fileTabMenuItems(
  openTabs: readonly string[],
  options: FileTabMenuOptions,
): FileTabMenuItem[] {
  const ids: FileTabMenuItemId[] = [];
  if (options.dirty) ids.push("save");
  if (options.dirtyCount >= 2) ids.push("save_all");
  ids.push("close");
  if (openTabs.length > 1) ids.push("close_others", "close_all");
  if (!options.pending) ids.push("rename", "delete");
  return ids.map((id) => FILE_TAB_MENU_ITEMS[id]);
}

/** The items the file manager runs itself: the saves, and delete (confirm + RPC). */
export type FileManagerTabMenuItemId = Extract<FileTabMenuItemId, "save" | "save_all" | "delete">;

/** Workspace action for a tab menu item the file manager does not run itself. */
export function fileTabMenuAction(
  openTabs: readonly string[],
  path: string,
  id: Exclude<FileTabMenuItemId, FileManagerTabMenuItemId>,
): VaultWorkspaceAction {
  switch (id) {
    case "close":
      return { type: "request_close_tab", path };
    case "close_others":
      return { type: "request_close_tabs", paths: openTabs.filter((tab) => tab !== path) };
    case "close_all":
      return { type: "request_close_tabs", paths: [...openTabs] };
    case "rename":
      return { type: "start_rename", path };
  }
}
