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
  const storageMode = overrides.storageMode ?? "encrypted_dir";
  return {
    vault: {
      id: "demo",
      display_name: "Demo",
      order: 1,
      hidden: false,
      ...overrides.vault,
    },
    storage: { mode: storageMode, plain_files: "chosen" },
    unlocked_folder: { encrypted: "inherit", confirm: true, devices: {} },
    backup: {
      enabled: true,
      mode: "keep_last",
      keep_last: 1,
      skip_unchanged: true,
      keep_current: true,
      devices: {},
    },
    security: {
      wipe_passes: 1,
      wipe_pattern: "random",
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
    file_manager: { confirm_delete: true },
    seven_zip: {
      encrypt_file_names: true,
      archive_mode: "encrypt_only",
      compression_level: 0,
      solid: false,
      ...overrides.sevenZip,
    },
  };
}
