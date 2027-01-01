import type { BackupService, VaultBackupEntry, VaultBackupListing } from "@upriv/shared";

/** A backup of the vault `notes` in the data folder's section. */
export function backupEntry(
  stamp: string,
  patch: Partial<VaultBackupEntry> = {},
): VaultBackupEntry {
  const fileName = patch.fileName ?? `${stamp}-notes.zip`;
  const saved = patch.saved ?? false;
  const place = `${saved ? "saves" : "rotating"}/${fileName}`;
  return {
    key: `data/${place}`,
    stamp,
    fileName,
    name: "",
    vaultId: "notes",
    createdAt: "2026-01-01T00:00:00.000Z",
    sizeBytes: 1,
    saved,
    path: `/data/upriv-backups/notes/${place}`,
    weakerUnlock: false,
    strongerUnlock: false,
    differentPassword: false,
    onRecord: true,
    nameRoom: null,
    ...patch,
  };
}

/** Every backup in the data folder's section. */
export function dataFolderListing(entries: VaultBackupEntry[]): VaultBackupListing {
  return {
    sections: [
      {
        folder: "data",
        kind: "default",
        path: "/data/upriv-backups/notes",
        device: null,
        status: "ok",
        entries,
        deleting: [],
        tooNewCount: 0,
        unreadableCount: 0,
      },
    ],
  };
}

/** A backup service that lists nothing and does nothing, with `overrides`. */
export function backupServiceStub(overrides: Partial<BackupService> = {}): BackupService {
  return {
    listBackups: async () => dataFolderListing([]),
    deleteBackups: async () => ({ removed: 0, keptFolders: [] }),
    destinations: async () => [],
    move: async () => undefined,
    followRename: async () => [],
    save: async () => undefined,
    renameBackup: async (_vaultId, key) => backupEntry(key),
    forgetFolder: async () => undefined,
    saveNow: async () => ({
      backup: backupEntry("20260101000000", { saved: true }),
      switched: null,
      outsideBackups: false,
    }),
    exportTo: async (_vaultId, _keys, destDir) => ({ path: destDir, size: 0, partsDamaged: 0 }),
    ...overrides,
  };
}
