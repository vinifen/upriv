import {
  CLIPBOARD_UNAVAILABLE,
  CLOSING_PIPELINE_STEP_COUNT,
  OPENING_PIPELINE_STEP_COUNT,
  DATA_FOLDER_ERROR_CODES,
  RpcError,
  VAULT_ERROR_CODES,
  VAULT_PIPELINE_ERROR_CODES,
  VaultPipelineError,
  createDefaultAppSettings,
  createFileNoticeFeed,
  createTooNewStore,
  isMockLifecyclePasswordValid,
  isRpcError,
  isVaultPipelineError,
  NO_FOLDER_NAME,
  NO_LISTS_SAVED,
  ORDINARY_FILES,
  runTimedPipeline,
  APP_BACKUP_LIST,
  APP_UNLOCKED_LIST,
  DATA_FOLDER_LIST,
  DEFAULT_BACKUP_FOLDER,
  DEFAULT_KDF_COST,
  VAULT_BACKUP_LIST,
  VAULT_UNLOCKED_LIST,
  removeRow,
  normalizeStoredName,
  parseCloseVaultOutcome,
  parseCreateEnding,
  UPRIV_WORKSPACE_PATH,
  VAULT_WELCOME_README_PATH,
  vaultExportFilename,
  vaultIdOf,
  vaultNameHolder,
  vaultNamesTaken,
  type AppLogFile,
  type AppServices,
  type AppSettingsLoadResult,
  type CreateVaultInput,
  backupExportFilename,
  type DataFolderChoice,
  type DeviceGroups,
  type DeviceInfo,
  type DeviceRegistry,
  type BackupFolder,
  type VaultBackupEntry,
  type VaultListItem,
  type VaultPipelineError as VaultPipelineErrorType,
  type VaultRenameResult,
  type VaultSettings,
} from "@upriv/shared";
import {
  applyMockListChanges,
  cloneJson,
  remapVaultWorkspaceSnapshot,
  createAsyncVaultFileSystemService,
  clearMockVaultKdfCost,
  createMockVaultGroupService,
  createMockVaultSecurityService,
  getMockVaultKdfCost,
  importVaultFile,
  mockVaultExportBytes,
  resetVaultFileSession,
  resetVaultWorkspaceSnapshots,
  setMockVaultKdfCost,
  setVaultFileContent,
} from "@upriv/shared/testing";
import {
  knownMockVaultIds,
  listMockVaultSeedRows,
  registerMockVaultId,
  registerRemappedMockSeedVault,
  removeRemappedMockSeedVault,
  suppressMockSeedVaultId,
  unregisterMockVaultId,
} from "./data/vaults";
import { MOCK_VAULT_GROUPS } from "./data/vaultGroups";
import { MOCK_DEFAULT_ANCHOR, MOCK_DATA_FOLDER_URI } from "./data/paths";
import {
  getMockVaultSettings,
  registerMockVaultSettings,
  unregisterMockVaultSettings,
} from "./stores/vaultSettings";

/** Expo Go's stand-in for this phone. */
const MOCK_DEVICE = { id: "e".repeat(32), system: "android" } satisfies DeviceInfo;

/** Stands in for the upriv-core header probe round-trip. */
const MOCK_IMPORT_PASSWORD_TEST_MS = 400;

/** Pre-seeded so Expo Go lands on the vault list; Gate still re-resolves. */
let dataFolderConfigured = true;
let dataFolderGroups: DeviceGroups<DataFolderChoice> = {};

function mockDeleteConfirmation(row: number | null) {
  return JSON.stringify([row, dataFolderConfigured, dataFolderGroups[MOCK_DEVICE.id]?.rows]);
}

let runtimeSettings = createDefaultAppSettings();
runtimeSettings = {
  ...runtimeSettings,
  ui: { ...runtimeSettings.ui, last_opened_vault: "my-encrypted-notes" },
};
let settingsOnDisk = true;
let mockDevices: DeviceRegistry = {};
const mockActivation = "mock-data-folder";

/** External data-folder rows and operational records never reserve numbers. */
function reconcileMockDevices() {
  const groups = {
    ...runtimeSettings.backup_folders.devices,
    ...runtimeSettings.unlocked_folders.devices,
  };
  for (const id of knownMockVaultIds()) {
    const vault = getMockVaultSettings(id);
    Object.assign(groups, vault.backup.devices, vault.unlocked_folder.devices);
  }
  const next: Record<string, DeviceRegistry[string]> = {};
  for (const [id, label] of Object.entries(mockDevices)) {
    if (groups[id]?.system === label.system) next[id] = label;
  }
  for (const id of Object.keys(groups).sort()) {
    if (next[id]) continue;
    const system = groups[id].system;
    let number = 1;
    while (Object.values(next).some((label) => label.system === system && label.number === number))
      number++;
    next[id] = { system, number };
  }
  mockDevices = next;
}

const vaultPasswordInRam = new Map<string, string>();

function setMockVaultsHidden(vaultIds: readonly string[], hidden: boolean) {
  for (const id of vaultIds) {
    const settings = getMockVaultSettings(id);
    if (settings.vault.hidden === hidden) continue;
    registerMockVaultSettings({
      ...settings,
      vault: { ...settings.vault, hidden },
    });
  }
}

const mockGroups = createMockVaultGroupService({
  getKnownVaultIds: () => knownMockVaultIds(),
  initialGroups: MOCK_VAULT_GROUPS,
  hideVaults: (ids) => setMockVaultsHidden(ids, true),
  unhideVaults: (ids) => setMockVaultsHidden(ids, false),
  onGroupHidden: () => appendMockLogEvent("vault_group_hidden"),
});

function mockOpenRamFails(vaultId: string): boolean {
  return vaultId === "cold-storage";
}

/** A backup of `vaultId` in the data folder's backups. */
function mockBackup(
  vaultId: string,
  stamp: string,
  sizeBytes: number,
  pinned = false,
): VaultBackupEntry {
  const fileName = `${stamp}-${vaultId}.zip`;
  const place = `${pinned ? "saves" : "rotating"}/${fileName}`;
  return {
    key: `data/${place}`,
    stamp,
    fileName,
    name: "",
    vaultId,
    createdAt: `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}.000Z`,
    sizeBytes,
    pinned,
    path: `${MOCK_DATA_FOLDER_URI}/upriv-backups/${vaultId}/${place}`,
    weakerUnlock: false,
    strongerUnlock: false,
    differentPassword: false,
    onRecord: true,
    nameRoom: null,
  };
}

const MOCK_BACKUPS: Record<string, VaultBackupEntry[]> = {
  "my-encrypted-notes": [
    mockBackup("my-encrypted-notes", "20260601120000", 128_000),
    mockBackup("my-encrypted-notes", "20260520090000", 120_000, true),
  ],
  "work-documents": [mockBackup("work-documents", "20260602080000", 256_000)],
};

/** The one folder of a vault's backups: the default one. */
function mockBackupFolder(vaultId: string): BackupFolder {
  return {
    folder: DEFAULT_BACKUP_FOLDER,
    path: `${MOCK_DATA_FOLDER_URI}/upriv-backups/${vaultId}`,
    name: "",
    device: null,
    recorded: true,
  };
}

const MOCK_LOG_CURRENT = [
  "0001 2026-06-02T12:00:00.000Z INFO  app_started        version=0.1.0-beta source=mobile_mock",
  "0002 2026-06-02T12:00:01.120Z DEBUG data_folder_resolved status=found source=default",
  "0003 2026-06-02T12:00:02.400Z INFO  vault_opened       id=work-documents",
  "0004 2026-06-02T12:01:10.000Z WARN  rpc_error          code=wrong_password",
].join("\n");

const MOCK_LOG_ROTATED = [
  "0001 2026-06-01T09:00:00.000Z INFO  app_started        version=0.1.0-beta",
  "0002 2026-06-01T09:00:04.000Z INFO  app_settings_saved wrote=true",
].join("\n");

const MOCK_LOGS: AppLogFile[] = [
  {
    filename: "current-000002-20260602120000.log",
    seq: 2,
    isCurrent: true,
    createdAt: "2026-06-02T12:00:00.000Z",
    sizeBytes: MOCK_LOG_CURRENT.length,
    lineCount: 4,
    lineCountExact: true,
    content: `${MOCK_LOG_CURRENT}\n`,
  },
  {
    filename: "000001-20260601090000.log",
    seq: 1,
    isCurrent: false,
    createdAt: "2026-06-01T09:00:00.000Z",
    sizeBytes: MOCK_LOG_ROTATED.length,
    lineCount: 2,
    lineCountExact: true,
    content: `${MOCK_LOG_ROTATED}\n`,
  },
];

function appendMockLogEvent(event: string, level: "INFO" | "WARN" | "ERROR" = "INFO") {
  const file = MOCK_LOGS.find((entry) => entry.isCurrent) ?? MOCK_LOGS[0];
  if (!file) return;
  const nextIndex = String(file.lineCount + 1).padStart(4, "0");
  file.content += `${nextIndex} ${new Date().toISOString()} ${level.padEnd(5)} ${event.padEnd(20)} \n`;
  file.lineCount += 1;
  file.sizeBytes = file.content.length;
}

/** Refuse the name of a vault that one of `vaults` holds, as core does. */
function refuseTakenName(name: string, vaults: readonly VaultListItem[]) {
  const holder = vaultNameHolder(name, vaultNamesTaken(vaults));
  if (holder) {
    throw new RpcError(VAULT_ERROR_CODES.VAULT_NAME_TAKEN, "mock: vault name taken", holder);
  }
}

/**
 * In-memory AppServices for Expo Go (no `upriv-ffi`).
 * Paths use `content://upriv.mock/...` stubs (SAF-shaped), not desktop FS paths.
 */
export function createMobileMockServices(): AppServices {
  const sessionPicks = new Map<string, import("@upriv/shared").SessionPick>();
  const extraCreatedVaults: VaultListItem[] = [];

  async function mockRename(vaultId: string, displayName: string): Promise<VaultRenameResult> {
    const trimmed = normalizeStoredName(displayName);
    const listed = [
      ...listMockVaultSeedRows(),
      ...extraCreatedVaults.map((row) => structuredClone(row)),
    ];
    refuseTakenName(
      trimmed,
      listed.filter((row) => row.id !== vaultId),
    );
    const newId = vaultIdOf(trimmed);
    const idChanged = newId !== vaultId;
    const settings = getMockVaultSettings(vaultId);
    const nextSettings = {
      ...settings,
      vault: { ...settings.vault, id: newId, display_name: trimmed },
    };

    if (idChanged) {
      remapVaultWorkspaceSnapshot(vaultId, newId);
      if (runtimeSettings.ui.last_opened_vault.trim() === vaultId) {
        runtimeSettings = {
          ...runtimeSettings,
          ui: { ...runtimeSettings.ui, last_opened_vault: newId },
        };
      }
      const kdf = getMockVaultKdfCost(vaultId);
      unregisterMockVaultSettings(vaultId);
      clearMockVaultKdfCost(vaultId);
      unregisterMockVaultId(vaultId);

      const createdIdx = extraCreatedVaults.findIndex((row) => row.id === vaultId);
      if (createdIdx >= 0) {
        extraCreatedVaults[createdIdx] = {
          ...extraCreatedVaults[createdIdx],
          id: newId,
          displayName: trimmed,
        };
        registerMockVaultId(newId);
      } else {
        const seed = listMockVaultSeedRows().find((row) => row.id === vaultId);
        removeRemappedMockSeedVault(vaultId);
        suppressMockSeedVaultId(vaultId);
        registerRemappedMockSeedVault({
          ...(seed ?? {
            id: vaultId,
            displayName: trimmed,
            session: null,
            storageMode: settings.storage.mode,
            order: settings.vault.order,
            lastAccessedWhen: "—",
            lastAccessedAt: new Date().toISOString(),
            hidden: settings.vault.hidden,
          }),
          id: newId,
          displayName: trimmed,
        });
      }
      setMockVaultKdfCost(newId, kdf);
    } else {
      const createdIdx = extraCreatedVaults.findIndex((row) => row.id === vaultId);
      if (createdIdx >= 0) {
        extraCreatedVaults[createdIdx] = {
          ...extraCreatedVaults[createdIdx],
          displayName: trimmed,
        };
      }
    }

    registerMockVaultSettings(nextSettings);
    return {
      id: newId,
      previousId: vaultId,
      displayName: trimmed,
      idChanged,
      backupsWaiting: [],
    };
  }

  return {
    // Mock files always read: nothing is renamed aside, and nothing is newer.
    fileNotices: createFileNoticeFeed(),
    tooNew: createTooNewStore(),
    device: {
      async info() {
        return MOCK_DEVICE;
      },
    },
    vault: {
      canPersistSettings: true,
      canDeleteVault: true,
      canExportVault: true,
      // A mock vault holds no store to stream files into.
      canImportInto: false,
      async listVaults() {
        const vaults = [...listMockVaultSeedRows(), ...extraCreatedVaults].map((v) => {
          const settings = getMockVaultSettings(v.id);
          return {
            ...v,
            storageMode: settings.storage.mode,
            order: settings.vault.order,
            hidden: settings.vault.hidden,
            kdf: getMockVaultKdfCost(v.id),
          };
        });
        return { vaults, takenNames: [], lettersLost: false };
      },
      async createVault(input: CreateVaultInput) {
        const { settings } = input;
        const { id } = settings.vault;
        refuseTakenName(settings.vault.display_name, [
          ...listMockVaultSeedRows(),
          ...extraCreatedVaults,
        ]);
        registerMockVaultSettings(settings);
        const kdf = input.kdf ?? DEFAULT_KDF_COST;
        setMockVaultKdfCost(id, kdf);
        const item: VaultListItem = {
          id,
          displayName: settings.vault.display_name,
          session: null,
          storageMode: settings.storage.mode,
          order: settings.vault.order,
          lastAccessedWhen: "—",
          lastAccessedAt: new Date().toISOString(),
          hidden: settings.vault.hidden,
          kdf,
        };
        extraCreatedVaults.push(item);
        registerMockVaultId(item.id);
        if (input.welcome) {
          resetVaultFileSession(id);
          resetVaultWorkspaceSnapshots(id);
          importVaultFile(id, "/", VAULT_WELCOME_README_PATH.slice(1), input.welcome.readme);
          setVaultFileContent(id, UPRIV_WORKSPACE_PATH, input.welcome.workspace);
        }
        return { vault: item, ...parseCreateEnding({}) };
      },
      async importInto() {
        throw new RpcError("not_implemented", "mock: import into a vault is not implemented");
      },
      async pickImportItems() {
        throw new RpcError("not_implemented", "mock: import into a vault is not implemented");
      },
      async diskUsage() {
        return null;
      },
      async getSettings(vaultId) {
        return getMockVaultSettings(vaultId);
      },
      async registerSettings(vaultId, settings: VaultSettings, lists) {
        const saved = getMockVaultSettings(vaultId);
        registerMockVaultSettings({
          ...settings,
          vault: { ...settings.vault, id: vaultId },
          // As core: a save keeps the storage value; only the Storage change sets it.
          storage: saved.storage,
          unlocked_folder: {
            ...settings.unlocked_folder,
            devices: lists
              ? applyMockListChanges(
                  saved.unlocked_folder.devices,
                  lists.unlockedFolder,
                  VAULT_UNLOCKED_LIST,
                  MOCK_DEVICE,
                )
              : saved.unlocked_folder.devices,
          },
          backup: {
            ...settings.backup,
            devices: lists
              ? applyMockListChanges(
                  saved.backup.devices,
                  lists.backup,
                  VAULT_BACKUP_LIST,
                  MOCK_DEVICE,
                )
              : saved.backup.devices,
          },
        });
        return NO_LISTS_SAVED;
      },
      rename: mockRename,
      // A mock vault has no files to overwrite: the delete removes it at once.
      async deleteVault(vaultId: string) {
        unregisterMockVaultSettings(vaultId);
        clearMockVaultKdfCost(vaultId);
        const index = extraCreatedVaults.findIndex((row) => row.id === vaultId);
        if (index >= 0) extraCreatedVaults.splice(index, 1);
        unregisterMockVaultId(vaultId);
        suppressMockSeedVaultId(vaultId);
        removeRemappedMockSeedVault(vaultId);
        return { outside: "none" as const, folder: null };
      },
      // A mock pick is not a real folder: report the file core would write there.
      async exportToFolder(vault, request, destDir) {
        // A `.7z` or a plain-text `.zip` unlocks the vault with its password, as core does.
        if (
          request.format !== "store_zip" &&
          !isMockLifecyclePasswordValid(request.password ?? "")
        ) {
          throw new RpcError(VAULT_ERROR_CODES.WRONG_PASSWORD, "mock: wrong vault password");
        }
        const filename = vaultExportFilename(vault.displayName, request.format);
        return {
          path: `${destDir.replace(/\/+$/, "")}/${filename}`,
          size: mockVaultExportBytes(vault, request).byteLength,
          unreadable: [],
        };
      },
      async exportCapabilities() {
        return { sevenZip: true };
      },
      // The sample vaults live in memory: no drive holds them.
      async endedSessions() {
        return [];
      },
      async sweepUnfinished() {
        return { needsReview: false, removedVaults: [], unconfirmedBackups: [] };
      },
    },

    vaultGroups: mockGroups.service,

    // Mock exports, saves, and deletes finish at once: nothing runs to watch, stop, or hurry.
    jobs: {
      async status() {
        return null;
      },
      async stop() {},
      async skipBackup() {
        return false;
      },
      async hurry() {
        return false;
      },
    },

    dataFolder: {
      async resolve(options) {
        const explicit = options.explicitPath?.trim();
        if (explicit) {
          return {
            status: "found",
            rootPath: explicit,
            source: "explicit",
            choice: null,
            switch: null,
            awaiting: false,
            fileNotices: [],
            tooNew: [],
          };
        }
        if (!dataFolderConfigured) {
          return {
            status: "needs_setup",
            distribution: "installed",
            ended: [],
            fileNotices: [],
            tooNew: [],
          };
        }
        return {
          status: "found",
          rootPath: MOCK_DATA_FOLDER_URI,
          source: "default",
          choice: { kind: "fixed", choice: "default" },
          switch: null,
          awaiting: false,
          fileNotices: [],
          tooNew: [],
        };
      },

      async list() {
        return {
          groups: cloneJson(dataFolderGroups),
          inUse: dataFolderConfigured ? "default" : null,
          defaultFolder: null,
          explicit: null,
        };
      },

      // Mock vaults keep nothing on disk.
      async size() {
        return 0;
      },

      async quarantinedFiles() {
        return [];
      },

      async status(path) {
        return {
          state: "ok",
          content: path === null && dataFolderConfigured ? "valid" : "empty",
          foundAt: null,
          details: null,
        };
      },

      async apply(request) {
        dataFolderGroups = applyMockListChanges(
          dataFolderGroups,
          request.changes,
          DATA_FOLDER_LIST,
          MOCK_DEVICE,
        );
        const switched = !dataFolderConfigured;
        dataFolderConfigured = true;
        settingsOnDisk = true;
        return {
          rootPath: MOCK_DATA_FOLDER_URI,
          source: "default",
          switched,
          firstAway: null,
          ended: [],
          unchangedNames: [],
        };
      },

      async search() {
        return { found: null, switch: null, ended: [] };
      },

      async returned() {
        return { choice: null, waiting: false };
      },

      async giveUp() {
        return { choice: null, ended: [] };
      },

      async deleteProbe(row) {
        const inUse = row === null && dataFolderConfigured;
        return {
          name: "Upriv",
          vaults: inUse ? listMockVaultSeedRows().length + extraCreatedVaults.length : 0,
          inUse,
          recorded: null,
          confirmation: mockDeleteConfirmation(row),
          rowPath:
            dataFolderGroups[MOCK_DEVICE.id]?.rows.find((item) => item.number === row)?.path ??
            null,
          recordedOutsideBackups: false,
          hasOutsideBackups: false,
          tooNew: false,
          plainKept: [],
          devices: {},
        };
      },

      async deleteDataFolder(request) {
        if (request.confirmation !== mockDeleteConfirmation(request.row)) {
          throw new RpcError(DATA_FOLDER_ERROR_CODES.DELETE_CHANGED, "Data folder changed");
        }
        if (request.row === null) {
          const inUse = dataFolderConfigured;
          dataFolderConfigured = false;
          settingsOnDisk = false;
          return { inUse, outsideKept: false, plainKept: 0 };
        }
        dataFolderGroups = removeRow(
          dataFolderGroups,
          MOCK_DEVICE.id,
          request.row,
          DATA_FOLDER_LIST,
        );
        return { inUse: false, outsideKept: false, plainKept: 0 };
      },

      async suggestedPath() {
        return MOCK_DEFAULT_ANCHOR;
      },

      async pickFolder(defaultPath) {
        // Prefer real Android SAF when the OS picker is available (Expo Go / device).
        try {
          const { pickPhoneFolder } = await import("@/platform/native/pickPhoneFolder");
          const picked = await pickPhoneFolder(defaultPath);
          if (picked) return picked;
        } catch (error) {
          if (isRpcError(error) && error.code === "unsupported_platform") {
            throw error;
          }
          /* fall through to stub */
        }
        return `${MOCK_DEFAULT_ANCHOR}/picked-${Date.now()}`;
      },
    },

    folderLists: {
      async session(list, vault, set) {
        const key = JSON.stringify([list, vault]);
        if (set) sessionPicks.set(key, set);
        else if (set === null) sessionPicks.delete(key);
        return sessionPicks.get(key) ?? null;
      },
      async status() {
        return { state: "ok", foundAt: null, details: null, name: NO_FOLDER_NAME };
      },
      async unlockedFolderInfo() {
        return { choice: { kind: "fixed", choice: "inherit" }, path: null, mounted: false };
      },
    },

    appSettings: {
      async previewPath(path) {
        return { stored: path, resolved: path };
      },
      async renameDevice({ id, activation, expected, feature, name }) {
        reconcileMockDevices();
        const current = mockDevices[id];
        if (
          !settingsOnDisk ||
          activation !== mockActivation ||
          current?.number !== expected?.number ||
          current?.system !== expected?.system ||
          current?.name !== expected?.name
        )
          throw new Error("stale device");
        if (!current) {
          if (id !== MOCK_DEVICE.id || !feature) throw new Error("unknown device");
          if (!name.trim()) return mockDevices;
          if (feature === "backup_folders")
            runtimeSettings.backup_folders.devices[id] ??= {
              system: "android",
              order: ["default"],
              next_number: 1,
              rows: [],
            };
          else
            runtimeSettings.unlocked_folders.devices[id] ??= {
              system: "android",
              order: [],
              next_number: 1,
              rows: [],
            };
        }
        reconcileMockDevices();
        mockDevices = {
          ...mockDevices,
          [id]: {
            system: mockDevices[id].system,
            number: mockDevices[id].number,
            ...(name.trim() ? { name: name.trim() } : {}),
          },
        };
        return cloneJson(mockDevices);
      },
      async load(): Promise<AppSettingsLoadResult> {
        reconcileMockDevices();
        return {
          settings: cloneJson(runtimeSettings),
          onDisk: settingsOnDisk,
          rootPath: settingsOnDisk ? MOCK_DATA_FOLDER_URI : null,
          deviceRegistry: cloneJson(mockDevices),
          activation: settingsOnDisk ? mockActivation : null,
        };
      },
      async save(settings, lists) {
        runtimeSettings = {
          ...cloneJson(settings),
          unlocked_folders: {
            ...settings.unlocked_folders,
            devices: lists
              ? applyMockListChanges(
                  runtimeSettings.unlocked_folders.devices,
                  lists.unlockedFolders,
                  APP_UNLOCKED_LIST,
                  MOCK_DEVICE,
                )
              : runtimeSettings.unlocked_folders.devices,
          },
          backup_folders: {
            devices: lists
              ? applyMockListChanges(
                  runtimeSettings.backup_folders.devices,
                  lists.backupFolders,
                  APP_BACKUP_LIST,
                  MOCK_DEVICE,
                )
              : runtimeSettings.backup_folders.devices,
          },
        };
        settingsOnDisk = true;
        return { wrote: true, ...NO_LISTS_SAVED };
      },
    },

    backups: {
      async folders(vaultId) {
        return { folders: [mockBackupFolder(vaultId)], order: [DEFAULT_BACKUP_FOLDER] };
      },
      async folderInUse() {
        return { folder: DEFAULT_BACKUP_FOLDER, status: "ok" };
      },
      async listFolder(vaultId, folder) {
        return {
          folder,
          path: mockBackupFolder(vaultId).path,
          name: "",
          status: "ok",
          entries: (MOCK_BACKUPS[vaultId] ?? []).map((entry) => ({ ...entry })),
          deleting: [],
          tooNewCount: 0,
          unreadableCount: 0,
        };
      },
      async preview(target) {
        return ("id" in target ? [target.id] : Object.keys(MOCK_BACKUPS)).map((vault) => {
          const entries = MOCK_BACKUPS[vault] ?? [];
          return {
            vault,
            path: mockBackupFolder(vault).path,
            active: true,
            availability: "ready",
            count: entries.length,
            bytes: entries.reduce((sum, entry) => sum + entry.sizeBytes, 0),
          };
        });
      },
      // A mock backup has no bytes to overwrite: the delete removes it at once, in every mode.
      async deleteBackups(vaultId, { keys }) {
        const gone = new Set(keys);
        const before = MOCK_BACKUPS[vaultId] ?? [];
        MOCK_BACKUPS[vaultId] = before.filter((entry) => !gone.has(entry.key));
        return { removed: before.length - MOCK_BACKUPS[vaultId].length, keptFolders: [] };
      },
      async pin(vaultId, key) {
        MOCK_BACKUPS[vaultId] = (MOCK_BACKUPS[vaultId] ?? []).map((entry) =>
          entry.key === key ? mockBackup(vaultId, entry.stamp, entry.sizeBytes, true) : entry,
        );
      },
      async renameBackup(vaultId, key, name) {
        const named = name.trim();
        let renamed: VaultBackupEntry | null = null;
        MOCK_BACKUPS[vaultId] = (MOCK_BACKUPS[vaultId] ?? []).map((entry) => {
          if (entry.key !== key) return entry;
          const pinned = mockBackup(vaultId, entry.stamp, entry.sizeBytes, true);
          // A named backup's file is `<name>.zip` in `saves/`.
          const fileName = `${named}.zip`;
          renamed = named
            ? {
                ...pinned,
                key: `data/saves/${fileName}`,
                fileName,
                name: named,
                path: pinned.path.replace(/[^/]+$/, fileName),
              }
            : pinned;
          return renamed;
        });
        if (!renamed) throw new RpcError("backup_not_found", "mock: no such backup");
        return renamed;
      },
      async move() {},
      async followRename() {
        return [];
      },
      async forgetFolder() {},
      async backUpNow(vaultId) {
        const stamp = new Date().toISOString().slice(0, 19).replace(/[-T:]/g, "");
        const entry = mockBackup(vaultId, stamp, 128_000, true);
        MOCK_BACKUPS[vaultId] = [entry, ...(MOCK_BACKUPS[vaultId] ?? [])];
        return { backup: { ...entry }, switched: null, outsideBackups: false };
      },
      async exportTo(vaultId, keys, destDir) {
        const chosen = (MOCK_BACKUPS[vaultId] ?? []).filter((entry) => keys.includes(entry.key));
        return {
          path: `${destDir}/${backupExportFilename(chosen, vaultId, 1, keys.length)}`,
          size: keys.length,
          partsDamaged: 0,
        };
      },
    },

    logs: {
      async listFiles() {
        return MOCK_LOGS.map((f) => ({ ...f }));
      },
      async deleteFiles(filenames) {
        const set = new Set(filenames);
        for (let i = MOCK_LOGS.length - 1; i >= 0; i -= 1) {
          if (set.has(MOCK_LOGS[i].filename)) MOCK_LOGS.splice(i, 1);
        }
      },
      async getFile(filename) {
        return MOCK_LOGS.find((f) => f.filename === filename);
      },
      async recordVaultHidden() {
        appendMockLogEvent("vault_hidden");
      },
      async recordVaultGroupHidden() {
        appendMockLogEvent("vault_group_hidden");
      },
      async recordImportCacheWipeFailed() {
        appendMockLogEvent("import_cache_wipe_failed", "WARN");
      },
    },

    filesystem: createAsyncVaultFileSystemService(),

    lifecycle: {
      setPasswordInSession(vaultId, password) {
        vaultPasswordInRam.set(vaultId, password);
      },
      clearPasswordInSession(vaultId) {
        vaultPasswordInRam.delete(vaultId);
      },
      openingStepCount: OPENING_PIPELINE_STEP_COUNT,
      closingStepCount: CLOSING_PIPELINE_STEP_COUNT,
      async runOpeningPipeline(vaultId, onStep) {
        vaultPasswordInRam.delete(vaultId);
        await runTimedPipeline(OPENING_PIPELINE_STEP_COUNT, onStep, (stepIndex) => {
          if (stepIndex === 2 && mockOpenRamFails(vaultId)) {
            throw new VaultPipelineError(VAULT_PIPELINE_ERROR_CODES.INSUFFICIENT_RAM);
          }
        });
        return {
          switched: null,
          storageReset: null,
          importKept: false,
          blobsReturned: 0,
          unlockedFolderConfirm: null,
        };
      },
      async runClosingPipeline(vaultId, onStep) {
        await runTimedPipeline(CLOSING_PIPELINE_STEP_COUNT, onStep);
        return parseCloseVaultOutcome(null);
      },
      async hurryClose() {
        return true;
      },
      async forgetPlainRecord() {},
      validateLifecyclePassword(password) {
        return isMockLifecyclePasswordValid(password);
      },
      isPipelineError(error: unknown): error is VaultPipelineErrorType {
        return isVaultPipelineError(error);
      },
      pipelineErrorCode(error) {
        return error.code;
      },
    },

    vaultSecurity: createMockVaultSecurityService({
      onPasswordChanged(vaultId) {
        const settings = getMockVaultSettings(vaultId);
        registerMockVaultSettings({
          ...settings,
          security: {
            ...settings.security,
            password_changed_at: new Date().toISOString(),
          },
        });
      },
      storageOf(vaultId) {
        return getMockVaultSettings(vaultId).storage;
      },
      onStorageChanged(vaultId, storage) {
        registerMockVaultSettings({ ...getMockVaultSettings(vaultId), storage });
      },
    }),

    clipboard: {
      async copyPassword() {
        throw new RpcError(CLIPBOARD_UNAVAILABLE, "mock: no system clipboard");
      },
      async checkExpired() {
        return false;
      },
    },

    createVault: {
      async testImportPackagePassword(password) {
        await new Promise((resolve) => setTimeout(resolve, MOCK_IMPORT_PASSWORD_TEST_MS));
        return password ? ORDINARY_FILES : null;
      },
      // The mock `.zip` holds a vault, and the mock folder ordinary files.
      async readImportPackageSettings({ shape }) {
        return shape === "directory" ? ORDINARY_FILES : { ...ORDINARY_FILES, layout: "store" };
      },
      async selectImportPackageForProbe() {
        return { path: "/mock/import/demo.zip", fileName: "demo.zip" };
      },
      async selectImportFolder() {
        return { path: "/mock/import/Photos", fileName: "Photos" };
      },
    },
  };
}
