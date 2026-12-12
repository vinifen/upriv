import type { AppSettingsConfig } from "../app-settings";
import type { DeviceInfo, OsNames } from "../device";
import type { TooNewFile } from "../too-new";
import type { DataFolderListView, AppDistribution, DataFolderResolveResult } from "../data-folder";

/**
 * What System Info shows. The settings and the list are known at once; each
 * part read from core is `null` until it lands, and its rows show loading.
 */
export interface SystemInfoSnapshot {
  app: {
    version: string;
    distribution: AppDistribution | null;
    versionOffline: boolean;
  } | null;
  /** This device as core knows it. */
  device: DeviceInfo | null;
  /** The OS names devices are named by, this device's own among them (`useOsNames`). */
  osNames: OsNames;
  root: DataFolderResolveResult | null;
  /** The data folder list: this device's group names the folder in use. */
  dataFolderList: DataFolderListView | null;
  /**
   * The bytes of every file in the data folder's `.upriv`: `"measuring"`
   * while core walks it, `null` when the measure failed.
   */
  dataFolderBytes: number | null | "measuring";
  /**
   * The files of the data folder and of the data folder list renamed aside
   * because they did not parse: `"reading"` while listed, `null` when the
   * listing failed.
   */
  quarantinedFiles: readonly string[] | null | "reading";
  /** The files a newer Upriv wrote, as core's latest answer carried them. */
  tooNew: readonly TooNewFile[];
  inventory: {
    vaultsTotal: number;
    vaultsOpen: number;
    groupsTotal: number;
  };
  ui: AppSettingsConfig["ui"];
  passwords: AppSettingsConfig["passwords"];
  logging: AppSettingsConfig["logging"];
  unlockedFolders: AppSettingsConfig["unlocked_folders"];
  backups: AppSettingsConfig["backups"];
  /** `[app].last_opened_vault` from settings.toml (may be empty). */
  lastOpenedVault: string;
}
