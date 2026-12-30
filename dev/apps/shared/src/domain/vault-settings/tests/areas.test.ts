import { describe, expect, it } from "vitest";
import { vaultRowFixture } from "../../vault/tests/fixtures.shared";
import {
  VAULT_SETTINGS_MENU_I18N,
  vaultRowControls,
  vaultSettingsAreaTitleKey,
  vaultSettingsMenuEntries,
  type VaultRowControls,
} from "../areas";
import type { VaultPipelineListStatus } from "../../vault/types";

describe("vaultSettingsAreaTitleKey", () => {
  it("names General in full and the other screens as the menu does", () => {
    expect(vaultSettingsAreaTitleKey("general")).toBe("modal.vault_settings.area.general_title");
    for (const area of ["group", "password", "kdf", "storage"] as const) {
      expect(vaultSettingsAreaTitleKey(area)).toBe(VAULT_SETTINGS_MENU_I18N[area]);
    }
  });
});

describe("vaultSettingsMenuEntries", () => {
  /** The ids the menu shows at once, then the ids under its More options row. */
  function menu(
    row: Parameters<typeof vaultRowFixture>[0] = {},
    pipeline: VaultPipelineListStatus = {},
  ) {
    const entries = vaultSettingsMenuEntries(vaultRowFixture(row), pipeline);
    const ids = (more: boolean) =>
      entries.filter((entry) => entry.more === more).map(({ id }) => id);
    return { first: ids(false), more: ids(true) };
  }

  it("puts Group under More options on a closed vault of either mode, with Delete vault last", () => {
    const closed = {
      first: ["general"],
      more: ["group", "password", "kdf", "storage", "delete"],
    };
    expect(menu()).toEqual(closed);
    expect(menu({ storageMode: "plain_text" })).toEqual(closed);
  });

  it("offers the Delete vault window alone while a delete runs or did not finish", () => {
    const deleting = { first: ["delete"], more: [] };
    expect(menu({ session: "deleting" })).toEqual(deleting);
    expect(menu({}, { deletingVaultIds: ["demo"] })).toEqual(deleting);
  });

  it("offers Reset workspace under More options while the vault is open", () => {
    expect(menu({ session: "open" })).toEqual({
      first: ["general"],
      more: ["group", "reset_workspace"],
    });
  });

  it("offers General and Group alone while the vault is closing or busy", () => {
    const busy = { first: ["general"], more: ["group"] };
    expect(menu({ session: "closing" })).toEqual(busy);
    expect(menu({}, { openingVaultIds: ["demo"] })).toEqual(busy);
    expect(menu({}, { exportingVaultIds: ["demo"] })).toEqual(busy);
  });

  it("keeps Delete vault for a vault in recovery, without the password screens", () => {
    expect(menu({ session: "recovery" })).toEqual({
      first: ["general"],
      more: ["group", "delete"],
    });
  });

  it("shows the change in progress at once so that screen can reopen", () => {
    expect(menu({}, { storageChangeVaultIds: ["demo"] })).toEqual({
      first: ["general", "storage"],
      more: ["group"],
    });
    expect(menu({}, { kdfChangeVaultIds: ["demo"] })).toEqual({
      first: ["general", "kdf"],
      more: ["group"],
    });
    const password = { first: ["general", "password"], more: ["group"] };
    expect(menu({}, { passwordChangeVaultIds: ["demo"] })).toEqual(password);
    expect(menu({ storageMode: "plain_text" }, { passwordChangeVaultIds: ["demo"] })).toEqual(
      password,
    );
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
    expect(vaultRowControls(vaultRowFixture({ tooNew: "vault_settings" })).tooNew).toBe(true);
    expect(vaultRowControls(vaultRowFixture({ tooNew: "state", session: "recovery" })).tooNew).toBe(
      true,
    );
    expect(vaultRowControls(vaultRowFixture({ tooNew: "state", session: "open" })).tooNew).toBe(
      false,
    );
    expect(vaultSettingsMenuEntries(vaultRowFixture({ tooNew: "header" }))).toEqual([]);
  });
});
