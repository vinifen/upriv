import type {
  AppServices,
  AppSettingsLoadResult,
  AppSettingsService,
  DataFolderStatus,
  LogService,
  DataFolderService,
} from "@upriv/shared";
import {
  DATA_FOLDER_ERROR_CODES,
  RpcError,
  isSafContentUri,
  newJobId,
  normalizeAppSettings,
} from "@upriv/shared";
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
  mountDefaultDataFolder,
  mountDefaultForSearch,
  mountRowDataFolder,
  mountSelectedDataFolder,
  mountedDataFolder,
  phoneDeviceId,
  restoreDataFolder,
  selectedDataFolder,
  unmountDataFolder,
} from "./phoneDataFolder";
import { pickDataFolder } from "./pickDataFolder";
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
 * Settings follow the data folder the list selects, mounted at the data
 * folder root before Rust reads them. A save that changed a list mounts the
 * trees of this phone's rows.
 */
const nativeAppSettingsService: AppSettingsService = {
  renameDevice: rpcDeviceRename,
  previewPath: rpcFolderPathPreview,
  async load(): Promise<AppSettingsLoadResult> {
    await mountSelectedDataFolder();
    const result = await rpcAppSettingsGet();
    return {
      settings: normalizeAppSettings(result.settings),
      onDisk: result.onDisk,
      rootPath: result.rootPath,
      deviceRegistry: result.deviceRegistry,
      activation: result.activation,
    };
  },

  async save(config, lists) {
    const saved = await rpcAppSettingsSave(normalizeAppSettings(config), lists);
    await mountDeviceTrees();
    return saved;
  },
};

/** Default is not checked while a row is the data folder: the root serves that row. */
const DEFAULT_NOT_CHECKED: DataFolderStatus = { state: "ok", content: null, details: null };

/** Default with no Documents grant yet: confirming Documents makes the data folder there. */
const DEFAULT_TO_MAKE: DataFolderStatus = { state: "ok", content: "empty", details: null };

/**
 * The phone's data folder. Rust reaches the folder this device's list
 * selects at `/upriv-saf-root`: a row's picked tree, or Default's Documents
 * grant, mounted here before each call that reads it. Every other row's
 * tree is checked at its own root.
 */
function createNativeDataFolderService(): DataFolderService {
  /** The tree the data folder root serves, for a found data folder's path. */
  const shownRoot = (rootPath: string) => mountedDataFolder()?.tree ?? rootPath;

  const resolveRowUri = async (row: number, rowPath?: string | null): Promise<string | null> => {
    const trimmed = rowPath?.trim() ?? "";
    if (isSafContentUri(trimmed)) return trimmed;
    const view = await rpcDataFolderList();
    const deviceId = await phoneDeviceId();
    const path = deviceId
      ? (view.groups[deviceId]?.rows.find((candidate) => candidate.number === row)?.path.trim() ??
        "")
      : "";
    return isSafContentUri(path) ? path : null;
  };

  /** Default uses the shared root only when it is free or already serves Documents. */
  async function withDeleteTarget<T>(
    row: number | null,
    rowPath: string | null | undefined,
    run: (uri: string | null) => Promise<T>,
  ): Promise<T> {
    if (row !== null) {
      const uri = await resolveRowUri(row, rowPath);
      if (uri) mountForDelete(uri);
      return run(uri);
    }
    const previous = mountedDataFolder();
    if (previous?.kind === "row") {
      throw new RpcError(DATA_FOLDER_ERROR_CODES.UNAVAILABLE, "A row uses the data folder root");
    }
    const grant = safDocumentsGrant();
    if (!grant) {
      throw new RpcError(DATA_FOLDER_ERROR_CODES.NOT_FOUND, "Default data folder grant is missing");
    }
    if (previous?.tree === grant) return run(null);
    mountSafRoot(grant);
    try {
      return await run(null);
    } finally {
      restoreDataFolder(previous);
    }
  }

  function mountForDelete(uri: string) {
    try {
      mountTree(uri);
    } catch {
      // Core reports unreachable data folders and counts skipped backups.
    }
  }

  return {
    async resolve(options) {
      await mountSelectedDataFolder();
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
      const target = selectedDataFolder(view.groups, await phoneDeviceId(), request.changes);
      const previous = mountedDataFolder();
      if (target?.kind === "default") await mountDefaultDataFolder();
      else if (target) {
        try {
          mountRowDataFolder(target.tree);
        } catch {
          // Unmounted: core answers that this folder cannot hold a data folder now.
        }
      } else unmountDataFolder();
      try {
        // A data folder kept in the private app folder moves into the one chosen.
        const applied = await rpcDataFolderApply({ ...request, job: request.job ?? newJobId() });
        await mountDeviceTrees();
        return { ...applied, rootPath: shownRoot(applied.rootPath) };
      } catch (error) {
        restoreDataFolder(previous);
        throw error;
      }
    },

    async search(job) {
      // Each row is checked at its tree's root, Default at the data folder root.
      await mountDeviceTrees();
      mountDefaultForSearch();
      return rpcDataFolderSearch(job);
    },

    deleteProbe(row, rowPath) {
      return withDeleteTarget(row, rowPath, () => rpcDataFolderDeleteProbe(row));
    },

    deleteDataFolder(request) {
      return withDeleteTarget(request.row, request.rowPath, async (uri) => {
        if (request.outsideBackups) {
          const trees = await rpcDataFolderBackupTrees(request.row).catch(() => []);
          for (const tree of trees) {
            if (isSafContentUri(tree)) mountForDelete(tree);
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
      return pickDataFolder(defaultPath);
    },
  };
}

/**
 * Native adapters → in-process `upriv-ffi` (same split as desktop
 * `createDesktopServices`). The data folder the list selects is mounted at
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
