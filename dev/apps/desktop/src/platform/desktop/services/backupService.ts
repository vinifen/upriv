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

/** Desktop → daemon `backup_*`. */
export const desktopBackupService: BackupService = {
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
  exportTo: (vaultId, keys, destDir, job) => rpcBackupExport(vaultId, keys, destDir, job),
};
