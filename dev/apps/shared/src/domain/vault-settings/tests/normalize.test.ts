import { describe, expect, it } from "vitest";
import { normalizeVaultSettingsConfig, VAULT_SETTINGS_SECTIONS } from "..";
import { vaultSettingsFixture } from "./fixtures";

describe("normalizeVaultSettingsConfig", () => {
  it("reads an unknown .7z compression as none and keeps a known one", () => {
    const unknown = vaultSettingsFixture({
      storageMode: "upriv_plain",
      sevenZip: { compression: "ultra" as "high" },
    });
    const normalized = normalizeVaultSettingsConfig(unknown);
    expect(normalized.seven_zip.compression).toBe("none");
    expect(normalized.backup.enabled).toBe(true);
    expect(normalized.backup.skip_unchanged).toBe(true);
    const high = vaultSettingsFixture({ sevenZip: { compression: "high" } });
    expect(normalizeVaultSettingsConfig(high).seven_zip.compression).toBe("high");
  });

  it("collapses extra spaces in the vault display name", () => {
    const raw = vaultSettingsFixture();
    raw.vault.display_name = "Demo    Vault";
    const normalized = normalizeVaultSettingsConfig(raw);
    expect(normalized.vault.display_name).toBe("Demo Vault");
  });

  it("reads a missing or unknown overwriting mode as keys, and Hide file sizes as on unless off", () => {
    const raw = vaultSettingsFixture();
    const bare = {
      ...raw,
      security: {},
    } as unknown as typeof raw;
    expect(normalizeVaultSettingsConfig(bare).security).toMatchObject({
      overwrite: "keys",
      hide_sizes: true,
    });
    const unknown = {
      ...raw,
      security: { ...raw.security, overwrite: "shred" },
    } as unknown as typeof raw;
    expect(normalizeVaultSettingsConfig(unknown).security.overwrite).toBe("keys");
    const chosen = { ...raw, security: { ...raw.security, overwrite: "none", hide_sizes: false } };
    expect(normalizeVaultSettingsConfig(chosen as typeof raw).security).toMatchObject({
      overwrite: "none",
      hide_sizes: false,
    });
  });

  it("normalizes missing or out-of-range clipboard clear settings", () => {
    const raw = vaultSettingsFixture();
    const missing = { ...raw, clipboard: undefined } as unknown as typeof raw;
    expect(normalizeVaultSettingsConfig(missing).clipboard).toEqual({
      enabled: true,
      clear_minutes: 2,
    });
    const clamped = vaultSettingsFixture({ clipboard: { enabled: false, clear_minutes: 9999 } });
    expect(normalizeVaultSettingsConfig(clamped).clipboard).toEqual({
      enabled: false,
      clear_minutes: 1440,
    });
  });
});

describe("VAULT_SETTINGS_SECTIONS", () => {
  it("lists the preference sections, Overwriting last, with the storage value on a screen of its own", () => {
    expect(VAULT_SETTINGS_SECTIONS).toEqual([
      "vault",
      "unlocked_folder",
      "backup",
      "auto_close",
      "clipboard",
      "overwriting",
    ]);
  });
});
