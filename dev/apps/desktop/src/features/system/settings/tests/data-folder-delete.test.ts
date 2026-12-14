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
  type DataFolderDeleteOutcome,
  type DataFolderDeleteProbe,
  type DataFolderDeleteRequest,
  type DataFolderListView,
  type DataFolderStatus,
  type JobProgress,
} from "@upriv/shared";
import { DataFolderDeleteProvider } from "@upriv/shared/react";
import { DataFolderDeleteModal } from "../DataFolderDeleteModal";
import { DataFolderDeletingScreen } from "../DataFolderDeletingScreen";
import { DataFolderSetupModal } from "../DataFolderSetupModal";

const HERE = "a".repeat(32);
const OTHER_DEVICE = "b".repeat(32);

const mocks = vi.hoisted(() => ({
  deleteProbe:
    vi.fn<(row: number | null, rowPath?: string | null) => Promise<DataFolderDeleteProbe>>(),
  deleteDataFolder: vi.fn<(req: DataFolderDeleteRequest) => Promise<DataFolderDeleteOutcome>>(),
  list: vi.fn<() => Promise<DataFolderListView>>(),
  status: vi.fn<(path: string | null) => Promise<DataFolderStatus>>(),
  search: vi.fn<(job: string) => Promise<{ found: boolean; switch: null; ended: string[] }>>(),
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

vi.mock("../AppSettingsContext", () => ({
  useAppSettingsContext: () => ({
    settings: createDefaultAppSettings(),
    patchSettings: vi.fn(async () => true),
    adoptDataFolder: vi.fn(async () => undefined),
  }),
}));

vi.mock("@/platform/services", () => {
  const dataFolder = {
    resolve: async () => {
      throw new Error("unused");
    },
    list: () => mocks.list(),
    size: async () => 0,
    quarantinedFiles: async () => [],
    status: (path: string | null) => mocks.status(path),
    apply: async () => {
      throw new Error("unused");
    },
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
    apply: async () => {
      throw new Error("unused");
    },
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
  vi.clearAllMocks();
});

describe("DataFolderDeleteModal", () => {
  it("refuses a saved row that points elsewhere before the preview", async () => {
    mocks.deleteProbe.mockResolvedValueOnce(baseProbe({ rowPath: "/other" }));
    makeProviderHarness(
      createElement(DataFolderDeleteModal, {
        target: { row: 1, rowPath: "/selected", label: "BackupDrive" },
        canDeleteInUse: true,
        dataFolderExporting: false,
        onClose: vi.fn(),
      }),
    );
    expect(await screen.findByText("modal.data_folder_delete.error_changed")).toBeDefined();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(mocks.deleteDataFolder).not.toHaveBeenCalled();
  });

  it("shows probe error with Retry, then renders warnings, mode choice, outside-backups switch, and confirmation phrase", async () => {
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

    makeProviderHarness(
      createElement(DataFolderDeleteModal, {
        target: { row: 1, label: "BackupDrive" },
        canDeleteInUse: true,
        dataFolderExporting: false,
        onClose: vi.fn(),
      }),
    );

    expect(await screen.findByRole("alert")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "action.retry" }));

    expect(await screen.findByText("modal.data_folder_delete.too_new")).toBeDefined();
    expect(screen.getByText("modal.data_folder_delete.plain_kept")).toBeDefined();
    expect(screen.getByText(/Notes/)).toBeDefined();
    expect(screen.getByText("BackupDrive_2")).toBeDefined();

    // Outside-backups switch starts off.
    const outsideSwitch = screen.getByRole("switch");
    expect(outsideSwitch.getAttribute("aria-checked")).toBe("false");

    // Submit stays disabled until the phrase matches.
    const submit = screen.getByRole("button", {
      name: "modal.data_folder_delete.submit",
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "BackupDrive_2" } });
    expect(submit.disabled).toBe(false);
  });

  it("shows running state, toasts completion, and re-probes on non-in-use failure", async () => {
    mocks.deleteProbe
      .mockResolvedValueOnce(baseProbe({ rowPath: "/backup", hasOutsideBackups: false }))
      .mockResolvedValueOnce(
        baseProbe({ rowPath: "/backup", recorded: "keys", hasOutsideBackups: false }),
      );
    const run = deferred<DataFolderDeleteOutcome>();
    mocks.deleteDataFolder.mockReturnValueOnce(run.promise);
    mocks.jobStatus.mockResolvedValue({
      bytesDone: 10,
      bytesTotal: 100,
      stoppable: false,
      step: "overwriting_keys",
    });

    const onClose = vi.fn();
    const { onToast } = makeProviderHarness(
      createElement(DataFolderDeleteModal, {
        target: { row: 1, rowPath: "/backup", label: "BackupDrive" },
        canDeleteInUse: true,
        dataFolderExporting: false,
        onClose,
      }),
    );

    const input = await screen.findByRole("textbox");
    const outsideSwitch = screen.getByRole("switch") as HTMLButtonElement;
    expect(outsideSwitch.disabled).toBe(true);

    fireEvent.change(input, { target: { value: "BackupDrive_2" } });
    fireEvent.click(screen.getByRole("button", { name: "modal.data_folder_delete.submit" }));

    expect(await screen.findByText("modal.data_folder_delete.running")).toBeDefined();
    expect(mocks.deleteDataFolder).toHaveBeenCalledWith(
      expect.objectContaining({
        confirmation: "target-id",
        rowPath: "/backup",
        row: 1,
        mode: "keys",
        outsideBackups: false,
        now: false,
      }),
    );

    // Fail mid-delete -> toast error + re-probe lands on unfinished Continue state.
    await act(async () => {
      run.reject(new RpcError(DATA_FOLDER_ERROR_CODES.DELETE_INCOMPLETE, "left", { left: 2 }));
    });

    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith('modal.data_folder_delete.error_incomplete:{"count":2}'),
    );
    expect(await screen.findByRole("button", { name: "action.continue_delete" })).toBeDefined();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("holds in-use delete when vaults are busy", async () => {
    mocks.deleteProbe.mockResolvedValueOnce(baseProbe({ inUse: true }));

    makeProviderHarness(
      createElement(DataFolderDeleteModal, {
        target: { row: null, label: "Default" },
        canDeleteInUse: false,
        dataFolderExporting: false,
        onClose: vi.fn(),
      }),
    );

    expect(await screen.findByText("modal.data_folder_delete.in_use_note")).toBeDefined();
    expect(screen.getByText("modal.data_folder_delete.hold_busy")).toBeDefined();
    const submit = screen.getByRole("button", {
      name: "modal.data_folder_delete.submit",
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
  });
});

describe("DataFolderDeletingScreen", () => {
  it("covers the screen during in-use delete, offers Delete now, and leaves to Gate on completion", async () => {
    mocks.deleteProbe.mockResolvedValueOnce(baseProbe({ inUse: true, name: "Upriv", vaults: 1 }));
    const run = deferred<DataFolderDeleteOutcome>();
    mocks.deleteDataFolder.mockReturnValueOnce(run.promise);
    mocks.jobStatus.mockResolvedValue({
      bytesDone: 5,
      bytesTotal: 50,
      stoppable: false,
      step: "overwriting_keys",
    });
    mocks.jobHurry.mockResolvedValue(true);

    const onStartInUse = vi.fn();
    const onClose = vi.fn();
    const { holdIntegrityReports, holdRelease, leaveDeletedDataFolder, onToast } =
      makeProviderHarness(
        createElement(DataFolderDeleteModal, {
          target: { row: null, label: "Default" },
          canDeleteInUse: true,
          dataFolderExporting: false,
          onStartInUse,
          onClose,
        }),
      );

    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "Upriv_1" } });
    fireEvent.click(screen.getByRole("button", { name: "modal.data_folder_delete.submit" }));

    expect(holdIntegrityReports).toHaveBeenCalledOnce();
    expect(onStartInUse).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();

    // Full-screen overlay shows Delete now once core starts it.
    const deleteNowBtn = await screen.findByRole("button", { name: "action.delete_now" });
    fireEvent.click(deleteNowBtn);
    expect(await screen.findByText("modal.delete_now.title_data_folder")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "modal.delete_now.confirm" }));
    expect(mocks.jobHurry).toHaveBeenCalledOnce();

    await act(async () => {
      run.resolve({ inUse: true, outsideKept: true, plainKept: 1 });
    });

    await waitFor(() => expect(holdRelease).toHaveBeenCalledOnce());
    expect(leaveDeletedDataFolder).toHaveBeenCalledWith({ reset: true });
    expect(onToast).toHaveBeenCalledWith(
      "toast.data_folder_deleted toast.data_folder_deleted_outside_kept toast.data_folder_deleted_plain_kept_one",
    );
  });

  it("shows error with OK on in-use failure and leaves to Gate only when re-probe finds the mark", async () => {
    mocks.deleteProbe
      .mockResolvedValueOnce(baseProbe({ inUse: true, name: "Upriv", vaults: 0 }))
      .mockResolvedValueOnce(
        baseProbe({ inUse: true, name: "Upriv", vaults: 0, recorded: "keys" }),
      );
    const run = deferred<DataFolderDeleteOutcome>();
    mocks.deleteDataFolder.mockReturnValueOnce(run.promise);
    mocks.jobStatus.mockResolvedValue(null);

    const { holdRelease, leaveDeletedDataFolder } = makeProviderHarness(
      createElement(DataFolderDeleteModal, {
        target: { row: null, label: "Default" },
        canDeleteInUse: true,
        dataFolderExporting: false,
        onClose: vi.fn(),
      }),
    );

    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "Upriv_0" } });
    fireEvent.click(screen.getByRole("button", { name: "modal.data_folder_delete.submit" }));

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

describe("DataFolderSetupModal with reason deleting", () => {
  it("runs no search and offers Continue delete in the choice menu", async () => {
    mocks.list.mockResolvedValue({
      groups: {
        [HERE]: {
          system: "linux",
          selected: 1,
          next_number: 2,
          rows: [{ number: 1, name: "USB", path: "/media/usb" }],
        },
      },
      defaultFolder: "/app",
      explicit: null,
    });
    mocks.status.mockImplementation(async (path) =>
      path === "/media/usb"
        ? { state: "ok", content: "deleting", details: null }
        : { state: "ok", content: "valid", details: null },
    );

    makeProviderHarness(
      createElement(DataFolderSetupModal, {
        open: true,
        screen: {
          kind: "selected_failed",
          choice: { kind: "row", number: 1, name: "USB" },
          reason: "deleting",
        },
        ended: [],
        onConfigured: vi.fn(),
      }),
    );

    expect(
      await screen.findByText(/modal\.data_folder_setup\.body_selected_deleting/),
    ).toBeDefined();
    expect(mocks.search).not.toHaveBeenCalled();

    // Open USB's ⋯ menu and verify Continue delete… is offered.
    await waitFor(() => expect(screen.getByText("folder_list.data_folder.deleting")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: 'action.row_options:{"name":"USB"}' }));
    expect(screen.getByText("modal.data_folder_delete.action_continue")).toBeDefined();
  });
});
