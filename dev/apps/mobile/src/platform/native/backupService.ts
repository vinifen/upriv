import type { BackupService } from "@upriv/shared";
import {
  rpcBackupDelete,
  rpcBackupExport,
  rpcBackupFolderForget,
  rpcBackupFolderInUse,
  rpcBackupFolderList,
  rpcBackupFolders,
  rpcBackupFollowRename,
  rpcBackupPin,
  rpcBackupRename,
  rpcBackupPreview,
  rpcBackupMove,
  rpcBackupWrite,
} from "@/lib/rpc";
import { nativePickedTrees } from "./pickedTrees";

/** Native → `upriv-ffi` `backup_*`. */
export const nativeBackupService: BackupService = {
  folders: (vaultId) => rpcBackupFolders(vaultId),
  folderInUse: (vaultId) => rpcBackupFolderInUse(vaultId),
  listFolder: (vaultId, folder) => rpcBackupFolderList(vaultId, folder),
  deleteBackups: (vaultId, input) => rpcBackupDelete(vaultId, input),
  preview: (target) => rpcBackupPreview(target),
  move: (...args) => rpcBackupMove(...args),
  followRename: (...args) => rpcBackupFollowRename(...args),
  pin: (vaultId, key) => rpcBackupPin(vaultId, key),
  renameBackup: (vaultId, key, name) => rpcBackupRename(vaultId, key, name),
  forgetFolder: (vaultId, folder) => rpcBackupFolderForget(vaultId, folder),
  backUpNow: (vaultId, job) => rpcBackupWrite(vaultId, job),
  // A picked folder is reached at its tree's root, so Rust writes the file straight into it.
  exportTo: (vaultId, keys, destDir, job) =>
    nativePickedTrees.withPickedFolder(destDir, job, (dir) =>
      rpcBackupExport(vaultId, keys, dir, job),
    ),
};
