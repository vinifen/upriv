import { describe, expect, it } from "vitest";
import { createDesktopServices } from "../createDesktopServices";
import { desktopAppSettingsService } from "../services/appSettingsService";
import { desktopBackupService } from "../services/backupService";
import { desktopClipboardService } from "../services/clipboardService";
import { desktopCreateVaultService } from "../services/createVaultService";
import { desktopLogService } from "../services/logService";
import { desktopVaultFileSystemService } from "../services/vaultFileSystemService";
import { desktopVaultGroupService } from "../services/vaultGroupService";
import { desktopVaultLifecycleService } from "../services/vaultLifecycleService";
import { desktopDataFolderService } from "../services/dataFolderService";
import { desktopVaultSecurityService } from "../services/vaultSecurityService";
import { desktopVaultService } from "../services/vaultService";

describe("createDesktopServices", () => {
  it("uses live daemon adapters for every service", () => {
    const services = createDesktopServices();
    expect(services.vault).toBe(desktopVaultService);
    expect(services.lifecycle).toBe(desktopVaultLifecycleService);
    expect(services.vaultGroups).toBe(desktopVaultGroupService);
    expect(services.dataFolder).toBe(desktopDataFolderService);
    expect(services.appSettings).toBe(desktopAppSettingsService);
    expect(services.logs).toBe(desktopLogService);
    expect(services.filesystem).toBe(desktopVaultFileSystemService);
    expect(services.backups).toBe(desktopBackupService);
    expect(services.createVault).toBe(desktopCreateVaultService);
    expect(services.vaultSecurity).toBe(desktopVaultSecurityService);
    expect(services.clipboard).toBe(desktopClipboardService);
  });
});
