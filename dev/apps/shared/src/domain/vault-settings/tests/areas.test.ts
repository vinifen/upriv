import { describe, expect, it } from "vitest";
import { vaultRowFixture } from "../../vault/tests/fixtures.shared";
import { vaultRowControls, vaultSettingsMenuEntries, type VaultRowControls } from "../areas";
import type { VaultPipelineListStatus } from "../../vault/types";

describe("vaultSettingsMenuEntries", () => {
  it("lists every settings screen, then Delete vault, for a closed vault of either mode", () => {
    const areas = ["preferences", "password", "kdf", "storage", "group", "delete"] as const;
    expect(vaultSettingsMenuEntries(vaultRowFixture())).toEqual(areas);
    expect(vaultSettingsMenuEntries(vaultRowFixture({ storageMode: "plain_text" }))).toEqual(areas);
  });

  it("offers the Delete vault window alone while a delete runs or did not finish", () => {
    expect(vaultSettingsMenuEntries(vaultRowFixture({ session: "deleting" }))).toEqual(["delete"]);
    expect(vaultSettingsMenuEntries(vaultRowFixture(), { deletingVaultIds: ["demo"] })).toEqual([
      "delete",
    ]);
  });

  it("offers Preferences, Group, and Reset workspace while the vault is open", () => {
    expect(vaultSettingsMenuEntries(vaultRowFixture({ session: "open" }))).toEqual([
      "preferences",
      "group",
      "reset_workspace",
    ]);
  });

  it("offers Preferences and Group alone while the vault is closing or busy", () => {
    const preferencesAndGroup = ["preferences", "group"];
    expect(vaultSettingsMenuEntries(vaultRowFixture({ session: "closing" }))).toEqual(
      preferencesAndGroup,
    );
    expect(vaultSettingsMenuEntries(vaultRowFixture(), { openingVaultIds: ["demo"] })).toEqual(
      preferencesAndGroup,
    );
    expect(vaultSettingsMenuEntries(vaultRowFixture(), { exportingVaultIds: ["demo"] })).toEqual(
      preferencesAndGroup,
    );
  });

  it("keeps Delete vault for a vault in recovery, without the password screens", () => {
    expect(vaultSettingsMenuEntries(vaultRowFixture({ session: "recovery" }))).toEqual([
      "preferences",
      "group",
      "delete",
    ]);
  });

  it("keeps the change in progress in the menu so that screen can reopen", () => {
    expect(
      vaultSettingsMenuEntries(vaultRowFixture(), { storageChangeVaultIds: ["demo"] }),
    ).toEqual(["preferences", "storage", "group"]);
    expect(
      vaultSettingsMenuEntries(vaultRowFixture(), { passwordChangeVaultIds: ["demo"] }),
    ).toEqual(["preferences", "password", "group"]);
    expect(vaultSettingsMenuEntries(vaultRowFixture(), { kdfChangeVaultIds: ["demo"] })).toEqual([
      "preferences",
      "kdf",
      "group",
    ]);
    expect(
      vaultSettingsMenuEntries(vaultRowFixture({ storageMode: "plain_text" }), {
        passwordChangeVaultIds: ["demo"],
      }),
    ).toEqual(["preferences", "password", "group"]);
  });
});

describe("vaultRowControls", () => {
  const idle: VaultRowControls = {
    moreMenuBlocked: false,
    settingsGearBlocked: false,
    settingsSaveBlocked: false,
    dragBlocked: false,
    tooNew: false,
  };
  const pipelineBusy: VaultRowControls = {
    moreMenuBlocked: true,
    settingsGearBlocked: true,
    settingsSaveBlocked: true,
    dragBlocked: true,
    tooNew: false,
  };

  function controls(pipeline: VaultPipelineListStatus = {}): VaultRowControls {
    return vaultRowControls(vaultRowFixture(), pipeline);
  }

  it("leaves a closed, open, or recovery vault fully usable", () => {
    expect(controls()).toEqual(idle);
    expect(vaultRowControls(vaultRowFixture({ session: "open" }))).toEqual(idle);
    expect(vaultRowControls(vaultRowFixture({ session: "recovery" }))).toEqual(idle);
  });

  it("closes every control while opening, creating, or queued", () => {
    expect(controls({ openingVaultIds: ["demo"] })).toEqual(pipelineBusy);
    expect(controls({ creatingVaultIds: ["demo"] })).toEqual(pipelineBusy);
    expect(controls({ queuedVaultIds: ["demo"] })).toEqual(pipelineBusy);
  });

  it("keeps the more menu during close, and closes the gear, save, and drag", () => {
    expect(controls({ closingVaultIds: ["demo"] })).toEqual({
      ...pipelineBusy,
      moreMenuBlocked: false,
    });
  });

  it("keeps the more menu during export or a backup, and closes gear, save, and drag", () => {
    const holding: VaultRowControls = {
      ...idle,
      settingsGearBlocked: true,
      settingsSaveBlocked: true,
      dragBlocked: true,
    };
    expect(controls({ exportingVaultIds: ["demo"] })).toEqual(holding);
    expect(controls({ backupJobVaultIds: ["demo"] })).toEqual(holding);
    // More options keeps Backups and Delete now while its backups are deleted.
    expect(controls({ deletingBackupsVaultIds: ["demo"] })).toEqual(holding);
  });

  it("keeps the gear and the menu open during a change or a delete so its window can reopen", () => {
    const working: VaultRowControls = {
      ...idle,
      settingsSaveBlocked: true,
      dragBlocked: true,
    };
    expect(controls({ passwordChangeVaultIds: ["demo"] })).toEqual(working);
    expect(controls({ kdfChangeVaultIds: ["demo"] })).toEqual(working);
    expect(controls({ storageChangeVaultIds: ["demo"] })).toEqual(working);
    expect(controls({ deletingVaultIds: ["demo"] })).toEqual(working);
  });

  it("holds a locked row a newer Upriv's file names, and leaves an unlocked one its Lock", () => {
    expect(vaultRowControls(vaultRowFixture({ tooNew: "config" })).tooNew).toBe(true);
    expect(vaultRowControls(vaultRowFixture({ tooNew: "state", session: "recovery" })).tooNew).toBe(
      true,
    );
    expect(vaultRowControls(vaultRowFixture({ tooNew: "state", session: "open" })).tooNew).toBe(
      false,
    );
    expect(vaultSettingsMenuEntries(vaultRowFixture({ tooNew: "header" }))).toEqual([]);
  });
});
