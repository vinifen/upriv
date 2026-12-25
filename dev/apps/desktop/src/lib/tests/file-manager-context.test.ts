/** @vitest-environment jsdom */
import { createElement, type ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { VaultFileSystemService, VaultListItem } from "@upriv/shared";
import {
  FileManagerProvider,
  useFileManager,
  useFileManagerEntry,
  useFileManagerSelector,
  useFileManagerShell,
} from "@upriv/shared/react";

/** The fields the file manager reads from a list row. */
function openVault(id: string, displayName: string): VaultListItem {
  return { id, displayName, session: "open", storageMode: "encrypted" } as VaultListItem;
}

const notes = openVault("notes", "Notes");
const work = openVault("work", "Work");

const syncPlainFolder = vi.fn(async () => undefined);
const setFileContent = vi.fn<VaultFileSystemService["setFileContent"]>(async () => 1);
const fs = {
  resetSession: () => undefined,
  syncPlainFolder,
  statPaths: async (_vaultId: string, paths: readonly string[]) =>
    new Map(paths.map((path) => [path, "file" as const])),
  setFileContent,
} as unknown as VaultFileSystemService;

function wrapper({ children }: { children: ReactNode }) {
  return createElement(FileManagerProvider, { fs, children });
}

function renderFileManager() {
  return renderHook(
    () => {
      const controller = useFileManager();
      const notesEntry = useFileManagerEntry("notes");
      const workEntry = useFileManagerEntry("work");
      const shell = useFileManagerShell();
      const maximized = useFileManagerSelector((state) => state.maximizedVaultId !== null);
      return { controller, notesEntry, workEntry, shell, maximized };
    },
    { wrapper },
  );
}

/** Renders of one reader under the provider, for the vault the test writes to. */
function countRenders(read: () => unknown) {
  let renders = 0;
  const view = renderHook(
    () => {
      renders += 1;
      return { controller: useFileManager(), value: read() };
    },
    { wrapper },
  );
  return { ...view, renders: () => renders };
}

describe("FileManagerProvider", () => {
  it("keeps one controller for its life", () => {
    const { result, rerender } = renderFileManager();
    const first = result.current.controller;
    rerender();
    expect(result.current.controller).toBe(first);
  });

  it("hands each reader the same value until its own slice changes", () => {
    const { result } = renderFileManager();
    act(() => {
      result.current.controller.openFromVault(notes);
      result.current.controller.openFromVault(work);
    });
    const { notesEntry, shell, maximized } = result.current;

    act(() =>
      result.current.controller.dispatchWorkspace("work", {
        type: "set_editor_draft",
        path: "/a.md",
        content: "typing",
        base: "",
      }),
    );
    expect(result.current.notesEntry).toBe(notesEntry);
    expect(result.current.shell).toBe(shell);
    expect(result.current.maximized).toBe(maximized);
    expect(result.current.workEntry?.workspace.editorDrafts["/a.md"]?.text).toBe("typing");

    act(() => result.current.controller.minimize("work"));
    expect(result.current.shell).not.toBe(shell);
    expect(result.current.maximized).toBe(false);
  });

  it("reads an entry as it is now, before the next render", () => {
    const { result } = renderFileManager();
    act(() => result.current.controller.openFromVault(notes));
    let seen: string | undefined;
    act(() => {
      result.current.controller.dispatchWorkspace("notes", {
        type: "set_editor_draft",
        path: "/a.md",
        content: "saved",
        base: "",
      });
      seen = result.current.controller.getEntry("notes")?.workspace.editorDrafts["/a.md"]?.text;
    });
    expect(seen).toBe("saved");
  });

  it("drops a vault's entry when it closes", () => {
    const { result } = renderFileManager();
    act(() => result.current.controller.openFromVault(notes));
    act(() => result.current.controller.purgeForVaultClose("notes"));
    expect(result.current.notesEntry).toBeNull();
    expect(result.current.shell.entries).toEqual([]);
  });

  it("reopens without previous drafts and preserves another vault's draft", () => {
    const { result } = renderFileManager();
    act(() => {
      for (const vault of [notes, work]) {
        result.current.controller.openFromVault(vault);
        result.current.controller.dispatchWorkspace(vault.id, {
          type: "set_editor_draft",
          path: "/a.md",
          content: vault.id,
          base: "",
        });
      }
    });
    expect(result.current.notesEntry?.workspace.editorDrafts["/a.md"]?.text).toBe("notes");
    act(() => {
      result.current.controller.purgeForVaultClose("notes");
      result.current.controller.openFromVault(notes);
    });
    expect(result.current.notesEntry?.workspace.editorDrafts).toEqual({});
    expect(result.current.workEntry?.workspace.editorDrafts["/a.md"]?.text).toBe("work");
  });

  it("does not draw the dock again while a vault's text changes", () => {
    const { result, renders } = countRenders(useFileManagerShell);
    act(() => result.current.controller.openFromVault(notes));
    const after = renders();
    for (const content of ["a", "ab", "abc"]) {
      act(() =>
        result.current.controller.dispatchWorkspace("notes", {
          type: "set_editor_draft",
          path: "/a.md",
          content,
          base: "",
        }),
      );
    }
    expect(renders()).toBe(after);
  });

  it("refreshes every mounted file manager and syncs unmounted open vaults on refreshAll", async () => {
    syncPlainFolder.mockClear();
    const { result } = renderFileManager();
    const refreshNotes = vi.fn(async () => undefined);
    const unregister = result.current.controller.handleRefresh("notes", refreshNotes);

    await result.current.controller.refreshAll(["notes", "plain-dismissed"]);
    expect(refreshNotes).toHaveBeenCalledTimes(1);
    // "notes" already ran its full refreshExplorer; only the unmounted vault syncs directly.
    expect(syncPlainFolder).toHaveBeenCalledTimes(1);
    expect(syncPlainFolder).toHaveBeenCalledWith("plain-dismissed");

    unregister();
    refreshNotes.mockClear();
    syncPlainFolder.mockClear();
    await result.current.controller.refreshAll(["notes"]);
    expect(refreshNotes).not.toHaveBeenCalled();
    expect(syncPlainFolder).toHaveBeenCalledWith("notes");
  });

  it("puts what a file manager holds into its layout before a flush or a dismiss writes it", async () => {
    setFileContent.mockClear();
    const { result } = renderFileManager();
    const { controller } = result.current;
    act(() => controller.openFromVault(notes));
    controller.allowLayout("notes");
    act(() => controller.dispatchWorkspace("notes", { type: "open_file", path: "/trip.mp4" }));
    let seconds = 754;
    controller.handleLayoutFlush("notes", () =>
      controller.dispatchWorkspace("notes", {
        type: "set_file_media_position",
        path: "/trip.mp4",
        seconds,
      }),
    );
    const written = () => JSON.parse(String(setFileContent.mock.lastCall?.[2])).files;

    await act(() => controller.flushWorkspaceSnapshot("notes"));
    expect(written()).toEqual({ "/trip.mp4": { media_position: 754 } });

    seconds = 800;
    act(() => controller.dismiss("notes"));
    await act(() => controller.flushWorkspaceSnapshot("notes"));
    expect(setFileContent).toHaveBeenCalledTimes(2);
    expect(written()).toEqual({ "/trip.mp4": { media_position: 800 } });
  });
});
