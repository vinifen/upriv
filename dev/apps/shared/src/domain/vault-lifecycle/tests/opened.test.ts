import { describe, expect, it } from "vitest";
import { parseVaultOpened, vaultOpenedToast } from "..";
import type { I18nParams } from "../../../i18n/types";

describe("parseVaultOpened", () => {
  it("reads the folder's switch and a storage reset", () => {
    const switched = {
      list: "unlocked_folder",
      vault: "notes",
      to: { kind: "row", number: 2, place: 2, name: "Disk B", path: "/mnt/Disk-B" },
      skipped: {
        choice: { kind: "row", number: 1, place: 1, name: "Disk A", path: "/mnt/Disk-A" },
        reason: "missing",
      },
    };
    expect(parseVaultOpened({ switched, storageReset: "saved" })).toEqual({
      switched,
      storageReset: "saved",
      importKept: false,
      blobsReturned: 0,
      unlockedFolderConfirm: null,
    });
    expect(parseVaultOpened({ switched: null, storageReset: "unsaved" }).storageReset).toBe(
      "unsaved",
    );
  });

  it("reads an unlock that kept a cut-off import", () => {
    expect(parseVaultOpened({ switched: null, importKept: true }).importKept).toBe(true);
    expect(parseVaultOpened({ importKept: "yes" }).importKept).toBe(false);
  });

  it("reads how many files of the store went back to their place", () => {
    expect(parseVaultOpened({ blobsReturned: 2 }).blobsReturned).toBe(2);
    expect(parseVaultOpened({ blobsReturned: "2" }).blobsReturned).toBe(0);
  });

  it("reads a pending unlocked-folder confirmation", () => {
    expect(
      parseVaultOpened({
        switched: null,
        unlockedFolderConfirm: { path: "/home/me/Dropbox/upriv-unlocked/Notes", class: "cloud" },
      }).unlockedFolderConfirm,
    ).toEqual({
      path: "/home/me/Dropbox/upriv-unlocked/Notes",
      class: "cloud",
    });
    expect(
      parseVaultOpened({ unlockedFolderConfirm: { path: "" } }).unlockedFolderConfirm,
    ).toBeNull();
  });

  it("reads an open with no reset, and a value it does not know as none", () => {
    expect(parseVaultOpened({ switched: null })).toEqual({
      switched: null,
      storageReset: null,
      importKept: false,
      blobsReturned: 0,
      unlockedFolderConfirm: null,
    });
    expect(parseVaultOpened({ storageReset: "later" }).storageReset).toBeNull();
    expect(parseVaultOpened(null)).toEqual({
      switched: null,
      storageReset: null,
      importKept: false,
      blobsReturned: 0,
      unlockedFolderConfirm: null,
    });
  });
});

describe("vaultOpenedToast", () => {
  const t = (key: string, params?: I18nParams) =>
    params ? `${key} ${Object.values(params).join(" ")}` : key;
  const toast = (answer: Record<string, unknown>) =>
    vaultOpenedToast(parseVaultOpened(answer), "Notes", t);

  it("says nothing of an unlock that did nothing more", () => {
    expect(toast({})).toBeNull();
  });

  it("says whether a reset reached the disk", () => {
    expect(toast({ storageReset: "saved" })).toEqual({
      message: t("toast.vault_storage_reset.saved", { name: "Notes" }),
      durationMs: 10_000,
    });
    expect(toast({ storageReset: "unsaved" })?.message).toBe(
      t("toast.vault_storage_reset.unsaved", { name: "Notes" }),
    );
  });

  it("counts the files of the store that went back", () => {
    expect(toast({ blobsReturned: 1 })).toEqual({
      message: t("toast.blobs_returned_one"),
      durationMs: 8000,
    });
    expect(toast({ blobsReturned: 3 })?.message).toBe(t("toast.blobs_returned", { count: "3" }));
  });

  it("keeps the usual time for another folder, and tells everything in one toast", () => {
    const switched = {
      list: "unlocked_folder",
      vault: "notes",
      to: { kind: "row", number: 2, place: 2, name: "Disk B", path: "/mnt/Disk-B" },
      skipped: null,
    };
    const folder = toast({ switched });
    expect(folder?.message).toContain("Disk B");
    expect(folder?.durationMs).toBeUndefined();
    expect(toast({ switched, importKept: true, blobsReturned: 1 })).toEqual({
      message: [
        folder?.message,
        t("toast.vault_import_kept", { name: "Notes" }),
        t("toast.blobs_returned_one"),
      ].join(" "),
      durationMs: 8000,
    });
  });
});
