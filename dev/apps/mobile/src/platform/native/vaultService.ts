import {
  createLiveVaultService,
  isContentUri,
  newJobId,
  RpcError,
  type CreateVaultInput,
} from "@upriv/shared";
import {
  rpcImportContentUri,
  rpcImportRoom,
  rpcVaultConfigGet,
  rpcVaultDiskUsage,
  rpcVaultConfigSave,
  rpcVaultCreate,
  rpcVaultDelete,
  rpcVaultDiscardImport,
  rpcVaultExportCapabilities,
  rpcVaultExportToFolder,
  rpcVaultImport7z,
  rpcVaultClosePhase,
  rpcVaultImportFilesZip,
  rpcVaultImportInto,
  rpcVaultImportOsPath,
  rpcVaultImportZip,
  rpcVaultFsEnsureFolder,
  rpcVaultIngestOpen,
  rpcVaultFinishImport,
  rpcVaultList,
  rpcVaultRename,
  rpcVaultUnfinishedSweep,
} from "@/lib/rpc";
import {
  contentTreeClaimedForCreate,
  importContentTree,
  releaseContentJob,
  setContentImportFilling,
  type ContentImportTree,
  type ContentTreeImportIo,
} from "./contentTreeImport";
import { releaseImportCache } from "./importCache";
import { mountDeviceTrees } from "./deviceTrees";
import { nativeFileNoticeFeed } from "./fileNoticeFeed";
import { nativeTooNewStore } from "./tooNewStore";
import { nativePickedTrees } from "./pickedTrees";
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

/** Run a picked folder's import, then let its listing go. */
async function finishContentImport<T>(tree: ContentImportTree, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } finally {
    releaseContentJob(tree);
    await releaseImportCache(tree.directoryUri).catch(() => undefined);
  }
}

async function finishImport<T>(path: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } finally {
    await releaseImportCache(path).catch(() => undefined);
  }
}

/** Native → `upriv-ffi` vault list / create / import / import into / config / rename / delete / export. */
export const nativeVaultService = createLiveVaultService({
  async listVaults() {
    const { vaults, fileNotices, tooNew } = await rpcVaultList();
    nativeFileNoticeFeed.push(fileNotices);
    nativeTooNewStore.set(tooNew);
    return vaults;
  },
  createVault(input: CreateVaultInput, job) {
    return rpcVaultCreate(input, job);
  },
  async getSettings(vaultId) {
    return rpcVaultConfigGet(vaultId);
  },
  async diskUsage(vaultId) {
    return rpcVaultDiskUsage(vaultId);
  },
  async saveSettings(vaultId, config, lists) {
    const saved = await rpcVaultConfigSave(vaultId, config, lists);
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
    nativePickedTrees.withPickedFolder(input.source, job, (root) =>
      rpcVaultImportInto(vaultId, { ...input, source: root }, job),
    ),
  closePhase: (vaultId) => rpcVaultClosePhase(vaultId),
  async exportCapabilities() {
    return rpcVaultExportCapabilities();
  },
  // Rust reaches a picked folder only while it is mounted, so each one that
  // holds a leftover is mounted for a second sweep. Its access stays after a
  // kill, because nothing ran to release it. A folder that no longer answers
  // keeps its record for the next launch.
  async sweepUnfinished() {
    const { folders, removedVaults } = await rpcVaultUnfinishedSweep();
    for (const folder of folders) {
      await nativePickedTrees
        .withPickedFolder(folder, newJobId(), () => rpcVaultUnfinishedSweep())
        .catch(() => undefined);
    }
    return { removedVaults };
  },
  importZip: (input, job) =>
    finishImport(input.importPackage?.archivePath ?? "", () => rpcVaultImportZip(input, job)),
  import7z: (input, job) =>
    finishImport(input.importPackage?.archivePath ?? "", () => rpcVaultImport7z(input, job)),
  importFilesZip: (input, job) =>
    finishImport(input.importPackage?.archivePath ?? "", () => rpcVaultImportFilesZip(input, job)),
  importOsPath: (input, job) => {
    const path = input.importPackage?.archivePath ?? "";
    const tree = contentTreeClaimedForCreate(input.settings.vault.id);
    if (tree) {
      return finishContentImport(tree, () => importContentTree(input, tree, contentIo, job));
    }
    if (isContentUri(path)) {
      return Promise.reject(new RpcError("invalid_request", "import folder is unavailable"));
    }
    return finishImport(path, () => rpcVaultImportOsPath(input, job));
  },
});
