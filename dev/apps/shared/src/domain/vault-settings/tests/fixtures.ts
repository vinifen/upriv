import type { StorageMode } from "../../vault";
import type { VaultSettingsConfig } from "..";

/** Minimal valid `VaultSettingsConfig` for domain tests. */
export function vaultSettingsFixture(
  overrides: {
    storageMode?: StorageMode;
    sevenZip?: Partial<VaultSettingsConfig["seven_zip"]>;
    vault?: Partial<VaultSettingsConfig["vault"]>;
    security?: Partial<VaultSettingsConfig["security"]>;
    clipboard?: Partial<VaultSettingsConfig["clipboard"]>;
  } = {},
): VaultSettingsConfig {
  const storageMode = overrides.storageMode ?? "encrypted";
  return {
    vault: {
      id: "demo",
      display_name: "Demo",
      order: 1,
      hidden: false,
      ...overrides.vault,
    },
    storage: { mode: storageMode, plain_files: "chosen" },
    unlocked_folder: { when_encrypted: "inherit", confirm_changes: true, devices: {} },
    backup: {
      enabled: true,
      retention: "keep_last",
      keep_last: 1,
      skip_unchanged: true,
      keep_current: true,
      devices: {},
    },
    security: {
      overwrite: "keys",
      hide_sizes: true,
      ...overrides.security,
    },
    auto_close: {
      enabled: false,
      idle_minutes: 15,
      when_busy: "wait",
    },
    clipboard: {
      enabled: true,
      clear_minutes: 2,
      ...overrides.clipboard,
    },
    file_manager: { confirm_delete: true, confirm_suspicious_links: true },
    seven_zip: {
      encrypt_file_names: true,
      compression: "none",
      ...overrides.sevenZip,
    },
  };
}
