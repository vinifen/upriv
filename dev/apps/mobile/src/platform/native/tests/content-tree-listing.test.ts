import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContentImportTree } from "../contentTreePlan";

const bridge = vi.hoisted(() => ({ safReleaseImportTree: vi.fn() }));

vi.mock("@/platform/native/safDataFolder", () => ({
  safReleaseImportTree: bridge.safReleaseImportTree,
}));
vi.mock("../importCache", () => ({
  releaseImportCache: () => Promise.resolve(),
  retainsImportCache: () => false,
}));

import {
  claimContentTreeForCreate,
  contentTreeClaimedForCreate,
  contentTreeFromFolderPick,
  releaseContentJob,
  releaseContentTree,
  releasePendingImport,
  retainsPendingImport,
  startContentTreeListing,
} from "../contentTreeImport";

function pickedFolder(path: string): ContentImportTree {
  return contentTreeFromFolderPick({
    folderName: "Camera",
    releaseSafTree: path,
    files: [{ relativePath: "Camera/a.jpg", uri: "content://doc/a", size: 1 }],
  });
}

/** The listing of a picked folder, which ends when the test says. */
function startListing(path: string): (tree: ContentImportTree) => void {
  let finish!: (tree: ContentImportTree) => void;
  startContentTreeListing(
    path,
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  return finish;
}

/**
 * The wizard's create: the create claims the folder, and the wizard keeps
 * what the create still needs when it closes right after.
 */
async function createAndClose(vaultId: string, path: string): Promise<void> {
  const claim = claimContentTreeForCreate(vaultId, path);
  if (retainsPendingImport(path)) releaseContentTree(path);
  else await releasePendingImport(path);
  await claim;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  bridge.safReleaseImportTree.mockClear();
});

describe("a picked folder's listing", () => {
  it("goes to the create that started while it still ran", async () => {
    const path = "content://tree/camera-running";
    const tree = pickedFolder(path);
    const finish = startListing(path);
    const created = createAndClose("camera", path);
    finish(tree);
    await created;
    expect(contentTreeClaimedForCreate("camera")).toBe(tree);
    expect(bridge.safReleaseImportTree).not.toHaveBeenCalled();
    releaseContentJob(tree);
    expect(bridge.safReleaseImportTree).toHaveBeenCalledWith(path);
  });

  it("goes to the create that started once it ended", async () => {
    const path = "content://tree/camera-listed";
    const tree = pickedFolder(path);
    startListing(path)(tree);
    await settle();
    await createAndClose("listed", path);
    expect(contentTreeClaimedForCreate("listed")).toBe(tree);
    expect(bridge.safReleaseImportTree).not.toHaveBeenCalled();
    releaseContentJob(tree);
    expect(bridge.safReleaseImportTree).toHaveBeenCalledWith(path);
  });

  it("lets the folder go when the wizard closes with no create", async () => {
    const path = "content://tree/camera-closed";
    const finish = startListing(path);
    await releasePendingImport(path);
    finish(pickedFolder(path));
    await settle();
    expect(bridge.safReleaseImportTree).toHaveBeenCalledWith(path);
    expect(retainsPendingImport(path)).toBe(false);
  });
});
