import type { AppSettings } from "../app-settings";
import type { DeviceInfo, DeviceRegistry } from "../device";
import type { TooNewFile } from "../too-new";
import type { DataFolderListView, AppDistribution, DataFolderResolveResult } from "../data-folder";

/**
 * What App Info shows. The settings and the list are known at once; each
 * part read from core is `null` until it lands, and its rows show loading.
 */
export interface AppInfoSnapshot {
  app: {
    version: string;
    distribution: AppDistribution | null;
    versionOffline: boolean;
  } | null;
  /** This device as core knows it. */
  device: DeviceInfo | null;
  /** Display metadata of the active data folder. */
  deviceRegistry: DeviceRegistry;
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
  ui: AppSettings["ui"];
  passwords: AppSettings["passwords"];
  logging: AppSettings["logging"];
  unlockedFolders: AppSettings["unlocked_folders"];
  backups: AppSettings["backup_folders"];
  /** `[ui].last_opened_vault` from app_settings.toml (may be empty). */
  lastOpenedVault: string;
}
