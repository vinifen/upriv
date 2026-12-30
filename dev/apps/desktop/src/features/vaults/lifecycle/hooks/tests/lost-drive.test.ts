/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RpcError,
  VAULT_ERROR_CODES,
  createDefaultAppSettings,
  type CloseVaultOutcome,
  type EndedVault,
  type DeviceInfo,
  type VaultListItem,
} from "@upriv/shared";
import { ENDED_SESSIONS_POLL_MS } from "@upriv/shared/react";

const mocks = vi.hoisted(() => ({
  vaultService: { endedSessions: vi.fn<() => Promise<EndedVault[]>>() },
  fuse: vi.fn(async () => true),
  winfsp: vi.fn(async () => true),
  lifecycleService: {
    attachUnlockedFolder: vi.fn(),
    openingStepCount: 1,
    closingStepCount: 1,
    clearPasswordInSession: vi.fn(),
    runClosingPipeline: vi.fn<(vaultId: string) => Promise<CloseVaultOutcome>>(),
  },
  fileManager: {
    purgeForVaultClose: vi.fn(),
    flushWorkspaceSnapshot: vi.fn(async () => undefined),
    getEntry: () => null,
    subscribe: () => () => {},
    dismiss: vi.fn(),
    cancelImports: vi.fn(),
    dispatchWorkspace: vi.fn(),
    openFromVault: vi.fn(),
  },
  settings: {
    settings: null as unknown,
    settingsOnDisk: true,
    patchSettings: vi.fn(async () => undefined),
    replaceSettings: vi.fn(),
    getSettingsSnapshot: vi.fn(),
    reportDataFolderIntegrityFailure: vi.fn(async () => undefined),
  },
  jobs: { status: vi.fn(async () => null), stop: vi.fn(), hurry: vi.fn(), skipBackup: vi.fn() },
  device: { info: () => new Promise<DeviceInfo>(() => {}) },
  empty: {},
}));

vi.mock("@/lib/rpc", async (original) => ({
  ...(await original<typeof import("@/lib/rpc")>()),
  rpcFuseInstall: mocks.fuse,
  rpcWinFspInstall: mocks.winfsp,
}));
vi.mock("@/platform/services", () => ({
  useDeviceService: () => mocks.device,
  useJobService: () => mocks.jobs,
  useVaultFileSystemService: () => mocks.empty,
  useVaultLifecycleService: () => mocks.lifecycleService,
  useVaultSecurityService: () => mocks.empty,
  useVaultService: () => mocks.vaultService,
}));
vi.mock("@/features/app/settings", () => ({ useAppSettingsContext: () => mocks.settings }));
vi.mock("@/features/vaults/file-manager", () => ({
  useFileManager: () => mocks.fileManager,
  fileManagerDismissIntent: () => null,
  hasUnsavedWorkspaceChanges: () => false,
}));

import { useVaultLifecycleActions } from "../useVaultLifecycleActions";

function open(id: string, displayName: string): VaultListItem {
  return {
    id,
    displayName,
    session: "open",
    storageMode: "encrypted",
    lastAccessedWhen: "just now",
    lastAccessedAt: "2026-06-01T12:00:00.000Z",
  };
}

const NOTES = open("notes", "Notes");
const WORK = open("work", "Work");
const lost = () => new RpcError(VAULT_ERROR_CODES.VAULT_DRIVE_LOST, "lost");
const told = (...vaults: VaultListItem[]): EndedVault[] =>
  vaults.map(({ id, displayName }) => ({ id, displayName }));

const modals = {
  lifecycleRequest: null,
  setLifecycleRequest: vi.fn(),
  setExportVaultId: vi.fn(),
  exportVaultId: null,
};

function setup(vaults: VaultListItem[]) {
  const setVaultRuntimeState = vi.fn();
  const showToast = vi.fn();
  const reloadVaults = vi.fn();
  const t = (key: string, params?: Record<string, unknown>) =>
    params ? `${key} ${Object.values(params).join(" ")}` : key;
  const hook = renderHook(() =>
    useVaultLifecycleActions({
      vaults,
      setVaultRuntimeState,
      modals: modals as never,
      showToast,
      showError: vi.fn(),
      dismissToast: vi.fn(),
      t: t as never,
      onOutsideBackups: vi.fn(),
      reloadVaults,
    }),
  );
  const messages = () => showToast.mock.calls.map(([message]) => message as string);
  return { hook, setVaultRuntimeState, messages, reloadVaults };
}

const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("useVaultLifecycleActions: a vault that ended with its drive", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.settings.settings = createDefaultAppSettings();
    mocks.settings.reportDataFolderIntegrityFailure.mockClear();
    mocks.fileManager.purgeForVaultClose.mockClear();
    mocks.vaultService.endedSessions.mockReset().mockResolvedValue([]);
    mocks.lifecycleService.runClosingPipeline.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("reads its row again, closes its file manager, and names every one in a toast", async () => {
    const { setVaultRuntimeState, messages, reloadVaults } = setup([NOTES, WORK]);
    await settle();
    expect(messages()).toEqual([]);
    mocks.vaultService.endedSessions.mockResolvedValueOnce(told(NOTES, WORK));
    await settle(ENDED_SESSIONS_POLL_MS);
    for (const { id } of [NOTES, WORK]) {
      expect(setVaultRuntimeState).toHaveBeenCalledWith(id, {
        session: null,
        autoClosed: false,
      });
      expect(mocks.fileManager.purgeForVaultClose).toHaveBeenCalledWith(id);
    }
    expect(messages()).toEqual(["toast.vault_drive_lost Notes, Work"]);
    expect(reloadVaults).toHaveBeenCalledTimes(1);
  });

  it("asks at once when a Lock finds the drive gone, and shows only that one toast", async () => {
    const { hook, setVaultRuntimeState, messages } = setup([NOTES]);
    await settle();
    mocks.lifecycleService.runClosingPipeline.mockRejectedValueOnce(lost());
    mocks.vaultService.endedSessions.mockResolvedValueOnce(told(NOTES));
    act(() => hook.result.current.handleLockVault(NOTES));
    await settle();
    expect(setVaultRuntimeState).toHaveBeenLastCalledWith("notes", {
      session: null,
      autoClosed: false,
    });
    expect(messages()).toEqual(["toast.vault_drive_lost_one Notes"]);
  });

  it("says nothing more for a Lock that finds the vault already told", async () => {
    const { hook, setVaultRuntimeState, messages } = setup([NOTES]);
    await settle();
    let failClose: (error: unknown) => void = () => {};
    mocks.lifecycleService.runClosingPipeline.mockReturnValueOnce(
      new Promise<never>((_, reject) => (failClose = reject)),
    );
    act(() => hook.result.current.handleLockVault(NOTES));
    mocks.vaultService.endedSessions.mockResolvedValueOnce(told(NOTES));
    await settle(ENDED_SESSIONS_POLL_MS);
    failClose(new RpcError(VAULT_ERROR_CODES.VAULT_NOT_OPEN, "closed"));
    await settle();
    expect(messages()).toEqual(["toast.vault_drive_lost_one Notes"]);
    expect(setVaultRuntimeState).toHaveBeenLastCalledWith("notes", {
      session: null,
      autoClosed: false,
    });
  });

  it("hands a lost data folder to the Gate, and stays quiet about any other failure", async () => {
    const { messages } = setup([NOTES]);
    await settle();
    mocks.vaultService.endedSessions.mockRejectedValueOnce(new RpcError("io_error", "slow"));
    await settle(ENDED_SESSIONS_POLL_MS);
    expect(mocks.settings.reportDataFolderIntegrityFailure).not.toHaveBeenCalled();
    const gone = new RpcError("data_folder_not_found", "gone");
    mocks.vaultService.endedSessions.mockRejectedValueOnce(gone);
    await settle(ENDED_SESSIONS_POLL_MS);
    expect(mocks.settings.reportDataFolderIntegrityFailure).toHaveBeenCalledExactlyOnceWith(gone);
    expect(messages()).toEqual([]);
  });

  it("reads the rows again after a Lock could not reach the folder, and says so before its backup", async () => {
    const { hook, setVaultRuntimeState, messages, reloadVaults } = setup([NOTES]);
    await settle();
    mocks.lifecycleService.runClosingPipeline.mockResolvedValueOnce({
      backupFailed: true,
      backupFailure: "disk_full",
      backupSwitched: null,
      backupReason: null,
      backupFolder: null,
      backupKept: 0,
      outsideBackups: null,
      persistenceSkipped: null,
      plain: {
        saved: 0,
        conflicts: 0,
        held: 0,
        removed: 0,
        kept: 0,
        leftover: false,
        folderMissing: true,
        totals: { added: 0, changed: 0, removed: 0 },
        backupPinned: false,
      },
    });
    act(() => hook.result.current.handleLockVault(NOTES));
    await settle(5_000);
    expect(setVaultRuntimeState).toHaveBeenLastCalledWith(
      "notes",
      expect.objectContaining({ session: null }),
    );
    expect(reloadVaults).toHaveBeenCalledTimes(1);
    expect(messages()).toEqual([
      "plain.close.missing Notes toast.backup_on_lock_failed.disk_full Notes",
    ]);
  });
});

describe("an open vault without its folder driver", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.vaultService.endedSessions.mockResolvedValue([]);
    mocks.lifecycleService.attachUnlockedFolder.mockResolvedValue({ outcome: "driver_missing" });
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    ["windows", "winfsp"],
    ["linux", "fuse"],
  ] as const)("offers only the local driver on %s and preserves On", async (system, kind) => {
    let identify!: (device: DeviceInfo) => void;
    mocks.device = {
      info: () =>
        new Promise<DeviceInfo>((resolve) => {
          identify = resolve;
        }),
    };
    const settings = createDefaultAppSettings();
    mocks.settings.settings = settings;
    const { hook } = setup([NOTES]);
    const enable = async (value: boolean) => {
      settings.unlocked_folders.when_encrypted = value;
      hook.rerender();
      await settle();
    };
    await enable(true);
    expect(hook.result.current.driverKind).toBeNull();
    act(() => hook.result.current.onDriverInstall());
    expect(mocks.fuse).not.toHaveBeenCalled();
    expect(mocks.winfsp).not.toHaveBeenCalled();
    identify({ id: null, system });
    await settle();
    expect(hook.result.current.driverKind).toBe(kind);
    expect(hook.result.current.driverPromptVaultName).toBe("Notes");
    act(() => hook.result.current.onDriverDismiss());
    expect(hook.result.current.driverPromptVaultName).toBeNull();
    expect(settings.unlocked_folders.when_encrypted).toBe(true);
    expect(mocks.settings.patchSettings).not.toHaveBeenCalled();
    expect(mocks.settings.replaceSettings).not.toHaveBeenCalled();
    expect(mocks.lifecycleService.attachUnlockedFolder).toHaveBeenCalledOnce();
    expect(mocks.fuse).not.toHaveBeenCalled();
    expect(mocks.winfsp).not.toHaveBeenCalled();
    await enable(false);
    await enable(true);
    mocks.lifecycleService.attachUnlockedFolder.mockResolvedValueOnce({
      outcome: "mounted",
      path: "/mount",
      switched: null,
    });
    act(() => hook.result.current.onDriverInstall());
    await settle();
    expect(mocks[kind]).toHaveBeenCalledOnce();
    expect(mocks[kind === "fuse" ? "winfsp" : "fuse"]).not.toHaveBeenCalled();
    expect(mocks.lifecycleService.attachUnlockedFolder).toHaveBeenCalledTimes(3);
    expect(hook.result.current.driverPromptVaultName).toBeNull();
    hook.unmount();
  });
});
