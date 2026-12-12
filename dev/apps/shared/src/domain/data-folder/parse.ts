import { RpcError } from "../core-rpc/errors";
import { parseOsNames } from "../device";
import { parseFileNotices, type FileNotice } from "../file-notices";
import { parseTooNewFiles, type TooNewFile } from "../too-new";
import {
  DATA_FOLDER_LIST,
  parseChoiceName,
  parseDeviceGroups,
  parseFolderState,
  parseOneSwitch,
} from "../folder-lists";
import type {
  AppDistribution,
  DataFolderApplied,
  DataFolderListView,
  DataFolderSearchResult,
  DataFolderPrivateRoot,
  DataFolderRelocateNotice,
  DataFolderResolveResult,
  DataFolderResolveSource,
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
    return { status: "found", rootPath: record.rootPath, source, ...answer };
  }
  if (record.status === "needs_setup") {
    if (
      typeof record.defaultDataFolderAnchor !== "string" ||
      !isAppDistribution(record.distribution)
    ) {
      throw new RpcError(INVALID_RESPONSE, "data_folder_resolve: invalid needs_setup", raw);
    }
    return {
      status: "needs_setup",
      defaultDataFolderAnchor: record.defaultDataFolderAnchor,
      distribution: record.distribution,
      ended: parseEnded(record.ended),
      ...answer,
    };
  }
  if (record.status === "selected_failed") {
    const choice = parseChoiceName(record.choice);
    if (!choice) {
      throw new RpcError(INVALID_RESPONSE, "data_folder_resolve: invalid choice", raw);
    }
    return {
      status: "selected_failed",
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
  return {
    groups: parseDeviceGroups(list.devices, DATA_FOLDER_LIST),
    osNames: parseOsNames(list.os_names),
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
    ...(privateRoot ? { privateRoot } : {}),
    ended: parseEnded(record.ended),
  };
}

/** Parse `data_folder_search`. */
export function parseDataFolderSearch(raw: unknown): DataFolderSearchResult {
  const record = asRecord(raw, "data_folder_search");
  return {
    found: record.found === true,
    switch: parseOneSwitch(record.switch),
    ended: parseEnded(record.ended),
  };
}
