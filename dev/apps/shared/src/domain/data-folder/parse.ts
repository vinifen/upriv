import { RpcError } from "../core-rpc/errors";
import { parseDeleteMode } from "../delete-mode";
import { parseDeviceRegistry, parseDeviceSystem } from "../device";
import { parseFileNotices, type FileNotice } from "../file-notices";
import { parseTooNewFiles, type TooNewFile } from "../too-new";
import {
  DATA_FOLDER_LIST,
  choiceOfName,
  parseChoiceName,
  parseDeviceGroups,
  parseFolderState,
  parseSkipped,
  parseSwitch,
} from "../folder-lists";
import type {
  AppDistribution,
  DataFolderApplied,
  DataFolderDeleteOutcome,
  DataFolderDeleteProbe,
  DataFolderListView,
  DataFolderPlainKeptReason,
  DataFolderPlainKeptWarning,
  DataFolderSearchResult,
  DataFolderPrivateRoot,
  DataFolderRelocateNotice,
  DataFolderResolveResult,
  DataFolderResolveSource,
  DataFolderReturned,
  DataFolderSwitch,
} from "./types";

const INVALID_RESPONSE = "invalid_response";

function asRecord(raw: unknown, label: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(INVALID_RESPONSE, `${label}: expected object`, raw);
  }
  return raw as Record<string, unknown>;
}

/** The names of the vaults that ended with a lost data folder (`ended`). */
function parseEnded(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((name): name is string => typeof name === "string")
    : [];
}

function parseDataFolderSwitch(raw: unknown): DataFolderSwitch | null {
  const change = parseSwitch(raw);
  return change && { ...change, last: parseChoiceName((raw as Record<string, unknown>).last) };
}

function parseSource(value: unknown): DataFolderResolveSource | null {
  return value === "explicit" || value === "default" || value === "row" ? value : null;
}

/** What every answer of `data_folder_resolve` carries. */
function answerFields(record: Record<string, unknown>): {
  relocateNotice?: DataFolderRelocateNotice;
  relocatePath?: string;
  fileNotices: FileNotice[];
  tooNew: TooNewFile[];
} {
  const fileNotices = parseFileNotices(record.fileNotices);
  const tooNew = parseTooNewFiles(record.tooNew);
  const notice = record.relocateNotice;
  const relocatePath = record.relocatePath;
  if (
    (notice === "left_behind" || notice === "move_failed") &&
    typeof relocatePath === "string" &&
    relocatePath.trim().length > 0
  ) {
    return { relocateNotice: notice, relocatePath, fileNotices, tooNew };
  }
  return { fileNotices, tooNew };
}

export function parseDataFolderPrivateRoot(value: unknown): DataFolderPrivateRoot | undefined {
  if (value === "none" || value === "moved" || value === "left_behind") return value;
  return undefined;
}

function isAppDistribution(value: unknown): value is AppDistribution {
  return value === "portable" || value === "installed" || value === "dev";
}

/** Parse `data_folder_resolve`. Shared by desktop and mobile RPC. */
export function parseDataFolderResolve(raw: unknown): DataFolderResolveResult {
  const record = asRecord(raw, "data_folder_resolve");
  const answer = answerFields(record);
  if (record.status === "found") {
    const source = parseSource(record.source);
    if (typeof record.rootPath !== "string" || !source) {
      throw new RpcError(INVALID_RESPONSE, "data_folder_resolve: invalid found", raw);
    }
    return {
      status: "found",
      rootPath: record.rootPath,
      source,
      switch: parseDataFolderSwitch(record.switch),
      awaiting: record.awaiting === true,
      ...answer,
    };
  }
  if (record.status === "needs_setup") {
    if (!isAppDistribution(record.distribution)) {
      throw new RpcError(INVALID_RESPONSE, "data_folder_resolve: invalid needs_setup", raw);
    }
    return {
      status: "needs_setup",
      distribution: record.distribution,
      ended: parseEnded(record.ended),
      ...answer,
    };
  }
  if (record.status === "choice_failed") {
    const choice = parseChoiceName(record.choice);
    if (!choice) {
      throw new RpcError(INVALID_RESPONSE, "data_folder_resolve: invalid choice", raw);
    }
    return {
      status: "choice_failed",
      choice,
      reason: parseFolderState(record.reason),
      ended: parseEnded(record.ended),
      ...answer,
    };
  }
  throw new RpcError(INVALID_RESPONSE, "data_folder_resolve: unknown status", raw);
}

/** Parse `data_folder_list`. */
export function parseDataFolderList(raw: unknown): DataFolderListView {
  const record = asRecord(raw, "data_folder_list");
  const list = asRecord(record.list ?? {}, "data_folder_list list");
  const inUse = parseChoiceName(record.inUse);
  return {
    groups: parseDeviceGroups(list.devices, DATA_FOLDER_LIST),
    inUse: inUse && choiceOfName(inUse, DATA_FOLDER_LIST),
    sessionOnly: record.sessionOnly === true,
    defaultFolder: typeof record.defaultFolder === "string" ? record.defaultFolder : null,
    explicit: typeof record.explicit === "string" ? record.explicit : null,
  };
}

/** Parse `data_folder_size`: the bytes of every file in the data folder's `.upriv`. */
export function parseDataFolderSize(raw: unknown): number {
  const { bytes } = asRecord(raw, "data_folder_size");
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    throw new RpcError(INVALID_RESPONSE, "data_folder_size: bytes is not a size", raw);
  }
  return bytes;
}

/** Parse `quarantined_file_list`: the names of the files renamed aside. */
export function parseQuarantinedFiles(raw: unknown): string[] {
  const { names } = asRecord(raw, "quarantined_file_list");
  if (!Array.isArray(names) || !names.every((name) => typeof name === "string")) {
    throw new RpcError(INVALID_RESPONSE, "quarantined_file_list: names is not a list", raw);
  }
  return names;
}

/** Parse `data_folder_apply`. */
export function parseDataFolderApplied(raw: unknown): DataFolderApplied {
  const record = asRecord(raw, "data_folder_apply");
  const source = parseSource(record.source);
  if (typeof record.rootPath !== "string" || !source) {
    throw new RpcError(INVALID_RESPONSE, "data_folder_apply: invalid result", raw);
  }
  const privateRoot = parseDataFolderPrivateRoot(record.privateRoot);
  return {
    rootPath: record.rootPath,
    source,
    switched: record.switched === true,
    firstAway: parseSkipped(record.firstAway),
    ...(privateRoot ? { privateRoot } : {}),
    ended: parseEnded(record.ended),
  };
}

/** Parse `data_folder_search`. */
export function parseDataFolderSearch(raw: unknown): DataFolderSearchResult {
  const record = asRecord(raw, "data_folder_search");
  return {
    found: parseChoiceName(record.found),
    switch: parseDataFolderSwitch(record.switch),
    ended: parseEnded(record.ended),
  };
}

/** Parse `data_folder_returned`. */
export function parseDataFolderReturned(raw: unknown): DataFolderReturned {
  const record = asRecord(raw, "data_folder_returned");
  return { choice: parseChoiceName(record.choice), waiting: record.waiting === true };
}

const PLAIN_KEPT_REASONS = new Set<DataFolderPlainKeptReason>([
  "elsewhere",
  "away",
  "too_new",
  "unreadable",
]);

function parsePlainKeptWarning(raw: unknown): DataFolderPlainKeptWarning | null {
  if (typeof raw !== "object" || raw === null) return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.vault !== "string") return null;
  const reason =
    typeof item.reason === "string" &&
    PLAIN_KEPT_REASONS.has(item.reason as DataFolderPlainKeptReason)
      ? (item.reason as DataFolderPlainKeptReason)
      : "unreadable";
  const system = item.system !== undefined ? parseDeviceSystem(item.system) : undefined;
  return {
    vault: item.vault,
    reason,
    ...(typeof item.device === "string" ? { device: item.device } : {}),
    ...(system ? { system } : {}),
    ...(typeof item.path === "string" ? { path: item.path } : {}),
  };
}

/** Parse `data_folder_delete_probe`. */
export function parseDataFolderDeleteProbe(raw: unknown): DataFolderDeleteProbe {
  const record = asRecord(raw, "data_folder_delete_probe");
  const confirmation = record.confirmation;
  if (typeof confirmation !== "string" || !confirmation.trim()) {
    throw new RpcError(INVALID_RESPONSE, "data_folder_delete_probe: missing confirmation");
  }
  const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : "Upriv";
  const vaults =
    typeof record.vaults === "number" && Number.isFinite(record.vaults) && record.vaults >= 0
      ? Math.floor(record.vaults)
      : 0;
  const recorded =
    record.recorded === null || record.recorded === undefined
      ? null
      : parseDeleteMode(record.recorded);
  const plainKept = Array.isArray(record.plainKept)
    ? record.plainKept.flatMap((entry) => parsePlainKeptWarning(entry) ?? [])
    : [];
  return {
    confirmation,
    rowPath: typeof record.rowPath === "string" ? record.rowPath : null,
    name,
    vaults,
    inUse: record.inUse === true,
    recorded,
    recordedOutsideBackups: record.recordedOutsideBackups === true,
    hasOutsideBackups: record.hasOutsideBackups === true,
    tooNew: record.tooNew === true,
    plainKept,
    devices: parseDeviceRegistry(record.devices),
  };
}

/** Parse `data_folder_delete`. */
export function parseDataFolderDeleteOutcome(raw: unknown): DataFolderDeleteOutcome {
  const record = asRecord(raw, "data_folder_delete");
  const plainKept =
    typeof record.plainKept === "number" &&
    Number.isFinite(record.plainKept) &&
    record.plainKept >= 0
      ? Math.floor(record.plainKept)
      : 0;
  return {
    inUse: record.inUse === true,
    outsideKept: record.outsideKept === true,
    plainKept,
  };
}
