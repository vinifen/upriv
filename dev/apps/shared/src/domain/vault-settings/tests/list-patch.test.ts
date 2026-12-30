import { describe, expect, it } from "vitest";
import {
  applyVaultKdfCost,
  applyVaultSettingsListPatch,
  applyVaultStorageMode,
  remapVaultIdInGroups,
  vaultSettingsIdentityListPatch,
  vaultSettingsToListPatch,
} from "..";
import { vaultListItemFixture } from "../../vault-list/tests/fixtures";
import { vaultSettingsFixture } from "./fixtures";

describe("vaultSettingsToListPatch", () => {
  it("maps list fields from settings, never the storage mode a save cannot change", () => {
    const settings = vaultSettingsFixture({
      storageMode: "plain_text",
      vault: {
        display_name: "Work Docs",
        order: 5,
        hidden: true,
      },
      security: { overwrite: "all" },
    });
    expect(vaultSettingsToListPatch(settings)).toEqual({
      id: settings.vault.id,
      displayName: "Work Docs",
      order: 5,
      hidden: true,
      overwrite: "all",
    });
    const row = vaultListItemFixture({ id: settings.vault.id, storageMode: "encrypted" });
    const patched = applyVaultSettingsListPatch(row, vaultSettingsToListPatch(settings));
    expect(patched.storageMode).toBe("encrypted");
    // Delete vault starts on it, and the Backups window names it, with no reload.
    expect(patched.overwrite).toBe("all");
  });

  it("moves the row's mode only through a Storage change", () => {
    const row = vaultListItemFixture({ id: "notes", storageMode: "encrypted" });
    expect(applyVaultStorageMode(row, "plain_text").storageMode).toBe("plain_text");
    expect(applyVaultStorageMode(row, "encrypted")).toBe(row);
  });

  it("carries the effective id after rename without extra flags", () => {
    const settings = vaultSettingsFixture({
      vault: { id: "work-docs", display_name: "Work Docs" },
    });
    expect(vaultSettingsToListPatch(settings).id).toBe("work-docs");
  });

  it("applies patch onto a list row including id remap", () => {
    const settings = vaultSettingsFixture({
      vault: { id: "work-docs", display_name: "Work Docs", order: 2, hidden: false },
    });
    const patch = vaultSettingsToListPatch(settings);
    const row = vaultListItemFixture({
      id: "notes",
      displayName: "Notes",
      order: 1,
      hidden: false,
    });
    expect(applyVaultSettingsListPatch(row, patch)).toMatchObject({
      id: "work-docs",
      displayName: "Work Docs",
      order: 2,
    });
  });

  it("updates only the unlock effort", () => {
    const row = vaultListItemFixture({
      id: "notes",
      displayName: "Notes",
      hidden: true,
      kdf: { memoryMib: 256, passes: 8 },
    });
    expect(applyVaultKdfCost(row, { memoryMib: 1024, passes: 4 })).toMatchObject({
      id: "notes",
      displayName: "Notes",
      hidden: true,
      kdf: { memoryMib: 1024, passes: 4 },
    });
    expect(applyVaultKdfCost(row, { memoryMib: 256, passes: 8 })).toBe(row);
    expect(
      applyVaultKdfCost({ ...row, kdf: undefined }, { memoryMib: 256, passes: 8 }).kdf,
    ).toEqual({ memoryMib: 256, passes: 8 });
  });

  it("remaps vault id inside groups", () => {
    const groups = [
      {
        id: "work",
        displayName: "Work",
        order: 1,
        collapsed: false,
        hidden: false,
        vaults: ["notes", "other"],
        vaultSort: "order" as const,
        vaultSortDirection: "asc" as const,
      },
    ];
    expect(remapVaultIdInGroups(groups, "notes", "work-docs")[0]?.vaults).toEqual([
      "work-docs",
      "other",
    ]);
  });

  it("builds an identity-only patch from baseline + rename result", () => {
    const baseline = vaultSettingsFixture({
      vault: { id: "notes", display_name: "Notes", order: 3, hidden: true },
    });
    expect(vaultSettingsIdentityListPatch(baseline, "work-docs", "Work Docs")).toMatchObject({
      id: "work-docs",
      displayName: "Work Docs",
      order: 3,
      hidden: true,
    });
  });
});
