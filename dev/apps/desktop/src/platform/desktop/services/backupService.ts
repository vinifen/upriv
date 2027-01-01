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

/** Desktop → daemon `backup_*`. */
export const desktopBackupService: BackupService = {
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
  exportTo: (vaultId, keys, destDir, job) => rpcBackupExport(vaultId, keys, destDir, job),
};
