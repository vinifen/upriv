import { createLiveVaultService, RpcError, type CreateVaultInput } from "@upriv/shared";
import {
  rpcImportContentUri,
  rpcImportRoom,
  rpcVaultSettingsGet,
  rpcVaultDiskUsage,
  rpcVaultSettingsSave,
  rpcVaultCreate,
  rpcVaultDelete,
  rpcVaultDiscardImport,
  rpcVaultExportCapabilities,
  rpcVaultExportToFolder,
  rpcVaultImport7z,
  rpcVaultClosePhase,
  rpcVaultImportFilesZip,
  rpcVaultImportInto,
  rpcVaultImportStore,
  rpcVaultFsEnsureFolder,
  rpcVaultIngestOpen,
  rpcVaultFinishImport,
  rpcVaultList,
  rpcVaultRename,
  rpcVaultSessionsEnded,
  rpcVaultUnfinishedSweep,
} from "@/lib/rpc";
import { pickImportFolderGrant } from "@/features/vaults/file-manager/lib/osFileImport";
import {
  contentTreeClaimedForCreate,
  importContentTree,
  setContentImportFilling,
  type ContentTreeImportIo,
} from "./contentTreeImport";
import { mountDeviceTrees } from "./deviceTrees";
import { nativeFileNoticeFeed } from "./fileNoticeFeed";
import { nativeTooNewStore } from "./tooNewStore";
import { nativePickedTrees } from "./pickedTrees";
import { pickPhoneFiles } from "./pickPhoneFiles";
import { checkTree } from "./safDataFolder";

const contentIo: ContentTreeImportIo = {
  importRoom: (request) => rpcImportRoom(request),
  createVault(input, job) {
    return rpcVaultCreate(input, job, true);
  },
  openSession(id, password) {
    return rpcVaultIngestOpen(id, password);
  },
  async addDirectory(id, parentPath, name) {
    return (await rpcVaultFsEnsureFolder(id, parentPath, name)).path;
  },
  addFile(id, parentPath, name, uri, job) {
    return rpcImportContentUri(id, parentPath, name, uri, job);
  },
  async folderAnswers(directoryUri) {
    try {
      checkTree(directoryUri);
      return true;
    } catch {
      return false;
    }
  },
  filling: setContentImportFilling,
  close(id, end) {
    return rpcVaultFinishImport(id, end);
  },
  abort(id) {
    return rpcVaultDiscardImport(id);
  },
};

/** Native → `upriv-ffi` vault list / create / import / import into / settings / rename / delete / export. */
export const nativeVaultService = createLiveVaultService({
  async listVaults() {
    const { fileNotices, tooNew, ...list } = await rpcVaultList();
    nativeFileNoticeFeed.push(fileNotices);
    nativeTooNewStore.set(tooNew);
    return list;
  },
  async endedSessions() {
    const { vaults, fileNotices } = await rpcVaultSessionsEnded();
    nativeFileNoticeFeed.push(fileNotices);
    return vaults;
  },
  createVault(input: CreateVaultInput, job) {
    return rpcVaultCreate(input, job);
  },
  async getSettings(vaultId) {
    return rpcVaultSettingsGet(vaultId);
  },
  async diskUsage(vaultId) {
    return rpcVaultDiskUsage(vaultId);
  },
  async saveSettings(vaultId, settings, lists) {
    const saved = await rpcVaultSettingsSave(vaultId, settings, lists);
    // A row picked on this phone is reached at its tree's root.
    await mountDeviceTrees();
    return saved;
  },
  async rename(vaultId, displayName) {
    return rpcVaultRename(vaultId, displayName);
  },
  async deleteVault(vaultId, input) {
    return rpcVaultDelete(vaultId, input);
  },
  // A picked folder is reached at its tree's root, so Rust writes the file straight into it.
  async exportVaultToFolder(vaultId, request, destDir, job) {
    return nativePickedTrees.withPickedFolder(destDir, job, (dir) =>
      rpcVaultExportToFolder(vaultId, request, dir, job),
    );
  },
  // The picked folder is reached at its tree's root, so core walks and reads
  // it there, under the name its picker gave.
  importInto: (vaultId, input, job) =>
    nativePickedTrees.withPickedItems(input.items, job, (paths) =>
      rpcVaultImportInto(vaultId, input, paths, job),
    ),
  async pickImportItems(kind) {
    if (kind === "file") {
      const picked = (await pickPhoneFiles({ multiple: true, copy: false })) ?? [];
      return picked.map(({ uri, name }) => ({ path: uri, name, kind }));
    }
    const grant = await pickImportFolderGrant();
    return grant ? [{ path: grant.directoryUri, name: grant.folderName, kind }] : [];
  },
  closePhase: (vaultId) => rpcVaultClosePhase(vaultId),
  async exportCapabilities() {
    return rpcVaultExportCapabilities();
  },
  sweepUnfinished: () => rpcVaultUnfinishedSweep(),
  // The vault of a picked folder is copied from its tree's root.
  importStore: (input, job) => {
    const chosen = input.importPackage;
    return nativePickedTrees.withPickedFolder(chosen?.archivePath ?? "", job, (archivePath) =>
      rpcVaultImportStore({ ...input, importPackage: chosen && { ...chosen, archivePath } }, job),
    );
  },
  import7z: (input, job) => rpcVaultImport7z(input, job),
  importFilesZip: (input, job) => rpcVaultImportFilesZip(input, job),
  // One document, or the ones the create window listed in a picked folder.
  async importOsPath(input, job) {
    const tree = await contentTreeClaimedForCreate(input.settings.vault.id);
    if (!tree) throw new RpcError("invalid_request", "nothing was listed for this import");
    return importContentTree(input, tree, contentIo, job);
  },
});
