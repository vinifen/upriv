import {
  answeredBackupFolder,
  backupFoldersToAsk,
  type BackupFolder,
  type BackupFolderRead,
} from "../../domain/backups";
import type { BackupService } from "./BackupService";

/** The calls that read a vault's folders of backups. */
export type BackupFolderReader = Pick<BackupService, "folders" | "folderInUse" | "listFolder">;

/**
 * Every folder that holds backups of the vault `vaultId`, once each answered
 * or failed on its own. `onInUse` gets the folder in use as soon as it is
 * known, `null` when it cannot be told.
 */
export async function readBackupFolders(
  service: BackupFolderReader,
  vaultId: string,
  onInUse: (folder: BackupFolder | null) => void = () => undefined,
): Promise<BackupFolderRead[]> {
  const known = await service.folders(vaultId);
  const read = async (folder: BackupFolder): Promise<BackupFolderRead> => {
    try {
      const listing = await service.listFolder(vaultId, folder.folder);
      const answered = answeredBackupFolder(folder, listing);
      return { folder: answered, listing, error: null, reading: false };
    } catch (error) {
      return { folder, listing: null, error, reading: false };
    }
  };
  const asked = backupFoldersToAsk(known, null);
  const readInUse = async (): Promise<BackupFolderRead[]> => {
    const answer = await service.folderInUse(vaultId).catch(() => null);
    const inUse = known.folders.find(({ folder }) => folder === answer?.folder) ?? null;
    onInUse(inUse);
    return inUse && !asked.includes(inUse) ? [await read(inUse)] : [];
  };
  const [held, inUse] = await Promise.all([Promise.all(asked.map(read)), readInUse()]);
  return [...held, ...inUse];
}
