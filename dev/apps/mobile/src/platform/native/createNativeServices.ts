import type {
  AppServices,
  AppSettingsLoadResult,
  AppSettingsService,
  DataFolderChoice,
  DataFolderStatus,
  ListChanges,
  LogService,
  DataFolderService,
} from "@upriv/shared";
import { isSafContentUri, keepVaultSettingsOf, normalizeAppSettings } from "@upriv/shared";
import {
  rpcDeviceRename,
  rpcFolderPathPreview,
  rpcAppSettingsGet,
  rpcAppSettingsSave,
  rpcDataFolderApply,
  rpcDataFolderBackupTrees,
  rpcDataFolderDelete,
  rpcDataFolderDeleteProbe,
  rpcDataFolderList,
  rpcDataFolderSize,
  rpcDataFolderReturned,
  rpcDataFolderSearch,
  rpcDataFolderStatus,
  rpcLogDelete,
  rpcLogEvent,
  rpcLogGet,
  rpcLogList,
  rpcQuarantinedFileList,
  rpcDataFolderResolve,
} from "@/lib/rpc";
import { nativeVaultGroupService } from "./vaultGroupService";
import { nativeVaultLifecycleService } from "./vaultLifecycleService";
import { nativeVaultService } from "./vaultService";
import { nativeVaultFileSystemService } from "./vaultFileSystemService";
import { nativeBackupService } from "./backupService";
import { nativeClipboardService } from "./clipboardService";
import { nativeDataFolderExportService } from "./dataFolderExportService";
import { nativeDeviceService } from "./deviceService";
import { nativeFileNoticeFeed } from "./fileNoticeFeed";
import { nativeTooNewStore } from "./tooNewStore";
import { mountDeviceTrees } from "./deviceTrees";
import { nativeFolderListService } from "./folderListService";
import { nativeJobService } from "./jobService";
import { nativeCreateVaultService } from "./createVaultService";
import { nativePickedTrees } from "./pickedTrees";
import { nativeVaultSecurityService } from "./vaultSecurityService";
import {
  dataFolderAfter,
  giveUpDataFolder,
  isOvertaken,
  mountDataFolder,
  mountDefaultDataFolder,
  mountDefaultForSearch,
  mountRowDataFolder,
  noteMountedDataFolder,
  mountReachable,
  mountedDataFolder,
  phoneDeviceId,
  restoreDataFolder,
  unmountDataFolder,
  withDataFolderChoice,
} from "./phoneDataFolder";
import { pickPhoneFolder } from "./pickPhoneFolder";
import { dataFolderAddress } from "./documentsGrant";
import {
  mountSafRoot,
  mountTree,
  safDocumentsGrant,
  safDocumentsInitialUri,
} from "./safDataFolder";

const nativeLogService: LogService = {
  async listFiles() {
    return rpcLogList();
  },
  async deleteFiles(filenames) {
    if (filenames.length === 0) return;
    await rpcLogDelete(filenames);
  },
  async getFile(filename) {
    return rpcLogGet(filename);
  },
  async recordVaultHidden() {
    await rpcLogEvent("vault_hidden");
  },
  async recordVaultGroupHidden() {
    await rpcLogEvent("vault_group_hidden");
  },
  async recordImportCacheWipeFailed() {
    await rpcLogEvent("import_cache_wipe_failed");
  },
};

/**
 * Settings follow the data folder in use, mounted at the data folder root
 * before Rust reads them. A save that changed a list mounts the
 * trees of this phone's rows.
 */
const nativeAppSettingsService: AppSettingsService = {
  renameDevice: rpcDeviceRename,
  previewPath: rpcFolderPathPreview,
  async load(): Promise<AppSettingsLoadResult> {
    await mountDataFolder();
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

  async save(settings, lists) {
    const saved = await rpcAppSettingsSave(normalizeAppSettings(settings), lists);
    await mountDeviceTrees();
    return saved;
  },
};

/** Default is not checked while a row is the data folder: the root serves that row. */
const DEFAULT_NOT_CHECKED: DataFolderStatus = { state: "ok", content: null, details: null };

/** Default with no Documents grant yet: confirming Documents makes the data folder there. */
const DEFAULT_TO_MAKE: DataFolderStatus = { state: "ok", content: "empty", details: null };

/**
 * The phone's data folder. Rust reaches the one in use at `/upriv-saf-root`:
 * a row's picked tree, or Default's Documents grant, mounted here before each
 * call that reads it. Every other row's tree is checked at its own root.
 */
function createNativeDataFolderService(): DataFolderService {
  /** Where the data folder in use is, for the path core reaches it at. */
  const shownRoot = (rootPath: string) => {
    const mounted = mountedDataFolder();
    return mounted ? dataFolderAddress(mounted.tree) : rootPath;
  };

  /** Bind the tree of every row of this phone that `changes` holds: no I/O. */
  function mountRowTrees(changes: ListChanges<DataFolderChoice>, deviceId: string | null) {
    const rows = deviceId ? (changes.groups[deviceId]?.rows ?? []) : [];
    for (const row of rows) {
      if (!isSafContentUri(row.path)) continue;
      try {
        mountTree(row.path.trim());
      } catch {
        // Core reports a tree it cannot reach as that row's folder.
      }
    }
  }

  return {
    async resolve(options) {
      await mountDataFolder();
      const result = await rpcDataFolderResolve(options);
      nativeFileNoticeFeed.push(result.fileNotices);
      nativeTooNewStore.set(result.tooNew);
      if (result.status === "found") await mountDeviceTrees();
      return result.status === "found" && result.source !== "explicit"
        ? { ...result, rootPath: shownRoot(result.rootPath) }
        : result;
    },

    list: () => rpcDataFolderList(),

    // The data folder's tree is mounted by the resolve that found it.
    size: () => rpcDataFolderSize(),
    quarantinedFiles: (vaultId) => rpcQuarantinedFileList(vaultId),

    async status(path) {
      if (path !== null) {
        if (isSafContentUri(path)) mountTree(path);
        return rpcDataFolderStatus(path);
      }
      if (mountedDataFolder()?.kind === "row") return DEFAULT_NOT_CHECKED;
      const grant = safDocumentsGrant();
      if (!grant) return DEFAULT_TO_MAKE;
      if (mountedDataFolder()?.tree !== grant) mountSafRoot(grant);
      return rpcDataFolderStatus(null);
    },

    async apply(request) {
      const view = await rpcDataFolderList();
      const deviceId = await phoneDeviceId();
      const target = dataFolderAfter(view, deviceId, request);
      const previous = mountedDataFolder();
      // Core runs the rule in each new or edited row's tree before it saves it.
      mountRowTrees(request.changes, deviceId);
      if (target?.kind === "default") await mountDefaultDataFolder();
      else if (target) {
        try {
          await mountRowDataFolder(target.tree);
        } catch (error) {
          if (isOvertaken(error)) throw error;
          // Core finds this row away, and keeps the data folder in use when
          // the apply only put the row first.
          restoreDataFolder(previous);
        }
      } else unmountDataFolder();
      const served = mountedDataFolder();
      let applied: Awaited<ReturnType<typeof rpcDataFolderApply>>;
      try {
        applied = await rpcDataFolderApply(request);
      } catch (error) {
        // Given up meanwhile, the root is empty and stays so.
        if (mountedDataFolder() === served) restoreDataFolder(previous);
        throw error;
      }
      // Core uses the new folder from here on: nothing below puts the old one back.
      await noteMountedDataFolder();
      await mountDeviceTrees();
      return { ...applied, rootPath: shownRoot(applied.rootPath) };
    },

    async search(job) {
      // Each row is checked at its tree's root, Default at the data folder root.
      await mountDeviceTrees();
      mountDefaultForSearch();
      return rpcDataFolderSearch(job);
    },

    // Each row is looked at through its own tree, which the resolve mounted.
    returned: () => rpcDataFolderReturned(),

    giveUp: giveUpDataFolder,

    deleteProbe(row, rowPath) {
      return withDataFolderChoice(row, rowPath, () => rpcDataFolderDeleteProbe(row));
    },

    deleteDataFolder(request) {
      return withDataFolderChoice(request.row, request.rowPath, async (uri) => {
        if (request.outsideBackups) {
          const trees = await rpcDataFolderBackupTrees(request.row).catch(() => []);
          for (const tree of trees) {
            if (isSafContentUri(tree)) mountReachable(tree);
          }
        }
        const outcome = await rpcDataFolderDelete(request);
        if (outcome.inUse || (uri !== null && mountedDataFolder()?.tree === uri)) {
          unmountDataFolder();
        }
        // Release a grant only after confirming no remaining row needs it.
        try {
          await mountDeviceTrees();
          if (uri) nativePickedTrees.forget(uri);
        } catch {
          // A failed grant refresh cannot undo a completed delete.
        }
        return outcome;
      });
    },

    async suggestedPath() {
      return safDocumentsInitialUri() ?? "";
    },

    async pickFolder(defaultPath) {
      return pickPhoneFolder(defaultPath);
    },
  };
}

/**
 * Native adapters → in-process `upriv-ffi` (same split as desktop
 * `createDesktopServices`). The data folder in use is mounted at
 * `/upriv-saf-root`; every other picked folder (a row, an export's folder,
 * the folder an import into a vault reads) is reached at its tree's root.
 * Expo Go never reaches this factory.
 */
export function createNativeServices(): AppServices {
  return {
    device: nativeDeviceService,
    dataFolder: createNativeDataFolderService(),
    folderLists: nativeFolderListService,
    appSettings: nativeAppSettingsService,
    logs: nativeLogService,
    vault: nativeVaultService,
    lifecycle: nativeVaultLifecycleService,
    vaultGroups: nativeVaultGroupService,
    filesystem: nativeVaultFileSystemService,
    backups: nativeBackupService,
    dataFolderExport: nativeDataFolderExportService,
    pickedFolderGrants: nativePickedTrees,
    jobs: nativeJobService,
    createVault: nativeCreateVaultService,
    vaultSecurity: nativeVaultSecurityService,
    clipboard: nativeClipboardService,
    fileNotices: nativeFileNoticeFeed,
    tooNew: nativeTooNewStore,
  };
}
