import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  list: vi.fn(),
  releaseFolder: vi.fn(),
  releaseCopy: vi.fn(async () => undefined),
}));

vi.mock("@/features/vaults/file-manager/lib/osFileImport", () => ({
  listGrantedImportFolder: native.list,
}));
vi.mock("../importCache", () => ({ releaseImportCache: native.releaseCopy }));
vi.mock("../pickedTrees", () => ({ nativePickedTrees: { release: native.releaseFolder } }));

import {
  claimPendingImport,
  contentTreeClaimedForCreate,
  contentTreeFromPickedFile,
  importFolderListingFailed,
  releaseClaimedImport,
  releasePendingImport,
  rememberContentTree,
  startContentTreeListing,
  subscribeImportFolderListing,
} from "../contentTreeImport";

/** Start to list the chosen folder at `path`; the listing ends when the test says. */
function startListing(path: string) {
  let finish!: () => void;
  let fail!: () => void;
  native.list.mockReturnValueOnce(
    new Promise((resolve, reject) => {
      finish = () =>
        resolve({
          directoryUri: path,
          folderName: "Camera",
          directories: [],
          unreadable: [],
          files: [{ relativePath: "Camera/a.jpg", uri: "content://doc/a", size: 1 }],
        });
      fail = () => reject(new Error("the folder cannot be listed"));
    }),
  );
  startContentTreeListing(path, "Camera");
  return { finish, fail };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("a picked folder's listing", () => {
  it("goes to the create that took it while it still ran, and the folder goes when that ends", async () => {
    const path = "content://tree/running";
    const listing = startListing(path);
    claimPendingImport("camera", path);
    listing.finish();
    await expect(contentTreeClaimedForCreate("camera")).resolves.toMatchObject({
      directoryUri: path,
      files: [{ relativePath: "a.jpg", uri: "content://doc/a", size: 1 }],
    });
    // A create that asks something runs again, so what it took stays until it ends.
    expect(native.releaseFolder).not.toHaveBeenCalled();
    releaseClaimedImport("camera");
    releaseClaimedImport("camera");
    expect(native.releaseFolder).toHaveBeenCalledExactlyOnceWith(path);
    expect(contentTreeClaimedForCreate("camera")).toBeUndefined();
  });

  it("lets the folder go when the window drops it, listed or not", async () => {
    const running = startListing("content://tree/dropped-running");
    releasePendingImport("content://tree/dropped-running");
    running.finish();
    startListing("content://tree/dropped-listed").finish();
    await settle();
    releasePendingImport("content://tree/dropped-listed");
    expect(native.releaseFolder.mock.calls).toEqual([
      ["content://tree/dropped-running"],
      ["content://tree/dropped-listed"],
    ]);
  });

  it("runs once for a chosen folder, and only for a folder of the phone", () => {
    startListing("content://tree/once");
    startContentTreeListing("content://tree/once", "Camera");
    startContentTreeListing("/mock/import/Photos", "Photos");
    expect(native.list).toHaveBeenCalledExactlyOnceWith("content://tree/once", "Camera");
    releasePendingImport("content://tree/once");
  });

  it("is a second window's own, and leaves the one a waiting create took", async () => {
    const path = "content://tree/twice";
    startListing(path).finish();
    claimPendingImport("first", path);
    startListing(path);
    releasePendingImport(path);
    await expect(contentTreeClaimedForCreate("first")).resolves.toMatchObject({
      directoryUri: path,
    });
    // Each pick holds the folder on its own.
    expect(native.releaseFolder).toHaveBeenCalledTimes(1);
    releaseClaimedImport("first");
    expect(native.releaseFolder).toHaveBeenCalledTimes(2);
  });

  it("is told when it fails, and a folder chosen again is listed again", async () => {
    const path = "content://tree/failed";
    const told = vi.fn();
    const unsubscribe = subscribeImportFolderListing(told);
    startListing(path).fail();
    expect(importFolderListingFailed(path)).toBe(false);
    await settle();
    expect(told).toHaveBeenCalledTimes(1);
    expect(importFolderListingFailed(path)).toBe(true);
    unsubscribe();

    releasePendingImport(path);
    startListing(path);
    expect(importFolderListingFailed(path)).toBe(false);
    releasePendingImport(path);
  });
});

describe("a picked file", () => {
  it("is copied in by the create that took it, and its copy goes when that ends", async () => {
    const path = "/data/user/0/app/cache/DocumentPicker/note.pdf";
    const note = contentTreeFromPickedFile({
      path,
      uri: `file://${path}`,
      fileName: "note.pdf",
      size: 7,
    });
    rememberContentTree(note);
    claimPendingImport("notes", path);
    await expect(contentTreeClaimedForCreate("notes")).resolves.toBe(note);
    expect(native.releaseCopy).not.toHaveBeenCalled();
    releaseClaimedImport("notes");
    expect(native.releaseCopy).toHaveBeenCalledExactlyOnceWith(path);
  });
});
