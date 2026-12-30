import { createLiveVaultService, type CreateVaultInput } from "@upriv/shared";
import {
  rpcVaultClosePhase,
  rpcVaultSettingsGet,
  rpcVaultSettingsSave,
  rpcVaultCreate,
  rpcVaultDelete,
  rpcVaultExportCapabilities,
  rpcVaultExportToFolder,
  rpcVaultUnfinishedSweep,
  rpcVaultImport7z,
  rpcVaultImportFilesZip,
  rpcVaultImportInto,
  rpcVaultImportOsPath,
  rpcVaultImportStore,
  rpcVaultList,
  rpcVaultRename,
  rpcVaultSessionsEnded,
  rpcVaultDiskUsage,
} from "@/lib/rpc";
import { desktopFileNoticeFeed } from "./fileNoticeFeed";
import { desktopTooNewStore } from "./tooNewStore";

/** The ids the last `vault_list` answer named as taken. */
let lastTakenIds: readonly string[] = [];

/** Desktop → daemon vault list / create / import / import into / settings / rename / delete / export. */
export const desktopVaultService = createLiveVaultService({
  listVaults: async () => {
    const { vaults, fileNotices, tooNew, takenIds } = await rpcVaultList();
    desktopFileNoticeFeed.push(fileNotices);
    desktopTooNewStore.set(tooNew);
    lastTakenIds = takenIds;
    return vaults;
  },
  endedSessions: async () => {
    const { vaults, fileNotices } = await rpcVaultSessionsEnded();
    desktopFileNoticeFeed.push(fileNotices);
    return vaults;
  },
  takenIds: () => lastTakenIds,
  createVault: (input: CreateVaultInput, job) => rpcVaultCreate(input, job),
  getSettings: (vaultId) => rpcVaultSettingsGet(vaultId),
  diskUsage: (vaultId) => rpcVaultDiskUsage(vaultId),
  saveSettings: (vaultId, settings, lists) => rpcVaultSettingsSave(vaultId, settings, lists),
  rename: (vaultId, displayName) => rpcVaultRename(vaultId, displayName),
  deleteVault: (vaultId, input) => rpcVaultDelete(vaultId, input),
  exportVaultToFolder: (vaultId, request, destDir, job) =>
    rpcVaultExportToFolder(vaultId, request, destDir, job),
  exportCapabilities: () => rpcVaultExportCapabilities(),
  sweepUnfinished: () => rpcVaultUnfinishedSweep(),
  importStore: (input, job) => rpcVaultImportStore(input, job),
  import7z: (input, job) => rpcVaultImport7z(input, job),
  importFilesZip: (input, job) => rpcVaultImportFilesZip(input, job),
  importOsPath: (input, job) => rpcVaultImportOsPath(input, job),
  importInto: (vaultId, input, job) => rpcVaultImportInto(vaultId, input, job),
  closePhase: (vaultId) => rpcVaultClosePhase(vaultId),
});
