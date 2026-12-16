import type { BackupService } from "@upriv/shared";
import {
  rpcBackupDelete,
  rpcBackupExport,
  rpcBackupFolderConfirm,
  rpcBackupFolderForget,
  rpcBackupList,
  rpcBackupRename,
  rpcBackupSave,
  rpcBackupWrite,
} from "@/lib/rpc";

/** Desktop → daemon `backup_*`. */
export const desktopBackupService: BackupService = {
  listBackups: (vaultId) => rpcBackupList(vaultId),
  deleteBackups: (vaultId, input) => rpcBackupDelete(vaultId, input),
  save: (vaultId, key) => rpcBackupSave(vaultId, key),
  renameBackup: (vaultId, key, name) => rpcBackupRename(vaultId, key, name),
  confirmFolder: rpcBackupFolderConfirm,
  forgetFolder: (vaultId, folder) => rpcBackupFolderForget(vaultId, folder),
  saveNow: (vaultId, job) => rpcBackupWrite(vaultId, job),
  exportTo: (vaultId, keys, folderLists, destDir, job) =>
    rpcBackupExport(vaultId, keys, folderLists, destDir, job),
};
