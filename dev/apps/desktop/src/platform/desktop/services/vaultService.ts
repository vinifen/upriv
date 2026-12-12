import { createLiveVaultService, type CreateVaultInput } from "@upriv/shared";
import {
  rpcVaultClosePhase,
  rpcVaultConfigGet,
  rpcVaultConfigSave,
  rpcVaultCreate,
  rpcVaultDelete,
  rpcVaultExportCapabilities,
  rpcVaultExportToFolder,
  rpcVaultUnfinishedSweep,
  rpcVaultImport7z,
  rpcVaultImportFilesZip,
  rpcVaultImportInto,
  rpcVaultImportOsPath,
  rpcVaultImportZip,
  rpcVaultList,
  rpcVaultRename,
  rpcVaultDiskUsage,
} from "@/lib/rpc";
import { desktopFileNoticeFeed } from "./fileNoticeFeed";
import { desktopTooNewStore } from "./tooNewStore";

/** Desktop → daemon vault list / create / import / import into / config / rename / delete / export. */
export const desktopVaultService = createLiveVaultService({
  listVaults: async () => {
    const { vaults, fileNotices, tooNew } = await rpcVaultList();
    desktopFileNoticeFeed.push(fileNotices);
    desktopTooNewStore.set(tooNew);
    return vaults;
  },
  createVault: (input: CreateVaultInput, job) => rpcVaultCreate(input, job),
  getSettings: (vaultId) => rpcVaultConfigGet(vaultId),
  diskUsage: (vaultId) => rpcVaultDiskUsage(vaultId),
  saveSettings: (vaultId, config, lists) => rpcVaultConfigSave(vaultId, config, lists),
  rename: (vaultId, displayName) => rpcVaultRename(vaultId, displayName),
  deleteVault: (vaultId, input) => rpcVaultDelete(vaultId, input),
  exportVaultToFolder: (vaultId, request, destDir, job) =>
    rpcVaultExportToFolder(vaultId, request, destDir, job),
  exportCapabilities: () => rpcVaultExportCapabilities(),
  sweepUnfinished: () => rpcVaultUnfinishedSweep(),
  importZip: (input, job) => rpcVaultImportZip(input, job),
  import7z: (input, job) => rpcVaultImport7z(input, job),
  importFilesZip: (input, job) => rpcVaultImportFilesZip(input, job),
  importOsPath: (input, job) => rpcVaultImportOsPath(input, job),
  importInto: (vaultId, input, job) => rpcVaultImportInto(vaultId, input, job),
  closePhase: (vaultId) => rpcVaultClosePhase(vaultId),
});
