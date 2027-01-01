import { describe, expect, it } from "vitest";
import { backupSavedToast, vaultCanSaveBackupNow } from "..";
import { vaultListItemFixture } from "../../vault-list/tests/fixtures";
import type { I18nParams } from "../../../i18n/types";
import type { FolderSwitch } from "../../folder-lists";

describe("vaultCanSaveBackupNow", () => {
  it("allows a closed, idle vault", () => {
    expect(vaultCanSaveBackupNow(vaultListItemFixture({ session: null }))).toBe(true);
  });

  it("refuses an open, closing, or recovering vault", () => {
    for (const session of ["open", "closing", "recovery"] as const) {
      expect(vaultCanSaveBackupNow(vaultListItemFixture({ session }))).toBe(false);
    }
  });

  it("refuses while this vault has work in flight, not while another one does", () => {
    const vault = vaultListItemFixture({ session: null });
    const busy = [
      { openingVaultIds: [vault.id] },
      { closingVaultIds: [vault.id] },
      { creatingVaultIds: [vault.id] },
      { queuedVaultIds: [vault.id] },
      { exportingVaultIds: [vault.id] },
      { deletingBackupsVaultIds: [vault.id] },
      { backupJobVaultIds: [vault.id] },
      { passwordChangeVaultIds: [vault.id] },
      { kdfChangeVaultIds: [vault.id] },
    ];
    for (const pipeline of busy) {
      expect(vaultCanSaveBackupNow(vault, pipeline)).toBe(false);
    }
    expect(vaultCanSaveBackupNow(vault, { openingVaultIds: ["another"] })).toBe(true);
  });

  it("refuses while the data folder is exported", () => {
    const vault = vaultListItemFixture({ session: null });
    expect(vaultCanSaveBackupNow(vault, { dataFolderExporting: true })).toBe(false);
  });
});

const t = (key: string, params?: I18nParams) =>
  params ? `${key} ${Object.values(params).join(" ")}` : key;

const SWITCHED: FolderSwitch = {
  list: "backup_folder",
  vault: "notes",
  to: { kind: "row", number: 1, place: 1, name: "USB", path: "/mnt/USB" },
  skipped: null,
};

describe("backupSavedToast", () => {
  it("names the vault, and the folder only when it is not the last backup's", () => {
    expect(backupSavedToast({ switched: null }, "Notes", t)).toEqual({
      message: "toast.backup_now_saved Notes",
    });
    const moved = backupSavedToast({ switched: SWITCHED }, "Notes", t);
    expect(moved.message).toMatch(/^toast\.backup_now_saved Notes .*USB/);
    expect(moved.durationMs).toBe(8000);
  });
});
