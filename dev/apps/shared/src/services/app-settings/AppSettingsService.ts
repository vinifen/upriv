import type { AppSettingsConfig } from "../../domain/app-settings";
import type { DeviceRegistry } from "../../domain/device";
import type { AppListChanges, ListsSaved } from "../../domain/folder-lists";

/** Result of `AppSettingsService.load()` — includes disk awareness from the daemon. */
export interface AppSettingsLoadResult {
  settings: AppSettingsConfig;
  /**
   * True when a data folder is in use: the settings are its `settings.toml`'s,
   * or the defaults standing in for one a newer Upriv wrote, which nothing
   * writes. False before a data folder (bootstrap defaults).
   */
  onDisk: boolean;
  /** Data folder used when loading; null when there is none yet. */
  rootPath: string | null;
  /** Display metadata of the active data folder. */
  activation?: string | null;
  deviceRegistry: DeviceRegistry;
}

/** What a save did. */
export interface AppSettingsSaved extends ListsSaved {
  /** False only before this process ever had a data folder: the preferences stay in memory. */
  wrote: boolean;
}

export interface AppSettingsService {
  renameDevice?(edit: import("../../domain/device").DeviceEdit): Promise<DeviceRegistry>;
  previewPath?(path: string): Promise<{ resolved: string | null; stored: string | null }>;
  load(): Promise<AppSettingsLoadResult>;
  /**
   * Save `config`. Its lists are not read: `lists` carries what changed in
   * them, applied by core to the file as it is now.
   */
  save(config: AppSettingsConfig, lists?: AppListChanges): Promise<AppSettingsSaved>;
}
