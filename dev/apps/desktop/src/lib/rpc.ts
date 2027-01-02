import { BRIDGE_ERROR_CODES, RpcError, isRpcError } from "./errors";
import { desktopInvokeRaw } from "./invoke";
import { parseAppVersionResult, type AppVersionResult } from "./types";
import type {
  AllowlistedUiLogEvent,
  DataFolderExportInclude,
  AppSettings,
  AppSettingsLoadResult,
  AppLogFile,
  AppListChanges,
  AttachAnswer,
  AttachDecision,
  CreateVaultInput,
  CreatedVault,
  DataFolderApplied,
  DataFolderDeleteOutcome,
  DataFolderDeleteProbe,
  DataFolderDeleteRequest,
  DataFolderListView,
  DataFolderSearchResult,
  DataFolderStatus,
  DeviceInfo,
  FolderStatus,
  ImportClassification,
  ImportProbeRequest,
  ImportRoomRequest,
  ListsSaved,
  OsFolderAnswer,
  UnlockedFolderInfo,
  VaultBackupEntry,
  VaultListChanges,
  FolderRemoval,
  FsDeleted,
  VaultCloseReason,
  VaultDiskUsage,
  VaultExportRequest,
  VaultExportResult,
  VaultGroup,
  VaultGroupCreateInput,
  VaultGroupUpdateInput,
  EndedSessionsAnswer,
  VaultListAnswer,
  VaultListItem,
  VaultRebuildResult,
  InitialAppSettings,
  DataFolderResolveResult,
  DataFolderGivenUp,
  DataFolderReturned,
  VaultRenameResult,
  VaultSettings,
  VaultBackupExported,
  VaultBackupWritten,
  VaultDeleteOutcome,
  BackupDeleteInput,
  BackupDeleteOutcome,
  BackupFolderInUse,
  BackupFolderListing,
  BackupFolders,
  MovedPath,
  PlainRecordForget,
  PreviewKind,
} from "@upriv/shared";
import {
  parseOverwriteReport,
  CORE_RPC_COMMANDS,
  SHELL_ONLY_RPC_COMMANDS,
  importClassificationFromProbe,
  parseAttachAnswer,
  parseBackupEntry,
  parseBackupFolderInUse,
  parseBackupFolderListing,
  parseBackupFolders,
  parseDataFolderApplied,
  parseDataFolderDeleteOutcome,
  parseDataFolderDeleteProbe,
  parseDataFolderList,
  parseDataFolderSize,
  parseDataFolderSearch,
  parseDataFolderStatus,
  parseEndedSessions,
  parseFolderStatus,
  parseQuarantinedFiles,
  parseListsSaved,
  NO_APP_LIST_CHANGES,
  NO_VAULT_LIST_CHANGES,
  parseOsFolderAnswer,
  parseUnlockedFolderInfo,
  parseBackupExported,
  parseBackupWritten,
  parseBackupsFollowed,
  parseBackupDeleteOutcome,
  parseVaultDeleteOutcome,
  normalizeAppSettings,
  normalizeVaultSettings,
  sentAppSettings,
  sentVaultSettings,
  parseAppLogFile,
  parseDeviceInfo,
  parseDeviceRegistry,
  parseVaultGroupList,
  parsePlainWipe,
  parseVaultGroupWire,
  parseVaultListItemWire,
  parseCreateEnding,
  parseImportedFile,
  parseImportedInto,
  parseVaultCloseHurry,
  parseVaultCloseState,
  parseVaultListResult,
  parseVaultRebuildResult,
  parseVaultRenameResult,
  parseDataFolderResolve,
  parseDataFolderGivenUp,
  parseDataFolderReturned,
  vaultFsDeleteTimeoutMs,
  vaultImportProbeTimeoutMs,
  parsePathWriteResult,
  parseVaultExportResult,
  parseStorageChangeResult,
  parseUnlockedDestination,
  parseVaultOpened,
  parsePlainFolderStatus,
  parsePlainLeftover,
  parseCloseVaultOutcome,
  parseJobStatus,
  parseBlobsUpdate,
  parsePasswordChangeFinishResult,
  parsePasswordChangeResult,
  parseKdfChangeResult,
  parseVaultDiskUsage,
  parseVaultKeyStatus,
  type BlobsUpdate,
  type ChangeVaultPasswordInput,
  type ChosenKind,
  type CloseVaultOutcome,
  type ImportedFile,
  type ImportedInto,
  type ImportIntoInput,
  type Original,
  type PasswordChangeFinishResult,
  type PasswordChangeResult,
  type KdfChangeResult,
  type KdfCost,
  type VaultDeleteInput,
  type VaultKeyStatus,
  type DataFolderApplyRequest,
  type FolderStatusList,
  type JobProgress,
  type JobStopBy,
  type PlainFolderStatus,
  type StorageChangeResult,
  type StorageMode,
  type UnlockedDestination,
  type VaultOpened,
  type VaultStorage,
  type PlainLeftover,
  type PlainWipe,
  type VaultCloseState,
  parseMovedPaths,
} from "@upriv/shared";

/** Fetch product version from upriv-daemon. */
export async function rpcAppVersion(): Promise<AppVersionResult> {
  try {
    const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.APP_VERSION);
    return parseAppVersionResult(raw);
  } catch (error) {
    if (isRpcError(error)) throw error;
    throw new RpcError(BRIDGE_ERROR_CODES.INVALID_RESPONSE, "app_version failed", error);
  }
}

/**
 * Core reports the system family and the device ID when available.
 */
export async function rpcDeviceInfo(): Promise<DeviceInfo> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.DEVICE_INFO);
  const device = parseDeviceInfo(raw);
  if (!device) {
    throw new RpcError(BRIDGE_ERROR_CODES.INVALID_RESPONSE, "device_info: invalid result");
  }
  return device;
}

/** Native directory picker (Electron main). Optional `defaultPath` opens near that folder. */
export async function rpcPickDirectory(
  defaultPath?: string | null,
  title?: string | null,
): Promise<string | null> {
  const raw = await desktopInvokeRaw(SHELL_ONLY_RPC_COMMANDS.PICK_DIRECTORY, {
    defaultPath: defaultPath?.trim() || null,
    title: title?.trim() || null,
  });
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "pick_directory: expected string | null",
      raw,
    );
  }
  return raw;
}

export async function rpcWinFspStatus(): Promise<{ applicable: boolean; installed: boolean }> {
  const raw = await desktopInvokeRaw(SHELL_ONLY_RPC_COMMANDS.WINFSP_STATUS, {});
  if (!raw || typeof raw !== "object") {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "winfsp_status: expected an object",
      raw,
    );
  }
  const row = raw as { applicable?: unknown; installed?: unknown };
  return { applicable: row.applicable === true, installed: row.installed === true };
}

export async function rpcWinFspInstall(): Promise<boolean> {
  const raw = await desktopInvokeRaw(SHELL_ONLY_RPC_COMMANDS.WINFSP_INSTALL, {});
  if (!raw || typeof raw !== "object") return false;
  return (raw as { ok?: unknown }).ok === true;
}

export async function rpcFuseStatus(): Promise<{ applicable: boolean; installed: boolean }> {
  const raw = await desktopInvokeRaw(SHELL_ONLY_RPC_COMMANDS.FUSE_STATUS, {});
  if (!raw || typeof raw !== "object") {
    throw new RpcError(BRIDGE_ERROR_CODES.INVALID_RESPONSE, "fuse_status: expected an object", raw);
  }
  const row = raw as { applicable?: unknown; installed?: unknown };
  return { applicable: row.applicable === true, installed: row.installed === true };
}

export async function rpcFuseInstall(): Promise<boolean> {
  const raw = await desktopInvokeRaw(SHELL_ONLY_RPC_COMMANDS.FUSE_INSTALL, {});
  if (!raw || typeof raw !== "object") return false;
  return (raw as { ok?: unknown }).ok === true;
}

export async function rpcPickFile(options?: {
  title?: string | null;
  filters?: { name: string; extensions: string[] }[];
}): Promise<string | null> {
  const raw = await desktopInvokeRaw(SHELL_ONLY_RPC_COMMANDS.PICK_FILE, {
    title: options?.title?.trim() || null,
    filters: options?.filters ?? null,
  });
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "pick_file: expected string | null",
      raw,
    );
  }
  return raw;
}

function parseAppSettings(raw: unknown): AppSettings {
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "app_settings: expected settings object",
      raw,
    );
  }
  return normalizeAppSettings(raw as AppSettings);
}

export async function rpcAppSettingsGet(): Promise<AppSettingsLoadResult> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.APP_SETTINGS_GET);
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "app_settings_get: expected object",
      raw,
    );
  }
  const record = raw as Record<string, unknown>;
  return {
    settings: parseAppSettings(record.settings),
    rootPath: typeof record.rootPath === "string" ? record.rootPath : null,
    onDisk: record.onDisk === true,
    deviceRegistry: parseDeviceRegistry(record.devices),
    activation: typeof record.activation === "string" ? record.activation : null,
  };
}

/** Save the app settings; `lists` carries what changed in the app's folder lists. */
export async function rpcAppSettingsSave(
  settings: AppSettings,
  lists: AppListChanges = NO_APP_LIST_CHANGES,
): Promise<ListsSaved & { wrote: boolean }> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.APP_SETTINGS_SAVE, {
    settings: sentAppSettings(settings),
    lists,
  });
  if (
    typeof raw !== "object" ||
    raw === null ||
    typeof (raw as { wrote?: unknown }).wrote !== "boolean"
  ) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "app_settings_save: expected { wrote }",
      raw,
    );
  }
  return { wrote: (raw as { wrote: boolean }).wrote, ...parseListsSaved(raw) };
}

export async function rpcDataFolderResolve(options: {
  initialSettings: InitialAppSettings;
  explicitPath?: string | null;
  binaryDir?: string | null;
}): Promise<DataFolderResolveResult> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_RESOLVE, {
    initialSettings: options.initialSettings,
    explicitPath: options.explicitPath ?? null,
    binaryDir: options.binaryDir ?? null,
  });
  return parseDataFolderResolve(raw);
}

export async function rpcDataFolderList(): Promise<DataFolderListView> {
  return parseDataFolderList(await desktopInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_LIST, {}));
}

export async function rpcDataFolderSize(): Promise<number> {
  return parseDataFolderSize(await desktopInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_SIZE, {}));
}

/** The files renamed aside: the vault `vaultId`'s, or the data folder's with none. */
export async function rpcQuarantinedFileList(vaultId?: string): Promise<string[]> {
  return parseQuarantinedFiles(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.QUARANTINED_FILE_LIST, vaultId ? { vaultId } : {}),
  );
}

export async function rpcDataFolderApply(
  request: DataFolderApplyRequest,
): Promise<DataFolderApplied> {
  const params = {
    changes: request.changes,
    initialSettings: request.initialSettings,
    ...(request.open === undefined ? {} : { open: request.open }),
  };
  return parseDataFolderApplied(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_APPLY, params),
  );
}

export async function rpcDataFolderSearch(job: string): Promise<DataFolderSearchResult> {
  return parseDataFolderSearch(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_SEARCH, { job }),
  );
}

export async function rpcDataFolderDeleteProbe(row: number | null): Promise<DataFolderDeleteProbe> {
  return parseDataFolderDeleteProbe(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_DELETE_PROBE, row === null ? {} : { row }),
  );
}

export async function rpcDataFolderDelete(
  request: DataFolderDeleteRequest,
): Promise<DataFolderDeleteOutcome> {
  return parseDataFolderDeleteOutcome(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_DELETE, {
      ...(request.row === null ? {} : { row: request.row }),
      mode: request.mode,
      confirmation: request.confirmation,
      outsideBackups: request.outsideBackups,
      now: request.now === true,
      job: request.job,
    }),
  );
}

/** A folder of the data folder list: `null` is Default. */
export async function rpcDataFolderStatus(path: string | null): Promise<DataFolderStatus> {
  return parseDataFolderStatus(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.FOLDER_STATUS, {
      list: "data_folder",
      ...(path === null ? {} : { path }),
    }),
  );
}

export async function rpcDataFolderReturned(): Promise<DataFolderReturned> {
  return parseDataFolderReturned(await desktopInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_RETURNED));
}

export async function rpcDataFolderGiveUp(): Promise<DataFolderGivenUp> {
  return parseDataFolderGivenUp(await desktopInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_GIVE_UP));
}

export async function rpcFolderStatus(
  list: FolderStatusList,
  path: string,
  vaultId: string | null,
): Promise<FolderStatus> {
  return parseFolderStatus(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.FOLDER_STATUS, {
      list,
      path,
      ...(vaultId ? { vault: vaultId } : {}),
    }),
  );
}

export async function rpcVaultUnlockedFolderAttach(
  id: string,
  job: string,
  decision?: AttachDecision,
): Promise<AttachAnswer> {
  return parseAttachAnswer(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_UNLOCKED_FOLDER_ATTACH, {
      id,
      job,
      ...(decision ? { decision } : {}),
    }),
  );
}

export async function rpcVaultUnlockedFolderInfo(id: string): Promise<UnlockedFolderInfo> {
  return parseUnlockedFolderInfo(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_UNLOCKED_FOLDER_INFO, { id }),
  );
}

export async function rpcPlainRecordForget(id: string, forget: PlainRecordForget): Promise<void> {
  await desktopInvokeRaw(CORE_RPC_COMMANDS.PLAIN_RECORD_FORGET, { id, ...forget });
}

export async function rpcDataFolderSuggestedPath(): Promise<string> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_SUGGESTED_PATH);
  if (
    typeof raw !== "object" ||
    raw === null ||
    typeof (raw as { path?: unknown }).path !== "string"
  ) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "data_folder_suggested_path: expected { path }",
      raw,
    );
  }
  return (raw as { path: string }).path;
}

function parseAppLogFileOrThrow(raw: unknown): AppLogFile {
  try {
    return parseAppLogFile(raw);
  } catch (error) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      error instanceof Error ? error.message : "log file: invalid shape",
      raw,
    );
  }
}

/** List `.upriv/logs/*.log` metadata (content empty until `log_get`). */
export async function rpcLogList(): Promise<AppLogFile[]> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.LOG_LIST);
  if (
    typeof raw !== "object" ||
    raw === null ||
    !Array.isArray((raw as { files?: unknown }).files)
  ) {
    throw new RpcError(BRIDGE_ERROR_CODES.INVALID_RESPONSE, "log_list: expected { files }", raw);
  }
  return (raw as { files: unknown[] }).files.map(parseAppLogFileOrThrow);
}

/** Read one log file including content. */
export async function rpcLogGet(filename: string): Promise<AppLogFile | undefined> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.LOG_GET, { filename });
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(BRIDGE_ERROR_CODES.INVALID_RESPONSE, "log_get: expected object", raw);
  }
  const file = (raw as { file?: unknown }).file;
  if (file === null || file === undefined) return undefined;
  return parseAppLogFileOrThrow(file);
}

/** Delete log files by basename (active `current-*` allowed). */
export async function rpcLogDelete(filenames: readonly string[]): Promise<void> {
  await desktopInvokeRaw(CORE_RPC_COMMANDS.LOG_DELETE, { filenames: [...filenames] });
}

/** Append allowlisted session log event (no id, name, or path fields). */
export async function rpcLogEvent(event: AllowlistedUiLogEvent): Promise<void> {
  await desktopInvokeRaw(CORE_RPC_COMMANDS.LOG_EVENT, { event });
}

export async function rpcVaultGroupList(): Promise<VaultGroup[]> {
  return parseVaultGroupList(await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_GROUP_LIST));
}

export async function rpcVaultGroupCreate(input: VaultGroupCreateInput): Promise<VaultGroup> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_GROUP_CREATE, {
    id: input.id,
    displayName: input.displayName,
    vaults: input.vaults ?? [],
    vaultSort: input.vaultSort,
    vaultSortDirection: input.vaultSortDirection,
    hidden: input.hidden,
  });
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "vault_group_create: expected object",
      raw,
    );
  }
  return parseVaultGroupWire((raw as { group?: unknown }).group);
}

export async function rpcVaultGroupUpdate(input: VaultGroupUpdateInput): Promise<VaultGroup> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_GROUP_UPDATE, {
    id: input.id,
    displayName: input.displayName,
    collapsed: input.collapsed,
    order: input.order,
    vaults: input.vaults,
    vaultSort: input.vaultSort,
    vaultSortDirection: input.vaultSortDirection,
    hidden: input.hidden,
  });
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "vault_group_update: expected object",
      raw,
    );
  }
  return parseVaultGroupWire((raw as { group?: unknown }).group);
}

export async function rpcVaultGroupDelete(id: string): Promise<void> {
  await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_GROUP_DELETE, { id });
}

export async function rpcVaultGroupSetCollapsed(
  id: string,
  collapsed: boolean,
): Promise<VaultGroup> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_GROUP_SET_COLLAPSED, {
    id,
    collapsed,
  });
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "vault_group_set_collapsed: expected object",
      raw,
    );
  }
  return parseVaultGroupWire((raw as { group?: unknown }).group);
}

export async function rpcVaultGroupReorderVaults(
  id: string,
  vaults: string[],
): Promise<VaultGroup> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_GROUP_REORDER_VAULTS, {
    id,
    vaults,
  });
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "vault_group_reorder_vaults: expected object",
      raw,
    );
  }
  return parseVaultGroupWire((raw as { group?: unknown }).group);
}

export async function rpcVaultGroupReorder(
  orders: { id: string; order: number }[],
): Promise<VaultGroup[]> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_GROUP_REORDER, { orders });
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "vault_group_reorder: expected object",
      raw,
    );
  }
  const groups = (raw as { groups?: unknown }).groups;
  if (!Array.isArray(groups)) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "vault_group_reorder: expected groups array",
      raw,
    );
  }
  return groups.map(parseVaultGroupWire);
}

export async function rpcVaultList(): Promise<VaultListAnswer> {
  return parseVaultListResult(await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_LIST));
}

/** The open vaults core ended by itself since the last call. */
export async function rpcVaultSessionsEnded(): Promise<EndedSessionsAnswer> {
  return parseEndedSessions(await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_SESSIONS_ENDED));
}

/** Create the vault as the job `job`; a stop removes it. */
export async function rpcVaultCreate(input: CreateVaultInput, job: string): Promise<VaultListItem> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_CREATE, {
    password: input.password,
    kdf: input.kdf,
    settings: input.settings,
    welcome: input.welcome,
    job,
  });
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(BRIDGE_ERROR_CODES.INVALID_RESPONSE, "vault_create: expected object", raw);
  }
  return parseVaultListItemWire((raw as { vault?: unknown }).vault);
}

/**
 * Unlock as the job `job`; a stop leaves the vault closed. Resolves with what
 * it did beyond the unlock: another folder than last time for a plain-text
 * vault, a storage value it reset.
 */
export async function rpcVaultOpen(
  id: string,
  password: string,
  job: string,
): Promise<VaultOpened> {
  return parseVaultOpened(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_OPEN, { id, password, job }),
  );
}

/** Where an unlock of the vault in `mode` would put its files, found before the password. */
export async function rpcVaultUnlockedDestination(
  id: string,
  mode: StorageMode,
): Promise<UnlockedDestination> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_UNLOCKED_DESTINATION, { id, mode });
  const dest = parseUnlockedDestination(raw);
  if (!dest) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "vault_unlocked_destination: expected an outcome",
      raw,
    );
  }
  return dest;
}

export async function rpcVaultPlainLeftover(id: string): Promise<PlainLeftover | null> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_PLAIN_LEFTOVER, { id });
  if (raw === null) return null;
  const leftover = parsePlainLeftover(raw);
  if (!leftover) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "vault_plain_leftover: expected object",
      raw,
    );
  }
  return leftover;
}

export async function rpcVaultPlainLeftoverRemove(id: string, job: string): Promise<PlainWipe> {
  return parsePlainWipe(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_PLAIN_LEFTOVER_REMOVE, { id, job }),
  );
}

export async function rpcVaultPlainSync(id: string): Promise<void> {
  await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_PLAIN_SYNC, { id });
}

export async function rpcVaultPlainStatus(id: string): Promise<PlainFolderStatus> {
  return parsePlainFolderStatus(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_PLAIN_STATUS, { id }),
  );
}

export async function rpcVaultPlainHeldAnswer(id: string, apply: boolean): Promise<void> {
  await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_PLAIN_HELD_ANSWER, { id, apply });
}

export async function rpcVaultClose(
  id: string,
  reason: VaultCloseReason = "user",
): Promise<CloseVaultOutcome> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_CLOSE, { id, reason });
  return parseCloseVaultOutcome(raw);
}

/** A new key and every file rewritten with it, as the job `job`. */
export async function rpcVaultChangePassword(
  id: string,
  input: ChangeVaultPasswordInput,
): Promise<PasswordChangeResult> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_CHANGE_PASSWORD, { id, ...input });
  return parsePasswordChangeResult(raw);
}

/** Rewrite the files an unfinished password change left, as the job `job`. */
export async function rpcVaultChangePasswordFinish(
  id: string,
  password: string,
  job: string,
): Promise<PasswordChangeFinishResult> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_CHANGE_PASSWORD_FINISH, {
    id,
    password,
    job,
  });
  return parsePasswordChangeFinishResult(raw);
}

/** Change the unlock effort as the job `job`. */
export async function rpcVaultChangeKdf(
  id: string,
  currentPassword: string,
  kdf: KdfCost,
  job: string,
): Promise<KdfChangeResult> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_CHANGE_KDF, {
    id,
    currentPassword,
    kdf,
    job,
  });
  return parseKdfChangeResult(raw);
}

/** Seal a closed vault's storage value with its password, as the job `job`. */
export async function rpcVaultChangeStorage(
  id: string,
  password: string,
  storage: VaultStorage,
  job: string,
): Promise<StorageChangeResult> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_CHANGE_STORAGE, {
    id,
    password,
    mode: storage.mode,
    plainFiles: storage.plain_files,
    job,
  });
  const result = parseStorageChangeResult(raw);
  if (!result) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "vault_change_storage: expected the stored value",
      raw,
    );
  }
  return result;
}

/** The job after an open: every blob's key copy and size in line with the vault. */
export async function rpcVaultBlobsUpdate(id: string, job: string): Promise<BlobsUpdate> {
  return parseBlobsUpdate(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_BLOBS_UPDATE, { id, job }),
  );
}

/** Where an open vault's keys stand; null while it has no open session. */
export async function rpcVaultKeyStatus(id: string): Promise<VaultKeyStatus | null> {
  return parseVaultKeyStatus(await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_KEY_STATUS, { id }));
}

/** Rebuild a closed vault's lost header or index as the job `job`. */
export async function rpcVaultRebuild(
  id: string,
  password: string,
  job: string,
): Promise<VaultRebuildResult> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_REBUILD, { id, password, job });
  return parseVaultRebuildResult(raw);
}

/** Tell the close running for this vault to finish the Close now way. False when none runs. */
export async function rpcVaultCloseHurry(id: string, backupOnly = false): Promise<boolean> {
  return parseVaultCloseHurry(
    await desktopInvokeRaw(
      CORE_RPC_COMMANDS.VAULT_CLOSE_HURRY,
      backupOnly ? { id, backupOnly } : { id },
    ),
  );
}

export async function rpcVaultClosePhase(id: string): Promise<VaultCloseState | null> {
  return parseVaultCloseState(await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_CLOSE_PHASE, { id }));
}

export async function rpcVaultDiskUsage(id: string): Promise<VaultDiskUsage> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_DISK_USAGE, { id });
  const usage = parseVaultDiskUsage(raw);
  if (!usage) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "vault_disk_usage: expected storeBytes and unclaimedBytes",
      raw,
    );
  }
  return usage;
}

export async function rpcVaultSettingsGet(id: string): Promise<VaultSettings> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_SETTINGS_GET, { id });
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "vault_settings_get: expected object",
      raw,
    );
  }
  const settings = (raw as { settings?: unknown }).settings;
  if (typeof settings !== "object" || settings === null) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "vault_settings_get: expected settings",
      raw,
    );
  }
  return normalizeVaultSettings(settings as VaultSettings);
}

/** Save a vault's settings; `lists` carries what changed in its folder lists. */
export async function rpcVaultSettingsSave(
  id: string,
  settings: VaultSettings,
  lists: VaultListChanges = NO_VAULT_LIST_CHANGES,
): Promise<ListsSaved> {
  return parseListsSaved(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_SETTINGS_SAVE, {
      id,
      settings: sentVaultSettings(settings),
      lists,
    }),
  );
}

export async function rpcVaultRename(id: string, displayName: string): Promise<VaultRenameResult> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_RENAME, { id, displayName });
  return parseVaultRenameResult(raw);
}

function requireRecord(raw: unknown, label: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(BRIDGE_ERROR_CODES.INVALID_RESPONSE, `${label}: expected object`, raw);
  }
  return raw as Record<string, unknown>;
}

function requireRevision(raw: unknown, label: string): number {
  const record = requireRecord(raw, label);
  const revision = record.revision;
  if (typeof revision !== "number" || !Number.isFinite(revision)) {
    throw new RpcError(BRIDGE_ERROR_CODES.INVALID_RESPONSE, `${label}: expected revision`, raw);
  }
  return revision;
}

/** A delete's answer: the tree revision, and whether its Stop ended the overwrite. */
function requireFsDeleted(raw: unknown, label: string): FsDeleted {
  return {
    revision: requireRevision(raw, label),
    stopped: requireRecord(raw, label).stopped === true,
  };
}

function requireCount(raw: unknown, field: string, label: string): number {
  const count = requireRecord(raw, label)[field];
  if (typeof count !== "number" || !Number.isFinite(count)) {
    throw new RpcError(BRIDGE_ERROR_CODES.INVALID_RESPONSE, `${label}: expected ${field}`, raw);
  }
  return count;
}

function requirePathRevision(raw: unknown, label: string): { path: string; revision: number } {
  const record = requireRecord(raw, label);
  if (typeof record.path !== "string" || typeof record.revision !== "number") {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      `${label}: expected path+revision`,
      raw,
    );
  }
  return { path: record.path, revision: record.revision };
}

function requireImportedFile(raw: unknown, label: string): ImportedFile {
  const file = parseImportedFile(raw);
  if (!file) {
    throw new RpcError(BRIDGE_ERROR_CODES.INVALID_RESPONSE, `${label}: expected a path`, raw);
  }
  return file;
}

function parseVaultResult(raw: unknown, label: string): VaultListItem {
  const record = requireRecord(raw, label);
  return parseVaultListItemWire(record.vault);
}

/**
 * Delete the vault as the job `input.job`, in `input.mode`, or go on with a
 * delete that did not finish, which keeps the mode and the choice it began with.
 */
export async function rpcVaultDelete(
  id: string,
  input: VaultDeleteInput,
): Promise<VaultDeleteOutcome> {
  return parseVaultDeleteOutcome(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_DELETE, {
      id,
      mode: input.mode,
      outsideBackups: input.outsideBackups,
      now: input.now,
      job: input.job,
    }),
  );
}

export async function rpcVaultExportCapabilities(): Promise<{ sevenZip: boolean }> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_EXPORT_CAPABILITIES, {});
  if (typeof raw !== "object" || raw === null) {
    return { sevenZip: false };
  }
  return { sevenZip: (raw as { sevenZip?: unknown }).sevenZip === true };
}

/** Write the export named after the vault into the folder `destDir`, as the job `job`. */
export async function rpcVaultExportToFolder(
  id: string,
  request: VaultExportRequest,
  destDir: string,
  job: string,
): Promise<VaultExportResult> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_EXPORT, {
    id,
    format: request.format,
    password: request.password,
    archivePassword: request.archivePassword,
    archiveUnencrypted: request.archiveUnencrypted,
    sevenZip: request.sevenZip,
    includeWorkspace: request.include?.workspace,
    includeSettings: request.include?.settings,
    includeBackups: request.include?.backups,
    destDir,
    job,
  });
  const written = parseVaultExportResult(raw);
  if (!written) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "vault_export: expected path+size",
      raw,
    );
  }
  return written;
}

/**
 * Clear what a crash left from a job: the vaults whose create or store copy
 * never finished and the unfinished export files. `removedVaults` are the
 * vaults it deleted.
 */
export async function rpcVaultUnfinishedSweep(): Promise<{
  needsReview: boolean;
  removedVaults: string[];
  unconfirmedBackups: string[];
}> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_UNFINISHED_SWEEP, {});
  const record = requireRecord(raw, "vault_unfinished_sweep");
  const strings = (value: unknown) =>
    (Array.isArray(value) ? value : []).filter((item): item is string => typeof item === "string");
  return {
    needsReview: record.needsReview === true,
    removedVaults: strings(record.removedVaults),
    unconfirmedBackups: strings(record.unconfirmedBackups),
  };
}

/**
 * The vault an import made, and how its import ended. A stop that removed the
 * new vault, because no file got in, has no vault.
 */
function parseCreatedVault(raw: unknown, method: string): CreatedVault {
  const ending = parseCreateEnding(requireRecord(raw, method));
  return { vault: ending.removed ? null : parseVaultResult(raw, method), ...ending };
}

/**
 * A copy of the vault in a `.zip`, a backup, or a folder. Each import runs as
 * the job `job`; a stop of this one removes the vault it was making.
 */
export async function rpcVaultImportStore(
  input: CreateVaultInput,
  job: string,
): Promise<CreatedVault> {
  const pkg = input.importPackage;
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_IMPORT_STORE, {
    settings: input.settings,
    archivePath: pkg?.archivePath,
    name: pkg?.name,
    keepBackups: pkg?.keepBackups,
    job,
  });
  return parseCreatedVault(raw, "vault_import_store");
}

export async function rpcVaultImport7z(
  input: CreateVaultInput,
  job: string,
): Promise<CreatedVault> {
  const pkg = input.importPackage;
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_IMPORT_7Z, {
    settings: input.settings,
    password: input.password,
    kdf: input.kdf,
    archivePath: pkg?.archivePath,
    archivePassword: pkg?.archivePassword,
    keepWorkspace: pkg?.keepWorkspace,
    welcome: input.welcome,
    leaveOut: pkg?.leaveOut === true,
    allowLarge: pkg?.allowLarge === true,
    job,
  });
  return parseCreatedVault(raw, "vault_import_7z");
}

export async function rpcVaultImportFilesZip(
  input: CreateVaultInput,
  job: string,
): Promise<CreatedVault> {
  const pkg = input.importPackage;
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_IMPORT_FILES_ZIP, {
    settings: input.settings,
    password: input.password,
    kdf: input.kdf,
    archivePath: pkg?.archivePath,
    keepWorkspace: pkg?.keepWorkspace,
    welcome: input.welcome,
    leaveOut: pkg?.leaveOut === true,
    allowLarge: pkg?.allowLarge === true,
    job,
  });
  return parseCreatedVault(raw, "vault_import_files_zip");
}

export async function rpcVaultImportOsPath(
  input: CreateVaultInput,
  job: string,
): Promise<CreatedVault> {
  const pkg = input.importPackage;
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_IMPORT_OS_PATH, {
    settings: input.settings,
    password: input.password,
    kdf: input.kdf,
    archivePath: pkg?.archivePath,
    welcome: input.welcome,
    leaveOut: pkg?.leaveOut === true,
    job,
  });
  return parseCreatedVault(raw, "vault_import_os_path");
}

/** A chosen file or folder into the closed vault `id`, as the job `job`. */
export async function rpcVaultImportInto(
  id: string,
  input: ImportIntoInput,
  job: string,
): Promise<ImportedInto> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_IMPORT_INTO, {
    id,
    ...input,
    // A path ends in the name of what it leads to.
    items: input.items.map(({ path }) => ({ path })),
    job,
  });
  return parseImportedInto(requireRecord(raw, "vault_import_into"));
}

/**
 * The room for an import whose walk ran here (`import_room`): the largest
 * file the data folder's drive holds when one of the files is above it,
 * otherwise `null`. Files that do not fit reject with `import_space_short`.
 */
export async function rpcImportRoom(request: ImportRoomRequest): Promise<number | null> {
  const { limit } = requireRecord(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.IMPORT_ROOM, { ...request }),
    "import_room",
  );
  return typeof limit === "number" && Number.isFinite(limit) ? limit : null;
}

/** What core finds in the file or folder of `request`; `null` for a wrong `.7z` password. */
export async function rpcVaultImportProbe(
  request: ImportProbeRequest,
): Promise<ImportClassification | null> {
  const raw = await desktopInvokeRaw(
    CORE_RPC_COMMANDS.VAULT_IMPORT_PROBE,
    { ...request },
    vaultImportProbeTimeoutMs(request),
  );
  return importClassificationFromProbe(requireRecord(raw, "vault_import_probe"));
}

/** The direct children of each folder of `paths`; parsed by the shared file system service. */
export async function rpcVaultFsList(id: string, paths: readonly string[]): Promise<unknown> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_LIST, { id, paths });
  requireRevision(raw, "vault_fs_list");
  return raw;
}

/** The entries whose name holds `query`, and the folders that lead to them. */
export async function rpcVaultFsSearch(id: string, query: string): Promise<unknown> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_SEARCH, { id, query });
  requireRevision(raw, "vault_fs_search");
  return raw;
}

/** Every file of the open vault that cannot be read in full. */
export async function rpcVaultFsProblems(id: string): Promise<unknown> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_PROBLEMS, { id });
  requireRevision(raw, "vault_fs_problems");
  return raw;
}

/** Whether each path is a file, a folder, or gone. */
export async function rpcVaultFsStat(id: string, paths: readonly string[]): Promise<unknown> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_STAT, { id, paths });
  requireRevision(raw, "vault_fs_stat");
  return raw;
}

export async function rpcVaultFsRevision(id: string): Promise<number> {
  return requireRevision(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_REVISION, { id }),
    "vault_fs_revision",
  );
}

/** Raw `vault_fs_unclaimed_list` answer; `parseUnclaimedItems` reads it. */
export async function rpcVaultFsUnclaimedList(id: string): Promise<unknown> {
  return requireRecord(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_UNCLAIMED_LIST, { id }),
    "vault_fs_unclaimed_list",
  );
}

export async function rpcVaultFsUnclaimedPutBack(
  id: string,
  names: string[],
): Promise<{ paths: string[]; revision: number }> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_UNCLAIMED_PUT_BACK, { id, names });
  const paths = requireRecord(raw, "vault_fs_unclaimed_put_back").paths;
  if (!Array.isArray(paths) || !paths.every((path) => typeof path === "string")) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "vault_fs_unclaimed_put_back: expected paths",
      raw,
    );
  }
  return { paths, revision: requireRevision(raw, "vault_fs_unclaimed_put_back") };
}

/** Delete unclaimed items for good as the job `job`, whose Stop ends their overwrite. */
export async function rpcVaultFsUnclaimedDelete(
  id: string,
  names: string[],
  job: string,
): Promise<FsDeleted> {
  return requireFsDeleted(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_UNCLAIMED_DELETE, { id, names, job }),
    "vault_fs_unclaimed_delete",
  );
}

export async function rpcVaultFsRead(id: string, path: string): Promise<{ contentB64: string }> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_READ, { id, path });
  const record = requireRecord(raw, "vault_fs_read");
  if (typeof record.contentB64 !== "string") {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "vault_fs_read: expected contentB64",
      raw,
    );
  }
  return { contentB64: record.contentB64 };
}

export async function rpcVaultFsWrite(
  id: string,
  path: string,
  contentB64: string,
): Promise<number> {
  return requireRevision(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_WRITE, { id, path, contentB64 }),
    "vault_fs_write",
  );
}

export async function rpcVaultFsReadRange(
  id: string,
  path: string,
  offset: number,
  len: number,
): Promise<{ contentB64: string }> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_READ_RANGE, {
    id,
    path,
    offset,
    len,
  });
  const record = requireRecord(raw, "vault_fs_read_range");
  if (typeof record.contentB64 !== "string") {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "vault_fs_read_range: expected contentB64",
      raw,
    );
  }
  return { contentB64: record.contentB64 };
}

export async function rpcVaultFsWriteRange(
  id: string,
  path: string,
  offset: number,
  contentB64: string,
): Promise<number> {
  return requireRevision(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_WRITE_RANGE, {
      id,
      path,
      offset,
      contentB64,
    }),
    "vault_fs_write_range",
  );
}

/**
 * Copy one file into the vault as the job `job`; a stop leaves nothing of it.
 * `sourceFolder` is the folder it came from, an absolute path (the chosen
 * folder, or the folder a chosen file sits in: `sourceFolderOf`), which core
 * asks after when the file cannot be read (`import_source_gone`).
 */
export async function rpcVaultFsImportOsFile(
  id: string,
  parentPath: string,
  name: string,
  osPath: string,
  sourceFolder: string,
  job: string,
): Promise<ImportedFile> {
  return requireImportedFile(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_IMPORT_OS_FILE, {
      id,
      parentPath,
      name,
      osPath,
      sourceFolder,
      job,
    }),
    "vault_fs_import_os_file",
  );
}

export async function rpcVaultFsTruncate(id: string, path: string, size: number): Promise<number> {
  return requireRevision(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_TRUNCATE, { id, path, size }),
    "vault_fs_truncate",
  );
}

export async function rpcVaultFsCreateFile(
  id: string,
  parentPath: string,
  name: string,
): Promise<{ path: string; revision: number }> {
  return requirePathRevision(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_CREATE_FILE, { id, parentPath, name }),
    "vault_fs_create_file",
  );
}

export async function rpcVaultFsCreateFolder(
  id: string,
  parentPath: string,
  name: string,
): Promise<{ path: string; revision: number }> {
  return requirePathRevision(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_CREATE_FOLDER, { id, parentPath, name }),
    "vault_fs_create_folder",
  );
}

export async function rpcVaultFsEnsureFolder(
  id: string,
  parentPath: string,
  name: string,
): Promise<{ path: string; revision: number }> {
  return requirePathRevision(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_ENSURE_FOLDER, { id, parentPath, name }),
    "vault_fs_ensure_folder",
  );
}

/**
 * Delete `paths` in one seal, as the file manager's job `job` when it names
 * one, whose Stop ends the overwrite of what the delete lets go of.
 */
export async function rpcVaultFsDelete(
  id: string,
  paths: readonly string[],
  job?: string,
): Promise<FsDeleted> {
  return requireFsDeleted(
    await desktopInvokeRaw(
      CORE_RPC_COMMANDS.VAULT_FS_DELETE,
      { id, paths, job },
      vaultFsDeleteTimeoutMs({ job }),
    ),
    "vault_fs_delete",
  );
}

export async function rpcVaultFsRename(
  id: string,
  path: string,
  newName: string,
): Promise<{ path: string; revision: number }> {
  return requirePathRevision(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_RENAME, { id, path, newName }),
    "vault_fs_rename",
  );
}

/** Move `fromPaths` into `toFolderPath` in one seal: where each top-most item went. */
export async function rpcVaultFsMove(
  id: string,
  fromPaths: readonly string[],
  toFolderPath: string,
): Promise<{ moved: MovedPath[]; revision: number }> {
  return parseMovedPaths(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_MOVE, { id, fromPaths, toFolderPath }),
  );
}

/**
 * Put text copied in the open vault `id`'s file manager on the system
 * clipboard, marked sensitive, cleared after the vault's timer when enabled,
 * and cleared at its close while still in place.
 */
export async function rpcVaultFsClipboardWrite(id: string, text: string): Promise<void> {
  await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_CLIPBOARD_WRITE, { id, text });
}

/**
 * Put a copied password on the system clipboard, marked sensitive, cleared
 * after `[passwords].clipboard_clear_seconds` and on desktop shutdown while
 * still in place.
 */
export async function rpcClipboardWriteSensitive(text: string): Promise<void> {
  await desktopInvokeRaw(CORE_RPC_COMMANDS.CLIPBOARD_WRITE_SENSITIVE, { text });
}

/** Check whether a tracked sensitive copy has expired and clear it now. */
export async function rpcClipboardCheckExpired(): Promise<boolean> {
  const record = requireRecord(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.CLIPBOARD_CHECK_EXPIRED, {}),
    "clipboard_check_expired",
  );
  return record.cleared === true;
}

/** Generate a random password in core using the OS CSPRNG. */
export async function rpcPasswordGenerate(length?: number): Promise<string> {
  const params = length === undefined ? {} : { length };
  const record = requireRecord(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.PASSWORD_GENERATE, params),
    "password_generate",
  );
  if (typeof record.password !== "string" || record.password.length === 0) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "password_generate: expected { password }",
      record,
    );
  }
  return record.password;
}

export async function rpcVaultFsOsPath(id: string, path: string): Promise<OsFolderAnswer> {
  return parseOsFolderAnswer(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_OS_PATH, { id, path }),
  );
}

/** Whether free RAM holds a preview of the file, with its size and stamp (raw). */
export async function rpcVaultFsPreviewFits(
  id: string,
  path: string,
  kind: PreviewKind,
): Promise<unknown> {
  return requireRecord(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_PREVIEW_FITS, { id, path, kind }),
    "vault_fs_preview_fits",
  );
}

export async function rpcVaultPlainSend(id: string, paths: string[]): Promise<{ files: number }> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_PLAIN_SEND, { id, paths });
  return { files: requireCount(raw, "files", "vault_plain_send") };
}

export async function rpcVaultPlainUnsend(id: string, paths: string[]): Promise<FolderRemoval> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.VAULT_PLAIN_UNSEND, { id, paths });
  return {
    removed: requireCount(raw, "removed", "vault_plain_unsend"),
    kept: requireCount(raw, "kept", "vault_plain_unsend"),
  };
}

/** Open the vault mount (Finder / Explorer / desktop file manager) at `path`. */
export async function rpcRevealInFileManager(vaultId: string, path: string): Promise<void> {
  await desktopInvokeRaw(SHELL_ONLY_RPC_COMMANDS.REVEAL_IN_FILE_MANAGER, { vaultId, path });
}

/** Open an absolute OS path in Finder / Explorer / the desktop file manager. */
export async function rpcRevealOsPath(path: string): Promise<void> {
  await desktopInvokeRaw(SHELL_ONLY_RPC_COMMANDS.REVEAL_OS_PATH, { path });
}

/** Open a system terminal at the vault mount path (cwd = folder, or parent of a file). */
export async function rpcOpenInTerminal(vaultId: string, path: string): Promise<void> {
  await desktopInvokeRaw(SHELL_ONLY_RPC_COMMANDS.OPEN_IN_TERMINAL, { vaultId, path });
}

/** Open the third-party notices the desktop packages carry, in the system's text viewer. */
export async function rpcOpenThirdPartyNotices(): Promise<void> {
  await desktopInvokeRaw(SHELL_ONLY_RPC_COMMANDS.OPEN_THIRD_PARTY_NOTICES, {});
}

/** A stream of one audio or video file: the address the player reads, and the token that ends it. */
export interface MediaStreamAddress {
  token: string;
  url: string;
}

/**
 * An `upriv-media:` address that plays one audio or video file of an open
 * vault: Electron main serves it by range from RAM until the token closes.
 */
export async function rpcMediaStreamOpen(id: string, path: string): Promise<MediaStreamAddress> {
  const raw = await desktopInvokeRaw(SHELL_ONLY_RPC_COMMANDS.MEDIA_STREAM_OPEN, { id, path });
  const row = (raw ?? {}) as { token?: unknown; url?: unknown };
  if (
    typeof row.token !== "string" ||
    !row.token ||
    typeof row.url !== "string" ||
    !row.url.startsWith("upriv-media:")
  ) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "media_stream_open: expected { token, url }",
    );
  }
  return { token: row.token, url: row.url };
}

/** End a stream: what it still sends stops, and its address answers no more. */
export async function rpcMediaStreamClose(token: string): Promise<void> {
  await desktopInvokeRaw(SHELL_ONLY_RPC_COMMANDS.MEDIA_STREAM_CLOSE, { token });
}

export async function rpcBackupFolders(id: string): Promise<BackupFolders> {
  return parseBackupFolders(await desktopInvokeRaw(CORE_RPC_COMMANDS.BACKUP_FOLDERS, { id }));
}

export async function rpcBackupFolderInUse(id: string): Promise<BackupFolderInUse> {
  return parseBackupFolderInUse(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.BACKUP_FOLDER_IN_USE, { id }),
  );
}

export async function rpcBackupFolderList(
  id: string,
  folder: string,
): Promise<BackupFolderListing> {
  return parseBackupFolderListing(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.BACKUP_FOLDER_LIST, { id, folder }),
  );
}

/**
 * Delete the backups `input.keys` as the job `input.job`, by the vault's
 * Overwriting setting. A key whose delete did not finish goes on with the
 * mode it began with.
 */
export async function rpcBackupDelete(
  id: string,
  input: BackupDeleteInput,
): Promise<BackupDeleteOutcome> {
  return parseBackupDeleteOutcome(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.BACKUP_DELETE, {
      id,
      keys: [...input.keys],
      now: input.now,
      job: input.job,
    }),
  );
}

export const rpcBackupPreview = (target: { id: string } | { row: number | null }) =>
  desktopInvokeRaw(CORE_RPC_COMMANDS.BACKUP_PREVIEW, target);

export async function rpcBackupMove(
  id: string,
  keys: readonly string[],
  folder: string,
  job: string,
): Promise<void> {
  await desktopInvokeRaw(CORE_RPC_COMMANDS.BACKUP_MOVE, { id, keys, folder, job });
}

export async function rpcBackupFollowRename(
  id: string,
  previousId: string,
  takeOthers: boolean,
  job: string,
): Promise<string[]> {
  const params = { id, previousId, takeOthers, job };
  return parseBackupsFollowed(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.BACKUP_FOLLOW_RENAME, params),
  );
}

export async function rpcBackupPin(id: string, key: string): Promise<void> {
  await desktopInvokeRaw(CORE_RPC_COMMANDS.BACKUP_PIN, { id, key });
}

export async function rpcBackupRename(
  id: string,
  key: string,
  name: string,
): Promise<VaultBackupEntry> {
  return parseBackupEntry(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.BACKUP_RENAME, { id, key, name }),
  );
}

export async function rpcBackupFolderForget(id: string, folder: string): Promise<void> {
  await desktopInvokeRaw(CORE_RPC_COMMANDS.BACKUP_FOLDER_FORGET, { id, folder });
}

export async function rpcBackupWrite(id: string, job: string): Promise<VaultBackupWritten> {
  return parseBackupWritten(await desktopInvokeRaw(CORE_RPC_COMMANDS.BACKUP_WRITE, { id, job }));
}

/**
 * Zip the data folder of the list's choice `row` (`null`: Default) into
 * `<name>.zip` inside `destDir`, as the job `job`.
 */
export async function rpcDataFolderExport(
  row: number | null,
  destDir: string,
  name: string,
  include: DataFolderExportInclude,
  job: string,
): Promise<{ path: string; size: number }> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_EXPORT, {
    row,
    destDir,
    name,
    includeBackups: include.backups,
    includeLogs: include.logs,
    job,
  });
  const written = parsePathWriteResult(raw);
  if (!written) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "data_folder_export: expected path+size",
      raw,
    );
  }
  return written;
}

export async function rpcJobStatus(job: string): Promise<JobProgress | null> {
  return parseJobStatus(await desktopInvokeRaw(CORE_RPC_COMMANDS.JOB_STATUS, { job }));
}

export async function rpcJobStop(job: string, by: JobStopBy): Promise<void> {
  await desktopInvokeRaw(CORE_RPC_COMMANDS.JOB_STOP, { job, by });
}

/** Delete now for the delete `job`: what is not overwritten yet goes as it is. `false` when it does not run. */
export async function rpcJobHurry(job: string): Promise<boolean> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.JOB_HURRY, { job });
  return typeof raw === "object" && raw !== null && (raw as { hurried?: unknown }).hurried === true;
}

/** Stop only the backup `job` writes before its change; `false` when it writes none now. */
export async function rpcJobSkipBackup(job: string): Promise<boolean> {
  const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.JOB_SKIP_BACKUP, { job });
  return (
    typeof raw === "object" && raw !== null && (raw as { stopping?: unknown }).stopping === true
  );
}

/**
 * Copy the backups named by `keys` into `destDir`, as the job `job`.
 */
export async function rpcBackupExport(
  id: string,
  keys: readonly string[],
  destDir: string,
  job: string,
): Promise<VaultBackupExported> {
  return parseBackupExported(
    await desktopInvokeRaw(CORE_RPC_COMMANDS.BACKUP_EXPORT, { id, keys: [...keys], destDir, job }),
  );
}

export async function rpcDeviceRename(edit: import("@upriv/shared").DeviceEdit) {
  return parseDeviceRegistry(await desktopInvokeRaw(CORE_RPC_COMMANDS.DEVICE_RENAME, { ...edit }));
}
/**
 * Native file picker for several files at once. Empty when the person cancels.
 * `originals` lets the shell authorize what is picked to be overwritten.
 */
export async function rpcPickFiles(options: {
  title?: string;
  originals?: true;
}): Promise<string[]> {
  const raw = await desktopInvokeRaw(SHELL_ONLY_RPC_COMMANDS.PICK_FILE, {
    multiple: true,
    ...options,
  });
  if (raw === null) return [];
  if (!Array.isArray(raw) || !raw.every((path): path is string => typeof path === "string")) {
    throw new RpcError(
      BRIDGE_ERROR_CODES.INVALID_RESPONSE,
      "pick_file: expected string[] | null",
      raw,
    );
  }
  return raw;
}

export async function rpcFolderPathPreview(path: string) {
  const result = (await desktopInvokeRaw(CORE_RPC_COMMANDS.FOLDER_PATH_PREVIEW, { path })) as {
    stored?: unknown;
    resolved?: unknown;
  };
  return {
    stored: typeof result.stored === "string" ? result.stored : null,
    resolved: typeof result.resolved === "string" ? result.resolved : null,
  };
}

export const rpcFolderSession: import("@upriv/shared").FolderListService["session"] = async (
  list,
  vault,
  set,
) =>
  (await desktopInvokeRaw(CORE_RPC_COMMANDS.FOLDER_SESSION, { list, vault, set })) as
    import("@upriv/shared").SessionPick | null;

/** An original as the shell authorizes it: a Windows path with forward slashes. */
export function original(label: string, kind: ChosenKind): Original {
  const path = /^(?:[A-Za-z]:|\\\\)/.test(label) ? label.replaceAll("\\", "/") : label;
  return { path, label, kind };
}

export const overwriteService = {
  retain(paths: string[]) {
    window.upriv?.retainOriginals?.(paths);
  },
  async pick(kind: ChosenKind) {
    if (kind === "folder") {
      const path = await desktopInvokeRaw(SHELL_ONLY_RPC_COMMANDS.PICK_DIRECTORY, {
        originals: true,
      });
      return typeof path === "string" ? [original(path, kind)] : [];
    }
    return (await rpcPickFiles({ originals: true })).map((path) => original(path, kind));
  },
  async run(job: string, paths: string[], confirmation?: string) {
    const raw = await desktopInvokeRaw(CORE_RPC_COMMANDS.EXTERNAL_OVERWRITE, {
      job,
      paths,
      confirmation,
    });
    return parseOverwriteReport(raw, paths.length);
  },
};
