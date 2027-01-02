import type {
  BackupFolder,
  BackupFolderListing,
  BackupFolderRead,
  VaultBackupDeleting,
  VaultBackupEntry,
} from "../types";

/** A backup of the vault `notes`, named by its key. */
export function backupFixture(
  key: string,
  patch: Partial<VaultBackupEntry> = {},
): VaultBackupEntry {
  return {
    key,
    stamp: "20260101000000",
    fileName: key.slice(key.lastIndexOf("/") + 1),
    name: "",
    vaultId: "notes",
    createdAt: "2026-01-01T00:00:00.000Z",
    sizeBytes: 1,
    pinned: key.includes("/saves/"),
    path: `/x/${key}`,
    weakerUnlock: false,
    strongerUnlock: false,
    differentPassword: false,
    onRecord: true,
    nameRoom: null,
    ...patch,
  };
}

/** A zip whose delete started and did not finish. */
export function deletingFixture(
  key: string,
  patch: Partial<VaultBackupDeleting> = {},
): VaultBackupDeleting {
  return {
    key,
    fileName: key.slice(key.lastIndexOf("/") + 1),
    name: "",
    pinned: key.includes("/saves/"),
    sizeBytes: 3,
    mode: "keys",
    ...patch,
  };
}

/** A folder of the vault `notes`, on record unless `patch` says otherwise. */
export function backupFolderFixture(
  folder: string,
  patch: Partial<BackupFolder> = {},
): BackupFolder {
  return {
    folder,
    path: `/x/${folder}/upriv-backups/notes`,
    name: "",
    device: folder === "data" ? null : { id: "b".repeat(32), system: "linux" },
    recorded: true,
    ...patch,
  };
}

/** A folder that answered with `listing`; `null` for one still asked the first time. */
export function folderReadFixture(
  folder: BackupFolder,
  listing: Partial<BackupFolderListing> | null = {},
  patch: Partial<BackupFolderRead> = {},
): BackupFolderRead {
  return {
    folder,
    listing: listing && {
      folder: folder.folder,
      path: folder.path,
      name: folder.name,
      status: "ok",
      entries: [],
      deleting: [],
      tooNewCount: 0,
      unreadableCount: 0,
      ...listing,
    },
    error: null,
    reading: listing === null,
    ...patch,
  };
}
