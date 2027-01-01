/** @vitest-environment jsdom */
import type { DragEvent } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  RpcError,
  VAULT_ERROR_CODES,
  buildCreateVaultResult,
  createDefaultAppSettings,
  createEmptyCreateVaultDraft,
  parseCreateEnding,
  parseImportedInto,
  resolveVaultListStatus,
  vaultStatusLabelKey,
  vaultRowPresentation,
  type ClosePhaseEvents,
  type CreateEnding,
  type ImportIntoChoice,
  type ImportIntoInput,
  type ImportedInto,
  type VaultList,
  type VaultListItem,
} from "@upriv/shared";
import type { DataFolderListing } from "@upriv/shared/react";

const mocks = vi.hoisted(() => {
  const vaultService = {
    canPersistSettings: true,
    canDeleteVault: true,
    canExportVault: true,
    canImportInto: true,
    listVaults: vi.fn<() => Promise<VaultList>>(),
    getSettings: vi.fn(),
    sweepUnfinished: vi.fn(async () => ({
      needsReview: false,
      removedVaults: [] as string[],
      unconfirmedBackups: [] as string[],
    })),
    createVault: vi.fn(async (_input: unknown, _job: string) => ({})),
    importInto:
      vi.fn<
        (
          vaultId: string,
          input: ImportIntoInput,
          job: string,
          events: ClosePhaseEvents,
        ) => Promise<ImportedInto>
      >(),
  };
  const jobs = {
    status: vi.fn(async () => null),
    stop: vi.fn(async () => undefined),
    skipBackup: vi.fn(async () => false),
    hurry: vi.fn(async () => false),
  };
  const lifecycleService = { hurryClose: vi.fn(async () => true) };
  const securityService = { changeKdf: vi.fn(), changeStorage: vi.fn() };
  const backupService = { backUpNow: vi.fn() };
  /** What the list passed the lifecycle hook last, so a test can answer as a close. */
  const lifecycleOptions: {
    current: {
      onOutsideBackups: (id: string, on: boolean) => void;
      reloadVaults: () => void;
      modals: { setExportVaultId: (id: string) => void };
    };
  } = {
    current: {
      onOutsideBackups: () => {},
      reloadVaults: () => {},
      modals: { setExportVaultId: () => {} },
    },
  };
  const createHooks: {
    onComplete: (ending: CreateEnding) => void;
    onRemoved: () => void;
    asks: (error: unknown) => boolean;
  }[] = [];
  const lifecycle = {
    pipelineListStatus: { rowWork: new Map() },
    pipeline: { closeBackup: null, run: null, isVaultPipelineBusy: () => false },
    exportJob: null,
    closeNowAskedAt: new Map<string, number>(),
    openWithPassword: () => false,
    stopVaultWork: vi.fn(),
    hurryRunningClose: vi.fn(),
    handleVaultDelete: vi.fn(),
    handleExportVault: (vault: VaultListItem) =>
      lifecycleOptions.current.modals.setExportVaultId(vault.id),
    startCreatePipeline: vi.fn(
      (_vaultId: string, _run: unknown, hooks: (typeof createHooks)[number]) => {
        createHooks.push(hooks);
      },
    ),
  };
  // Every service and hook answer is one object, as the app's are: the list
  // reads again whenever one of them changes.
  return {
    vaultService,
    jobs,
    lifecycleService,
    securityService,
    backupService,
    lifecycleOptions,
    lifecycle,
    createHooks,
    empty: {},
    groups: { list: vi.fn(async (): Promise<unknown[]> => []) },
    refresh: { isRefreshing: false, refresh: async () => undefined },
    fileManager: {
      openFromVault: () => {},
      syncWithVaultList: () => {},
      cancelImports: () => {},
      refreshAll: async () => undefined,
    },
    quitClose: {
      rowWork: new Map(),
      closingVaultIds: [],
      erasingVaultIds: [],
      backingUpVaultIds: [],
      rotatingVaultIds: [],
      quitStarted: false,
    },
    translation: {
      t: (key: string, params?: Record<string, string>) =>
        params ? `${key} ${Object.values(params).join(" ")}` : key,
      dateFormat: { locale: "en", timeFormat: "24h", dateOrder: "day" },
    },
    publishRunningWork: vi.fn(),
    /** The Gate's ask for the list of the data folder that opens. */
    listing: { current: null as DataFolderListing | null },
    settings: {
      settings: null as unknown,
      patchSettings: vi.fn(async () => undefined),
      reloadSettings: vi.fn(async () => undefined),
      listSearch: "",
      setListSearch: vi.fn(),
      showHiddenVaultsSession: false,
      reportDataFolderIntegrityFailure: vi.fn(),
      settingsOnDisk: true,
      dataFolderEpoch: 0,
    },
  };
});

vi.mock("@/platform/services", () => ({
  useBackupService: () => mocks.backupService,
  useDataFolderExportService: () => mocks.empty,
  useJobService: () => mocks.jobs,
  useVaultGroupService: () => mocks.groups,
  useLogService: () => mocks.empty,
  useVaultLifecycleService: () => mocks.lifecycleService,
  useVaultSecurityService: () => mocks.securityService,
  useVaultService: () => mocks.vaultService,
  useDataFolderService: () => mocks.empty,
}));
vi.mock("@/features/app/settings", () => ({
  useAppSettingsContext: () => mocks.settings,
}));
vi.mock("@/features/app/refresh", () => ({ useAppRefresh: () => mocks.refresh }));
vi.mock("@/features/vaults/file-manager", () => ({ useFileManager: () => mocks.fileManager }));
vi.mock("@/features/vaults/lifecycle", () => ({
  useVaultLifecycleActions: (options: (typeof mocks.lifecycleOptions)["current"]) => {
    mocks.lifecycleOptions.current = options;
    return mocks.lifecycle;
  },
}));
vi.mock("@/i18n", () => ({ useTranslation: () => mocks.translation }));
vi.mock("@/lib/runningWork", () => ({ publishRunningWork: mocks.publishRunningWork }));
vi.mock("../useQuitCloseProgress", () => ({ useQuitCloseProgress: () => mocks.quitClose }));
vi.mock("@upriv/shared/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@upriv/shared/react")>()),
  useDataFolderListing: () => mocks.listing.current,
  useDataFolderDelete: () => ({
    running: null,
    waiting: [],
    busy: false,
    failure: null,
    acknowledgingFailure: false,
    deleteNowOffered: false,
    enqueue: () => false,
    cancelQueued: () => {},
    deleteNow: () => {},
    acknowledgeFailure: async () => {},
    subscribeFinished: () => () => {},
  }),
  useFileManagerSelector: <T>(select: (state: never) => T) =>
    select({ entries: new Map(), maximizedVaultId: null } as never),
}));

import { backupEntry } from "@/lib/tests/backupStubs";
import { useVaultListScreen } from "../useVaultListScreen";

const NOTES: VaultListItem = {
  id: "notes",
  displayName: "Notes",
  session: null,
  storageMode: "encrypted",
  lastAccessedWhen: "just now",
  lastAccessedAt: "2026-06-01T12:00:00.000Z",
};

const CHOICE: ImportIntoChoice = {
  source: { path: "/home/a/Photos", name: "Photos", kind: "folder" },
  backup: true,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** What core answers for a list of `vaults` and nothing beyond them. */
function listOf(vaults: VaultListItem[]): VaultList {
  return { vaults, takenNames: [], lettersLost: false };
}

/** The Gate asks for the list of a data folder that opens. */
function askListing() {
  const listing = { done: vi.fn(), failed: vi.fn() };
  mocks.listing.current = listing;
  return listing;
}

async function renderScreen(rows: VaultListItem[], beyondRows: Partial<VaultList> = {}) {
  mocks.vaultService.listVaults.mockResolvedValue({ ...listOf(rows), ...beyondRows });
  const listing = askListing();
  const hook = renderHook(() => useVaultListScreen());
  await waitFor(() => expect(listing.done).toHaveBeenCalled());
  return hook;
}

/** Start the window's import into Notes; the import answers when the test says. */
async function startImport(hook: Awaited<ReturnType<typeof renderScreen>>) {
  const answer = deferred<ImportedInto>();
  let events: ClosePhaseEvents | null = null;
  mocks.vaultService.importInto.mockImplementationOnce((_id, _input, _job, watch) => {
    events = watch;
    return answer.promise;
  });
  act(() => hook.result.current.list.onOpenImportInto("notes"));
  expect(hook.result.current.importInto.vault?.id).toBe("notes");
  act(() => {
    expect(hook.result.current.importInto.onImport(NOTES, CHOICE, "secret")).toBe(true);
  });
  return { answer, events: () => events! };
}

beforeEach(() => {
  mocks.settings.settings = createDefaultAppSettings();
  mocks.settings.dataFolderEpoch = 0;
  mocks.vaultService.listVaults.mockReset();
  mocks.vaultService.importInto.mockReset();
  mocks.jobs.stop.mockClear();
  mocks.lifecycleService.hurryClose.mockClear();
  mocks.createHooks.length = 0;
  mocks.publishRunningWork.mockClear();
});

describe("useVaultListScreen: a data folder that opens", () => {
  const WORK: VaultListItem = { ...NOTES, id: "work", displayName: "Work" };

  it("reads nothing before the Gate asks, and answers once the vaults and groups are in", async () => {
    mocks.listing.current = null;
    const hook = renderHook(() => useVaultListScreen());
    expect(mocks.vaultService.listVaults).not.toHaveBeenCalled();

    const vaults = deferred<VaultList>();
    const groups = deferred<unknown[]>();
    mocks.vaultService.listVaults.mockReturnValue(vaults.promise);
    mocks.groups.list.mockReturnValueOnce(groups.promise);
    const listing = askListing();
    hook.rerender();
    await act(async () => vaults.resolve(listOf([NOTES])));
    expect(listing.done).not.toHaveBeenCalled();
    await act(async () => groups.resolve([]));
    expect(listing.done).toHaveBeenCalledTimes(1);
    expect(hook.result.current.list.vaults).toEqual([NOTES]);
    expect(mocks.vaultService.listVaults).toHaveBeenCalledTimes(1);
  });

  it("clears the rows of the one before at once, and drops what it still answers", async () => {
    const hook = await renderScreen([NOTES]);
    const late = deferred<VaultList>();
    mocks.vaultService.listVaults.mockReturnValueOnce(late.promise);
    act(() => mocks.lifecycleOptions.current.reloadVaults());

    mocks.settings.dataFolderEpoch = 1;
    mocks.listing.current = null;
    hook.rerender();
    expect(hook.result.current.list.vaults).toEqual([]);
    await act(async () => late.resolve(listOf([NOTES])));
    expect(hook.result.current.list.vaults).toEqual([]);

    mocks.vaultService.listVaults.mockResolvedValue(listOf([WORK]));
    const listing = askListing();
    hook.rerender();
    await waitFor(() => expect(listing.done).toHaveBeenCalled());
    expect(hook.result.current.list.vaults).toEqual([WORK]);
  });

  it("hands a list that did not load to the Gate, and holds nothing for the groups", async () => {
    const error = new Error("unreadable");
    mocks.vaultService.listVaults.mockRejectedValueOnce(error);
    const listing = askListing();
    const hook = renderHook(() => useVaultListScreen());
    await waitFor(() => expect(listing.failed).toHaveBeenCalledWith(error));
    expect(hook.result.current.toast.toast).toBeNull();

    mocks.vaultService.listVaults.mockResolvedValue(listOf([NOTES]));
    mocks.groups.list.mockRejectedValueOnce(error);
    const again = askListing();
    hook.rerender();
    await waitFor(() => expect(again.done).toHaveBeenCalled());
    expect(hook.result.current.list.vaults).toEqual([NOTES]);
    expect(hook.result.current.toast.toast?.message).toBe("toast.refresh_failed");
  });
});

it("shows both export and interrupted backup notices together", async () => {
  mocks.vaultService.sweepUnfinished.mockResolvedValueOnce({
    needsReview: true,
    removedVaults: [],
    unconfirmedBackups: ["notes"],
  });
  const { result } = await renderScreen([]);
  await waitFor(() =>
    expect(result.current.toast.toast?.message).toContain("toast.import_backups_review"),
  );
  expect(result.current.toast.toast?.message).toContain("toast.export_review");
});

describe("useVaultListScreen: a file dropped on the list", () => {
  type Screen = ReturnType<typeof useVaultListScreen>;

  it.each<[string, (screen: Screen) => void]>([
    ["Groups", (screen) => screen.header.onOpenGroups()],
    ["Export copy", (screen) => screen.list.onExportVault(NOTES)],
    ["the system's Info", (screen) => screen.header.onOpenAppInfo()],
    ["a vault's Info", (screen) => screen.list.onOpenVaultInfo("notes")],
  ])("is not taken while %s is open over it", async (_window, open) => {
    const hook = await renderScreen([NOTES]);
    const drag = {
      preventDefault: () => {},
      stopPropagation: () => {},
      dataTransfer: { types: ["Files"], items: [], files: [] },
    } as unknown as DragEvent;
    act(() => hook.result.current.importDrop.onDragEnter(drag));
    expect(hook.result.current.importDrop.isImportDropActive).toBe(true);
    act(() => open(hook.result.current));
    expect(hook.result.current.importDrop.isImportDropActive).toBe(false);
  });
});

describe("useVaultListScreen: every vault hidden", () => {
  it("shows the ordinary empty list and hides Lock all for hidden open vaults", async () => {
    const { result } = await renderScreen([
      { ...NOTES, hidden: true, session: "open" },
      { ...NOTES, id: "other", hidden: true, session: "open" },
    ]);
    expect(result.current.list.displayRows).toEqual([]);
    expect(result.current.list.searchNoMatches).toBe(false);
    expect(result.current.header.showCloseAllVaults).toBe(false);
  });
});

describe("useVaultListScreen: a create that did not complete", () => {
  it("reads the rows from core, so a kept import shows as Import not finished", async () => {
    const hook = await renderScreen([]);
    const result = buildCreateVaultResult(
      { ...createEmptyCreateVaultDraft([]), source: "scratch", displayName: "Trip" },
      [],
    );
    act(() => hook.result.current.createVault.onCreate(result, { vault: "secret" }));
    expect(hook.result.current.list.vaults.map((vault) => vault.id)).toEqual(["trip"]);

    const kept: VaultListItem = {
      ...NOTES,
      id: "trip",
      displayName: "Trip",
      session: "recovery",
      importUnfinished: true,
    };
    mocks.vaultService.listVaults.mockResolvedValue(listOf([kept]));
    act(() => mocks.createHooks[0].onRemoved());
    await waitFor(() => expect(hook.result.current.list.vaults).toEqual([kept]));
    const status = resolveVaultListStatus(kept, hook.result.current.list.pipelineListStatus);
    expect(vaultStatusLabelKey(status, "trip", {}, kept)).toBe("vault.status.import_unfinished");
  });

  it("names files a stop had already failed to read in a stopped window, and drops the vault when none got in", async () => {
    const hook = await renderScreen([]);
    const result = buildCreateVaultResult(
      { ...createEmptyCreateVaultDraft([]), source: "scratch", displayName: "Trip" },
      [],
    );
    act(() => hook.result.current.createVault.onCreate(result, { vault: "secret" }));
    expect(hook.result.current.list.vaults.map((vault) => vault.id)).toEqual(["trip"]);

    act(() =>
      mocks.createHooks[0].onComplete(
        parseCreateEnding({
          unreadable: { count: 1, items: [{ path: "a.txt", reason: "permission" }] },
          notReached: 4,
          stopped: true,
          removed: true,
        }),
      ),
    );
    expect(mocks.settings.reloadSettings).toHaveBeenCalledTimes(1);
    expect(hook.result.current.list.vaults).toEqual([]);
    expect(hook.result.current.importBlocked.report).toMatchObject({
      vaultName: "Trip",
      stage: "stopped",
      notReached: 4,
      removed: true,
    });
  });
});

describe("useVaultListScreen: the passwords of a create", () => {
  it("seals a .7z's vault with the vault's password and opens the .7z with its own", async () => {
    const hook = await renderScreen([]);
    const result = buildCreateVaultResult(
      {
        ...createEmptyCreateVaultDraft([]),
        source: "import",
        displayName: "Ledger",
        importFileName: "Ledger-sevenzip.7z",
        importFilePath: "/home/me/Ledger-sevenzip.7z",
      },
      [],
    );
    act(() =>
      hook.result.current.createVault.onCreate(result, {
        vault: "a lantern on the far shore",
        archive: "the quiet river behind us",
      }),
    );
    const run = mocks.lifecycle.startCreatePipeline.mock.lastCall?.[1] as (
      job: string,
    ) => Promise<unknown>;
    await run("create-job");
    expect(mocks.vaultService.createVault).toHaveBeenCalledWith(
      expect.objectContaining({
        password: "a lantern on the far shore",
        importPackage: expect.objectContaining({
          kind: "seven_zip",
          archivePassword: "the quiet river behind us",
        }),
      }),
      "create-job",
    );
  });
});

describe("useVaultListScreen: what the import of a new vault asks", () => {
  type Screen = Awaited<ReturnType<typeof renderScreen>>;

  const BLOCKED = new RpcError(VAULT_ERROR_CODES.IMPORT_BLOCKED, "blocked", {
    count: 1,
    items: [{ path: "db", reason: "unsupported" }],
  });
  const LARGE = new RpcError(VAULT_ERROR_CODES.IMPORT_UNPACKS_LARGE, "large", {
    packed: 1_000,
    bytes: 2_000_000_000,
    files: 3,
  });

  /** Create `displayName` from an archive, and answer the hooks of that run. */
  function createFromArchive(hook: Screen, displayName: string) {
    const result = buildCreateVaultResult(
      {
        ...createEmptyCreateVaultDraft([]),
        source: "import",
        displayName,
        importFileName: `${displayName}.7z`,
        importFilePath: `/home/me/${displayName}.7z`,
      },
      [],
    );
    act(() =>
      hook.result.current.createVault.onCreate(result, { vault: "secret", archive: "key" }),
    );
    return mocks.createHooks[mocks.createHooks.length - 1];
  }

  const status = (hook: Screen, id: string) =>
    resolveVaultListStatus(
      hook.result.current.list.vaults.find((vault) => vault.id === id)!,
      hook.result.current.list.pipelineListStatus,
    );

  it("asks one question at a time, and the last run carries every answer", async () => {
    const hook = await renderScreen([]);
    const first = createFromArchive(hook, "Trip");
    act(() => expect(first.asks(BLOCKED)).toBe(true));
    expect(hook.result.current.importBlocked.report).toMatchObject({
      vaultName: "Trip",
      stage: "refused",
    });
    expect(status(hook, "trip")).toBe("creating");

    act(() => hook.result.current.importBlocked.onProceed());
    expect(hook.result.current.importBlocked.report).toBeNull();
    act(() => expect(mocks.createHooks[1].asks(LARGE)).toBe(true));
    expect(hook.result.current.importBlocked.report).toMatchObject({
      vaultName: "Trip",
      fileName: "Trip.7z",
      stage: "large",
    });

    act(() => hook.result.current.importBlocked.onProceed());
    const [vaultId, run] = mocks.lifecycle.startCreatePipeline.mock.lastCall!;
    expect(vaultId).toBe("trip");
    await (run as (job: string) => Promise<unknown>)("third-job");
    expect(mocks.vaultService.createVault).toHaveBeenLastCalledWith(
      expect.objectContaining({
        importPackage: expect.objectContaining({ leaveOut: true, allowLarge: true }),
      }),
      "third-job",
    );
  });

  it("drops the new vault's row when the person cancels", async () => {
    const hook = await renderScreen([]);
    const hooks = createFromArchive(hook, "Trip");
    act(() => void hooks.asks(LARGE));
    act(() => hook.result.current.importBlocked.onClose());
    expect(hook.result.current.importBlocked.report).toBeNull();
    expect(hook.result.current.list.vaults).toEqual([]);
    expect(mocks.createHooks).toHaveLength(1);
  });

  it("holds the question of a queued create until the one on screen is answered", async () => {
    const hook = await renderScreen([]);
    const trip = createFromArchive(hook, "Trip");
    const work = createFromArchive(hook, "Work");
    act(() => void trip.asks(BLOCKED));
    act(() => void work.asks(LARGE));
    expect(hook.result.current.importBlocked.report).toMatchObject({ vaultName: "Trip" });
    expect(status(hook, "work")).toBe("creating");

    act(() => hook.result.current.importBlocked.onClose());
    expect(hook.result.current.importBlocked.report).toMatchObject({ vaultName: "Work" });
    expect(hook.result.current.list.vaults.map((vault) => vault.id)).toEqual(["work"]);
  });

  it("shows the files each import left out, one window after the other", async () => {
    const hook = await renderScreen([]);
    const leftOut = (path: string) =>
      parseCreateEnding({ unreadable: { count: 1, items: [{ path, reason: "damaged" }] } });
    for (const name of ["Trip", "Work"]) {
      const hooks = createFromArchive(hook, name);
      act(() => hooks.onComplete(leftOut(`${name}/a.txt`)));
    }
    expect(hook.result.current.importBlocked.report).toMatchObject({ vaultName: "Trip" });
    act(() => hook.result.current.importBlocked.onClose());
    expect(hook.result.current.importBlocked.report).toMatchObject({ vaultName: "Work" });
    act(() => hook.result.current.importBlocked.onClose());
    expect(hook.result.current.importBlocked.report).toBeNull();
  });

  it("leaves an error that asks nothing to the toast", async () => {
    const hook = await renderScreen([]);
    const hooks = createFromArchive(hook, "Trip");
    act(() => expect(hooks.asks(new Error("disk full"))).toBe(false));
    expect(hook.result.current.importBlocked.report).toBeNull();
  });
});

describe("useVaultListScreen: an import into a vault", () => {
  it("shows the row importing, as work a quit waits for, until the import ends", async () => {
    const hook = await renderScreen([NOTES]);
    const { answer } = await startImport(hook);
    expect(hook.result.current.importInto.vault?.id).toBe("notes");
    const pipeline = hook.result.current.list.pipelineListStatus;
    expect(resolveVaultListStatus(NOTES, pipeline)).toBe("importing");
    expect(pipeline.importIntoVaultIds).toEqual(["notes"]);
    expect(pipeline.rowWork.get("notes")?.stop).toBe("ready");
    expect(mocks.publishRunningWork).toHaveBeenLastCalledWith(
      expect.objectContaining({ items: [expect.objectContaining({ key: "row:notes" })] }),
    );

    act(() => hook.result.current.list.onStopWork(NOTES));
    expect(mocks.jobs.stop).toHaveBeenCalledWith(expect.any(String), "user");

    const listsBefore = mocks.vaultService.listVaults.mock.calls.length;
    await act(async () =>
      answer.resolve(
        parseImportedInto({
          name: "Photos",
          imported: 2,
          unreadable: { count: 1, items: [{ path: "Photos/a.jpg", reason: "permission" }] },
        }),
      ),
    );
    expect(resolveVaultListStatus(NOTES, hook.result.current.list.pipelineListStatus)).toBe(
      "closed",
    );
    expect(hook.result.current.importInto.vault).toBeNull();
    expect(hook.result.current.toast.toast?.message).toContain("toast.import_into_done");
    expect(hook.result.current.importBlocked.report).toMatchObject({
      vaultName: "Notes",
      stage: "left_out",
    });
    expect(mocks.vaultService.listVaults.mock.calls.length).toBeGreaterThan(listsBefore);
  });

  it("names files a stop had already failed to read in a stopped window", async () => {
    const hook = await renderScreen([NOTES]);
    const { answer } = await startImport(hook);
    await act(async () =>
      answer.resolve(
        parseImportedInto({
          name: "Photos",
          imported: 1,
          stopped: true,
          notReached: 2,
          unreadable: { count: 1, items: [{ path: "Photos/a.jpg", reason: "permission" }] },
        }),
      ),
    );
    expect(hook.result.current.toast.toast?.message).toContain("toast.import_into_stopped");
    expect(hook.result.current.toast.toast?.message).toContain("toast.import_not_in");
    expect(hook.result.current.importBlocked.report).toMatchObject({
      vaultName: "Notes",
      stage: "stopped",
      notReached: 2,
      removed: false,
    });
  });

  it("marks a refused password in the open window, and says it in a toast once that closed", async () => {
    const hook = await renderScreen([NOTES]);
    const refused = new RpcError(VAULT_ERROR_CODES.WRONG_PASSWORD, "wrong password");
    const first = await startImport(hook);
    await act(async () => first.answer.reject(refused));
    expect(hook.result.current.importInto.vault?.id).toBe("notes");
    expect(hook.result.current.importInto.failure).toEqual({
      passwordError: "error.wrong_password",
      reason: null,
    });
    expect(hook.result.current.toast.toast).toBeNull();
    act(() => hook.result.current.importInto.onClearFailure());
    expect(hook.result.current.importInto.failure.passwordError).toBeNull();

    const second = await startImport(hook);
    act(() => hook.result.current.importInto.onClose());
    await act(async () => second.answer.reject(refused));
    expect(hook.result.current.importInto.vault).toBeNull();
    expect(hook.result.current.toast.toast?.message).toBe("error.wrong_password");
  });

  it("keeps a failed import's window open with the reason, and toasts it once that closed", async () => {
    const hook = await renderScreen([NOTES]);
    const failed = new RpcError("io_error", "io_error");
    const first = await startImport(hook);
    await act(async () => first.answer.reject(failed));
    expect(hook.result.current.importInto.vault?.id).toBe("notes");
    const { reason } = hook.result.current.importInto.failure;
    expect(reason).toBe("modal.data_folder_setup.error_io");
    expect(hook.result.current.toast.toast).toBeNull();

    // Opening it again starts with no reason from before.
    act(() => hook.result.current.importInto.onClose());
    const second = await startImport(hook);
    expect(hook.result.current.importInto.failure.reason).toBeNull();
    act(() => hook.result.current.importInto.onClose());
    await act(async () => second.answer.reject(failed));
    expect(hook.result.current.importInto.vault).toBeNull();
    expect(hook.result.current.toast.toast?.message).toBe(reason);
  });

  it("closes the window of a vault that is gone, and says so in a toast", async () => {
    const hook = await renderScreen([NOTES]);
    const run = await startImport(hook);
    await act(async () =>
      run.answer.reject(new RpcError(VAULT_ERROR_CODES.NOT_FOUND, "vault_not_found")),
    );
    expect(hook.result.current.importInto.vault).toBeNull();
    expect(hook.result.current.toast.toast?.message).toBe("error.vault_not_found");
  });

  it("asks about the walk's blocked items, and Import without them runs it again", async () => {
    const hook = await renderScreen([NOTES]);
    const { answer } = await startImport(hook);
    await act(async () =>
      answer.reject(
        new RpcError(VAULT_ERROR_CODES.IMPORT_BLOCKED, "blocked", {
          count: 1,
          items: [{ path: "Photos/db", reason: "permission" }],
        }),
      ),
    );
    expect(hook.result.current.importBlocked.report).toMatchObject({ stage: "refused" });
    expect(hook.result.current.importInto.asideForQuestion).toBe(true);

    const again = deferred<ImportedInto>();
    mocks.vaultService.importInto.mockReturnValueOnce(again.promise);
    act(() => hook.result.current.importBlocked.onProceed());
    expect(hook.result.current.importBlocked.report).toBeNull();
    expect(hook.result.current.importInto.asideForQuestion).toBe(false);
    expect(mocks.vaultService.importInto).toHaveBeenLastCalledWith(
      "notes",
      { password: "secret", source: "/home/a/Photos", leaveOut: true, backup: true },
      expect.any(String),
      expect.anything(),
    );

    // The walk comes before the unlock, so a wrong password shows only here.
    await act(async () =>
      again.reject(new RpcError(VAULT_ERROR_CODES.WRONG_PASSWORD, "wrong password")),
    );
    expect(hook.result.current.importInto.vault?.id).toBe("notes");
    expect(hook.result.current.importInto.failure.passwordError).toBe("error.wrong_password");
    expect(hook.result.current.toast.toast).toBeNull();
  });

  it("brings the window back when the question about blocked items is cancelled", async () => {
    const hook = await renderScreen([NOTES]);
    const { answer } = await startImport(hook);
    await act(async () =>
      answer.reject(
        new RpcError(VAULT_ERROR_CODES.IMPORT_BLOCKED, "blocked", {
          count: 1,
          whole: true,
          items: [{ path: "Photos", reason: "permission" }],
        }),
      ),
    );
    act(() => hook.result.current.importBlocked.onClose());
    expect(hook.result.current.importBlocked.report).toBeNull();
    expect(hook.result.current.importInto.vault?.id).toBe("notes");
    expect(hook.result.current.importInto.asideForQuestion).toBe(false);
    expect(mocks.vaultService.importInto).toHaveBeenCalledTimes(1);
  });

  it("shows its close's backup on the row and in Backups, and either Stop ends that zip", async () => {
    const hook = await renderScreen([NOTES]);
    const { events } = await startImport(hook);
    // Even if the import itself was stopped first, entering the backup phase
    // switches the row to Backing up… with its own Stop.
    act(() => hook.result.current.list.onStopWork(NOTES));
    act(() => events().onBackup({ bytesDone: 2, bytesTotal: 8, stoppable: true }));
    const pipeline = hook.result.current.list.pipelineListStatus;
    expect(resolveVaultListStatus(NOTES, pipeline)).toBe("backing_up");
    expect(pipeline.rowWork.get("notes")?.stop).toBe("ready");

    act(() => hook.result.current.list.onOpenBackups("notes"));
    expect(hook.result.current.backups.closeBackup).toMatchObject({
      vaultId: "notes",
      progress: { bytesDone: 2, bytesTotal: 8 },
    });
    act(() => hook.result.current.list.onStopWork(NOTES));
    await waitFor(() =>
      expect(mocks.lifecycleService.hurryClose).toHaveBeenCalledWith("notes", true),
    );
    expect(mocks.lifecycle.hurryRunningClose).not.toHaveBeenCalled();
  });
});

describe("useVaultListScreen: a change of a closed vault not locked normally", () => {
  const unclean: VaultListItem = { ...NOTES, uncleanClose: true };
  const row = (hook: Awaited<ReturnType<typeof renderScreen>>) =>
    hook.result.current.list.vaults.find((vault) => vault.id === "notes");

  it("reads the row again once a new Unlock effort settled it", async () => {
    const hook = await renderScreen([unclean]);
    mocks.securityService.changeKdf.mockResolvedValueOnce({ keyCopies: "done" });
    mocks.vaultService.listVaults.mockResolvedValue(listOf([NOTES]));
    act(() => {
      const kdf = { memoryMib: 128, passes: 4 };
      expect(hook.result.current.settings.kdfChange.change("notes", "secret", kdf)).toBe(true);
    });
    await waitFor(() => expect(row(hook)?.uncleanClose).toBeFalsy());
  });

  it("reads the row again once a new Storage settled it", async () => {
    const hook = await renderScreen([unclean]);
    const storage = { mode: "encrypted", plain_files: "whole" } as const;
    mocks.securityService.changeStorage.mockResolvedValueOnce({ storage });
    mocks.vaultService.listVaults.mockResolvedValue(listOf([NOTES]));
    act(() => {
      expect(hook.result.current.settings.storageChange.change("notes", "secret", storage)).toBe(
        true,
      );
    });
    await waitFor(() => expect(row(hook)?.uncleanClose).toBeFalsy());
  });
});

describe("useVaultListScreen: what the list says beyond its rows", () => {
  it("offers the wizard the names its vaults hold, then the ones core found elsewhere", async () => {
    const elsewhere = { id: "work", reason: "backups_folder" } as const;
    const hook = await renderScreen([NOTES], { takenNames: [elsewhere] });
    expect(hook.result.current.createVault.takenNames).toEqual([
      { id: "notes", reason: "vault", vault: NOTES.displayName },
      elsewhere,
    ]);
    expect(hook.result.current.list.lettersLost).toBe(false);
  });

  it("says when the drive lost the letters of some vault's folder", async () => {
    const hook = await renderScreen([NOTES], { lettersLost: true });
    expect(hook.result.current.list.lettersLost).toBe(true);
  });
});

describe("useVaultListScreen: groups that do not load", () => {
  it("lists the vaults with no groups, and says when a newer Upriv wrote them", async () => {
    mocks.groups.list.mockRejectedValueOnce(
      new RpcError(VAULT_ERROR_CODES.FILE_TOO_NEW, "file_too_new"),
    );
    const hook = await renderScreen([NOTES]);
    await waitFor(() => expect(hook.result.current.list.groupsUnavailable).toBe("too_new"));
    expect(hook.result.current.list.vaults.map((vault) => vault.id)).toEqual(["notes"]);
    expect(hook.result.current.createVault.groupsUnavailable).toBe(true);
    expect(hook.result.current.toast.toast).toBeNull();
  });

  it("toasts any other failure", async () => {
    mocks.groups.list.mockRejectedValueOnce(new RpcError("io_error", "io_error"));
    const hook = await renderScreen([NOTES]);
    await waitFor(() => expect(hook.result.current.list.groupsUnavailable).toBe("failed"));
    expect(hook.result.current.toast.toast).not.toBeNull();
  });
});

it("shows a waiting manual backup in Backups and on the row, with Cancel in both", async () => {
  const work = { ...NOTES, id: "work", displayName: "Work" };
  const first = deferred<never>();
  mocks.backupService.backUpNow.mockReset().mockReturnValueOnce(first.promise);
  const { result } = await renderScreen([NOTES, work]);
  act(() => result.current.list.onOpenBackups("notes"));
  act(() => result.current.backups.onBackUpNow());
  act(() => result.current.list.onOpenBackups("work"));
  for (const fromRow of [false, true]) {
    expect(result.current.backups.canBackUpNow).toBe(true);
    act(() => result.current.backups.onBackUpNow());
    expect(result.current.backups.backupJob).toMatchObject({ vaultId: "work", queued: true });
    expect(result.current.backups.canBackUpNow).toBe(false);
    const pipeline = result.current.list.pipelineListStatus;
    expect(vaultRowPresentation(work, pipeline)).toMatchObject({
      labelKey: "vault.status.queued",
      role: "cancel",
      click: "backups",
    });
    expect(vaultRowPresentation(NOTES, pipeline).role).toBe("stop");
    act(() =>
      fromRow ? result.current.list.onStopWork(work) : result.current.backups.onStopBackup(),
    );
    expect(result.current.backups.backupJob).toBeNull();
    expect(result.current.backups.canBackUpNow).toBe(true);
  }
  expect(mocks.jobs.stop).not.toHaveBeenCalled();
  expect(mocks.backupService.backUpNow).toHaveBeenCalledTimes(1);
  await act(async () => first.reject(new Error("failed")));
});

describe("useVaultListScreen: backups outside the data folder", () => {
  const notes = (hook: Awaited<ReturnType<typeof renderScreen>>) =>
    hook.result.current.list.vaults.find((vault) => vault.id === "notes");

  it("follows each close's answer on the row, with no reload", async () => {
    const hook = await renderScreen([NOTES]);
    const reads = mocks.vaultService.listVaults.mock.calls.length;
    act(() => mocks.lifecycleOptions.current.onOutsideBackups("notes", true));
    expect(notes(hook)?.outsideBackups).toBe(true);
    act(() => mocks.lifecycleOptions.current.onOutsideBackups("notes", false));
    expect(notes(hook)?.outsideBackups).toBe(false);
    expect(mocks.vaultService.listVaults.mock.calls.length).toBe(reads);
  });

  it("follows Back up now's answer on the row", async () => {
    mocks.backupService.backUpNow.mockResolvedValueOnce({
      backup: backupEntry("20260101000000"),
      switched: null,
      outsideBackups: true,
    });
    const hook = await renderScreen([NOTES]);
    // The read after the backup stays under way, so only the answer shows.
    mocks.vaultService.listVaults.mockReturnValue(new Promise(() => undefined));
    act(() => hook.result.current.list.onOpenBackups("notes"));
    act(() => hook.result.current.backups.onBackUpNow());
    await waitFor(() => expect(notes(hook)?.outsideBackups).toBe(true));
    expect(mocks.backupService.backUpNow).toHaveBeenCalledWith("notes", expect.any(String));
  });
});
