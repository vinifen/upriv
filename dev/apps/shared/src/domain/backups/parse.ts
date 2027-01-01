import { RpcError } from "../core-rpc/errors";
import { parseDeleteMode } from "../delete-mode";
import { parseDeviceRef } from "../device";
import { parseFolderState, parseSwitch } from "../folder-lists";
import type {
  BackupDeleteOutcome,
  BackupFolder,
  BackupFolderInUse,
  BackupFolderListing,
  BackupFolders,
  BackupNameRoom,
  VaultBackupDeleting,
  VaultBackupEntry,
  VaultBackupExported,
  VaultBackupWritten,
} from "./types";

const INVALID_RESPONSE = "invalid_response";

function asRecord(raw: unknown, label: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(INVALID_RESPONSE, `${label}: expected object`, raw);
  }
  return raw as Record<string, unknown>;
}

function text(raw: unknown): string {
  return typeof raw === "string" ? raw : "";
}

function count(raw: unknown): number | null {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : null;
}

/** A backup's `nameRoom`; `null` when it is missing or not two counts. */
function parseNameRoom(raw: unknown): BackupNameRoom | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const units = count(record.units);
  const bytes = count(record.bytes);
  return units === null || bytes === null ? null : { units, bytes };
}

/** One backup, as `backup_rename` also answers. */
export function parseBackupEntry(raw: unknown): VaultBackupEntry {
  const record = asRecord(raw, "backup");
  if (typeof record.key !== "string" || !record.key) {
    throw new RpcError(INVALID_RESPONSE, "backup: expected key", raw);
  }
  return {
    key: record.key,
    stamp: text(record.stamp),
    fileName: text(record.fileName),
    name: text(record.name),
    vaultId: text(record.vaultId),
    createdAt: text(record.createdAt),
    sizeBytes: typeof record.sizeBytes === "number" ? record.sizeBytes : 0,
    pinned: record.pinned === true,
    path: text(record.path),
    weakerUnlock: record.weakerUnlock === true,
    strongerUnlock: record.strongerUnlock === true,
    differentPassword: record.differentPassword === true,
    onRecord: record.onRecord === true,
    nameRoom: parseNameRoom(record.nameRoom),
  };
}

/** One zip whose delete started. A mode Upriv does not know reads as `keys`. */
function parseBackupDeleting(raw: unknown): VaultBackupDeleting {
  const record = asRecord(raw, "deleting backup");
  if (typeof record.key !== "string" || !record.key) {
    throw new RpcError(INVALID_RESPONSE, "deleting backup: expected key", raw);
  }
  return {
    key: record.key,
    fileName: text(record.fileName),
    name: text(record.name),
    pinned: record.pinned === true,
    sizeBytes: typeof record.sizeBytes === "number" ? record.sizeBytes : 0,
    mode: parseDeleteMode(record.mode),
  };
}

function parseBackupFolder(raw: unknown): BackupFolder {
  const record = asRecord(raw, "backup folder");
  const device =
    typeof record.device === "object" && record.device !== null
      ? (record.device as Record<string, unknown>)
      : null;
  return {
    folder: folderKey(record.folder, "backup folder"),
    path: text(record.path),
    name: text(record.name),
    device: device ? parseDeviceRef(device.id, device.system) : null,
    recorded: record.recorded === true,
  };
}

function folderKey(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !raw) {
    throw new RpcError(INVALID_RESPONSE, `${label}: expected folder`, raw);
  }
  return raw;
}

/** `backup_folders`. */
export function parseBackupFolders(raw: unknown): BackupFolders {
  const record = asRecord(raw, "backup_folders");
  if (!Array.isArray(record.folders) || !Array.isArray(record.order)) {
    throw new RpcError(INVALID_RESPONSE, "backup_folders: expected folders and order", raw);
  }
  return {
    folders: record.folders.map(parseBackupFolder),
    order: record.order.map((folder) => folderKey(folder, "backup_folders")),
  };
}

/** `backup_folder_in_use`. */
export function parseBackupFolderInUse(raw: unknown): BackupFolderInUse {
  const record = asRecord(raw, "backup_folder_in_use");
  return {
    folder: folderKey(record.folder, "backup_folder_in_use"),
    status: parseFolderState(record.status),
  };
}

/** `backup_folder_list`. */
export function parseBackupFolderListing(raw: unknown): BackupFolderListing {
  const record = asRecord(raw, "backup_folder_list");
  if (!Array.isArray(record.entries) || !Array.isArray(record.deleting)) {
    throw new RpcError(INVALID_RESPONSE, "backup_folder_list: expected entries and deleting", raw);
  }
  return {
    folder: folderKey(record.folder, "backup_folder_list"),
    path: text(record.path),
    name: typeof record.name === "string" ? record.name : null,
    status: parseFolderState(record.status),
    entries: record.entries.map(parseBackupEntry),
    deleting: record.deleting.map(parseBackupDeleting),
    tooNewCount: count(record.tooNewCount) ?? 0,
    unreadableCount: count(record.unreadableCount) ?? 0,
  };
}

/** `backup_delete`. */
export function parseBackupDeleteOutcome(raw: unknown): BackupDeleteOutcome {
  const record = asRecord(raw, "backup_delete");
  return {
    removed: typeof record.removed === "number" ? record.removed : 0,
    keptFolders: Array.isArray(record.keptFolders)
      ? record.keptFolders.filter((folder): folder is string => typeof folder === "string")
      : [],
  };
}

/** `backup_follow_rename`: the folders that still wait. */
export function parseBackupsFollowed(raw: unknown): string[] {
  const { waiting } = asRecord(raw, "backup_follow_rename");
  if (!Array.isArray(waiting)) {
    throw new RpcError(INVALID_RESPONSE, "backup_follow_rename: expected waiting", raw);
  }
  return waiting.filter((folder): folder is string => typeof folder === "string");
}

/** `backup_export`. A missing or odd `partsDamaged` is none. */
export function parseBackupExported(raw: unknown): VaultBackupExported {
  const record = asRecord(raw, "backup_export");
  if (typeof record.path !== "string" || typeof record.size !== "number") {
    throw new RpcError(INVALID_RESPONSE, "backup_export: expected path+size", raw);
  }
  return {
    path: record.path,
    size: record.size,
    partsDamaged: count(record.partsDamaged) ?? 0,
  };
}

/** `backup_write`. */
export function parseBackupWritten(raw: unknown): VaultBackupWritten {
  const record = asRecord(raw, "backup_write");
  return {
    backup: parseBackupEntry(record.backup),
    switched: parseSwitch(record.switched),
    outsideBackups: record.outsideBackups === true,
  };
}
