import type { AppSettingsLoadResult, AppSettingsService } from "@upriv/shared";
import { keepVaultSettingsOf, normalizeAppSettings } from "@upriv/shared";
import {
  rpcDeviceRename,
  rpcFolderPathPreview,
  rpcAppSettingsGet,
  rpcAppSettingsSave,
} from "@/lib/rpc";

/**
 * Desktop → daemon `app_settings_get` / `app_settings_save`: `.upriv/settings.toml`
 * of the data folder in use. Before a data folder exists the UI keeps prefs in
 * memory (`onDisk: false`) and a save writes nothing (`wrote: false`); a
 * `settings.toml` a newer Upriv wrote loads as the defaults, and the UI keeps
 * prefs in memory while the newer-file set names it. Mid-session
 * a missing `.upriv` is an RPC error (`data_folder_not_found`), never a soft
 * `wrote: false`.
 */
export const desktopAppSettingsService: AppSettingsService = {
  renameDevice: rpcDeviceRename,
  previewPath: rpcFolderPathPreview,
  async load(): Promise<AppSettingsLoadResult> {
    const result = await rpcAppSettingsGet();
    keepVaultSettingsOf(result.activation);
    return {
      settings: normalizeAppSettings(result.settings),
      onDisk: result.onDisk,
      rootPath: result.rootPath,
      deviceRegistry: result.deviceRegistry,
      activation: result.activation,
    };
  },

  save: (config, lists) => rpcAppSettingsSave(normalizeAppSettings(config), lists),
};
