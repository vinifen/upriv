/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DATA_FOLDER_ERROR_CODES,
  RpcError,
  createDefaultAppSettings,
  formatDataFolderDeletedToast,
  formatDataFolderDeleteError,
  type DataFolderApplied,
  type DataFolderApplyRequest,
  type DataFolderDeleteOutcome,
  type DataFolderDeleteProbe,
  type DataFolderDeleteRequest,
  type DataFolderListView,
  type DataFolderSearchResult,
  type DataFolderStatus,
  type JobProgress,
} from "@upriv/shared";
import {
  DataFolderDeleteProvider,
  useDataFolderDelete,
  type StagedDataFolderDelete,
} from "@upriv/shared/react";
import { pressMoreOptions } from "@/lib/tests/pressMoreOptions";
import { DataFolderDeletePanel } from "../DataFolderDeletePanel";
import { DataFolderDeletingScreen } from "../DataFolderDeletingScreen";
import { DataFolderModal } from "../DataFolderModal";
import { DataFolderSetupModal } from "../DataFolderSetupModal";

const HERE = "a".repeat(32);
const OTHER_DEVICE = "b".repeat(32);

const mocks = vi.hoisted(() => ({
  deleteProbe:
    vi.fn<(row: number | null, rowPath?: string | null) => Promise<DataFolderDeleteProbe>>(),
  deleteDataFolder: vi.fn<(req: DataFolderDeleteRequest) => Promise<DataFolderDeleteOutcome>>(),
  list: vi.fn<() => Promise<DataFolderListView>>(),
  status: vi.fn<(path: string | null) => Promise<DataFolderStatus>>(),
  apply: vi.fn<(request: DataFolderApplyRequest) => Promise<DataFolderApplied>>(),
  search: vi.fn<(job: string) => Promise<DataFolderSearchResult>>(),
  jobStatus: vi.fn<(job: string) => Promise<JobProgress | null>>(),
  jobHurry: vi.fn<(job: string) => Promise<boolean>>(),
  jobStop: vi.fn<(job: string) => Promise<void>>(),
}));

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    locale: "en",
  }),
}));

vi.mock("@/lib/appVersion", () => ({
  getAppVersion: async () => ({ distribution: "portable" }),
  getSessionAppVersion: () => null,
}));

const appSettingsStub = {
  settings: createDefaultAppSettings(),
  patchSettings: vi.fn(async () => true),
  adoptDataFolder: vi.fn(),
};

vi.mock("../../settings/AppSettingsContext", () => ({
  useAppSettingsContext: () => appSettingsStub,
}));

vi.mock("@/platform/services", async () => {
  const { backupServiceStub } = await import("@/lib/tests/backupStubs");
  const backups = backupServiceStub();
  const dataFolder = {
    resolve: async () => {
      throw new Error("unused");
    },
    list: () => mocks.list(),
    size: async () => 0,
    quarantinedFiles: async () => [],
    status: (path: string | null) => mocks.status(path),
    apply: (request: DataFolderApplyRequest) => mocks.apply(request),
    search: (job: string) => mocks.search(job),
    deleteProbe: (row: number | null, rowPath?: string | null) => mocks.deleteProbe(row, rowPath),
    deleteDataFolder: (req: DataFolderDeleteRequest) => mocks.deleteDataFolder(req),
    suggestedPath: async () => "",
    pickFolder: async () => null,
  };
  const jobs = {
    status: (job: string) => mocks.jobStatus(job),
    stop: (job: string) => mocks.jobStop(job),
    skipBackup: async () => false,
    hurry: (job: string) => mocks.jobHurry(job),
  };
  const device = { info: async () => ({ id: HERE, system: "linux" as const }) };
  return {
    useBackupService: () => backups,
    useDataFolderService: () => dataFolder,
    useJobService: () => jobs,
    useDeviceService: () => device,
    useTooNew: () => [],
  };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function baseProbe(overrides: Partial<DataFolderDeleteProbe> = {}): DataFolderDeleteProbe {
  return {
    name: "BackupDrive",
    vaults: 2,
    inUse: false,
    recorded: null,
    confirmation: "target-id",
    rowPath: null,
    recordedOutsideBackups: false,
    hasOutsideBackups: true,
    tooNew: false,
    plainKept: [],
    devices: { [OTHER_DEVICE]: { system: "windows", number: 1, name: "Desk" } },
    ...overrides,
  };
}

function makeProviderHarness(children: ReactNode) {
  const holdRelease = vi.fn();
  const holdIntegrityReports = vi.fn(() => holdRelease);
  const leaveDeletedDataFolder = vi.fn();
  const onToast = vi.fn();
  const t = (key: string, params?: Record<string, string | number>) =>
    params ? `${key}:${JSON.stringify(params)}` : key;

  const dataFolderService = {
    resolve: async () => {
      throw new Error("unused");
    },
    list: () => mocks.list(),
    size: async () => 0,
    quarantinedFiles: async () => [],
    status: (path: string | null) => mocks.status(path),
    apply: (request: DataFolderApplyRequest) => mocks.apply(request),
    search: (job: string) => mocks.search(job),
    deleteProbe: (row: number | null, rowPath?: string | null) => mocks.deleteProbe(row, rowPath),
    deleteDataFolder: (req: DataFolderDeleteRequest) => mocks.deleteDataFolder(req),
    suggestedPath: async () => "",
    pickFolder: async () => null,
  };
  const jobs = {
    status: (job: string) => mocks.jobStatus(job),
    stop: (job: string) => mocks.jobStop(job),
    skipBackup: async () => false,
    hurry: (job: string) => mocks.jobHurry(job),
  };

  render(
    createElement(DataFolderDeleteProvider, {
      dataFolderService,
      jobs,
      holdIntegrityReports,
      leaveDeletedDataFolder,
      onToast,
      formatOutcomeToast: (outcome) => formatDataFolderDeletedToast(outcome, t),
      formatErrorToast: (error) => formatDataFolderDeleteError(error, t) ?? "error.unexpected",
      children: createElement("div", null, children, createElement(DataFolderDeletingScreen)),
    }),
  );
  return { holdRelease, holdIntegrityReports, leaveDeletedDataFolder, onToast };
}

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

/** Chooses `action`, under More options of the ⋯ menu of the row `name`. */
function chooseMore(name: string, action: string) {
  fireEvent.click(screen.getByRole("button", { name: `action.row_options:{"name":"${name}"}` }));
  pressMoreOptions();
  fireEvent.click(screen.getByText(action));
}

describe("DataFolderDeletePanel", () => {
  it("refuses a saved row that points elsewhere before the preview", async () => {
    mocks.deleteProbe.mockResolvedValueOnce(baseProbe({ rowPath: "/other" }));
    const onStage = vi.fn();
    makeProviderHarness(
      createElement(DataFolderDeletePanel, {
        target: { row: 1, rowPath: "/selected" },
        canDeleteInUse: true,
        dataFolderExporting: false,
        onStage,
        onClose: vi.fn(),
      }),
    );
    expect(await screen.findByText("modal.data_folder_delete.error_changed")).toBeDefined();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(onStage).not.toHaveBeenCalled();
  });

  it("shows probe error with Retry, renders warnings, and stages delete without calling core yet", async () => {
    mocks.deleteProbe
      .mockRejectedValueOnce(new RpcError(DATA_FOLDER_ERROR_CODES.IO_ERROR, "disk"))
      .mockResolvedValueOnce(
        baseProbe({
          tooNew: true,
          plainKept: [
            {
              vault: "Notes",
              reason: "elsewhere",
              device: OTHER_DEVICE,
              system: "windows",
              path: "D:\\Unlocked",
            },
          ],
        }),
      );

    const onStage = vi.fn();
    makeProviderHarness(
      createElement(DataFolderDeletePanel, {
        target: { row: 1 },
        canDeleteInUse: true,
        dataFolderExporting: false,
        onStage,
        onClose: vi.fn(),
      }),
    );

    expect(await screen.findByRole("alert")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "action.retry" }));

    expect(await screen.findByText("modal.data_folder_delete.too_new")).toBeDefined();
    expect(screen.getByText("modal.data_folder_delete.plain_kept")).toBeDefined();
    expect(screen.getByText(/Notes/)).toBeDefined();
    expect(screen.getByText("BackupDrive_2")).toBeDefined();

    // Overwrite the keys starts chosen, and is the one recommended.
    const recommended = screen.getByText("modal.vault_settings.badge.recommended");
    const chosen = recommended
      .closest("label")
      ?.querySelector<HTMLInputElement>("input[type=radio]");
    expect(chosen?.value).toBe("keys");
    expect(chosen?.checked).toBe(true);

    // Outside-backups switch starts off.
    const outsideSwitch = screen.getByRole("switch");
    expect(outsideSwitch.getAttribute("aria-checked")).toBe("false");

    // Stage button stays disabled until the phrase matches.
    const stageBtn = screen.getByRole("button", {
      name: "modal.data_folder_delete.stage",
    }) as HTMLButtonElement;
    expect(stageBtn.disabled).toBe(true);

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "BackupDrive_2" } });
    expect(stageBtn.disabled).toBe(false);

    fireEvent.click(stageBtn);
    expect(onStage).toHaveBeenCalledWith({
      target: {
        row: 1,
        rowPath: undefined,
        confirmation: "target-id",
        inUse: false,
        fromGate: undefined,
      },
      mode: "keys",
      outsideBackups: false,
      unfinished: false,
    });
    expect(mocks.deleteDataFolder).not.toHaveBeenCalled();
  });

  it("holds in-use delete when vaults are busy or when a folder switch is pending", async () => {
    mocks.deleteProbe.mockResolvedValueOnce(baseProbe({ inUse: true }));

    makeProviderHarness(
      createElement(DataFolderDeletePanel, {
        target: { row: null },
        canDeleteInUse: false,
        dataFolderExporting: false,
        onStage: vi.fn(),
        onClose: vi.fn(),
      }),
    );

    expect(await screen.findByText("modal.data_folder_delete.in_use_note")).toBeDefined();
    expect(screen.getByText("modal.data_folder_delete.hold_busy")).toBeDefined();
    const stageBtn = screen.getByRole("button", {
      name: "modal.data_folder_delete.stage",
    }) as HTMLButtonElement;
    expect(stageBtn.disabled).toBe(true);
    cleanup();

    mocks.deleteProbe.mockResolvedValueOnce(baseProbe({ inUse: true }));
    makeProviderHarness(
      createElement(DataFolderDeletePanel, {
        target: { row: null },
        canDeleteInUse: true,
        dataFolderExporting: false,
        listSwitching: true,
        onStage: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(await screen.findByText("modal.data_folder_delete.hold_switch")).toBeDefined();
  });
});

describe("DataFolderDeleteProvider queue & DataFolderDeletingScreen", () => {
  it("runs queued deletes sequentially, orders non-in-use ahead of in-use, and supports Delete now", async () => {
    const firstRun = deferred<DataFolderDeleteOutcome>();
    const secondRun = deferred<DataFolderDeleteOutcome>();
    mocks.deleteDataFolder
      .mockReturnValueOnce(firstRun.promise)
      .mockReturnValueOnce(secondRun.promise);
    mocks.jobStatus.mockResolvedValue({
      bytesDone: 5,
      bytesTotal: 50,
      stoppable: false,
      step: "overwriting_keys",
    });
    mocks.jobHurry.mockResolvedValue(true);

    let enqueue!: (items: readonly StagedDataFolderDelete[]) => boolean;
    function Trigger() {
      enqueue = useDataFolderDelete().enqueue;
      return null;
    }

    const { holdIntegrityReports, holdRelease, leaveDeletedDataFolder, onToast } =
      makeProviderHarness(createElement(Trigger));

    // Enqueue in-use first and non-in-use second: non-in-use still runs first,
    // while DataFolderDeletingScreen covers the screen immediately.
    act(() => {
      enqueue([
        {
          target: { row: null, rowPath: null, confirmation: "active-id", inUse: true },
          mode: "keys",
          outsideBackups: false,
          unfinished: false,
        },
        {
          target: { row: 1, rowPath: "/usb", confirmation: "usb-id", inUse: false },
          mode: "none",
          outsideBackups: false,
          unfinished: false,
        },
      ]);
    });

    await waitFor(() => expect(mocks.deleteDataFolder).toHaveBeenCalledTimes(1));
    expect(mocks.deleteDataFolder).toHaveBeenCalledWith(
      expect.objectContaining({ row: 1, confirmation: "usb-id", mode: "none" }),
    );
    expect(await screen.findByText("modal.data_folder_delete.screen_queued")).toBeDefined();
    expect(holdIntegrityReports).not.toHaveBeenCalled();

    // Finish non-in-use delete -> active delete starts next.
    await act(async () => {
      firstRun.resolve({ inUse: false, outsideKept: false, plainKept: 0 });
    });

    await waitFor(() => expect(mocks.deleteDataFolder).toHaveBeenCalledTimes(2));
    expect(mocks.deleteDataFolder).toHaveBeenLastCalledWith(
      expect.objectContaining({ row: null, confirmation: "active-id", mode: "keys" }),
    );
    expect(holdIntegrityReports).toHaveBeenCalledOnce();

    const deleteNowBtn = await screen.findByRole("button", { name: "action.delete_now" });
    fireEvent.click(deleteNowBtn);
    expect(await screen.findByText("modal.delete_now.title_data_folder")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "modal.delete_now.confirm" }));
    expect(mocks.jobHurry).toHaveBeenCalledOnce();

    await act(async () => {
      secondRun.resolve({ inUse: true, outsideKept: true, plainKept: 1 });
    });

    await waitFor(() => expect(holdRelease).toHaveBeenCalledOnce());
    expect(leaveDeletedDataFolder).toHaveBeenCalledWith({ reset: true });
    expect(onToast).toHaveBeenLastCalledWith(
      "toast.data_folder_deleted toast.data_folder_deleted_outside_kept toast.data_folder_deleted_plain_kept_one",
    );
  });

  it("shows error with OK on in-use failure and leaves to Gate only when re-probe finds the mark", async () => {
    mocks.deleteProbe.mockResolvedValueOnce(
      baseProbe({ inUse: true, name: "Upriv", vaults: 0, recorded: "keys" }),
    );
    const run = deferred<DataFolderDeleteOutcome>();
    mocks.deleteDataFolder.mockReturnValueOnce(run.promise);
    mocks.jobStatus.mockResolvedValue(null);

    let enqueue!: (items: readonly StagedDataFolderDelete[]) => boolean;
    function Trigger() {
      enqueue = useDataFolderDelete().enqueue;
      return null;
    }

    const { holdRelease, leaveDeletedDataFolder } = makeProviderHarness(createElement(Trigger));

    act(() => {
      enqueue([
        {
          target: { row: null, rowPath: null, confirmation: "active-id", inUse: true },
          mode: "keys",
          outsideBackups: false,
          unfinished: false,
        },
      ]);
    });

    await waitFor(() => expect(mocks.deleteDataFolder).toHaveBeenCalledOnce());

    await act(async () => {
      run.reject(new RpcError(DATA_FOLDER_ERROR_CODES.DELETE_INCOMPLETE, "left", { left: 1 }));
    });

    expect(await screen.findByText("modal.data_folder_delete.error_incomplete_one")).toBeDefined();
    expect(holdRelease).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "action.ok" }));
    await waitFor(() => expect(holdRelease).toHaveBeenCalledOnce());
    expect(leaveDeletedDataFolder).toHaveBeenCalledWith({ reset: true });
  });
});

describe("DataFolderModal staged delete + Apply queue", () => {
  it("stages delete inside the row card, runs only after Apply -> Apply now, and supports Undo", async () => {
    mocks.list.mockResolvedValue({
      groups: {
        [HERE]: {
          system: "linux",
          order: ["default", 1, 2],
          next_number: 3,
          rows: [
            { number: 1, name: "USB", path: "/media/usb" },
            { number: 2, name: "NAS", path: "/media/nas" },
          ],
        },
      },
      inUse: "default",
      defaultFolder: "/app",
      explicit: null,
    });
    mocks.status.mockResolvedValue({ state: "ok", content: "valid", details: null });
    mocks.deleteProbe
      .mockResolvedValueOnce(
        baseProbe({ name: "USB", vaults: 1, rowPath: "/media/usb", confirmation: "usb-id" }),
      )
      .mockResolvedValueOnce(
        baseProbe({ name: "NAS", vaults: 0, rowPath: "/media/nas", confirmation: "nas-id" }),
      );
    const usbRun = deferred<DataFolderDeleteOutcome>();
    const nasRun = deferred<DataFolderDeleteOutcome>();
    mocks.deleteDataFolder.mockReturnValueOnce(usbRun.promise).mockReturnValueOnce(nasRun.promise);
    mocks.jobStatus.mockResolvedValue({
      bytesDone: 10,
      bytesTotal: 100,
      stoppable: false,
      step: "overwriting_keys",
    });

    makeProviderHarness(
      createElement(DataFolderModal, {
        open: true,
        onClose: vi.fn(),
        // Even with an open vault on desktop, non-in-use deletes can still be staged and applied.
        vaultActivityBlocksChange: true,
        canDeleteInUse: false,
      }),
    );

    await waitFor(() =>
      expect(screen.getAllByText("folder_list.data_folder.valid")).toHaveLength(3),
    );
    expect(screen.getByRole("button", { name: "action.apply" })).toHaveProperty("disabled", true);

    // Stage USB for deletion inside its card.
    chooseMore("USB", "modal.data_folder_delete.action");
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "USB_1" } });
    fireEvent.click(screen.getByRole("button", { name: "modal.data_folder_delete.stage" }));

    // Core has NOT started deleting yet; USB shows Will be deleted + Apply is now enabled.
    expect(mocks.deleteDataFolder).not.toHaveBeenCalled();
    expect(await screen.findByText("folder_list.badge.deleting")).toBeDefined();
    expect(screen.getByRole("button", { name: "action.apply" })).toHaveProperty("disabled", false);

    // Stage NAS too so two deletes are queued sequentially.
    chooseMore("NAS", "modal.data_folder_delete.action");
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "NAS_0" } });
    fireEvent.click(screen.getByRole("button", { name: "modal.data_folder_delete.stage" }));

    expect(screen.getAllByText("folder_list.badge.deleting")).toHaveLength(2);
    expect(mocks.deleteDataFolder).not.toHaveBeenCalled();

    // Click Apply -> confirm step shows count warning -> click Apply now.
    fireEvent.click(screen.getByRole("button", { name: "action.apply" }));
    expect(screen.getByText('modal.data_folder.apply_confirm_delete:{"count":2}')).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "modal.data_folder.apply_confirm_action" }));

    // Only USB starts first; NAS waits in the queue with Queued… and Cancel.
    await waitFor(() => expect(mocks.deleteDataFolder).toHaveBeenCalledTimes(1));
    expect(mocks.deleteDataFolder).toHaveBeenCalledWith(
      expect.objectContaining({ row: 1, confirmation: "usb-id" }),
    );
    expect(await screen.findByText("modal.data_folder_delete.running")).toBeDefined();
    expect(screen.getByText("vault.status.queued")).toBeDefined();

    // Cancel NAS while queued, then finish USB -> NAS never runs.
    fireEvent.click(screen.getByRole("button", { name: "action.cancel" }));
    await act(async () => {
      usbRun.resolve({ inUse: false, outsideKept: false, plainKept: 0 });
    });
    expect(mocks.deleteDataFolder).toHaveBeenCalledTimes(1);
  });

  it("runs data_folder_apply before starting queued deletes when list edits and deletes are both staged", async () => {
    mocks.list.mockResolvedValue({
      groups: {
        [HERE]: {
          system: "linux",
          order: ["default", 1, 2],
          next_number: 3,
          rows: [
            { number: 1, name: "USB", path: "/media/usb" },
            { number: 2, name: "NAS", path: "/media/nas" },
          ],
        },
      },
      inUse: "default",
      defaultFolder: "/app",
      explicit: null,
    });
    mocks.status.mockResolvedValue({ state: "ok", content: "valid", details: null });
    mocks.deleteProbe.mockResolvedValueOnce(
      baseProbe({ name: "USB", vaults: 0, rowPath: "/media/usb", confirmation: "usb-id" }),
    );
    const applyRun = deferred<DataFolderApplied>();
    const usbRun = deferred<DataFolderDeleteOutcome>();
    mocks.apply.mockReturnValueOnce(applyRun.promise);
    mocks.deleteDataFolder.mockReturnValueOnce(usbRun.promise);
    mocks.jobStatus.mockResolvedValue(null);

    makeProviderHarness(
      createElement(DataFolderModal, {
        open: true,
        onClose: vi.fn(),
        vaultActivityBlocksChange: false,
        canDeleteInUse: true,
      }),
    );

    await waitFor(() =>
      expect(screen.getAllByText("folder_list.data_folder.valid")).toHaveLength(3),
    );

    // Mark NAS for list removal -> stays visible and says it will be removed.
    chooseMore("NAS", "folder_list.action.remove");
    expect(screen.getByText("folder_list.row.removed")).toBeDefined();

    // Mark USB for disk deletion.
    chooseMore("USB", "modal.data_folder_delete.action");
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "USB_0" } });
    fireEvent.click(screen.getByRole("button", { name: "modal.data_folder_delete.stage" }));
    expect(await screen.findByText("folder_list.badge.deleting")).toBeDefined();

    // Apply -> Apply now: data_folder_apply runs first; delete waits until apply finishes.
    fireEvent.click(screen.getByRole("button", { name: "action.apply" }));
    fireEvent.click(screen.getByRole("button", { name: "modal.data_folder.apply_confirm_action" }));

    await waitFor(() => expect(mocks.apply).toHaveBeenCalledOnce());
    expect(mocks.deleteDataFolder).not.toHaveBeenCalled();

    await act(async () => {
      applyRun.resolve({
        rootPath: "/app",
        source: "default",
        switched: false,
        firstAway: null,
        ended: [],
        unchangedNames: [],
      });
    });

    await waitFor(() => expect(mocks.deleteDataFolder).toHaveBeenCalledOnce());
    expect(mocks.deleteDataFolder).toHaveBeenCalledWith(
      expect.objectContaining({ row: 1, confirmation: "usb-id" }),
    );
  });

  it("keeps a staged delete when Export opens, and offers no Export while a delete runs", async () => {
    mocks.list.mockResolvedValue({
      groups: {
        [HERE]: {
          system: "linux",
          order: ["default", 1],
          next_number: 2,
          rows: [{ number: 1, name: "USB", path: "/media/usb" }],
        },
      },
      inUse: "default",
      defaultFolder: "/app",
      explicit: null,
    });
    mocks.status.mockResolvedValue({ state: "ok", content: "valid", details: null });
    mocks.deleteProbe
      .mockResolvedValueOnce(
        baseProbe({ name: "USB", vaults: 0, rowPath: "/media/usb", confirmation: "usb-id" }),
      )
      .mockResolvedValueOnce(
        baseProbe({ name: "USB", vaults: 0, rowPath: "/media/usb", confirmation: "usb-id" }),
      );
    const usbRun = deferred<DataFolderDeleteOutcome>();
    mocks.deleteDataFolder.mockReturnValueOnce(usbRun.promise);
    mocks.jobStatus.mockResolvedValue(null);

    makeProviderHarness(
      createElement(DataFolderModal, {
        open: true,
        onClose: vi.fn(),
        vaultActivityBlocksChange: false,
        canDeleteInUse: true,
        exportControls: {
          canStart: true,
          job: null,
          failure: null,
          clearFailure: vi.fn(),
          onStart: vi.fn(() => true),
          onStop: vi.fn(),
        },
      }),
    );

    await waitFor(() =>
      expect(screen.getAllByText("folder_list.data_folder.valid")).toHaveLength(2),
    );

    const defaultMenu = 'action.row_options:{"name":"folder_list.choice.default"}';
    // The ⋯ menu's item; the open panel's heading carries the same words.
    const exportItem = () =>
      screen
        .getAllByText("modal.data_folder_export.action")
        .map((label) => label.closest("button"))
        .find((button) => button?.getAttribute("role") === "menuitemcheckbox") as HTMLButtonElement;

    // Stage USB delete, then open Default's Export: the staged delete stays.
    chooseMore("USB", "modal.data_folder_delete.action");
    fireEvent.change(await screen.findByLabelText(/modal\.data_folder_delete\.confirm/), {
      target: { value: "USB_0" },
    });
    fireEvent.click(screen.getByRole("button", { name: "modal.data_folder_delete.stage" }));
    expect(await screen.findByText("folder_list.badge.deleting")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: defaultMenu }));
    fireEvent.click(exportItem());
    expect(await screen.findByLabelText("modal.data_folder_export.name_label")).toBeDefined();
    expect(screen.getByText("folder_list.badge.deleting")).toBeDefined();

    // Apply runs the delete: Export waits for it.
    fireEvent.click(screen.getByRole("button", { name: "action.apply" }));
    fireEvent.click(screen.getByRole("button", { name: "modal.data_folder.apply_confirm_action" }));
    await waitFor(() => expect(mocks.deleteDataFolder).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: defaultMenu }));
    pressMoreOptions();
    expect(exportItem().disabled).toBe(true);
  });
});

describe("DataFolderModal with the first folder marked for deletion", () => {
  it("holds Apply, and says so on that card, until another one leads", async () => {
    mocks.list.mockResolvedValue({
      groups: {
        [HERE]: {
          system: "linux",
          order: ["default", 1],
          next_number: 2,
          rows: [{ number: 1, name: "USB", path: "/media/usb" }],
        },
      },
      inUse: "default",
      defaultFolder: "/app",
      explicit: null,
    });
    mocks.status.mockResolvedValue({ state: "ok", content: "valid", details: null });
    mocks.deleteProbe.mockResolvedValueOnce(
      baseProbe({ name: "USB", vaults: 0, rowPath: "/media/usb", confirmation: "usb-id" }),
    );
    makeProviderHarness(
      createElement(DataFolderModal, {
        open: true,
        onClose: vi.fn(),
        vaultActivityBlocksChange: false,
        canDeleteInUse: true,
      }),
    );
    await waitFor(() =>
      expect(screen.getAllByText("folder_list.data_folder.valid")).toHaveLength(2),
    );
    fireEvent.click(screen.getByRole("button", { name: "folder_list.action.use_always: USB" }));
    const applyButton = () => screen.getByRole("button", { name: "action.apply" });
    await waitFor(() => expect(applyButton()).toHaveProperty("disabled", false));

    chooseMore("USB", "modal.data_folder_delete.action");
    fireEvent.change(await screen.findByLabelText(/modal\.data_folder_delete\.confirm/), {
      target: { value: "USB_0" },
    });
    fireEvent.click(screen.getByRole("button", { name: "modal.data_folder_delete.stage" }));
    expect(await screen.findByText("modal.data_folder.staged_first")).toBeDefined();
    expect(applyButton()).toHaveProperty("disabled", true);

    fireEvent.click(
      screen.getByRole("button", {
        name: "folder_list.action.use_always: folder_list.choice.default",
      }),
    );
    expect(screen.queryByText("modal.data_folder.staged_first")).toBeNull();
    expect(applyButton()).toHaveProperty("disabled", false);
  });
});

describe("DataFolderSetupModal inline staged delete", () => {
  it("runs no search, stages Continue delete inline inside the choice card, and starts on Continue", async () => {
    mocks.list.mockResolvedValue({
      groups: {
        [HERE]: {
          system: "linux",
          order: [1, "default"],
          next_number: 2,
          rows: [{ number: 1, name: "USB", path: "/media/usb" }],
        },
      },
      inUse: "default",
      defaultFolder: "/app",
      explicit: null,
    });
    mocks.status.mockImplementation(async (path) =>
      path === "/media/usb"
        ? { state: "ok", content: "deleting", details: null }
        : { state: "ok", content: "valid", details: null },
    );
    mocks.deleteProbe.mockResolvedValueOnce(
      baseProbe({
        name: "USB",
        rowPath: "/media/usb",
        recorded: "keys",
        hasOutsideBackups: false,
      }),
    );
    const run = deferred<DataFolderDeleteOutcome>();
    mocks.deleteDataFolder.mockReturnValueOnce(run.promise);
    mocks.jobStatus.mockResolvedValue(null);

    makeProviderHarness(
      createElement(DataFolderSetupModal, {
        setup: {
          screen: {
            kind: "choice_failed",
            choice: { kind: "row", number: 1, place: 1, name: "USB", path: "/mnt/USB" },
            reason: "deleting",
          },
          ended: [],
        },
        onOpened: vi.fn(),
      }),
    );

    expect(await screen.findByText(/modal\.data_folder_setup\.body_choice_deleting/)).toBeDefined();
    expect(mocks.search).not.toHaveBeenCalled();

    // Open USB's ⋯ menu and expand Continue delete inline inside the choice card.
    await waitFor(() => expect(screen.getByText("folder_list.data_folder.deleting")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: 'action.row_options:{"name":"USB"}' }));
    fireEvent.click(screen.getByText("modal.data_folder_delete.action_continue"));

    const markBtn = await screen.findByRole("button", {
      name: "modal.data_folder_delete.stage_continue",
    });
    // No separate modal opens over Setup.
    expect(screen.getAllByRole("dialog")).toHaveLength(1);

    fireEvent.click(markBtn);
    expect(mocks.deleteDataFolder).not.toHaveBeenCalled();
    expect(await screen.findByText("folder_list.badge.deleting")).toBeDefined();

    // Click Continue -> confirm -> starts the queued delete in the Gate.
    fireEvent.click(screen.getByRole("button", { name: "action.continue" }));
    expect(screen.getByText("modal.data_folder.apply_confirm_delete_one")).toBeDefined();
    fireEvent.click(
      screen.getByRole("button", { name: "modal.data_folder_gate.continue_confirm_action" }),
    );
    await waitFor(() => expect(mocks.deleteDataFolder).toHaveBeenCalledOnce());
  });

  it("asks for the first of the list by name, so a lost data folder opens again", async () => {
    mocks.list.mockResolvedValue({
      groups: {
        [HERE]: {
          system: "linux",
          order: [1, "default"],
          next_number: 2,
          rows: [{ number: 1, name: "USB", path: "/media/usb" }],
        },
      },
      inUse: 1,
      defaultFolder: "/app",
      explicit: null,
    });
    mocks.status.mockResolvedValue({ state: "ok", content: "valid", details: null });
    mocks.search.mockResolvedValue({ found: null, switch: null, ended: [] });
    mocks.apply.mockResolvedValue({
      rootPath: "/media/usb",
      source: "row",
      switched: true,
      firstAway: null,
      ended: [],
      unchangedNames: [],
    });
    const onOpened = vi.fn();
    makeProviderHarness(
      createElement(DataFolderSetupModal, {
        setup: {
          screen: {
            kind: "choice_failed",
            choice: { kind: "row", number: 1, place: 1, name: "USB", path: "/mnt/USB" },
            reason: "missing",
          },
          ended: [],
        },
        onOpened,
      }),
    );
    await waitFor(() =>
      expect(screen.getAllByText("folder_list.data_folder.valid")).toHaveLength(2),
    );
    fireEvent.click(screen.getByRole("button", { name: "action.continue" }));
    await waitFor(() =>
      expect(onOpened).toHaveBeenCalledWith(null, { ended: [], unchangedNames: [] }),
    );
    expect(mocks.apply).toHaveBeenCalledWith(
      expect.objectContaining({ changes: { groups: {} }, open: 1 }),
    );
  });

  it("says what Continue makes above it, and one press runs it", async () => {
    mocks.list.mockResolvedValue({
      groups: {},
      inUse: null,
      defaultFolder: "/app",
      explicit: null,
    });
    const lands = { path: "/app/Upriv", inside: null, newFolder: true, others: 0 };
    mocks.status.mockResolvedValue({ state: "ok", content: "empty", lands, details: null });
    mocks.apply.mockResolvedValue({
      rootPath: "/app/Upriv",
      source: "default",
      switched: true,
      firstAway: null,
      ended: [],
      unchangedNames: [],
    });
    makeProviderHarness(
      createElement(DataFolderSetupModal, {
        setup: { screen: { kind: "first_run", distribution: "portable" }, ended: [] },
        onOpened: vi.fn(),
      }),
    );
    expect(
      await screen.findByText(/^modal\.data_folder_gate\.continue_note\.create_folder:/),
    ).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "action.continue" }));
    await waitFor(() => expect(mocks.apply).toHaveBeenCalledOnce());
  });

  it("closes the inline delete panel when Edit opens on a row", async () => {
    mocks.list.mockResolvedValue({
      groups: {
        [HERE]: {
          system: "linux",
          order: ["default", 1],
          next_number: 2,
          rows: [{ number: 1, name: "USB", path: "/media/usb" }],
        },
      },
      inUse: "default",
      defaultFolder: "/app",
      explicit: null,
    });
    mocks.status.mockResolvedValue({ state: "ok", content: "valid", details: null });
    mocks.deleteProbe.mockResolvedValueOnce(baseProbe({ name: "USB", rowPath: "/media/usb" }));

    makeProviderHarness(
      createElement(DataFolderSetupModal, {
        setup: { screen: { kind: "first_run", distribution: "portable" }, ended: [] },
        onOpened: vi.fn(),
      }),
    );

    await waitFor(() =>
      expect(screen.getAllByText("folder_list.data_folder.valid")).toHaveLength(2),
    );
    // Continue opens the first choice, so only the other one offers Select. Setup has no export.
    const defaultMenu = screen.getByRole("button", {
      name: 'action.row_options:{"name":"folder_list.choice.default"}',
    });
    fireEvent.click(defaultMenu);
    pressMoreOptions();
    expect(screen.getByText("modal.data_folder_delete.action")).toBeDefined();
    expect(screen.queryByText("folder_list.action.use_this_time")).toBeNull();
    expect(screen.queryByText("modal.data_folder_export.action")).toBeNull();
    fireEvent.click(defaultMenu);
    await waitFor(() => expect(screen.queryByRole("menu", { hidden: true })).toBeNull());
    const rowMenu = screen.getByRole("button", { name: 'action.row_options:{"name":"USB"}' });
    fireEvent.click(rowMenu);
    expect(screen.getByText("folder_list.action.use_this_time")).toBeDefined();
    fireEvent.click(rowMenu);
    await waitFor(() => expect(screen.queryByRole("menu", { hidden: true })).toBeNull());

    chooseMore("USB", "modal.data_folder_delete.action");
    expect(
      await screen.findByRole("button", { name: "modal.data_folder_delete.stage" }),
    ).toBeDefined();

    // Opening Edit closes the inline delete panel.
    fireEvent.click(screen.getByRole("button", { name: 'action.row_options:{"name":"USB"}' }));
    fireEvent.click(screen.getByText("folder_list.action.edit"));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "modal.data_folder_delete.stage" })).toBeNull(),
    );
    expect(screen.getByLabelText("folder_list.field.name")).toBeDefined();
  });
});
