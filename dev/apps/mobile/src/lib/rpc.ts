import {
  parseOverwriteReport,
  CORE_RPC_COMMANDS,
  CORE_RPC_TIMEOUT_MS,
  MOBILE_ONLY_RPC_COMMANDS,
  MOBILE_ONLY_RPC_TIMEOUT_MS,
  NO_DEADLINE_MS,
  OPERATION_LIMIT_MS,
  RPC_TIMEOUT_CODE,
  NO_APP_LIST_CHANGES,
  NO_VAULT_LIST_CHANGES,
  importClassificationFromProbe,
  RpcError,
  isRpcError,
  normalizeAppSettings,
  normalizeVaultSettings,
  sentAppSettings,
  sentVaultSettings,
  parseAppLogFile,
  parseAttachAnswer,
  parseBackupEntry,
  parseDataFolderApplied,
  parseDataFolderDeleteOutcome,
  parseDataFolderDeleteProbe,
  parseDataFolderList,
  parseDataFolderSize,
  parseDataFolderGivenUp,
  parseDataFolderReturned,
  parseDataFolderSearch,
  parseDataFolderStatus,
  parseDeviceInfo,
  parseDeviceRegistry,
  parseEndedSessions,
  parseFolderStatus,
  parseListsSaved,
  parseOsFolderAnswer,
  parseQuarantinedFiles,
  parseUnlockedFolderInfo,
  parseVaultGroupList,
  parseVaultGroupWire,
  parseVaultListItemWire,
  parseCreateEnding,
  parseVaultCloseHurry,
  parseVaultCloseState,
  parseVaultListResult,
  parseVaultRebuildResult,
  parseVaultRenameResult,
  parseDataFolderResolve,
  vaultFsDeleteTimeoutMs,
  vaultImportProbeTimeoutMs,
  parseBackupFolderInUse,
  parseBackupFolderListing,
  parseBackupFolders,
  parseBackupExported,
  parseBackupWritten,
  parseBackupsFollowed,
  parseBackupDeleteOutcome,
  parseVaultDeleteOutcome,
  parsePathWriteResult,
  parseVaultExportResult,
  parseStorageChangeResult,
  parseUnlockedDestination,
  parseVaultOpened,
  parsePlainFolderStatus,
  parsePlainLeftover,
  parsePlainWipe,
  parseCloseVaultOutcome,
  parseImportedFile,
  parseImportedInto,
  parseJobStatus,
  parseBlobsUpdate,
  parsePasswordChangeFinishResult,
  parsePasswordChangeResult,
  parseKdfChangeResult,
  parseVaultDiskUsage,
  parseVaultKeyStatus,
  type AttachAnswer,
  type AttachDecision,
  type BlobsUpdate,
  type ChangeVaultPasswordInput,
  type ChosenKind,
  type CloseVaultOutcome,
  type ImportClassification,
  type ImportedFile,
  type ImportedInto,
  type ImportIntoInput,
  type ImportProbeRequest,
  type ImportRoomRequest,
  type PasswordChangeFinishResult,
  type PasswordChangeResult,
  type KdfChangeResult,
  type KdfCost,
  type BackupDeleteInput,
  type BackupDeleteOutcome,
  type BackupFolderInUse,
  type BackupFolderListing,
  type BackupFolders,
  type VaultDeleteInput,
  type VaultKeyStatus,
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
  type VaultDiskUsage,
  type AllowlistedUiLogEvent,
  type AppLogFile,
  type AppListChanges,
  type AppSettings,
  type AppSettingsLoadResult,
  type CreateVaultInput,
  type CreatedVault,
  type DataFolderApplied,
  type DataFolderApplyRequest,
  type DataFolderDeleteOutcome,
  type DataFolderDeleteProbe,
  type DataFolderDeleteRequest,
  type DataFolderListView,
  type DataFolderGivenUp,
  type DataFolderReturned,
  type DataFolderSearchResult,
  type DataFolderStatus,
  type DeviceInfo,
  type FolderStatus,
  type ListsSaved,
  type OsFolderAnswer,
  type UnlockedFolderInfo,
  type VaultBackupEntry,
  type VaultBackupExported,
  type VaultBackupWritten,
  type VaultCloseReason,
  type VaultDeleteOutcome,
  type VaultExportRequest,
  type VaultExportResult,
  type VaultGroup,
  type VaultGroupCreateInput,
  type VaultGroupUpdateInput,
  type FolderRemoval,
  type FsDeleted,
  type EndedSessionsAnswer,
  type VaultListAnswer,
  type VaultListItem,
  type VaultListChanges,
  type VaultRebuildResult,
  type InitialAppSettings,
  type DataFolderExportInclude,
  type DataFolderResolveResult,
  type VaultRenameResult,
  type VaultSettings,
  type MovedPath,
  type PlainRecordForget,
  type PreviewKind,
  parseMovedPaths,
} from "@upriv/shared";
import { getUprivCoreNative } from "upriv-core";

const BRIDGE = {
  INVALID_RESPONSE: "invalid_response",
  BRIDGE_INVOKE_FAILED: "bridge_invoke_failed",
  RPC_TIMEOUT: RPC_TIMEOUT_CODE,
} as const;

/**
 * Timeout of every RPC this app sends to Rust: `OPERATION_LIMIT_MS`, or no
 * deadline for a job (it has Stop) and a picker.
 */
const RPC_TIMEOUT_MS: Partial<Record<string, number>> = {
  ...CORE_RPC_TIMEOUT_MS,
  ...MOBILE_ONLY_RPC_TIMEOUT_MS,
};

function unwrapInvokeEnvelope(envelope: unknown): unknown {
  if (typeof envelope !== "object" || envelope === null) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "invoke: expected envelope object", envelope);
  }
  const record = envelope as { ok?: unknown; result?: unknown; error?: unknown };
  if (record.ok === true) {
    return record.result;
  }
  if (
    typeof record.error === "object" &&
    record.error !== null &&
    typeof (record.error as { code?: unknown }).code === "string" &&
    typeof (record.error as { message?: unknown }).message === "string"
  ) {
    const err = record.error as { code: string; message: string; details?: unknown };
    throw new RpcError(err.code, err.message, err.details);
  }
  throw new RpcError(BRIDGE.INVALID_RESPONSE, "invoke: malformed error envelope", envelope);
}

function invokeFailure(error: unknown): RpcError {
  if (isRpcError(error)) return error;
  return new RpcError(
    BRIDGE.BRIDGE_INVOKE_FAILED,
    error instanceof Error ? error.message : String(error),
  );
}

/**
 * Call CORE RPC through UniFFI `invoke`. Same envelope as desktop daemon.
 * Same timeouts as desktop `desktopInvokeRaw`; `timeoutMs <= 0` has no deadline.
 * @throws {RpcError}
 */
export async function nativeInvokeRaw(
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = RPC_TIMEOUT_MS[method] ?? OPERATION_LIMIT_MS,
): Promise<unknown> {
  const native = getUprivCoreNative();
  if (!native) {
    throw new RpcError(BRIDGE.BRIDGE_INVOKE_FAILED, "UprivCore native module not loaded");
  }

  return settleInvocation(method, timeoutMs, native.invoke(method, JSON.stringify(params ?? {})));
}

/**
 * Read-only probe beside a long `invoke` (Expo runs `invoke` on one thread).
 * Returns `null` without the native module (Expo Go).
 * @throws {RpcError}
 */
export async function nativeInvokeProbeRaw(
  method: string,
  params?: Record<string, unknown>,
): Promise<unknown | null> {
  const native = getUprivCoreNative();
  if (!native) return null;
  const timeoutMs = RPC_TIMEOUT_MS[method] ?? OPERATION_LIMIT_MS;
  return settleInvocation(
    method,
    timeoutMs,
    native.invokeProbe(method, JSON.stringify(params ?? {})),
  );
}

async function settleInvocation(
  method: string,
  timeoutMs: number,
  pending: Promise<string>,
): Promise<unknown> {
  const invocation = Promise.resolve(pending).then((raw) => {
    try {
      return unwrapInvokeEnvelope(JSON.parse(raw));
    } catch (error) {
      throw invokeFailure(error);
    }
  });

  if (timeoutMs <= 0) {
    try {
      return await invocation;
    } catch (error) {
      throw invokeFailure(error);
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  invocation.catch(() => undefined);
  try {
    return await Promise.race([
      invocation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new RpcError(BRIDGE.RPC_TIMEOUT, `invoke timeout after ${timeoutMs}ms: ${method}`),
          );
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    throw invokeFailure(error);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Core reports the system family and the device ID when available.
 */
export async function rpcDeviceInfo(): Promise<DeviceInfo> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.DEVICE_INFO);
  const device = parseDeviceInfo(raw);
  if (!device) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "device_info: expected object", raw);
  }
  return device;
}

export async function rpcAppSettingsGet(): Promise<AppSettingsLoadResult> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.APP_SETTINGS_GET);
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "app_settings_get: expected object", raw);
  }
  const record = raw as Record<string, unknown>;
  return {
    settings: normalizeAppSettings(record.settings as AppSettings),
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
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.APP_SETTINGS_SAVE, {
    settings: sentAppSettings(settings),
    lists,
  });
  if (
    typeof raw !== "object" ||
    raw === null ||
    typeof (raw as { wrote?: unknown }).wrote !== "boolean"
  ) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "app_settings_save: expected { wrote }", raw);
  }
  return { wrote: (raw as { wrote: boolean }).wrote, ...parseListsSaved(raw) };
}

export async function rpcDataFolderResolve(options: {
  initialSettings: InitialAppSettings;
  explicitPath?: string | null;
  binaryDir?: string | null;
}): Promise<DataFolderResolveResult> {
  return parseDataFolderResolve(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_RESOLVE, {
      initialSettings: options.initialSettings,
      explicitPath: options.explicitPath ?? null,
      binaryDir: options.binaryDir ?? null,
    }),
  );
}

export async function rpcDataFolderList(): Promise<DataFolderListView> {
  return parseDataFolderList(await nativeInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_LIST, {}));
}

export async function rpcDataFolderSize(): Promise<number> {
  return parseDataFolderSize(await nativeInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_SIZE, {}));
}

/** The files renamed aside: the vault `vaultId`'s, or the data folder's with none. */
export async function rpcQuarantinedFileList(vaultId?: string): Promise<string[]> {
  return parseQuarantinedFiles(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.QUARANTINED_FILE_LIST, vaultId ? { vaultId } : {}),
  );
}

/**
 * Save the list and open the folder it leads to, which the caller mounted at
 * the data folder root.
 */
export async function rpcDataFolderApply(
  request: DataFolderApplyRequest,
): Promise<DataFolderApplied> {
  return parseDataFolderApplied(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_APPLY, {
      changes: request.changes,
      initialSettings: request.initialSettings,
      ...(request.open === undefined ? {} : { open: request.open }),
    }),
  );
}

export async function rpcDataFolderSearch(job: string): Promise<DataFolderSearchResult> {
  return parseDataFolderSearch(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_SEARCH, { job }),
  );
}

export async function rpcDataFolderReturned(): Promise<DataFolderReturned> {
  return parseDataFolderReturned(await nativeInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_RETURNED, {}));
}

export async function rpcDataFolderGiveUp(): Promise<DataFolderGivenUp> {
  return parseDataFolderGivenUp(await nativeInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_GIVE_UP, {}));
}

export async function rpcDataFolderDeleteProbe(row: number | null): Promise<DataFolderDeleteProbe> {
  return parseDataFolderDeleteProbe(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_DELETE_PROBE, row === null ? {} : { row }),
  );
}

export async function rpcDataFolderDelete(
  request: DataFolderDeleteRequest,
): Promise<DataFolderDeleteOutcome> {
  return parseDataFolderDeleteOutcome(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_DELETE, {
      ...(request.row === null ? {} : { row: request.row }),
      mode: request.mode,
      confirmation: request.confirmation,
      outsideBackups: request.outsideBackups,
      now: request.now === true,
      job: request.job,
    }),
  );
}

export async function rpcDataFolderBackupTrees(row: number | null): Promise<string[]> {
  const raw = await nativeInvokeRaw(
    MOBILE_ONLY_RPC_COMMANDS.DATA_FOLDER_BACKUP_TREES,
    row === null ? {} : { row },
  );
  const trees = (raw as { trees?: unknown } | null)?.trees;
  return Array.isArray(trees)
    ? trees.filter((tree): tree is string => typeof tree === "string")
    : [];
}

/** A folder of the data folder list: `null` is Default. */
export async function rpcDataFolderStatus(path: string | null): Promise<DataFolderStatus> {
  return parseDataFolderStatus(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.FOLDER_STATUS, {
      list: "data_folder",
      ...(path === null ? {} : { path }),
    }),
  );
}

export async function rpcFolderStatus(
  list: "unlocked_folder" | "backup_folder",
  path: string,
  vaultId: string | null,
): Promise<FolderStatus> {
  return parseFolderStatus(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.FOLDER_STATUS, {
      list,
      path,
      ...(vaultId ? { vault: vaultId } : {}),
    }),
  );
}

export async function rpcVaultUnlockedFolderInfo(id: string): Promise<UnlockedFolderInfo> {
  return parseUnlockedFolderInfo(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_UNLOCKED_FOLDER_INFO, { id }),
  );
}

export async function rpcPlainRecordForget(id: string, forget: PlainRecordForget): Promise<void> {
  await nativeInvokeRaw(CORE_RPC_COMMANDS.PLAIN_RECORD_FORGET, { id, ...forget });
}

/** The storage-access trees this phone's rows name, for the bridge to mount. */
export async function rpcDeviceTrees(): Promise<string[]> {
  const raw = await nativeInvokeRaw(MOBILE_ONLY_RPC_COMMANDS.DEVICE_TREES);
  const trees = (raw as { trees?: unknown } | null)?.trees;
  return Array.isArray(trees)
    ? trees.filter((tree): tree is string => typeof tree === "string")
    : [];
}

export async function rpcDataFolderSuggestedPath(): Promise<string> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_SUGGESTED_PATH);
  if (
    typeof raw !== "object" ||
    raw === null ||
    typeof (raw as { path?: unknown }).path !== "string"
  ) {
    throw new RpcError(
      BRIDGE.INVALID_RESPONSE,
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
      BRIDGE.INVALID_RESPONSE,
      error instanceof Error ? error.message : "log file: invalid shape",
      raw,
    );
  }
}

export async function rpcLogList(): Promise<AppLogFile[]> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.LOG_LIST);
  if (
    typeof raw !== "object" ||
    raw === null ||
    !Array.isArray((raw as { files?: unknown }).files)
  ) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "log_list: expected { files }", raw);
  }
  return (raw as { files: unknown[] }).files.map(parseAppLogFileOrThrow);
}

export async function rpcLogGet(filename: string): Promise<AppLogFile | undefined> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.LOG_GET, { filename });
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "log_get: expected object", raw);
  }
  const file = (raw as { file?: unknown }).file;
  if (file === null || file === undefined) return undefined;
  return parseAppLogFileOrThrow(file);
}

export async function rpcLogDelete(filenames: readonly string[]): Promise<void> {
  await nativeInvokeRaw(CORE_RPC_COMMANDS.LOG_DELETE, { filenames: [...filenames] });
}

export async function rpcLogEvent(event: AllowlistedUiLogEvent): Promise<void> {
  await nativeInvokeRaw(CORE_RPC_COMMANDS.LOG_EVENT, { event });
}

/**
 * Vault-group RPC helpers — live `.upriv/vault_groups.toml` via `upriv-ffi`.
 */
export async function rpcVaultGroupList(): Promise<VaultGroup[]> {
  return parseVaultGroupList(await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_GROUP_LIST));
}

export async function rpcVaultGroupCreate(input: VaultGroupCreateInput): Promise<VaultGroup> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_GROUP_CREATE, {
    id: input.id,
    displayName: input.displayName,
    vaults: input.vaults ?? [],
    vaultSort: input.vaultSort,
    vaultSortDirection: input.vaultSortDirection,
    hidden: input.hidden,
  });
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "vault_group_create: expected object", raw);
  }
  return parseVaultGroupWire((raw as { group?: unknown }).group);
}

export async function rpcVaultGroupUpdate(input: VaultGroupUpdateInput): Promise<VaultGroup> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_GROUP_UPDATE, {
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
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "vault_group_update: expected object", raw);
  }
  return parseVaultGroupWire((raw as { group?: unknown }).group);
}

export async function rpcVaultGroupDelete(id: string): Promise<void> {
  await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_GROUP_DELETE, { id });
}

export async function rpcVaultGroupSetCollapsed(
  id: string,
  collapsed: boolean,
): Promise<VaultGroup> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_GROUP_SET_COLLAPSED, { id, collapsed });
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "vault_group_set_collapsed: expected object", raw);
  }
  return parseVaultGroupWire((raw as { group?: unknown }).group);
}

export async function rpcVaultGroupReorder(
  orders: { id: string; order: number }[],
): Promise<VaultGroup[]> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_GROUP_REORDER, { orders });
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "vault_group_reorder: expected object", raw);
  }
  const groups = (raw as { groups?: unknown }).groups;
  if (!Array.isArray(groups)) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "vault_group_reorder: expected groups array", raw);
  }
  return groups.map(parseVaultGroupWire);
}

export async function rpcVaultGroupReorderVaults(
  id: string,
  vaults: string[],
): Promise<VaultGroup> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_GROUP_REORDER_VAULTS, { id, vaults });
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "vault_group_reorder_vaults: expected object", raw);
  }
  return parseVaultGroupWire((raw as { group?: unknown }).group);
}

export async function rpcVaultList(): Promise<VaultListAnswer> {
  return parseVaultListResult(await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_LIST));
}

/** The open vaults core ended by itself since the last call. */
export async function rpcVaultSessionsEnded(): Promise<EndedSessionsAnswer> {
  return parseEndedSessions(await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_SESSIONS_ENDED));
}

/**
 * Create the vault as the job `job`; a stop removes it. `forImport`: a phone
 * import fills it next (`vault_ingest_*`), and core keeps it recorded as
 * unfinished until that import closes it.
 */
export async function rpcVaultCreate(
  input: CreateVaultInput,
  job: string,
  forImport = false,
): Promise<VaultListItem> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_CREATE, {
    password: input.password,
    kdf: input.kdf,
    settings: input.settings,
    welcome: input.welcome,
    job,
    ...(forImport ? { forImport: true } : {}),
  });
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "vault_create: expected object", raw);
  }
  return parseVaultListItemWire((raw as { vault?: unknown }).vault);
}

/**
 * Unlock as the job `job`; a stop leaves the vault closed. Resolves with the
 * unlocked folder a plain-text open used when it is not the one of last time,
 * and whether the open reset the vault's storage value.
 */
export async function rpcVaultOpen(
  id: string,
  password: string,
  job: string,
): Promise<VaultOpened> {
  return parseVaultOpened(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_OPEN, { id, password, job }),
  );
}

export async function rpcVaultUnlockedFolderAttach(
  id: string,
  job: string,
  decision?: AttachDecision,
): Promise<AttachAnswer> {
  return parseAttachAnswer(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_UNLOCKED_FOLDER_ATTACH, {
      id,
      job,
      ...(decision ? { decision } : {}),
    }),
  );
}

/** Where an unlock of the vault in `mode` would put its files, found before the password. */
export async function rpcVaultUnlockedDestination(
  id: string,
  mode: StorageMode,
): Promise<UnlockedDestination> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_UNLOCKED_DESTINATION, { id, mode });
  const dest = parseUnlockedDestination(raw);
  if (!dest) {
    throw new RpcError(
      BRIDGE.INVALID_RESPONSE,
      "vault_unlocked_destination: expected an outcome",
      raw,
    );
  }
  return dest;
}

export async function rpcVaultPlainLeftover(id: string): Promise<PlainLeftover | null> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_PLAIN_LEFTOVER, { id });
  if (raw === null) return null;
  const leftover = parsePlainLeftover(raw);
  if (!leftover) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "vault_plain_leftover: expected object", raw);
  }
  return leftover;
}

export async function rpcVaultPlainLeftoverRemove(id: string, job: string): Promise<PlainWipe> {
  return parsePlainWipe(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_PLAIN_LEFTOVER_REMOVE, { id, job }),
  );
}

export async function rpcVaultPlainSync(id: string): Promise<void> {
  await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_PLAIN_SYNC, { id });
}

export async function rpcVaultPlainStatus(id: string): Promise<PlainFolderStatus> {
  return parsePlainFolderStatus(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_PLAIN_STATUS, { id }),
  );
}

export async function rpcVaultPlainHeldAnswer(id: string, apply: boolean): Promise<void> {
  await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_PLAIN_HELD_ANSWER, { id, apply });
}

/** Unlock a just-created vault so files can be streamed. Does not mount. */
export async function rpcVaultIngestOpen(id: string, password: string): Promise<void> {
  await nativeInvokeRaw(MOBILE_ONLY_RPC_COMMANDS.VAULT_INGEST_OPEN, { id, password });
}

/** The `vault_close` reason of each way a phone import ends. */
const IMPORT_CLOSE_REASON = {
  whole: "import",
  stopped: "import_stopped",
  failed: "import_failed",
} as const;

/**
 * Close a filled import: core seals every file and closes the vault. Every
 * file in or named (`whole`) and the person's stop (`stopped`) drop the
 * vault's `[importing]` mark first; a failure after files got in (`failed`)
 * keeps it, so the vault reads Import not finished. A stopped or failed one
 * whose seal fails is left in recovery, never deleted.
 */
export async function rpcVaultFinishImport(
  id: string,
  end: keyof typeof IMPORT_CLOSE_REASON,
): Promise<void> {
  await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_CLOSE, {
    id,
    reason: IMPORT_CLOSE_REASON[end],
  });
}

/** Delete a vault whose import failed. Drops an open ingest session first. */
export async function rpcVaultDiscardImport(id: string): Promise<void> {
  await nativeInvokeRaw(MOBILE_ONLY_RPC_COMMANDS.VAULT_DISCARD_IMPORT, { id });
}

/**
 * Stream one Android `content://` file into the open vault as `name` in the
 * folder `parentPath`, as the job `job`, and answer the path it took, for
 * which core makes the name portable and takes the first free one, and whether
 * another program wrote to the file meanwhile. A job has no
 * deadline: Stop ends it (`job_stop`).
 */
export async function rpcImportContentUri(
  vaultId: string,
  parentPath: string,
  name: string,
  contentUri: string,
  job: string,
): Promise<ImportedFile> {
  const native = getUprivCoreNative();
  if (!native) {
    throw new RpcError(BRIDGE.BRIDGE_INVOKE_FAILED, "UprivCore native module not loaded");
  }
  const raw = await settleInvocation(
    "import_content_uri",
    NO_DEADLINE_MS,
    native.importContentUri(vaultId, parentPath, name, contentUri, job),
  );
  return requireImportedFile(raw, "import_content_uri");
}

export async function rpcVaultClose(
  id: string,
  reason: VaultCloseReason = "user",
): Promise<CloseVaultOutcome> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_CLOSE, { id, reason });
  return parseCloseVaultOutcome(raw);
}

/** Change the password as the job `job`. */
export async function rpcVaultChangePassword(
  id: string,
  input: ChangeVaultPasswordInput,
): Promise<PasswordChangeResult> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_CHANGE_PASSWORD, { id, ...input });
  return parsePasswordChangeResult(raw);
}

/** Rewrite the files an unfinished password change left, as the job `job`. */
export async function rpcVaultChangePasswordFinish(
  id: string,
  password: string,
  job: string,
): Promise<PasswordChangeFinishResult> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_CHANGE_PASSWORD_FINISH, {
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
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_CHANGE_KDF, {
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
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_CHANGE_STORAGE, {
    id,
    password,
    mode: storage.mode,
    plainFiles: storage.plain_files,
    job,
  });
  const result = parseStorageChangeResult(raw);
  if (!result) {
    throw new RpcError(
      BRIDGE.INVALID_RESPONSE,
      "vault_change_storage: expected the stored value",
      raw,
    );
  }
  return result;
}

/** The job after an open: every blob's key copy and size in line with the vault. */
export async function rpcVaultBlobsUpdate(id: string, job: string): Promise<BlobsUpdate> {
  return parseBlobsUpdate(await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_BLOBS_UPDATE, { id, job }));
}

/** Where an open vault's keys stand; null while it has no open session. */
export async function rpcVaultKeyStatus(id: string): Promise<VaultKeyStatus | null> {
  return parseVaultKeyStatus(await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_KEY_STATUS, { id }));
}

/** Rebuild a closed vault's lost header or index as the job `job`. */
export async function rpcVaultRebuild(
  id: string,
  password: string,
  job: string,
): Promise<VaultRebuildResult> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_REBUILD, { id, password, job });
  return parseVaultRebuildResult(raw);
}

/** Tell the close running for this vault to finish the Close now way. False when none runs. */
export async function rpcVaultCloseHurry(id: string, backupOnly = false): Promise<boolean> {
  return parseVaultCloseHurry(
    await nativeInvokeProbeRaw(
      CORE_RPC_COMMANDS.VAULT_CLOSE_HURRY,
      backupOnly ? { id, backupOnly } : { id },
    ),
  );
}

export async function rpcVaultClosePhase(id: string): Promise<VaultCloseState | null> {
  return parseVaultCloseState(
    await nativeInvokeProbeRaw(CORE_RPC_COMMANDS.VAULT_CLOSE_PHASE, { id }),
  );
}

export async function rpcVaultDiskUsage(id: string): Promise<VaultDiskUsage> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_DISK_USAGE, { id });
  const usage = parseVaultDiskUsage(raw);
  if (!usage) {
    throw new RpcError(
      BRIDGE.INVALID_RESPONSE,
      "vault_disk_usage: expected storeBytes and unclaimedBytes",
      raw,
    );
  }
  return usage;
}

export async function rpcVaultSettingsGet(id: string): Promise<VaultSettings> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_SETTINGS_GET, { id });
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "vault_settings_get: expected object", raw);
  }
  const settings = (raw as { settings?: unknown }).settings;
  if (typeof settings !== "object" || settings === null) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "vault_settings_get: expected settings", raw);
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
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_SETTINGS_SAVE, {
      id,
      settings: sentVaultSettings(settings),
      lists,
    }),
  );
}

export async function rpcVaultRename(id: string, displayName: string): Promise<VaultRenameResult> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_RENAME, { id, displayName });
  return parseVaultRenameResult(raw);
}

function requireRecord(raw: unknown, label: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, `${label}: expected object`, raw);
  }
  return raw as Record<string, unknown>;
}

function requireRevision(raw: unknown, label: string): number {
  const record = requireRecord(raw, label);
  const revision = record.revision;
  if (typeof revision !== "number" || !Number.isFinite(revision)) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, `${label}: expected revision`, raw);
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
    throw new RpcError(BRIDGE.INVALID_RESPONSE, `${label}: expected ${field}`, raw);
  }
  return count;
}

function requirePathRevision(raw: unknown, label: string): { path: string; revision: number } {
  const record = requireRecord(raw, label);
  if (typeof record.path !== "string" || typeof record.revision !== "number") {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, `${label}: expected path+revision`, raw);
  }
  return { path: record.path, revision: record.revision };
}

function requireImportedFile(raw: unknown, label: string): ImportedFile {
  const file = parseImportedFile(raw);
  if (!file) throw new RpcError(BRIDGE.INVALID_RESPONSE, `${label}: expected a path`, raw);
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
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_DELETE, {
      id,
      mode: input.mode,
      outsideBackups: input.outsideBackups,
      now: input.now,
      job: input.job,
    }),
  );
}

export async function rpcVaultExportCapabilities(): Promise<{ sevenZip: boolean }> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_EXPORT_CAPABILITIES, {});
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
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_EXPORT, {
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
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "vault_export: expected path+size", raw);
  }
  return written;
}

/**
 * Clear what a crash left from a job: the vaults whose create or store copy
 * never finished and the partial exports with proof of ownership.
 */
export async function rpcVaultUnfinishedSweep(): Promise<{
  needsReview: boolean;
  removedVaults: string[];
  unconfirmedBackups: string[];
}> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_UNFINISHED_SWEEP, {});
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
 * A copy of the vault in a `.zip`, a backup, or a picked folder, whose
 * `archivePath` is its tree's root. Each import runs as the job `job`; a stop
 * of this one removes the vault it was making.
 */
export async function rpcVaultImportStore(
  input: CreateVaultInput,
  job: string,
): Promise<CreatedVault> {
  const pkg = input.importPackage;
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_IMPORT_STORE, {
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
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_IMPORT_7Z, {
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
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_IMPORT_FILES_ZIP, {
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

/**
 * What was chosen into the closed vault `id`, as the job `job`. `paths` is
 * where Rust reads each of `input.items`, whose names its pickers told: a
 * root says none.
 */
export async function rpcVaultImportInto(
  id: string,
  input: ImportIntoInput,
  paths: readonly string[],
  job: string,
): Promise<ImportedInto> {
  const items = input.items.map(({ name }, index) => ({ path: paths[index], name }));
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_IMPORT_INTO, {
    id,
    ...input,
    items,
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
    await nativeInvokeRaw(CORE_RPC_COMMANDS.IMPORT_ROOM, { ...request }),
    "import_room",
  );
  return typeof limit === "number" && Number.isFinite(limit) ? limit : null;
}

/** What core finds in the file or folder of `request`; `null` for a wrong `.7z` password. */
export async function rpcVaultImportProbe(
  request: ImportProbeRequest,
): Promise<ImportClassification | null> {
  const raw = await nativeInvokeRaw(
    CORE_RPC_COMMANDS.VAULT_IMPORT_PROBE,
    { ...request },
    vaultImportProbeTimeoutMs(request),
  );
  return importClassificationFromProbe(requireRecord(raw, "vault_import_probe"));
}

/** The direct children of each folder of `paths`; parsed by the shared file system service. */
export async function rpcVaultFsList(id: string, paths: readonly string[]): Promise<unknown> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_LIST, { id, paths });
  requireRevision(raw, "vault_fs_list");
  return raw;
}

/** The entries whose name holds `query`, and the folders that lead to them. */
export async function rpcVaultFsSearch(id: string, query: string): Promise<unknown> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_SEARCH, { id, query });
  requireRevision(raw, "vault_fs_search");
  return raw;
}

/** Every file of the open vault that cannot be read in full. */
export async function rpcVaultFsProblems(id: string): Promise<unknown> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_PROBLEMS, { id });
  requireRevision(raw, "vault_fs_problems");
  return raw;
}

/** Whether each path is a file, a folder, or gone. */
export async function rpcVaultFsStat(id: string, paths: readonly string[]): Promise<unknown> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_STAT, { id, paths });
  requireRevision(raw, "vault_fs_stat");
  return raw;
}

export async function rpcVaultFsRevision(id: string): Promise<number> {
  return requireRevision(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_REVISION, { id }),
    "vault_fs_revision",
  );
}

/** Raw `vault_fs_unclaimed_list` answer; `parseUnclaimedItems` reads it. */
export async function rpcVaultFsUnclaimedList(id: string): Promise<unknown> {
  return requireRecord(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_UNCLAIMED_LIST, { id }),
    "vault_fs_unclaimed_list",
  );
}

export async function rpcVaultFsUnclaimedPutBack(
  id: string,
  names: string[],
): Promise<{ paths: string[]; revision: number }> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_UNCLAIMED_PUT_BACK, { id, names });
  const paths = requireRecord(raw, "vault_fs_unclaimed_put_back").paths;
  if (!Array.isArray(paths) || !paths.every((path) => typeof path === "string")) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "vault_fs_unclaimed_put_back: expected paths", raw);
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
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_UNCLAIMED_DELETE, { id, names, job }),
    "vault_fs_unclaimed_delete",
  );
}

export async function rpcVaultFsRead(id: string, path: string): Promise<{ contentB64: string }> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_READ, { id, path });
  const record = requireRecord(raw, "vault_fs_read");
  if (typeof record.contentB64 !== "string") {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "vault_fs_read: expected contentB64", raw);
  }
  return { contentB64: record.contentB64 };
}

export async function rpcVaultFsWrite(
  id: string,
  path: string,
  contentB64: string,
): Promise<number> {
  return requireRevision(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_WRITE, { id, path, contentB64 }),
    "vault_fs_write",
  );
}

export async function rpcVaultFsReadRange(
  id: string,
  path: string,
  offset: number,
  len: number,
): Promise<{ contentB64: string }> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_READ_RANGE, {
    id,
    path,
    offset,
    len,
  });
  const record = requireRecord(raw, "vault_fs_read_range");
  if (typeof record.contentB64 !== "string") {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "vault_fs_read_range: expected contentB64", raw);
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
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_WRITE_RANGE, {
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
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_IMPORT_OS_FILE, {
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
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_TRUNCATE, { id, path, size }),
    "vault_fs_truncate",
  );
}

export async function rpcVaultFsCreateFile(
  id: string,
  parentPath: string,
  name: string,
): Promise<{ path: string; revision: number }> {
  return requirePathRevision(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_CREATE_FILE, { id, parentPath, name }),
    "vault_fs_create_file",
  );
}

export async function rpcVaultFsCreateFolder(
  id: string,
  parentPath: string,
  name: string,
): Promise<{ path: string; revision: number }> {
  return requirePathRevision(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_CREATE_FOLDER, { id, parentPath, name }),
    "vault_fs_create_folder",
  );
}

export async function rpcVaultFsEnsureFolder(
  id: string,
  parentPath: string,
  name: string,
): Promise<{ path: string; revision: number }> {
  return requirePathRevision(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_ENSURE_FOLDER, { id, parentPath, name }),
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
    await nativeInvokeRaw(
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
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_RENAME, { id, path, newName }),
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
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_MOVE, { id, fromPaths, toFolderPath }),
  );
}

/**
 * Put text copied in the open vault `id`'s file manager on the system
 * clipboard, marked sensitive and cleared on the vault's timer and on close
 * while still in place.
 */
export async function rpcVaultFsClipboardWrite(id: string, text: string): Promise<void> {
  await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_CLIPBOARD_WRITE, { id, text });
}

/**
 * Put a copied password on the system clipboard, marked sensitive and cleared
 * after `[passwords].clipboard_clear_seconds` while still in place.
 */
export async function rpcClipboardWriteSensitive(text: string): Promise<void> {
  await nativeInvokeRaw(CORE_RPC_COMMANDS.CLIPBOARD_WRITE_SENSITIVE, { text });
}

/** Check whether a tracked sensitive copy has expired and clear it now. */
export async function rpcClipboardCheckExpired(): Promise<boolean> {
  const record = requireRecord(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.CLIPBOARD_CHECK_EXPIRED, {}),
    "clipboard_check_expired",
  );
  return record.cleared === true;
}

/** Generate a random password in core using the OS CSPRNG. */
export async function rpcPasswordGenerate(length?: number): Promise<string> {
  const params = length === undefined ? {} : { length };
  const record = requireRecord(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.PASSWORD_GENERATE, params),
    "password_generate",
  );
  if (typeof record.password !== "string" || record.password.length === 0) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "password_generate: expected { password }", record);
  }
  return record.password;
}

export async function rpcVaultFsOsPath(id: string, path: string): Promise<OsFolderAnswer> {
  return parseOsFolderAnswer(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_OS_PATH, { id, path }),
  );
}

/** Whether free RAM holds a preview of the file, with its size and stamp (raw). */
export async function rpcVaultFsPreviewFits(
  id: string,
  path: string,
  kind: PreviewKind,
): Promise<unknown> {
  return requireRecord(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_FS_PREVIEW_FITS, { id, path, kind }),
    "vault_fs_preview_fits",
  );
}

export async function rpcVaultPlainSend(id: string, paths: string[]): Promise<{ files: number }> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_PLAIN_SEND, { id, paths });
  return { files: requireCount(raw, "files", "vault_plain_send") };
}

export async function rpcVaultPlainUnsend(id: string, paths: string[]): Promise<FolderRemoval> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.VAULT_PLAIN_UNSEND, { id, paths });
  return {
    removed: requireCount(raw, "removed", "vault_plain_unsend"),
    kept: requireCount(raw, "kept", "vault_plain_unsend"),
  };
}

export async function rpcBackupFolders(id: string): Promise<BackupFolders> {
  return parseBackupFolders(await nativeInvokeRaw(CORE_RPC_COMMANDS.BACKUP_FOLDERS, { id }));
}

export async function rpcBackupFolderInUse(id: string): Promise<BackupFolderInUse> {
  return parseBackupFolderInUse(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.BACKUP_FOLDER_IN_USE, { id }),
  );
}

export async function rpcBackupFolderList(
  id: string,
  folder: string,
): Promise<BackupFolderListing> {
  return parseBackupFolderListing(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.BACKUP_FOLDER_LIST, { id, folder }),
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
    await nativeInvokeRaw(CORE_RPC_COMMANDS.BACKUP_DELETE, {
      id,
      keys: [...input.keys],
      now: input.now,
      job: input.job,
    }),
  );
}

export const rpcBackupPreview = (target: { id: string } | { row: number | null }) =>
  nativeInvokeRaw(CORE_RPC_COMMANDS.BACKUP_PREVIEW, target);

export async function rpcBackupMove(
  id: string,
  keys: readonly string[],
  folder: string,
  job: string,
): Promise<void> {
  await nativeInvokeRaw(CORE_RPC_COMMANDS.BACKUP_MOVE, { id, keys, folder, job });
}

export async function rpcBackupFollowRename(
  id: string,
  previousId: string,
  takeOthers: boolean,
  job: string,
): Promise<string[]> {
  const params = { id, previousId, takeOthers, job };
  return parseBackupsFollowed(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.BACKUP_FOLLOW_RENAME, params),
  );
}

export async function rpcBackupPin(id: string, key: string): Promise<void> {
  await nativeInvokeRaw(CORE_RPC_COMMANDS.BACKUP_PIN, { id, key });
}

export async function rpcBackupRename(
  id: string,
  key: string,
  name: string,
): Promise<VaultBackupEntry> {
  return parseBackupEntry(
    await nativeInvokeRaw(CORE_RPC_COMMANDS.BACKUP_RENAME, { id, key, name }),
  );
}

export async function rpcBackupFolderForget(id: string, folder: string): Promise<void> {
  await nativeInvokeRaw(CORE_RPC_COMMANDS.BACKUP_FOLDER_FORGET, { id, folder });
}

export async function rpcBackupWrite(id: string, job: string): Promise<VaultBackupWritten> {
  return parseBackupWritten(await nativeInvokeRaw(CORE_RPC_COMMANDS.BACKUP_WRITE, { id, job }));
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
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.DATA_FOLDER_EXPORT, {
    row,
    destDir,
    name,
    includeBackups: include.backups,
    includeLogs: include.logs,
    job,
  });
  const written = parsePathWriteResult(raw);
  if (!written) {
    throw new RpcError(BRIDGE.INVALID_RESPONSE, "data_folder_export: expected path+size", raw);
  }
  return written;
}

export async function rpcJobStatus(job: string): Promise<JobProgress | null> {
  return parseJobStatus(await nativeInvokeRaw(CORE_RPC_COMMANDS.JOB_STATUS, { job }));
}

export async function rpcJobStop(job: string, by: JobStopBy): Promise<void> {
  await nativeInvokeRaw(CORE_RPC_COMMANDS.JOB_STOP, { job, by });
}

/** Delete now for the delete `job`: what is not overwritten yet goes as it is. `false` when it does not run. */
export async function rpcJobHurry(job: string): Promise<boolean> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.JOB_HURRY, { job });
  return typeof raw === "object" && raw !== null && (raw as { hurried?: unknown }).hurried === true;
}

/** Stop only the backup `job` writes before its change; `false` when it writes none now. */
export async function rpcJobSkipBackup(job: string): Promise<boolean> {
  const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.JOB_SKIP_BACKUP, { job });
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
    await nativeInvokeRaw(CORE_RPC_COMMANDS.BACKUP_EXPORT, { id, keys: [...keys], destDir, job }),
  );
}

export async function rpcDeviceRename(edit: import("@upriv/shared").DeviceEdit) {
  return parseDeviceRegistry(await nativeInvokeRaw(CORE_RPC_COMMANDS.DEVICE_RENAME, { ...edit }));
}
export async function rpcFolderPathPreview(path: string) {
  const result = (await nativeInvokeRaw(CORE_RPC_COMMANDS.FOLDER_PATH_PREVIEW, { path })) as {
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
  (await nativeInvokeRaw(CORE_RPC_COMMANDS.FOLDER_SESSION, { list, vault, set })) as
    import("@upriv/shared").SessionPick | null;

export const overwriteService = {
  async pick(kind: ChosenKind) {
    const native = getUprivCoreNative();
    if (!native) throw new Error("Missing native picker");
    const picked = await native.pickOriginals(kind === "folder");
    return picked.map(({ path, label, key }) => ({
      path,
      label,
      kind,
      release: () => native.releaseOriginal(key),
    }));
  },
  async run(job: string, paths: string[], confirmation?: string) {
    const raw = await nativeInvokeRaw(CORE_RPC_COMMANDS.EXTERNAL_OVERWRITE, {
      job,
      paths,
      confirmation,
    });
    return parseOverwriteReport(raw, paths.length);
  },
};
