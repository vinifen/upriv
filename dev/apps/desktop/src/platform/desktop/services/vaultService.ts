import { createLiveVaultService, fileNameOfPath, type CreateVaultInput } from "@upriv/shared";
import {
  rpcPickDirectory,
  rpcPickFiles,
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

/** Desktop → daemon vault list / create / import / import into / settings / rename / delete / export. */
export const desktopVaultService = createLiveVaultService({
  listVaults: async () => {
    const { fileNotices, tooNew, ...list } = await rpcVaultList();
    desktopFileNoticeFeed.push(fileNotices);
    desktopTooNewStore.set(tooNew);
    return list;
  },
  endedSessions: async () => {
    const { vaults, fileNotices } = await rpcVaultSessionsEnded();
    desktopFileNoticeFeed.push(fileNotices);
    return vaults;
  },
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
  async pickImportItems(kind, title) {
    const folder = async () => {
      const path = await rpcPickDirectory(null, title);
      return path ? [path] : [];
    };
    const paths = kind === "folder" ? await folder() : await rpcPickFiles({ title });
    return paths.map((path) => ({ path, name: fileNameOfPath(path), kind }));
  },
  closePhase: (vaultId) => rpcVaultClosePhase(vaultId),
});
