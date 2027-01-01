import { RpcError } from "../core-rpc/errors";
import { parseDeleteMode } from "../delete-mode";
import { parseDeviceRef } from "../device";
import { parseChoiceName, parseFolderState, parseSwitch } from "../folder-lists";
import type {
  BackupDeleteOutcome,
  BackupDestination,
  BackupNameRoom,
  BackupSectionKind,
  VaultBackupDeleting,
  VaultBackupEntry,
  VaultBackupExported,
  VaultBackupListing,
  VaultBackupSection,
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

/** One `backup_list` entry, as `backup_rename` also answers. */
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
    saved: record.saved === true,
    path: text(record.path),
    weakerUnlock: record.weakerUnlock === true,
    strongerUnlock: record.strongerUnlock === true,
    differentPassword: record.differentPassword === true,
    onRecord: record.onRecord === true,
    nameRoom: parseNameRoom(record.nameRoom),
  };
}

/** One `backup_list` `deleting` row. A mode Upriv does not know reads as `keys`. */
function parseBackupDeleting(raw: unknown): VaultBackupDeleting {
  const record = asRecord(raw, "deleting backup");
  if (typeof record.key !== "string" || !record.key) {
    throw new RpcError(INVALID_RESPONSE, "deleting backup: expected key", raw);
  }
  return {
    key: record.key,
    fileName: text(record.fileName),
    name: text(record.name),
    saved: record.saved === true,
    sizeBytes: typeof record.sizeBytes === "number" ? record.sizeBytes : 0,
    mode: parseDeleteMode(record.mode),
  };
}

const SECTION_KINDS = new Set<BackupSectionKind>(["default", "in_use", "other"]);

function parseSection(raw: unknown): VaultBackupSection {
  const record = asRecord(raw, "backup section");
  const kind = SECTION_KINDS.has(record.kind as BackupSectionKind)
    ? (record.kind as BackupSectionKind)
    : "other";
  const device =
    typeof record.device === "object" && record.device !== null
      ? (record.device as Record<string, unknown>)
      : null;
  return {
    folder: text(record.folder),
    kind,
    path: text(record.path),
    device: device ? parseDeviceRef(device.id, device.system) : null,
    status: parseFolderState(record.status),
    entries: Array.isArray(record.entries) ? record.entries.map(parseBackupEntry) : [],
    deleting: Array.isArray(record.deleting) ? record.deleting.map(parseBackupDeleting) : [],
    tooNewCount: count(record.tooNewCount) ?? 0,
    unreadableCount: count(record.unreadableCount) ?? 0,
  };
}

/** `backup_list`. */
export function parseBackupListing(raw: unknown): VaultBackupListing {
  const record = asRecord(raw, "backup_list");
  if (!Array.isArray(record.sections)) {
    throw new RpcError(INVALID_RESPONSE, "backup_list: expected sections", raw);
  }
  return { sections: record.sections.map(parseSection) };
}

function parseBackupDestination(raw: unknown): BackupDestination {
  const record = asRecord(raw, "backup destination");
  const choice = parseChoiceName(record.choice);
  if (typeof record.path !== "string" || !record.path || !choice) {
    throw new RpcError(INVALID_RESPONSE, "backup destination: expected path and choice", raw);
  }
  return {
    path: record.path,
    choice,
    folder: typeof record.folder === "string" ? record.folder : null,
  };
}

/** `backup_destinations`. */
export function parseBackupDestinations(raw: unknown): BackupDestination[] {
  if (!Array.isArray(raw)) {
    throw new RpcError(INVALID_RESPONSE, "backup_destinations: expected a list", raw);
  }
  return raw.map(parseBackupDestination);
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
