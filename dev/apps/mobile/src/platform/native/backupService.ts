import type { BackupService } from "@upriv/shared";
import {
  rpcBackupDelete,
  rpcBackupExport,
  rpcBackupFolderForget,
  rpcBackupList,
  rpcBackupRename,
  rpcBackupSave,
  rpcBackupWrite,
} from "@/lib/rpc";
import { nativePickedTrees } from "./pickedTrees";

/** Native → `upriv-ffi` `backup_*`. */
export const nativeBackupService: BackupService = {
  listBackups: (vaultId) => rpcBackupList(vaultId),
  deleteBackups: (vaultId, input) => rpcBackupDelete(vaultId, input),
  save: (vaultId, key) => rpcBackupSave(vaultId, key),
  renameBackup: (vaultId, key, name) => rpcBackupRename(vaultId, key, name),
  forgetFolder: (vaultId, folder) => rpcBackupFolderForget(vaultId, folder),
  saveNow: (vaultId, job) => rpcBackupWrite(vaultId, job),
  // A picked folder is reached at its tree's root, so Rust writes the file straight into it.
  exportTo: (vaultId, keys, folderLists, destDir, job) =>
    nativePickedTrees.withPickedFolder(destDir, job, (dir) =>
      rpcBackupExport(vaultId, keys, folderLists, dir, job),
    ),
};
