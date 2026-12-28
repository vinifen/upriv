/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { VaultWorkspaceAction } from "@upriv/shared";
import { useRenameCommit, type UseRenameCommitOptions } from "@upriv/shared/react";

const NAMES = ["a.md", "b.md"];

function setup(fs: Partial<UseRenameCommitOptions["fs"]> = {}) {
  const dispatch = vi.fn<(action: VaultWorkspaceAction) => void>();
  const toast = vi.fn<UseRenameCommitOptions["toast"]>();
  const renamePath = vi.fn(async (_vault: string, _path: string, name: string) => `/d/${name}`);
  const listFolders = vi.fn(async (_vault: string, paths: readonly string[]) => ({
    revision: 1,
    folders: paths.map((path) => ({
      path,
      children: NAMES.map((name) => ({ name, path: `${path}/${name}`, type: "file" as const })),
    })),
  }));
  const remapTree = vi.fn(async () => undefined);
  const options = {
    vaultId: "notes",
    fs: { listFolders, renamePath, ...fs } as UseRenameCommitOptions["fs"],
    dispatch,
    remapTree,
    toast,
  };
  const { result } = renderHook(() => useRenameCommit(options));
  const commit = (...typed: string[]) =>
    act(async () => typed.forEach((name) => result.current("/d/a.md", name)));
  const rename = (typed: string, thenWrite: boolean) =>
    act(async () => result.current("/d/a.md", typed, thenWrite));
  return { commit, rename, dispatch, remapTree, toast, renamePath };
}

describe("useRenameCommit", () => {
  it("renames once when the field's blur follows Enter", async () => {
    const { commit, dispatch, remapTree, toast, renamePath } = setup();
    await commit("c.md", "c.md");
    expect(renamePath).toHaveBeenCalledTimes(1);
    expect(toast).not.toHaveBeenCalled();
    expect(remapTree.mock.calls).toEqual([[{ "/d/a.md": "/d/c.md" }]]);
    expect(dispatch.mock.calls).toEqual([[{ type: "cancel_rename" }]]);
  });

  it("sends the cursor to the text of a file named to be written in", async () => {
    const { rename, dispatch } = setup();
    await rename("c.md", true);
    await rename("b.md", true);
    expect(dispatch.mock.calls.flat()).toEqual([
      { type: "cancel_rename" },
      { type: "write_in", path: "/d/c.md" },
      // The name taken in the folder.
      { type: "cancel_rename" },
    ]);
  });

  it("takes the next name once the first one is done", async () => {
    const { commit, renamePath } = setup();
    await commit("c.md");
    await commit("d.md");
    expect(renamePath).toHaveBeenCalledTimes(2);
  });

  it("closes the field without a rename for the name it has", async () => {
    const { commit, dispatch, toast, renamePath } = setup();
    await commit("a.md");
    expect(renamePath).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledWith({ type: "cancel_rename" });
  });

  it.each([
    ["a name taken in the folder", "b.md", {}, "duplicate"],
    ["a name Upriv keeps", ".upriv-workspace.json", {}, "rename_reserved"],
    ["a rename core refused", "c.md", { renamePath: async () => null }, "rename_failed"],
    [
      "a folder that does not list",
      "c.md",
      { listFolders: () => Promise.reject(new Error("gone")) },
      "rename_failed",
    ],
  ])("says why and closes the field for %s", async (_case, typed, fs, key) => {
    const { commit, dispatch, toast } = setup(fs);
    await commit(typed, typed);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][0]).toContain(key);
    expect(dispatch.mock.calls).toEqual([[{ type: "cancel_rename" }]]);
  });
});
