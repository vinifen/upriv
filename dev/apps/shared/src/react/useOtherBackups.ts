import { useEffect, useMemo, useState } from "react";
import {
  backupsNotOnRecord,
  normalizeStoredName,
  vaultIdOf,
  type BackupsInFolder,
} from "../domain";
import { readBackupFolders, type BackupFolderReader } from "../services";

const NONE: readonly BackupsInFolder[] = [];

/** The backups that a rename leaves in the folder of the old name unless the person takes them. */
export interface OtherBackups {
  /** The folders that hold some; empty while they are counted, and when there are none. */
  folders: readonly BackupsInFolder[];
  /** The rename takes them too. Off until the person turns it on, and never kept. */
  taken: boolean;
  setTaken: (taken: boolean) => void;
}

/**
 * The backups of the vault `vaultId` that are not on record here and sit in
 * the folders this device's backups go to outside the data folder, for its
 * rename to `name`; `null` while it takes no new name. Counting them opens
 * each zip, so it waits for a name that is another folder's. A folder that
 * does not answer counts as none.
 */
export function useOtherBackups(
  backupService: BackupFolderReader,
  vaultId: string | null,
  deviceId: string | null,
  name: string | null,
): OtherBackups {
  const moves = name !== null && vaultIdOf(normalizeStoredName(name)) !== vaultId;
  const [folders, setFolders] = useState(NONE);
  const [taken, setTaken] = useState(false);
  useEffect(() => {
    setFolders(NONE);
    setTaken(false);
    if (!moves || !vaultId || !deviceId) return;
    let current = true;
    readBackupFolders(backupService, vaultId).then(
      (reads) => {
        if (current) setFolders(backupsNotOnRecord(reads, deviceId));
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [backupService, deviceId, moves, vaultId]);
  return useMemo(() => ({ folders, taken, setTaken }), [folders, taken]);
}
