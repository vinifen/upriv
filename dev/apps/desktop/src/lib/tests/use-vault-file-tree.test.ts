/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { FileTreeNode, FolderListings } from "@upriv/shared";
import { useVaultFileTree } from "@upriv/shared/react";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const file = (name: string): FileTreeNode => ({ name, type: "file" });
const folder = (name: string): FileTreeNode => ({ name, type: "folder" });

/** One answer: each listed path with these children; any other path asked is gone. */
function answer(
  paths: readonly string[],
  by: Record<string, FileTreeNode[]>,
  problems = 0,
): FolderListings {
  return {
    revision: 1,
    problems,
    folders: paths.map((path) => ({ path, name: path, children: by[path] ?? null })),
  };
}

type List = (vaultId: string, paths: readonly string[]) => Promise<FolderListings>;

const names = (node: FileTreeNode | undefined) => node?.children?.map((child) => child.name);
const docs = (tree: FileTreeNode) => tree.children?.find((child) => child.name === "docs");

describe("useVaultFileTree", () => {
  it("is loading until the root's first listing arrives, then ready", async () => {
    const pending = deferred<FolderListings>();
    const listFolders = vi.fn<List>(() => pending.promise);
    const { result } = renderHook(() => useVaultFileTree({ listFolders }, "vault-a", 0, ["/"]));

    expect(result.current.status).toBe("loading");
    expect(listFolders).toHaveBeenCalledWith("vault-a", ["/"]);
    await act(async () => {
      pending.resolve(answer(["/"], { "/": [file("a.txt")] }, 2));
    });
    expect(result.current.status).toBe("ready");
    expect(names(result.current.tree)).toEqual(["a.txt"]);
    expect(result.current.problemCount).toBe(2);
  });

  it("reports error and lists again on retry", async () => {
    const listFolders = vi
      .fn<List>()
      .mockRejectedValueOnce(new Error("rpc down"))
      .mockImplementation(async (_id, paths) => answer(paths, { "/": [file("b.txt")] }));
    const { result } = renderHook(() => useVaultFileTree({ listFolders }, "vault-a", 0, ["/"]));

    await waitFor(() => expect(result.current.status).toBe("error"));
    act(() => result.current.retry());
    expect(result.current.status).toBe("loading");
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(names(result.current.tree)).toEqual(["b.txt"]);
  });

  it("lists a folder once it is expanded, and lets go of it once collapsed", async () => {
    const listFolders = vi.fn<List>(async (_id, paths) =>
      answer(paths, { "/": [folder("docs")], "/docs": [file("plan.md")] }),
    );
    const { result, rerender } = renderHook(
      ({ expanded }: { expanded: string[] }) =>
        useVaultFileTree({ listFolders }, "vault-a", 0, expanded),
      { initialProps: { expanded: ["/"] } },
    );
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(docs(result.current.tree)?.children).toBeUndefined();

    rerender({ expanded: ["/", "/docs"] });
    await waitFor(() => expect(names(docs(result.current.tree))).toEqual(["plan.md"]));
    expect(listFolders).toHaveBeenLastCalledWith("vault-a", ["/docs"]);

    rerender({ expanded: ["/"] });
    expect(docs(result.current.tree)?.children).toBeUndefined();
    expect(listFolders).toHaveBeenCalledTimes(2);
  });

  it("opens a folder core called empty with nothing to list", async () => {
    const listFolders = vi.fn<List>(async (_id, paths) =>
      answer(paths, { "/": [{ name: "bare", type: "folder", children: [] }] }),
    );
    const { result, rerender } = renderHook(
      ({ expanded }: { expanded: string[] }) =>
        useVaultFileTree({ listFolders }, "vault-a", 0, expanded),
      { initialProps: { expanded: ["/"] } },
    );
    await waitFor(() => expect(result.current.status).toBe("ready"));
    rerender({ expanded: ["/", "/bare"] });
    rerender({ expanded: ["/"] });
    rerender({ expanded: ["/", "/bare"] });
    expect(listFolders).toHaveBeenCalledTimes(1);
    expect(result.current.tree.children?.[0]?.children).toEqual([]);
  });

  it("lists every shown folder again in one call on each revision, keeping the tree meanwhile", async () => {
    const refetch = deferred<FolderListings>();
    const listFolders = vi
      .fn<List>()
      .mockImplementationOnce(async (_id, paths) =>
        answer(paths, { "/": [folder("docs")], "/docs": [file("a.md")] }),
      )
      .mockReturnValueOnce(refetch.promise);
    const { result, rerender } = renderHook(
      ({ revision }: { revision: number }) =>
        useVaultFileTree({ listFolders }, "vault-a", revision, ["/", "/docs"]),
      { initialProps: { revision: 0 } },
    );
    await waitFor(() => expect(names(docs(result.current.tree))).toEqual(["a.md"]));
    expect(listFolders).toHaveBeenCalledTimes(1);

    rerender({ revision: 1 });
    expect(listFolders).toHaveBeenLastCalledWith("vault-a", ["/", "/docs"]);
    expect(result.current.status).toBe("ready");
    await act(async () => {
      refetch.resolve(
        answer(["/", "/docs"], { "/": [folder("docs")], "/docs": [file("a.md"), file("b.md")] }),
      );
    });
    expect(names(docs(result.current.tree))).toEqual(["a.md", "b.md"]);
  });

  it("drops an answer to a folder's older request", async () => {
    const expand = deferred<FolderListings>();
    const listFolders = vi
      .fn<List>()
      .mockImplementationOnce(async (_id, paths) => answer(paths, { "/": [folder("docs")] }))
      .mockReturnValueOnce(expand.promise)
      .mockImplementation(async (_id, paths) =>
        answer(paths, { "/": [folder("docs")], "/docs": [file("new.md")] }),
      );
    const { result, rerender } = renderHook(
      ({ expanded, revision }: { expanded: string[]; revision: number }) =>
        useVaultFileTree({ listFolders }, "vault-a", revision, expanded),
      { initialProps: { expanded: ["/"], revision: 0 } },
    );
    await waitFor(() => expect(result.current.status).toBe("ready"));
    rerender({ expanded: ["/", "/docs"], revision: 0 });
    rerender({ expanded: ["/", "/docs"], revision: 1 });
    await waitFor(() => expect(names(docs(result.current.tree))).toEqual(["new.md"]));

    await act(async () => {
      expand.resolve(answer(["/docs"], { "/docs": [file("old.md")] }));
    });
    expect(names(docs(result.current.tree))).toEqual(["new.md"]);
  });

  it("marks a folder whose listing failed, and lists it on Retry", async () => {
    const listFolders = vi
      .fn<List>()
      .mockImplementationOnce(async (_id, paths) => answer(paths, { "/": [folder("docs")] }))
      .mockRejectedValueOnce(new Error("rpc down"))
      .mockImplementation(async (_id, paths) => answer(paths, { "/docs": [file("a.md")] }));
    const { result, rerender } = renderHook(
      ({ expanded }: { expanded: string[] }) =>
        useVaultFileTree({ listFolders }, "vault-a", 0, expanded),
      { initialProps: { expanded: ["/"] } },
    );
    await waitFor(() => expect(result.current.status).toBe("ready"));
    rerender({ expanded: ["/", "/docs"] });
    await waitFor(() => expect(result.current.failedFolders.has("/docs")).toBe(true));
    expect(result.current.status).toBe("ready");

    act(() => result.current.retryFolder("/docs"));
    await waitFor(() => expect(names(docs(result.current.tree))).toEqual(["a.md"]));
    expect(result.current.failedFolders.has("/docs")).toBe(false);
  });

  it("goes back to loading when the vault changes", async () => {
    const second = deferred<FolderListings>();
    const listFolders = vi
      .fn<List>()
      .mockImplementationOnce(async (_id, paths) => answer(paths, { "/": [file("a.txt")] }))
      .mockReturnValueOnce(second.promise);
    const { result, rerender } = renderHook(
      ({ vaultId }: { vaultId: string }) => useVaultFileTree({ listFolders }, vaultId, 0, ["/"]),
      { initialProps: { vaultId: "vault-a" } },
    );

    await waitFor(() => expect(result.current.status).toBe("ready"));
    rerender({ vaultId: "vault-b" });
    expect(result.current.status).toBe("loading");
    await act(async () => {
      second.resolve(answer(["/"], { "/": [file("z.txt")] }));
    });
    expect(result.current.status).toBe("ready");
    expect(names(result.current.tree)).toEqual(["z.txt"]);
  });
});
