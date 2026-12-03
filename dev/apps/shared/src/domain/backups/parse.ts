import { RpcError } from "../core-rpc/errors";
import { parseDeleteMode } from "../delete-mode";
import { parseDeviceRef } from "../device";
import { parseFolderState, parseSwitches } from "../folder-lists";
import type {
  BackupDeleteOutcome,
  BackupSectionKind,
  VaultBackupDeleting,
  VaultBackupEntry,
  VaultBackupListing,
  VaultBackupSaved,
  VaultBackupSection,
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
    lowerUnlockRam: record.lowerUnlockRam === true,
    higherUnlockRam: record.higherUnlockRam === true,
    differentPassword: record.differentPassword === true,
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
    stamp: text(record.stamp),
    fileName: text(record.fileName),
    name: text(record.name),
    saved: record.saved === true,
    sizeBytes: typeof record.sizeBytes === "number" ? record.sizeBytes : 0,
    mode: parseDeleteMode(record.mode),
  };
}

const SECTION_KINDS = new Set<BackupSectionKind>(["data_folder", "in_use", "other"]);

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

/** `backup_save`. */
export function parseBackupSaved(raw: unknown): VaultBackupSaved {
  const record = asRecord(raw, "backup_save");
  return {
    backup: parseBackupEntry(record.backup),
    switches: parseSwitches(record.switches),
    outsideBackups: record.outsideBackups === true,
  };
}
