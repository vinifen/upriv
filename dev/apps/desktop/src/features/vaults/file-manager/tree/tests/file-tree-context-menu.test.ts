/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultWorkspaceState,
  findNode,
  type FileTreeNode,
  type VaultWorkspaceState,
} from "@upriv/shared";
import { I18nProvider } from "@/i18n";
import { pressMoreOptions } from "@/lib/tests/pressMoreOptions";
import type { FileManagerApi } from "../../hooks/useVaultFileManager";
import { FileTreeContextMenu } from "../FileTreeContextMenu";

const TREE: FileTreeNode = {
  name: "",
  type: "folder",
  children: [
    { name: "note.md", type: "file" },
    {
      name: "docs",
      type: "folder",
      children: [
        { name: "a.md", type: "file" },
        { name: "b.md", type: "file" },
      ],
    },
  ],
};

afterEach(cleanup);

function renderMenu(
  osFolderAvailable: boolean,
  path = "/note.md",
  extra: Partial<FileManagerApi> = {},
  workspace: Partial<VaultWorkspaceState> = {},
) {
  const dispatch = vi.fn();
  const fm = {
    workspace: {
      ...createDefaultWorkspaceState(),
      ...workspace,
      contextMenu: { x: 10, y: 10, path },
    },
    nodeAt: (at: string) => findNode(TREE, at),
    osFolderAvailable,
    folderPresence: null,
    dispatch,
    showToast: vi.fn(),
    ...extra,
  } as unknown as FileManagerApi;
  render(
    createElement(I18nProvider, {
      locale: "en",
      children: createElement(FileTreeContextMenu, { fm }),
    }),
  );
  return dispatch;
}

/** The menu's entries, top to bottom, once its words load. */
async function entries(): Promise<(string | null)[]> {
  return (await screen.findAllByRole("menuitem")).map((item) => item.textContent);
}

/** Waits for the menu, then presses its More options. */
async function showMore() {
  await screen.findByText("More options");
  pressMoreOptions();
}

describe("FileTreeContextMenu", () => {
  it("keeps the least used entries of a row under More options", async () => {
    renderMenu(true);
    const file = ["Rename", "Show in unlocked folder"];
    expect(await entries()).toEqual([...file, "More options"]);
    await showMore();
    expect(await entries()).toEqual([...file, "Copy path", "Open in terminal", "Delete"]);
    cleanup();

    renderMenu(true, "/docs");
    const folder = ["New file", "New folder", ...file];
    expect(await entries()).toEqual([...folder, "More options"]);
    await showMore();
    expect(await entries()).toEqual([...folder, "Copy path", "Open in terminal", "Delete"]);
    cleanup();

    renderMenu(true, "/");
    const top = ["New file", "New folder", "Show in unlocked folder"];
    expect(await entries()).toEqual([...top, "More options"]);
    await showMore();
    expect(await entries()).toEqual([
      ...top,
      "Copy path",
      "Open in terminal",
      "Refresh",
      "Hide explorer",
    ]);
  });

  it("closes on the next right-click, on the menu or beside it", async () => {
    const dispatch = renderMenu(false);
    const menu = await screen.findByRole("menu");
    expect(fireEvent.contextMenu(menu)).toBe(false);
    expect(fireEvent.contextMenu(menu.previousElementSibling!)).toBe(false);
    expect(dispatch.mock.calls).toEqual([
      [{ type: "set_context_menu", menu: null }],
      [{ type: "set_context_menu", menu: null }],
    ]);
  });

  it("hides the OS folder actions when the vault has no mount", async () => {
    renderMenu(false);
    await showMore();
    expect(await entries()).toEqual(["Rename", "Copy path", "Delete"]);
  });

  it("offers no folder actions on a vault whose folder holds everything", async () => {
    renderMenu(true);
    await showMore();
    expect(screen.queryByText("Send to folder")).toBeNull();
    expect(screen.queryByText("Remove from folder")).toBeNull();
  });

  it("sends a file the folder does not hold, and hides the ways to open it there", async () => {
    const sendToFolder = vi.fn(async () => undefined);
    renderMenu(true, "/note.md", {
      folderPresence: new Map([["/note.md", "none"]]),
      sendToFolder,
    });
    fireEvent.click(await screen.findByText("Send to folder"));
    expect(sendToFolder).toHaveBeenCalledWith(["/note.md"]);
    cleanup();

    renderMenu(true, "/note.md", { folderPresence: new Map([["/note.md", "none"]]) });
    await showMore();
    expect(await entries()).toEqual(["Rename", "Send to folder", "Copy path", "Delete"]);
  });

  it("removes a file the folder holds", async () => {
    const removeFromFolder = vi.fn(async () => undefined);
    renderMenu(true, "/note.md", {
      folderPresence: new Map([["/note.md", "all"]]),
      removeFromFolder,
    });
    expect(await screen.findByText("Show in unlocked folder")).toBeTruthy();
    expect(screen.queryByText("Send to folder")).toBeNull();
    fireEvent.click(screen.getByText("Remove from folder"));
    expect(removeFromFolder).toHaveBeenCalledWith(["/note.md"]);
  });

  it("offers both on a folder that is partly there", async () => {
    renderMenu(true, "/note.md", { folderPresence: new Map([["/note.md", "some"]]) });
    expect(await screen.findByText("Send to folder")).toBeTruthy();
    expect(screen.getByText("Remove from folder")).toBeTruthy();
    expect(screen.getByText("Show in unlocked folder")).toBeTruthy();
  });

  it("keeps Show in unlocked folder on the root of an empty folder", async () => {
    renderMenu(true, "/", { folderPresence: new Map([["/", "none"]]) });
    expect(await screen.findByText("Send to folder")).toBeTruthy();
    expect(screen.getByText("Show in unlocked folder")).toBeTruthy();
  });

  it("offers Hide explorer only on the explorer root menu", async () => {
    const dispatch = renderMenu(false, "/");
    await showMore();
    fireEvent.click(screen.getByText("Hide explorer"));
    expect(dispatch).toHaveBeenCalledWith({ type: "set_explorer_collapsed", collapsed: true });

    cleanup();
    renderMenu(true);
    await showMore();
    expect(screen.getByText("Open in terminal")).toBeTruthy();
    expect(screen.queryByText("Hide explorer")).toBeNull();
  });

  it("offers Refresh on the explorer root menu only when an unlocked folder is live", async () => {
    const refreshExplorer = vi.fn(async () => undefined);
    renderMenu(true, "/", { refreshExplorer });
    await showMore();
    fireEvent.click(screen.getByText("Refresh"));
    expect(refreshExplorer).toHaveBeenCalledTimes(1);

    cleanup();
    renderMenu(false, "/");
    await showMore();
    expect(screen.getByText("Hide explorer")).toBeTruthy();
    expect(screen.queryByText("Refresh")).toBeNull();

    cleanup();
    renderMenu(true, "/note.md", { refreshExplorer });
    await showMore();
    expect(screen.getByText("Open in terminal")).toBeTruthy();
    expect(screen.queryByText("Refresh")).toBeNull();
  });

  it("saves an unsaved file first, and offers nothing to save on a clean one", async () => {
    const saveFile = vi.fn(async () => true);
    renderMenu(false, "/note.md", { saveFile }, { dirtyPaths: ["/note.md"] });
    const items = await screen.findAllByRole("menuitem");
    expect(items[0]?.textContent).toContain("Save");
    fireEvent.click(items[0]!);
    expect(saveFile).toHaveBeenCalledWith("/note.md");
    cleanup();

    renderMenu(false, "/note.md");
    await screen.findByText("Rename");
    expect(screen.queryByText("Save")).toBeNull();
  });

  it("saves every unsaved file under a folder, with their count", async () => {
    const saveFiles = vi.fn(async () => true);
    renderMenu(false, "/docs", { saveFiles }, { dirtyPaths: ["/note.md", "/docs/b.md"] });
    fireEvent.click(await screen.findByText("Save all (1)"));
    expect(saveFiles).toHaveBeenCalledWith(["/docs/b.md"]);
    cleanup();

    renderMenu(false, "/", {}, { dirtyPaths: ["/note.md", "/docs/b.md"] });
    expect(await screen.findByText("Save all (2)")).toBeTruthy();
    cleanup();

    renderMenu(false, "/docs", {}, { dirtyPaths: ["/note.md"] });
    await screen.findByText("Rename");
    expect(screen.queryByText(/Save all/)).toBeNull();
  });

  it("opens the group's menu on a row of a group of 2 or more", async () => {
    const requestDelete = vi.fn();
    const saveFiles = vi.fn(async () => true);
    const sendToFolder = vi.fn(async () => undefined);
    const copyText = vi.fn(async (_text: string) => undefined);
    renderMenu(
      true,
      "/note.md",
      {
        requestDelete,
        saveFiles,
        sendToFolder,
        copyText,
        folderPresence: new Map([
          ["/note.md", "all"],
          ["/docs", "none"],
        ]),
      },
      {
        selectedPaths: ["/note.md", "/docs", "/docs/a.md"],
        dirtyPaths: ["/docs/a.md"],
      },
    );
    expect(await screen.findByText("2 selected")).toBeTruthy();
    const group = ["Save all (1)", "Send to folder", "Remove from folder"];
    expect(await entries()).toEqual([...group, "More options"]);
    await showMore();
    // Single-row items stay off a group's menu.
    expect(await entries()).toEqual([...group, "Copy paths", "Delete (2)"]);
    fireEvent.click(screen.getByText("Save all (1)"));
    expect(saveFiles).toHaveBeenCalledWith(["/docs/a.md"]);
    fireEvent.click(screen.getByText("Send to folder"));
    expect(sendToFolder).toHaveBeenCalledWith(["/note.md", "/docs"]);
    fireEvent.click(screen.getByText("Copy paths"));
    expect(copyText).toHaveBeenCalledWith("/note.md\n/docs");
    fireEvent.click(screen.getByText("Delete (2)"));
    expect(requestDelete).toHaveBeenCalledWith(["/note.md", "/docs"]);
  });

  it("keeps a row's own menu on a row outside the group", async () => {
    renderMenu(false, "/note.md", {}, { selectedPaths: ["/docs", "/docs/a.md"] });
    expect(await screen.findByText("Rename")).toBeTruthy();
    expect(screen.queryByText(/Delete \(/)).toBeNull();
  });
});
