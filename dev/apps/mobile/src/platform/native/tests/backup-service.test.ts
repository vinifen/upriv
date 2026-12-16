import { beforeEach, describe, expect, it, vi } from "vitest";

const WRITTEN = { path: "/upriv-saf-tree/k1/notes-backups.zip", size: 4096 };
const PICKED = "content://com.android.externalstorage.documents/tree/primary%3ADownload";
const MOUNTED = "/upriv-saf-tree/k1";

const mocks = vi.hoisted(() => ({
  rpcBackupExport: vi.fn(),
  withPickedFolder: vi.fn(),
}));

vi.mock("@/lib/rpc", () => ({
  rpcBackupDelete: vi.fn(),
  rpcBackupExport: mocks.rpcBackupExport,
  rpcBackupFolderForget: vi.fn(),
  rpcBackupList: vi.fn(),
  rpcBackupRename: vi.fn(),
  rpcBackupSave: vi.fn(),
  rpcBackupWrite: vi.fn(),
}));

vi.mock("../pickedTrees", () => ({
  nativePickedTrees: { withPickedFolder: mocks.withPickedFolder },
}));

import { nativeBackupService } from "../backupService";

describe("nativeBackupService.exportTo", () => {
  beforeEach(() => {
    mocks.rpcBackupExport.mockReset().mockResolvedValue(WRITTEN);
    mocks.withPickedFolder
      .mockReset()
      .mockImplementation((_dir, _job, write: (dir: string) => Promise<unknown>) => write(MOUNTED));
  });

  it("writes into the picked tree's root, so nothing is staged in app storage", async () => {
    await expect(
      nativeBackupService.exportTo(
        "notes",
        ["data/a.zip", "data/saves/b.zip"],
        true,
        PICKED,
        "job-1",
      ),
    ).resolves.toEqual(WRITTEN);

    expect(mocks.withPickedFolder).toHaveBeenCalledWith(PICKED, "job-1", expect.any(Function));
    expect(mocks.rpcBackupExport).toHaveBeenCalledWith(
      "notes",
      ["data/a.zip", "data/saves/b.zip"],
      true,
      MOUNTED,
      "job-1",
    );
  });
});
