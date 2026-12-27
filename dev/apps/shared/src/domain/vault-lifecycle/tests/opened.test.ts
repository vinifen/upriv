import { describe, expect, it } from "vitest";
import { parseVaultOpened, storageResetToastKey } from "..";

describe("parseVaultOpened", () => {
  it("reads the folder's switch and a storage reset", () => {
    const switched = {
      list: "unlocked_folder",
      vault: "notes",
      to: { kind: "row", number: 2, name: "Disk B" },
      skipped: { choice: { kind: "row", number: 1, name: "Disk A" }, reason: "missing" },
    };
    expect(parseVaultOpened({ switched, storageReset: "saved" })).toEqual({
      switched,
      storageReset: "saved",
      importKept: false,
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
      unlockedFolderConfirm: null,
    });
    expect(parseVaultOpened({ storageReset: "later" }).storageReset).toBeNull();
    expect(parseVaultOpened(null)).toEqual({
      switched: null,
      storageReset: null,
      importKept: false,
      unlockedFolderConfirm: null,
    });
  });
});

describe("storageResetToastKey", () => {
  it("says whether the fix reached the disk", () => {
    expect(storageResetToastKey("saved")).toBe("toast.vault_storage_reset.saved");
    expect(storageResetToastKey("unsaved")).toBe("toast.vault_storage_reset.unsaved");
  });
});
