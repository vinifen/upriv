import type { BackupService } from "@upriv/shared";
import {
  rpcBackupDelete,
  rpcBackupExport,
  rpcBackupFolderForget,
  rpcBackupFollowRename,
  rpcBackupList,
  rpcBackupRename,
  rpcBackupPreview,
  rpcBackupDestinations,
  rpcBackupMove,
  rpcBackupSave,
  rpcBackupWrite,
} from "@/lib/rpc";
import { nativePickedTrees } from "./pickedTrees";

/** Native → `upriv-ffi` `backup_*`. */
export const nativeBackupService: BackupService = {
  listBackups: (vaultId) => rpcBackupList(vaultId),
  deleteBackups: (vaultId, input) => rpcBackupDelete(vaultId, input),
  preview: (target) => rpcBackupPreview(target),
  destinations: (id) => rpcBackupDestinations(id),
  move: (...args) => rpcBackupMove(...args),
  followRename: (...args) => rpcBackupFollowRename(...args),
  save: (vaultId, key) => rpcBackupSave(vaultId, key),
  renameBackup: (vaultId, key, name) => rpcBackupRename(vaultId, key, name),
  forgetFolder: (vaultId, folder) => rpcBackupFolderForget(vaultId, folder),
  saveNow: (vaultId, job) => rpcBackupWrite(vaultId, job),
  // A picked folder is reached at its tree's root, so Rust writes the file straight into it.
  exportTo: (vaultId, keys, destDir, job) =>
    nativePickedTrees.withPickedFolder(destDir, job, (dir) =>
      rpcBackupExport(vaultId, keys, dir, job),
    ),
};
