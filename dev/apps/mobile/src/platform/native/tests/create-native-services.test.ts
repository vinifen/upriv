import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DATA_FOLDER_ERROR_CODES,
  JOB_ERROR_CODES,
  ORDINARY_FILES,
  RpcError,
  createDefaultAppSettings,
  type Choice,
  type CreateVaultInput,
  type DataFolderChoice,
  type DataFolderListView,
  type DeviceGroups,
} from "@upriv/shared";

const HERE = "a".repeat(32);
const ROW = "content://com.android.externalstorage.documents/tree/1234-5678%3AUpriv";
const DOCUMENTS = "content://com.android.externalstorage.documents/tree/primary%3ADocuments";
const PICKED = "content://com.android.externalstorage.documents/tree/primary%3ADownload";
const RESOLVE = { initialSettings: { locale: "en" } };

const state = {
  /** What the bridge serves at the data folder root. */
  root: null as string | null,
  documentsGrant: DOCUMENTS as string | null,
  /** Trees that are away: the look at one mounted at the root fails. */
  away: new Set<string>(),
  /** A removal still writes in a storage-access folder: the root stays as it is. */
  removing: false,
  list: { groups: {}, inUse: null, defaultFolder: null, explicit: null } as DataFolderListView,
};

const ROW_FIRST = { order: [1, "default"] as Choice<DataFolderChoice>[] };
const DEFAULT_FIRST = { order: ["default", 1] as Choice<DataFolderChoice>[] };

/** This phone's group with the one row `ROW`, in `order`. */
function phoneGroups({ order }: typeof ROW_FIRST): DeviceGroups<DataFolderChoice> {
  return {
    [HERE]: {
      system: "android",
      order,
      next_number: 2,
      rows: [{ number: 1, name: "SD card", path: ROW }],
    },
  };
}

const rpc = vi.hoisted(() => ({
  rpcAppSettingsGet: vi.fn(),
  rpcDeviceRename: vi.fn(),
  rpcFolderPathPreview: vi.fn(),
  rpcFolderSession: vi.fn(),
  rpcAppSettingsSave: vi.fn(),
  rpcDataFolderApply: vi.fn(),
  rpcDataFolderBackupTrees: vi.fn(),
  rpcDataFolderDelete: vi.fn(),
  rpcDataFolderDeleteProbe: vi.fn(),
  rpcDataFolderGiveUp: vi.fn(),
  rpcDataFolderList: vi.fn(),
  rpcDataFolderReturned: vi.fn(),
  rpcDataFolderSearch: vi.fn(),
  rpcDataFolderStatus: vi.fn(),
  rpcDeviceInfo: vi.fn(),
  rpcDeviceTrees: vi.fn(),
  rpcDataFolderResolve: vi.fn(),
  rpcVaultExportToFolder: vi.fn(),
  rpcVaultImportProbe: vi.fn(),
  rpcVaultImportStore: vi.fn(),
  rpcVaultImportInto: vi.fn(),
  rpcVaultUnfinishedSweep: vi.fn(),
  rpcDataFolderExport: vi.fn(),
  rpcJobStatus: vi.fn(async () => null),
}));

const bridge = vi.hoisted(() => ({
  mountSafRoot: vi.fn(),
  checkSafRoot: vi.fn<(uri: string) => Promise<void>>(),
  unmountSafRoot: vi.fn(),
  mountTree: vi.fn((uri: string) => `/upriv-saf-tree/${uri.length}`),
  mountDocument: vi.fn(() => "/upriv-saf-tree/file"),
  unmountTree: vi.fn(() => true),
  checkTree: vi.fn(),
  safPersist: vi.fn(),
  safReleaseImportTree: vi.fn(),
  pickPhoneFolder: vi.fn<(initial?: string | null) => Promise<string | null>>(),
  pickPhoneFiles: vi.fn<(options: { multiple: boolean; copy: boolean }) => Promise<unknown>>(),
}));

vi.mock("@/lib/rpc", () => rpc);

vi.mock("@/platform/native/pickPhoneFolder", () => ({
  pickPhoneFolder: bridge.pickPhoneFolder,
}));

vi.mock("@/platform/native/pickPhoneFiles", () => ({
  pickPhoneFiles: bridge.pickPhoneFiles,
}));

vi.mock("@/platform/native/safDataFolder", () => ({
  isSafTreeUri: (path: string) => path.startsWith("content://"),
  safPersist: bridge.safPersist,
  safReleaseImportTree: bridge.safReleaseImportTree,
  safDocumentsGrant: () => state.documentsGrant,
  safDocumentsInitialUri: () => DOCUMENTS,
  mountSafRoot: (uri: string) => {
    bridge.mountSafRoot(uri);
    if (state.removing) throw new RpcError(DATA_FOLDER_ERROR_CODES.BUSY, "removing");
    state.root = uri;
  },
  checkSafRoot: bridge.checkSafRoot,
  unmountSafRoot: () => {
    bridge.unmountSafRoot();
    if (state.removing) throw new RpcError(DATA_FOLDER_ERROR_CODES.BUSY, "removing");
    state.root = null;
  },
  mountTree: bridge.mountTree,
  mountDocument: bridge.mountDocument,
  unmountTree: bridge.unmountTree,
  checkTree: bridge.checkTree,
}));

async function services() {
  vi.resetModules();
  const { createNativeServices } = await import("../createNativeServices");
  return createNativeServices();
}

beforeEach(() => {
  vi.clearAllMocks();
  state.root = null;
  state.documentsGrant = DOCUMENTS;
  state.away = new Set();
  state.removing = false;
  state.list = { groups: phoneGroups(ROW_FIRST), inUse: null, defaultFolder: null, explicit: null };
  bridge.checkSafRoot.mockImplementation(async (uri) => {
    if (state.away.has(uri)) throw new RpcError("data_folder_unreachable", "away");
  });
  rpc.rpcDeviceInfo.mockResolvedValue({ id: HERE, system: "android" });
  rpc.rpcDeviceTrees.mockResolvedValue([ROW]);
  rpc.rpcDataFolderList.mockImplementation(async () => state.list);
  rpc.rpcDataFolderResolve.mockResolvedValue({
    status: "found",
    rootPath: "/upriv-saf-root",
    source: "row",
    fileNotices: [],
    tooNew: [],
  });
  rpc.rpcDataFolderApply.mockResolvedValue({
    rootPath: "/upriv-saf-root",
    source: "row",
    switched: true,
    firstAway: null,
    ended: [],
  });
  rpc.rpcAppSettingsGet.mockResolvedValue({
    settings: createDefaultAppSettings(),
    rootPath: "/upriv-saf-root",
    onDisk: true,
    deviceRegistry: {},
  });
  rpc.rpcAppSettingsSave.mockResolvedValue({
    wrote: true,
    unchangedVaults: [],
    unchangedNames: [],
  });
  rpc.rpcDataFolderStatus.mockResolvedValue({ state: "ok", content: "valid", details: null });
  rpc.rpcDataFolderSearch.mockResolvedValue({ found: null, switch: null, ended: [] });
});

describe("deleting a data folder on the phone", () => {
  const request = {
    confirmation: "target-id",
    row: null,
    mode: "keys",
    outsideBackups: false,
    job: "delete",
  } as const;
  it("refuses Default when a row owns the root", async () => {
    const { dataFolder } = await services();
    await dataFolder.resolve(RESOLVE);
    for (const attempt of [
      () => dataFolder.deleteProbe(null),
      () => dataFolder.deleteDataFolder(request),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: DATA_FOLDER_ERROR_CODES.UNAVAILABLE });
    }
    expect(state.root).toBe(ROW);
    expect(rpc.rpcDataFolderDeleteProbe).not.toHaveBeenCalled();
    expect(rpc.rpcDataFolderDelete).not.toHaveBeenCalled();
  });
  it("temporarily mounts Documents at setup and restores the root even on failure", async () => {
    const { dataFolder } = await services();
    rpc.rpcDataFolderDeleteProbe.mockImplementationOnce(async () => {
      expect(state.root).toBe(DOCUMENTS);
      return { inUse: false };
    });
    await dataFolder.deleteProbe(null);
    expect(state.root).toBeNull();
    rpc.rpcDataFolderDelete.mockRejectedValueOnce(new Error("busy"));
    await expect(dataFolder.deleteDataFolder(request)).rejects.toThrow("busy");
    expect(state.root).toBeNull();
    expect(rpc.rpcDataFolderBackupTrees).not.toHaveBeenCalled();
  });
  it("mounts outside trees before deletion and refreshes references before releasing a deleted row", async () => {
    const { dataFolder } = await services();
    await dataFolder.resolve(RESOLVE);
    vi.clearAllMocks();
    rpc.rpcDataFolderBackupTrees.mockResolvedValueOnce([PICKED, "/local"]);
    rpc.rpcDataFolderDelete.mockResolvedValueOnce({
      inUse: true,
      outsideKept: false,
      plainKept: 0,
    });
    rpc.rpcDeviceTrees.mockResolvedValueOnce([]);
    await dataFolder.deleteDataFolder({ ...request, row: 1, rowPath: ROW, outsideBackups: true });
    expect(rpc.rpcDataFolderBackupTrees).toHaveBeenCalledWith(1);
    expect(bridge.mountTree.mock.calls).toEqual([[ROW], [PICKED]]);
    expect(bridge.safReleaseImportTree).toHaveBeenCalledWith(ROW);
    const order = [
      bridge.mountTree,
      rpc.rpcDataFolderDelete,
      bridge.unmountSafRoot,
      rpc.rpcDeviceTrees,
      bridge.unmountTree,
      bridge.safReleaseImportTree,
    ].map((fn) => fn.mock.invocationCallOrder.at(-1));
    expect(order).not.toContain(undefined);
    expect(order).toEqual([...order].sort((a, b) => a! - b!));
  });
});

describe("the phone's data folder", () => {
  it("keeps what the root serves, and core's refusal, while a removal still writes", async () => {
    state.list = { ...state.list, groups: phoneGroups(DEFAULT_FIRST) };
    const { dataFolder } = await services();
    await dataFolder.resolve(RESOLVE);
    expect(state.root).toBe(DOCUMENTS);

    state.removing = true;
    state.list = { ...state.list, groups: phoneGroups(ROW_FIRST) };
    // Default's grant is Documents, and the data folder is the Upriv folder in it.
    await expect(dataFolder.resolve(RESOLVE)).resolves.toMatchObject({
      status: "found",
      rootPath: `${DOCUMENTS}/document/primary%3ADocuments%2FUpriv`,
    });
    expect(state.root).toBe(DOCUMENTS);

    rpc.rpcDataFolderApply.mockRejectedValueOnce(
      new RpcError(DATA_FOLDER_ERROR_CODES.BUSY, "a removal still writes"),
    );
    const changes = { groups: { [HERE]: ROW_FIRST } };
    await expect(
      dataFolder.apply({ changes, initialSettings: { locale: "en" } }),
    ).rejects.toMatchObject({
      code: DATA_FOLDER_ERROR_CODES.BUSY,
    });
    expect(state.root).toBe(DOCUMENTS);
  });

  it("mounts the first row of the list at the data folder root, and shows its tree", async () => {
    const { dataFolder } = await services();
    await expect(dataFolder.resolve(RESOLVE)).resolves.toEqual({
      status: "found",
      rootPath: ROW,
      source: "row",
      fileNotices: [],
      tooNew: [],
    });
    expect(state.root).toBe(ROW);
    // Every row of this phone is reached at its tree's root.
    expect(bridge.mountTree).toHaveBeenCalledWith(ROW);
    expect(rpc.rpcDataFolderResolve).toHaveBeenCalledWith(RESOLVE);
  });

  it("hands the notices to their feed and the newer files to their store", async () => {
    const notice = {
      kind: "quarantined",
      file: "groups",
      renamedTo: "vault_groups.toml.corrupt.x",
    };
    const newer = { file: "app_settings", formatVersion: 2, readsUpTo: 1 };
    rpc.rpcDataFolderResolve.mockResolvedValue({
      status: "found",
      rootPath: "/upriv-saf-root",
      source: "row",
      fileNotices: [notice],
      tooNew: [newer],
    });
    const { dataFolder, fileNotices, tooNew } = await services();
    const seen: unknown[] = [];
    fileNotices.subscribe((notices) => seen.push(...notices));
    await dataFolder.resolve(RESOLVE);
    expect(seen).toEqual([notice]);
    expect(tooNew.get()).toEqual([newer]);
  });

  it("mounts Default's Documents grant, and nothing without one", async () => {
    state.list = { ...state.list, groups: phoneGroups(DEFAULT_FIRST) };
    const { dataFolder } = await services();
    await dataFolder.resolve(RESOLVE);
    expect(state.root).toBe(DOCUMENTS);

    state.documentsGrant = null;
    await dataFolder.resolve(RESOLVE);
    expect(state.root).toBeNull();
  });

  it("mounts the one this run opened, wherever it is in the list", async () => {
    state.list = { ...state.list, inUse: "default" };
    const { dataFolder } = await services();
    await dataFolder.resolve(RESOLVE);
    expect(state.root).toBe(DOCUMENTS);
  });

  it("asks nothing of a drive at a resolve: core reports the row that is away", async () => {
    state.away.add(ROW);
    rpc.rpcDataFolderResolve.mockResolvedValue({
      status: "choice_failed",
      choice: { kind: "row", number: 1, place: 1, name: "SD card", path: "/mnt/SD-card" },
      reason: "missing",
      ended: [],
      fileNotices: [],
      tooNew: [],
    });
    const { dataFolder } = await services();
    await expect(dataFolder.resolve(RESOLVE)).resolves.toMatchObject({ status: "choice_failed" });
    expect(bridge.checkSafRoot).not.toHaveBeenCalled();
    expect(state.root).toBe(ROW);
  });

  it("passes the active root and the label it read back on rename", async () => {
    const label = { system: "android" as const, number: 2 };
    const changed = { [HERE]: { ...label, name: "Work" } };
    rpc.rpcAppSettingsGet.mockResolvedValueOnce({
      settings: createDefaultAppSettings(),
      rootPath: ROW,
      onDisk: true,
      activation: "A",
      deviceRegistry: { [HERE]: label },
    });
    rpc.rpcDeviceRename.mockResolvedValueOnce(changed);
    const { appSettings } = await services();
    const loaded = await appSettings.load();
    const edit = {
      activation: loaded.activation!,
      id: HERE,
      expected: loaded.deviceRegistry[HERE],
      name: "Work",
      feature: null,
    };
    await expect(appSettings.renameDevice!(edit)).resolves.toEqual(changed);
    expect(rpc.rpcDeviceRename).toHaveBeenCalledWith({ ...edit, activation: "A", expected: label });
  });

  it("reads the settings of the first data folder of the list", async () => {
    const { appSettings } = await services();
    await appSettings.load();
    expect(state.root).toBe(ROW);
  });

  it("applies a row by mounting its tree first", async () => {
    state.list = { ...state.list, groups: phoneGroups(DEFAULT_FIRST) };
    const { dataFolder } = await services();
    await dataFolder.resolve(RESOLVE);
    const changes = { groups: { [HERE]: ROW_FIRST } };

    await expect(
      dataFolder.apply({ changes, initialSettings: { locale: "en" } }),
    ).resolves.toMatchObject({
      rootPath: ROW,
      switched: true,
    });
    expect(bridge.safPersist).toHaveBeenCalledWith(ROW);
    expect(state.root).toBe(ROW);
    expect(rpc.rpcDataFolderApply).toHaveBeenCalledWith(expect.objectContaining({ changes }));
  });

  it("records the folder core bound after an apply with no bridge call", async () => {
    state.list = { ...state.list, groups: phoneGroups(DEFAULT_FIRST) };
    const { dataFolder } = await services();
    await dataFolder.resolve(RESOLVE);
    const landed = `${ROW}/document/1234-5678%3AUpriv%2FUpriv`;
    rpc.rpcDataFolderApply.mockImplementationOnce(async () => {
      // Core landed on the Upriv folder in the picked tree and saved its address.
      state.list = {
        ...state.list,
        groups: {
          [HERE]: {
            ...phoneGroups(ROW_FIRST)[HERE],
            rows: [{ number: 1, name: "SD card", path: landed }],
          },
        },
      };
      return { rootPath: "/upriv-saf-root", source: "row", switched: true, ended: [] };
    });
    await dataFolder.apply({
      changes: { groups: { [HERE]: ROW_FIRST } },
      initialSettings: { locale: "en" },
    });
    const mounts = bridge.mountSafRoot.mock.calls.length;
    const { mountedDataFolder } = await import("../phoneDataFolder");
    expect(mountedDataFolder()).toEqual({ kind: "row", tree: landed });
    await dataFolder.resolve(RESOLVE);
    expect(bridge.mountSafRoot.mock.calls.length).toBe(mounts);
  });

  it("keeps the new folder when recording it fails after core switched", async () => {
    state.list = { ...state.list, groups: phoneGroups(DEFAULT_FIRST) };
    const { dataFolder } = await services();
    await dataFolder.resolve(RESOLVE);
    rpc.rpcDataFolderApply.mockImplementationOnce(async () => {
      rpc.rpcDataFolderList.mockRejectedValueOnce(new RpcError("io_error", "unreadable"));
      return { rootPath: "/upriv-saf-root", source: "row", switched: true, ended: [] };
    });
    await dataFolder.apply({
      changes: { groups: { [HERE]: ROW_FIRST } },
      initialSettings: { locale: "en" },
    });
    expect(state.root).toBe(ROW);
  });

  it("binds the tree of each row it changes before core lands it", async () => {
    const { dataFolder } = await services();
    await dataFolder.apply({
      changes: {
        groups: {
          [HERE]: { rows: [{ number: 2, name: "", path: PICKED }], order: ["default", 2] },
        },
      },
      initialSettings: { locale: "en" },
    });
    expect(bridge.mountTree).toHaveBeenCalledWith(PICKED);
  });

  it("puts the previous folder back when the apply fails", async () => {
    state.list = { ...state.list, groups: phoneGroups(DEFAULT_FIRST) };
    rpc.rpcDataFolderApply.mockRejectedValueOnce(new RpcError("io_error", "unreadable"));
    const { dataFolder } = await services();
    await dataFolder.resolve(RESOLVE);

    await expect(
      dataFolder.apply({
        changes: { groups: { [HERE]: ROW_FIRST } },
        initialSettings: { locale: "en" },
      }),
    ).rejects.toMatchObject({ code: "io_error" });
    expect(state.root).toBe(DOCUMENTS);
  });

  it("keeps the data folder in use mounted when the row put first is away", async () => {
    state.list = { ...state.list, groups: phoneGroups(DEFAULT_FIRST), inUse: "default" };
    state.away.add(ROW);
    const firstAway = {
      choice: { kind: "row", number: 1, place: 1, name: "SD card", path: "/mnt/SD-card" },
      reason: "missing",
    };
    rpc.rpcDataFolderApply.mockImplementationOnce(async () => {
      expect(state.root).toBe(DOCUMENTS);
      return {
        rootPath: "/upriv-saf-root",
        source: "default",
        switched: false,
        firstAway,
        ended: [],
      };
    });
    const { dataFolder } = await services();
    await dataFolder.resolve(RESOLVE);
    await expect(
      dataFolder.apply({
        changes: { groups: { [HERE]: ROW_FIRST } },
        initialSettings: { locale: "en" },
      }),
    ).resolves.toMatchObject({ switched: false, firstAway });
    expect(state.root).toBe(DOCUMENTS);
  });

  it("lets go of a data folder given up, once core did", async () => {
    const { dataFolder } = await services();
    await dataFolder.resolve(RESOLVE);
    const given = { choice: { kind: "row", number: 1 }, ended: [] };
    rpc.rpcDataFolderGiveUp.mockImplementationOnce(async () => {
      expect(state.root).toBe(ROW);
      return given;
    });
    await expect(dataFolder.giveUp()).resolves.toBe(given);
    expect(state.root).toBeNull();
  });

  it("sends no apply to core once it was given up, whatever its drive answers", async () => {
    for (const late of [undefined, new RpcError("data_folder_unreachable", "away")]) {
      const { dataFolder } = await services();
      rpc.rpcDataFolderGiveUp.mockResolvedValueOnce({ choice: null, ended: [] });
      let answers: () => void = () => {};
      bridge.checkSafRoot.mockReturnValueOnce(
        new Promise((done, failed) => (answers = () => (late ? failed(late) : done()))),
      );
      const open = (choice: "default" | 1) =>
        dataFolder.apply({
          changes: { groups: {} },
          open: choice,
          initialSettings: { locale: "en" },
        });
      const first = open(1);
      await vi.waitFor(() => expect(state.root).toBe(ROW));
      await dataFolder.giveUp();

      // Another one opens before the first drive answers.
      await open("default");
      answers();
      await expect(first).rejects.toMatchObject({ code: DATA_FOLDER_ERROR_CODES.UNAVAILABLE });
      expect(rpc.rpcDataFolderApply).toHaveBeenCalledTimes(1);
      expect(state.root).toBe(DOCUMENTS);
      rpc.rpcDataFolderApply.mockClear();
    }
  });

  it("opens a choice for this run at the data folder root", async () => {
    state.list = { ...state.list, inUse: 1 };
    const { dataFolder } = await services();
    await dataFolder.resolve(RESOLVE);
    const request = {
      changes: { groups: {} },
      open: "default" as const,
      initialSettings: { locale: "en" },
    };
    await dataFolder.apply(request);
    expect(state.root).toBe(DOCUMENTS);
    expect(rpc.rpcDataFolderApply).toHaveBeenCalledWith(expect.objectContaining(request));
  });

  it("looks once for a data folder that came back", async () => {
    const answer = { choice: { kind: "fixed", choice: "default" }, waiting: false };
    rpc.rpcDataFolderReturned.mockResolvedValueOnce(answer);
    const { dataFolder } = await services();
    await expect(dataFolder.returned()).resolves.toEqual(answer);
  });

  it("asks for Documents once when Default has no grant yet", async () => {
    state.documentsGrant = null;
    bridge.pickPhoneFolder.mockResolvedValueOnce(DOCUMENTS);
    const { dataFolder } = await services();

    await dataFolder.apply({
      changes: { groups: { [HERE]: DEFAULT_FIRST } },
      initialSettings: { locale: "en" },
    });
    expect(bridge.pickPhoneFolder).toHaveBeenCalledWith(DOCUMENTS);
    expect(bridge.safPersist).toHaveBeenCalledWith(DOCUMENTS);
    expect(state.root).toBe(DOCUMENTS);
  });

  it("stops quietly when Documents is not confirmed, and refuses another folder", async () => {
    state.documentsGrant = null;
    const { dataFolder } = await services();
    const request = {
      changes: { groups: { [HERE]: DEFAULT_FIRST } },
      initialSettings: { locale: "en" },
    };

    bridge.pickPhoneFolder.mockResolvedValueOnce(null);
    await expect(dataFolder.apply(request)).rejects.toMatchObject({
      code: JOB_ERROR_CODES.STOPPED,
    });

    bridge.pickPhoneFolder.mockResolvedValueOnce(PICKED);
    await expect(dataFolder.apply(request)).rejects.toMatchObject({
      code: "documents_grant_rejected",
    });
    expect(rpc.rpcDataFolderApply).not.toHaveBeenCalled();
  });

  it("searches with every row at its tree and Default at the root", async () => {
    const { dataFolder } = await services();
    await dataFolder.search("job-1");
    expect(bridge.mountTree).toHaveBeenCalledWith(ROW);
    expect(state.root).toBe(DOCUMENTS);
    expect(rpc.rpcDataFolderSearch).toHaveBeenCalledWith("job-1");
  });

  it("serves the row again once a search finds it answers", async () => {
    const row = {
      kind: "row" as const,
      number: 1,
      place: 1,
      name: "SD card",
      path: "/mnt/SD-card",
    };
    const { dataFolder } = await services();
    await dataFolder.resolve(RESOLVE);
    expect(state.root).toBe(ROW);

    // The row stopped answering while Upriv ran; the search checks Default at the root.
    rpc.rpcDataFolderSearch.mockResolvedValue({ found: row, switch: null, ended: [] });
    await dataFolder.search("job-1");
    expect(state.root).toBe(DOCUMENTS);

    // The row answers again: the resolve after the search serves it.
    await dataFolder.resolve(RESOLVE);
    expect(state.root).toBe(ROW);
  });

  it("leaves the root empty for a search with no Documents grant", async () => {
    const { dataFolder } = await services();
    await dataFolder.resolve(RESOLVE);
    state.documentsGrant = null;
    await dataFolder.search("job-1");
    expect(state.root).toBeNull();
    await dataFolder.resolve(RESOLVE);
    expect(state.root).toBe(ROW);
  });

  it("does not check Default while a row is the data folder", async () => {
    const { dataFolder } = await services();
    await dataFolder.resolve(RESOLVE);
    await expect(dataFolder.status(null)).resolves.toEqual({
      state: "ok",
      content: null,
      details: null,
    });
    expect(rpc.rpcDataFolderStatus).not.toHaveBeenCalled();
  });

  it("checks a row at its tree's root", async () => {
    const { dataFolder } = await services();
    await dataFolder.status(ROW);
    expect(bridge.mountTree).toHaveBeenCalledWith(ROW);
    expect(rpc.rpcDataFolderStatus).toHaveBeenCalledWith(ROW);
  });
});

describe("a new vault from what was picked", () => {
  const VAULT = { ...ORDINARY_FILES, layout: "store" as const };
  /** The create of a finished window that copies the vault at `archivePath`. */
  const copyOf = (archivePath: string, name?: string) =>
    ({ importPackage: { kind: "store", archivePath, name } }) as unknown as CreateVaultInput;

  it("holds a folder from its pick, looks into it, and copies its vault at its tree's root", async () => {
    const { createVault, vault } = await services();
    bridge.pickPhoneFolder.mockResolvedValueOnce(PICKED);
    const chosen = await createVault.selectImportFolder?.();
    expect(chosen).toEqual({ path: PICKED, fileName: "Download" });

    rpc.rpcVaultImportProbe.mockResolvedValueOnce(VAULT);
    await expect(
      createVault.readImportPackageSettings(
        { path: PICKED, fileName: "Download", kind: "file", shape: "directory" },
        "job-look",
      ),
    ).resolves.toEqual(VAULT);
    const archivePath = bridge.mountTree.mock.results.at(-1)?.value;
    expect(rpc.rpcVaultImportProbe).toHaveBeenCalledWith({
      kind: "folder",
      archivePath,
      name: "Download",
      job: "job-look",
    });

    await vault.createVault(copyOf(PICKED, "Download"), "job-copy");
    expect(rpc.rpcVaultImportStore).toHaveBeenCalledWith(
      copyOf(archivePath, "Download"),
      "job-copy",
    );
    expect(bridge.safReleaseImportTree).not.toHaveBeenCalled();

    const { releasePendingImport } = await import("../contentTreeImport");
    releasePendingImport(PICKED);
    expect(bridge.safReleaseImportTree).toHaveBeenCalledExactlyOnceWith(PICKED);
  });

  it("looks into a .zip and copies its vault at its own path", async () => {
    const zip = "/data/user/0/app/cache/picked/notes.zip";
    const { createVault, vault } = await services();
    bridge.pickPhoneFiles.mockResolvedValueOnce([
      { uri: `file://${zip}`, name: "notes.zip", size: 9 },
    ]);
    expect(await createVault.selectImportPackageForProbe()).toEqual({
      path: zip,
      fileName: "notes.zip",
    });
    expect(bridge.pickPhoneFiles).toHaveBeenCalledWith({ multiple: false, copy: true });
    rpc.rpcVaultImportProbe.mockResolvedValueOnce(VAULT);
    await createVault.readImportPackageSettings(
      { path: zip, fileName: "notes.zip", kind: "file", shape: "file" },
      "job-look",
    );
    expect(rpc.rpcVaultImportProbe).toHaveBeenCalledWith({ kind: "zip", archivePath: zip });
    await vault.createVault(copyOf(zip), "job-copy");
    expect(rpc.rpcVaultImportStore).toHaveBeenCalledWith(copyOf(zip), "job-copy");
    expect(bridge.mountTree).not.toHaveBeenCalled();
  });
});

describe("an import into a vault from what was picked", () => {
  const FILE = "content://com.cloud.docs/document/9";

  it("lists several picked files where they are, with nothing copied, and a folder by its name", async () => {
    bridge.pickPhoneFiles.mockResolvedValueOnce([
      { uri: FILE, name: "Trip.pdf", size: -1 },
      { uri: `${FILE}0`, name: "b.pdf", size: 3 },
    ]);
    const { vault } = await services();
    await expect(vault.pickImportItems("file", "Import files")).resolves.toEqual([
      { path: FILE, name: "Trip.pdf", kind: "file" },
      { path: `${FILE}0`, name: "b.pdf", kind: "file" },
    ]);
    expect(bridge.pickPhoneFiles).toHaveBeenCalledWith({ multiple: true, copy: false });

    bridge.pickPhoneFolder.mockResolvedValueOnce(PICKED);
    const [folder, ...rest] = await vault.pickImportItems("folder", "Import folder");
    expect(folder).toMatchObject({ path: PICKED, kind: "folder" });
    expect(rest).toEqual([]);

    bridge.pickPhoneFiles.mockResolvedValueOnce(null);
    await expect(vault.pickImportItems("file", "Import files")).resolves.toEqual([]);
    bridge.pickPhoneFolder.mockResolvedValueOnce(null);
    await expect(vault.pickImportItems("folder", "Import folder")).resolves.toEqual([]);
  });

  it("gives core each item where it is read, and lets go of both once the import ends", async () => {
    const answer = { names: ["Trip.pdf", "Camera"] };
    rpc.rpcVaultImportInto.mockResolvedValueOnce(answer);
    const { vault } = await services();
    const input = {
      password: "pw",
      items: [
        { path: FILE, name: "Trip.pdf", kind: "file" as const },
        { path: PICKED, name: "Camera", kind: "folder" as const },
      ],
      leaveOut: false,
      backup: false,
    };
    const events = { onBackup: vi.fn() };
    await expect(vault.importInto("notes", input, "job-1", events)).resolves.toBe(answer);
    expect(rpc.rpcVaultImportInto).toHaveBeenCalledWith(
      "notes",
      input,
      ["/upriv-saf-tree/file", `/upriv-saf-tree/${PICKED.length}`],
      "job-1",
    );
    // What does not answer is for core to name: nothing is looked at first.
    expect(bridge.checkTree).not.toHaveBeenCalled();
    expect(bridge.unmountTree.mock.calls).toEqual([[FILE], [PICKED]]);
    expect(bridge.safReleaseImportTree).toHaveBeenCalledExactlyOnceWith(PICKED);
  });
});

describe("the phone's exports", () => {
  const INCLUDE = { backups: "none" as const, logs: false };
  const exportsInto = () =>
    rpc.rpcDataFolderExport.mockImplementation(async (_row: number | null, dir: string) => ({
      path: `${dir}/copy.zip`,
      size: 1,
    }));

  it("copies a row's data folder from its tree into the picked tree's root", async () => {
    exportsInto();
    const { dataFolderExport } = await services();
    const written = await dataFolderExport?.exportTo(1, PICKED, "copy", INCLUDE, "job-1");
    expect(bridge.mountTree).toHaveBeenCalledWith(ROW);
    expect(bridge.checkTree).toHaveBeenCalledWith(PICKED);
    const picked = bridge.mountTree.mock.results.at(-1)?.value;
    expect(rpc.rpcDataFolderExport).toHaveBeenCalledWith(1, picked, "copy", INCLUDE, "job-1");
    expect(written?.path).toBe(`${picked}/copy.zip`);
  });

  it("copies Default from the Documents grant and gives the root back", async () => {
    exportsInto();
    const { dataFolderExport } = await services();
    await dataFolderExport?.exportTo(null, PICKED, "copy", INCLUDE, "job-1");
    expect(bridge.mountSafRoot).toHaveBeenCalledWith(DOCUMENTS);
    expect(rpc.rpcDataFolderExport).toHaveBeenCalledWith(
      null,
      expect.any(String),
      "copy",
      INCLUDE,
      "job-1",
    );
    expect(state.root).toBeNull();
  });

  it("refuses Default while a row serves the data folder root", async () => {
    const { dataFolder, dataFolderExport } = await services();
    await dataFolder.resolve(RESOLVE);
    await expect(
      dataFolderExport?.exportTo(null, PICKED, "copy", INCLUDE, "job-1"),
    ).rejects.toMatchObject({ code: DATA_FOLDER_ERROR_CODES.UNAVAILABLE });
    expect(rpc.rpcDataFolderExport).not.toHaveBeenCalled();
  });

  it("reports unverified partials without mounting a picked tree", async () => {
    const result = { needsReview: true, removedVaults: ["notes"], unconfirmedBackups: ["copy"] };
    rpc.rpcVaultUnfinishedSweep.mockResolvedValueOnce(result);
    const { vault } = await services();
    await expect(vault.sweepUnfinished()).resolves.toEqual(result);
    expect(bridge.mountTree).not.toHaveBeenCalled();
    expect(rpc.rpcVaultUnfinishedSweep).toHaveBeenCalledTimes(1);
  });
});
