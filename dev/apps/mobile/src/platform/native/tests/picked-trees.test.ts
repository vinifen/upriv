import { describe, expect, it, vi } from "vitest";
import type { JobProgress } from "@upriv/shared";
import { createPickedTrees, type PickedTreeIo } from "../pickedTrees";

// The bridge is injected: the native module is not loaded.
vi.mock("upriv-core", () => ({ getUprivCoreNative: () => null }));

const PICKED = "content://com.android.externalstorage.documents/tree/primary%3ADownload";
const ROOT = "/upriv-saf-tree/k1";
const FILE = "content://com.cloud.docs/document/9";
const FILE_ROOT = "/upriv-saf-tree/k2";

function io(patch: Partial<PickedTreeIo> = {}) {
  const calls: string[] = [];
  const bridge: PickedTreeIo = {
    jobStatus: async (): Promise<JobProgress | null> => null,
    checkTree: (uri) => calls.push(`check ${uri}`),
    mountTree: (uri) => {
      calls.push(`mount ${uri}`);
      return ROOT;
    },
    mountDocument: (uri) => {
      calls.push(`mount file ${uri}`);
      return FILE_ROOT;
    },
    unmountTree: (uri) => {
      calls.push(`unmount ${uri}`);
      return true;
    },
    releaseTree: (uri) => calls.push(`release ${uri}`),
    isListed: () => false,
    wait: async () => undefined,
    ...patch,
  };
  return { bridge, calls };
}

describe("picked trees", () => {
  it("keeps the grant after job completion until the last cleanup lets go", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const unmountTree = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const { bridge, calls } = io({ unmountTree, wait: () => pending });
    const trees = createPickedTrees(bridge);
    await trees.withPickedFolder(PICKED, "job", async () => undefined);
    trees.forget(PICKED);
    expect(calls).not.toContain(`release ${PICKED}`);
    expect(unmountTree).toHaveBeenCalledTimes(1);
    finish();
    await pending;
    expect(unmountTree).toHaveBeenCalledTimes(2);
    expect(calls.at(-1)).toBe(`release ${PICKED}`);
  });

  it("hands a path over as it is, with no tree", async () => {
    const { bridge, calls } = io();
    const trees = createPickedTrees(bridge);
    await expect(trees.withPickedFolder("/sdcard/out", "job", async (dir) => dir)).resolves.toBe(
      "/sdcard/out",
    );
    expect(calls).toEqual([]);
  });

  it("hands over the picked tree's root, then lets it go once nothing holds it", async () => {
    const { bridge, calls } = io();
    const trees = createPickedTrees(bridge);
    await expect(trees.withPickedFolder(PICKED, "job", async (dir) => dir)).resolves.toBe(ROOT);
    expect(calls).toEqual([
      `check ${PICKED}`,
      `mount ${PICKED}`,
      `unmount ${PICKED}`,
      `release ${PICKED}`,
    ]);
  });

  it("forgets a removed row only when the last reference is gone", () => {
    let listed = true;
    const { bridge, calls } = io({ isListed: () => listed });
    const trees = createPickedTrees(bridge);
    trees.forget(PICKED);
    listed = false;
    trees.forget("/local");
    expect(calls).toEqual([]);
    trees.forget(PICKED);
    expect(calls).toEqual([`unmount ${PICKED}`, `release ${PICKED}`]);
  });

  it("keeps a folder an owner holds until the owner lets it go", async () => {
    const { bridge, calls } = io();
    const trees = createPickedTrees(bridge);
    trees.hold(PICKED);
    await trees.withPickedFolder(PICKED, "job", async () => undefined);
    expect(calls).not.toContain(`release ${PICKED}`);
    trees.release(PICKED);
    expect(calls.slice(-2)).toEqual([`unmount ${PICKED}`, `release ${PICKED}`]);
  });

  it("never lets go of a folder a row of this phone names", async () => {
    const { bridge, calls } = io({ isListed: () => true });
    const trees = createPickedTrees(bridge);
    await trees.withPickedFolder(PICKED, "job", async () => undefined);
    expect(calls).toEqual([`check ${PICKED}`, `mount ${PICKED}`]);
  });

  it("waits for the job to end before the tree goes", async () => {
    const status = vi
      .fn<() => Promise<JobProgress | null>>()
      .mockResolvedValueOnce({ bytesDone: 1, bytesTotal: 2, stoppable: true })
      .mockResolvedValue(null);
    const { bridge, calls } = io({ jobStatus: status });
    const trees = createPickedTrees(bridge);
    await trees
      .withPickedFolder(PICKED, "job", async () => {
        throw new Error("bridge failed");
      })
      .catch(() => undefined);
    expect(status).toHaveBeenCalledTimes(2);
    expect(calls.at(-1)).toBe(`release ${PICKED}`);
  });

  it("refuses a folder whose grant is gone, and mounts nothing", async () => {
    const { bridge, calls } = io({
      checkTree: () => {
        throw new Error("saf_unauthorized");
      },
    });
    const trees = createPickedTrees(bridge);
    await expect(trees.withPickedFolder(PICKED, "job", async () => undefined)).rejects.toThrow(
      "saf_unauthorized",
    );
    expect(calls).toEqual([]);
  });

  it("hands over where each chosen item is read, in order, and lets them go with the job", async () => {
    const { bridge, calls } = io();
    const trees = createPickedTrees(bridge);
    const chosen = [
      { path: FILE, kind: "file" },
      { path: PICKED, kind: "folder" },
    ] as const;
    await expect(trees.withPickedItems(chosen, "job", async (paths) => paths)).resolves.toEqual([
      FILE_ROOT,
      ROOT,
    ]);
    // A file has no grant to let go, and nothing is looked at before the job.
    expect(calls).toEqual([
      `mount file ${FILE}`,
      `mount ${PICKED}`,
      `unmount ${FILE}`,
      `unmount ${PICKED}`,
      `release ${PICKED}`,
    ]);
  });

  it("keeps every chosen item readable until the job ends", async () => {
    const status = vi
      .fn<() => Promise<JobProgress | null>>()
      .mockResolvedValueOnce({ bytesDone: 1, bytesTotal: 2, stoppable: true })
      .mockResolvedValue(null);
    const { bridge, calls } = io({ jobStatus: status, wait: async () => void calls.push("wait") });
    const trees = createPickedTrees(bridge);
    await trees
      .withPickedItems([{ path: FILE, kind: "file" }], "job", async () => {
        throw new Error("bridge failed");
      })
      .catch(() => undefined);
    expect(calls).toEqual([`mount file ${FILE}`, "wait", `unmount ${FILE}`]);
  });

  it("lets go of what it mounted when a later item does not mount", async () => {
    const { bridge, calls } = io({
      mountTree: () => {
        throw new Error("saf_unauthorized");
      },
    });
    const trees = createPickedTrees(bridge);
    const reach = vi.fn();
    const chosen = [
      { path: FILE, kind: "file" },
      { path: PICKED, kind: "folder" },
    ] as const;
    await expect(trees.withPickedItems(chosen, "job", reach)).rejects.toThrow("saf_unauthorized");
    expect(reach).not.toHaveBeenCalled();
    expect(calls).toEqual([`mount file ${FILE}`, `unmount ${FILE}`]);
  });
});
