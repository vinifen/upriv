import type { AppSettingsService } from "./app-settings/AppSettingsService";
import type { BackupService } from "./backup/BackupService";
import type { ClipboardService } from "./clipboard/ClipboardService";
import type { CreateVaultService } from "./vault-create/CreateVaultService";
import type { DataFolderExportService } from "./data-folder-export/DataFolderExportService";
import type { DeviceService } from "./device/DeviceService";
import type { FileNoticeFeed } from "./file-notices/FileNoticeFeed";
import type { FolderListService } from "./folder-lists/FolderListService";
import type { JobService } from "./jobs/JobService";
import type { VaultFileSystemService } from "./filesystem/VaultFileSystemService";
import type { VaultLifecycleService } from "./lifecycle/VaultLifecycleService";
import type { LogService } from "./logs/LogService";
import type { PickedFolderGrants } from "./picked-folders/PickedFolderGrants";
import type { TooNewStore } from "./too-new/TooNewStore";
import type { VaultService } from "./vault/VaultService";
import type { VaultGroupService } from "./vault-groups/VaultGroupService";
import type { DataFolderService } from "./data-folder/DataFolderService";
import type { VaultSecurityService } from "./vault-security/VaultSecurityService";

/** Application service layer — platform selects mock vs native implementations. */
export interface AppServices {
  /** This device as core knows it. */
  device: DeviceService;
  vault: VaultService;
  vaultGroups: VaultGroupService;
  /**
   * The data folder and its list. `apply` belongs to Setup, the Gate's
   * screens, and the Data folder window (see `DataFolderService`).
   */
  dataFolder: DataFolderService;
  /** The status of the unlocked folder and backup rows, and a vault's unlocked folder here. */
  folderLists: FolderListService;
  appSettings: AppSettingsService;
  backups: BackupService;
  /**
   * Export data folder. Desktop and the Android native build. On a phone the
   * zip lands in a second folder the user picks, mounted beside the data
   * folder for that one export. Mocks leave it out.
   */
  dataFolderExport?: DataFolderExportService;
  /**
   * Grants behind folders picked for an export or an import into a vault.
   * Only the Android native build: a desktop folder is a path, and the mocks
   * pick no real folder.
   */
  pickedFolderGrants?: PickedFolderGrants;
  /** Progress and stop of vault exports, Back up now, and the data-folder export. */
  jobs: JobService;
  logs: LogService;
  filesystem: VaultFileSystemService;
  lifecycle: VaultLifecycleService;
  createVault: CreateVaultService;
  /** The password change, Finish, the Unlock effort change, the pass, and the rebuild. */
  vaultSecurity: VaultSecurityService;
  /** Sensitive password clipboard and expiration checks. */
  clipboard: ClipboardService;
  /**
   * What core did on its own to a file it could not read: `dataFolder.resolve`,
   * `vault.listVaults`, and `vault.endedSessions` hand each notice here, and
   * one place toasts it.
   */
  fileNotices: FileNoticeFeed;
  /**
   * Core's set of files a newer Upriv wrote: `dataFolder.resolve` and
   * `vault.listVaults` set what each answer carried.
   */
  tooNew: TooNewStore;
}
