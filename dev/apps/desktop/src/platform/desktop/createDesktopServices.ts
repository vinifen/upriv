import type { AppServices } from "@upriv/shared";
import { desktopAppSettingsService } from "./services/appSettingsService";
import { desktopBackupService } from "./services/backupService";
import { desktopClipboardService } from "./services/clipboardService";
import { desktopCreateVaultService } from "./services/createVaultService";
import { desktopDataFolderService } from "./services/dataFolderService";
import { desktopDeviceService } from "./services/deviceService";
import { desktopFileNoticeFeed } from "./services/fileNoticeFeed";
import { desktopFolderListService } from "./services/folderListService";
import { desktopJobService } from "./services/jobService";
import { desktopLogService } from "./services/logService";
import { desktopTooNewStore } from "./services/tooNewStore";
import { desktopVaultFileSystemService } from "./services/vaultFileSystemService";
import { desktopVaultGroupService } from "./services/vaultGroupService";
import { desktopVaultLifecycleService } from "./services/vaultLifecycleService";
import { desktopVaultRootService } from "./services/vaultRootService";
import { desktopVaultSecurityService } from "./services/vaultSecurityService";
import { desktopVaultService } from "./services/vaultService";

/** Desktop adapters → upriv-daemon. */
export function createDesktopServices(): AppServices {
  return {
    device: desktopDeviceService,
    vaultRoot: desktopVaultRootService,
    folderLists: desktopFolderListService,
    appSettings: desktopAppSettingsService,
    logs: desktopLogService,
    vault: desktopVaultService,
    lifecycle: desktopVaultLifecycleService,
    vaultGroups: desktopVaultGroupService,
    filesystem: desktopVaultFileSystemService,
    backups: desktopBackupService,
    dataFolder: desktopDataFolderService,
    jobs: desktopJobService,
    createVault: desktopCreateVaultService,
    vaultSecurity: desktopVaultSecurityService,
    clipboard: desktopClipboardService,
    fileNotices: desktopFileNoticeFeed,
    tooNew: desktopTooNewStore,
  };
}
