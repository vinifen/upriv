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

describe("FileTreeContextMenu", () => {
  it("hides the OS folder actions when the vault has no mount", async () => {
    renderMenu(false);
    expect(await screen.findByText("Copy path")).toBeTruthy();
    expect(screen.queryByText("Show in unlocked folder")).toBeNull();
    expect(screen.queryByText("Open in terminal")).toBeNull();
  });

  it("shows the OS folder actions when the mount is live", async () => {
    renderMenu(true);
    expect(await screen.findByText("Show in unlocked folder")).toBeTruthy();
    expect(screen.getByText("Open in terminal")).toBeTruthy();
  });

  it("offers no folder actions on a vault whose folder holds everything", async () => {
    renderMenu(true);
    await screen.findByText("Copy path");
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
    await screen.findByText("Send to folder");
    expect(screen.queryByText("Remove from folder")).toBeNull();
    expect(screen.queryByText("Show in unlocked folder")).toBeNull();
    expect(screen.queryByText("Open in terminal")).toBeNull();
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
    fireEvent.click(await screen.findByText("Hide explorer"));
    expect(dispatch).toHaveBeenCalledWith({ type: "set_explorer_collapsed", collapsed: true });

    cleanup();
    renderMenu(false);
    expect(await screen.findByText("Copy path")).toBeTruthy();
    expect(screen.queryByText("Hide explorer")).toBeNull();
  });

  it("offers Refresh on the explorer root menu only when an unlocked folder is live", async () => {
    const refreshExplorer = vi.fn(async () => undefined);
    renderMenu(true, "/", { refreshExplorer });
    fireEvent.click(await screen.findByText("Refresh"));
    expect(refreshExplorer).toHaveBeenCalledTimes(1);

    cleanup();
    renderMenu(false, "/");
    expect(await screen.findByText("Hide explorer")).toBeTruthy();
    expect(screen.queryByText("Refresh")).toBeNull();

    cleanup();
    renderMenu(true, "/note.md", { refreshExplorer });
    expect(await screen.findByText("Copy path")).toBeTruthy();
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
    await screen.findByText("Copy path");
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
    await screen.findByText("Copy path");
    expect(screen.queryByText(/Save all/)).toBeNull();
  });

  it("opens the group's menu on a row of a group of 2 or more", async () => {
    const requestDelete = vi.fn();
    const saveFiles = vi.fn(async () => true);
    const sendToFolder = vi.fn(async () => undefined);
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    renderMenu(
      true,
      "/note.md",
      {
        requestDelete,
        saveFiles,
        sendToFolder,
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
    // Single-row items stay off a group's menu.
    for (const single of ["Rename", "New file", "Show in unlocked folder", "Open in terminal"]) {
      expect(screen.queryByText(single)).toBeNull();
    }
    fireEvent.click(screen.getByText("Save all (1)"));
    expect(saveFiles).toHaveBeenCalledWith(["/docs/a.md"]);
    fireEvent.click(screen.getByText("Send to folder"));
    expect(sendToFolder).toHaveBeenCalledWith(["/note.md", "/docs"]);
    expect(screen.getByText("Remove from folder")).toBeTruthy();
    fireEvent.click(screen.getByText("Copy paths"));
    expect(writeText).toHaveBeenCalledWith("/note.md\n/docs");
    fireEvent.click(screen.getByText("Delete (2)"));
    expect(requestDelete).toHaveBeenCalledWith(["/note.md", "/docs"]);
  });

  it("keeps a row's own menu on a row outside the group", async () => {
    renderMenu(false, "/note.md", {}, { selectedPaths: ["/docs", "/docs/a.md"] });
    expect(await screen.findByText("Rename")).toBeTruthy();
    expect(screen.queryByText(/Delete \(/)).toBeNull();
  });
});
