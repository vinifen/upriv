import type {
  BackupFolder,
  BackupFolderListing,
  BackupFolderReader,
  BackupService,
  FolderState,
  VaultBackupEntry,
} from "@upriv/shared";

/** A backup of the vault `notes` in the default folder. */
export function backupEntry(
  stamp: string,
  patch: Partial<VaultBackupEntry> = {},
): VaultBackupEntry {
  const fileName = patch.fileName ?? `${stamp}-notes.zip`;
  const pinned = patch.pinned ?? false;
  const place = `${pinned ? "saves" : "rotating"}/${fileName}`;
  return {
    key: `data/${place}`,
    stamp,
    fileName,
    name: "",
    vaultId: "notes",
    createdAt: "2026-01-01T00:00:00.000Z",
    sizeBytes: 1,
    pinned,
    path: `/data/upriv-backups/notes/${place}`,
    weakerUnlock: false,
    strongerUnlock: false,
    differentPassword: false,
    onRecord: true,
    nameRoom: null,
    ...patch,
  };
}

/** A folder of the vault's backups, and what it answers when asked. */
export interface HeldFolder {
  folder: BackupFolder;
  listing: BackupFolderListing;
}

/** A folder holding `entries`, on record unless `patch` says otherwise. */
export function heldFolder(
  folder: Omit<BackupFolder, "recorded"> & { recorded?: boolean },
  entries: VaultBackupEntry[],
  patch: Partial<BackupFolderListing> = {},
): HeldFolder {
  return {
    folder: { recorded: true, ...folder },
    listing: {
      folder: folder.folder,
      path: folder.path,
      name: folder.name,
      status: "ok",
      entries,
      deleting: [],
      tooNewCount: 0,
      unreadableCount: 0,
      ...patch,
    },
  };
}

/** The default folder, holding `entries`. */
export function defaultFolder(
  entries: VaultBackupEntry[],
  patch: Partial<BackupFolderListing> = {},
): HeldFolder {
  return heldFolder(
    { folder: "data", path: "/data/upriv-backups/notes", name: "", device: null },
    entries,
    patch,
  );
}

/** What core answers of `held`, in that order; the next backup goes to `inUse`. */
export function backupFolderCalls(
  held: readonly HeldFolder[],
  inUse: { folder: string; status?: FolderState } = { folder: "data" },
  order: readonly string[] = ["data"],
): BackupFolderReader {
  return {
    folders: async () => ({ folders: held.map(({ folder }) => folder), order: [...order] }),
    folderInUse: async () => ({ status: "ok", ...inUse }),
    listFolder: async (_vaultId, key) => {
      const found = held.find(({ folder }) => folder.folder === key);
      if (!found) throw new Error(`no folder ${key}`);
      return found.listing;
    },
  };
}

/** What an export is told of one folder that holds two backups. */
export function backupPreviewRow(patch: Record<string, unknown> = {}) {
  return {
    vault: "notes",
    path: "/data/upriv-backups/notes",
    active: true,
    availability: "ready",
    count: 2,
    bytes: 4096,
    ...patch,
  };
}

/** A backup service that lists nothing and does nothing, with `overrides`. */
export function backupServiceStub(overrides: Partial<BackupService> = {}): BackupService {
  return {
    ...backupFolderCalls([defaultFolder([])]),
    preview: async () => [backupPreviewRow()],
    deleteBackups: async () => ({ removed: 0, keptFolders: [] }),
    move: async () => undefined,
    followRename: async () => [],
    pin: async () => undefined,
    renameBackup: async (_vaultId, key) => backupEntry(key),
    forgetFolder: async () => undefined,
    backUpNow: async () => ({
      backup: backupEntry("20260101000000", { pinned: true }),
      switched: null,
      outsideBackups: false,
    }),
    exportTo: async (_vaultId, _keys, destDir) => ({ path: destDir, size: 0, partsDamaged: 0 }),
    ...overrides,
  };
}
