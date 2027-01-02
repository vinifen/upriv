/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultAppSettings,
  type DataFolderApplied,
  type DataFolderApplyRequest,
  type DataFolderExportInclude,
  type DataFolderExportTarget,
  type DataFolderListView,
  type DataFolderStatus,
  type TooNewFile,
} from "@upriv/shared";
import { DataFolderDeleteProvider, type DataFolderExportJob } from "@upriv/shared/react";
import type { DataFolderExportControls } from "@/features/app/data-folder-export";
import { pressMoreOptions } from "@/lib/tests/pressMoreOptions";
import { pressStop } from "@/lib/tests/pressStop";
import { DataFolderModal } from "../DataFolderModal";

const HERE = "a".repeat(32);
const pickFolder = vi.fn<(initial: string | null, title: string) => Promise<string | null>>();
const apply = vi.fn<(request: DataFolderApplyRequest) => Promise<DataFolderApplied>>();
const adoptDataFolder = vi.fn();

/** This device keeps Default and one row, `Other`; `first` leads and is the one in use. */
function view(first: 1 | "default"): DataFolderListView {
  return {
    groups: {
      [HERE]: {
        system: "linux",
        order: first === 1 ? [1, "default"] : ["default", 1],
        next_number: 2,
        rows: [{ number: 1, name: "Other", path: "/data/other" }],
      },
    },
    inUse: first,
    defaultFolder: "/app",
    explicit: null,
  };
}
let listed = view("default");
let tooNew: TooNewFile[] = [];
const VALID: DataFolderStatus = { state: "ok", content: "valid", details: null };
const status = vi.fn(async (_path: string | null): Promise<DataFolderStatus> => VALID);

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("@/lib/appVersion", () => ({
  getAppVersion: async () => ({ distribution: "portable" }),
  getSessionAppVersion: () => null,
}));
vi.mock("../../settings/AppSettingsContext", () => ({
  useAppSettingsContext: () => ({ settings: createDefaultAppSettings(), adoptDataFolder }),
}));
vi.mock("@/platform/services", async () => {
  const { backupServiceStub } = await import("@/lib/tests/backupStubs");
  const backups = backupServiceStub();
  // One object each, as the real provider gives: effects keyed on them run once.
  const service = {
    pickFolder: (initial: string | null, title: string) => pickFolder(initial, title),
    list: async () => listed,
    status: (path: string | null) => status(path),
    apply: (request: DataFolderApplyRequest) => apply(request),
    deleteProbe: async () => ({
      name: "Upriv",
      vaults: 0,
      inUse: false,
      recorded: null,
      confirmation: "target-id",
      rowPath: null,
      recordedOutsideBackups: false,
      hasOutsideBackups: false,
      tooNew: false,
      plainKept: [],
      devices: {},
    }),
    deleteDataFolder: async () => ({ inUse: false, outsideKept: false, plainKept: 0 }),
    suggestedPath: async () => "",
  };
  const jobs = {
    status: async () => null,
    stop: async () => undefined,
    skipBackup: async () => false,
    hurry: async () => false,
  };
  const device = { info: async () => ({ id: HERE, system: "linux" }) };
  return {
    useBackupService: () => backups,
    useDataFolderService: () => service,
    useJobService: () => jobs,
    useDeviceService: () => device,
    useTooNew: () => tooNew,
  };
});

const ROW_TITLE = "Other";
const EXPORT = "modal.data_folder_export.action";
const USE_THIS_TIME = "folder_list.action.use_this_time";
const NAME_LABEL = "modal.data_folder_export.name_label";

function controls(patch: Partial<DataFolderExportControls> = {}): DataFolderExportControls {
  return {
    canStart: true,
    job: null,
    failure: null,
    clearFailure: vi.fn(),
    onStart: vi.fn(() => true),
    onStop: vi.fn(),
    ...patch,
  };
}

const running: DataFolderExportJob = {
  id: "job-running",
  target: { row: null, inUse: true },
  startedAt: Date.now(),
  progress: null,
  stoppingSince: null,
};

function DeleteProviderWrapper({ children }: { children: ReactNode }) {
  const stubService = {
    resolve: async () => {
      throw new Error("unused");
    },
    list: async () => listed,
    size: async () => 0,
    quarantinedFiles: async () => [],
    status: async () => VALID,
    apply: (request: DataFolderApplyRequest) => apply(request),
    search: async () => ({ found: null, switch: null, ended: [] }),
    returned: async () => ({ choice: null, waiting: false }),
    giveUp: async () => ({ choice: null, ended: [] }),
    deleteProbe: async () => ({
      name: "Upriv",
      vaults: 0,
      inUse: false,
      recorded: null,
      confirmation: "target-id",
      rowPath: null,
      recordedOutsideBackups: false,
      hasOutsideBackups: false,
      tooNew: false,
      plainKept: [],
      devices: {},
    }),
    deleteDataFolder: async () => ({ inUse: false, outsideKept: false, plainKept: 0 }),
    suggestedPath: async () => "",
    pickFolder: (initial: string | null, title: string) => pickFolder(initial, title),
  };
  const stubJobs = {
    status: async () => null,
    stop: async () => undefined,
    skipBackup: async () => false,
    hurry: async () => false,
  };
  return createElement(DataFolderDeleteProvider, {
    dataFolderService: stubService,
    jobs: stubJobs,
    holdIntegrityReports: () => () => {},
    leaveDeletedDataFolder: () => {},
    onToast: () => {},
    formatOutcomeToast: () => "toast.data_folder_deleted",
    formatErrorToast: () => "error.unexpected",
    children,
  });
}

function show(
  exportControls: DataFolderExportControls,
  extra: { vaultActivityBlocksChange?: boolean; onDirtyChange?: (dirty: boolean) => void } = {},
) {
  return render(
    createElement(DataFolderModal, {
      open: true,
      onClose: () => {},
      exportControls,
      ...extra,
    }),
    { wrapper: DeleteProviderWrapper },
  );
}

function footerButton(name: string): HTMLElement | null {
  return screen.queryByRole("button", { name });
}

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

beforeEach(() => {
  // The picker is cancelled unless a test picks a folder.
  pickFolder.mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  adoptDataFolder.mockClear();
  pickFolder.mockReset();
  apply.mockReset();
  listed = view("default");
  tooNew = [];
});

function nameInput(): HTMLInputElement {
  return screen.getByLabelText(NAME_LABEL);
}

function folderInput(): HTMLInputElement {
  return screen.getByLabelText("modal.export_folder.label");
}

const DEFAULT_NAME = /^upriv-\d{4}-\d{2}-\d{2}-\d{6}$/;
const IN_USE: DataFolderExportTarget = { row: null, inUse: true };
const OTHER: DataFolderExportTarget = { row: 1, inUse: false };
const ALL: DataFolderExportInclude = { backups: "none" as const, logs: false };

/** Opens a choice's ⋯ menu, by its place in the list. */
/** Both folders are checked, so either card can be chosen. */
async function foldersChecked() {
  await screen.findByText(ROW_TITLE);
  await waitFor(() => expect(screen.getAllByText("folder_list.data_folder.valid")).toHaveLength(2));
}

async function openChoiceMenu(index: 0 | 1) {
  await foldersChecked();
  fireEvent.click(screen.getAllByRole("button", { name: "action.row_options" })[index]);
}

async function openExport(index: 0 | 1) {
  await openChoiceMenu(index);
  fireEvent.click(menuItem(EXPORT));
}

/** An item of the open ⋯ menu. */
function menuItem(label: string): HTMLButtonElement {
  return screen.getByText(label).closest("button") as HTMLButtonElement;
}

/** Use always on the card of `title`. */
function alwaysButton(title = ROW_TITLE): HTMLElement {
  return screen.getByRole("button", { name: `folder_list.action.use_always: ${title}` });
}

function exportButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "modal.data_folder_export.confirm" });
}

describe("the ⋯ menu of a data folder", () => {
  /** The open menu's entries, top to bottom. */
  function entries(): (string | null)[] {
    return [...document.querySelectorAll("[role^=menuitem]")].map((entry) => entry.textContent);
  }

  it("keeps what takes a row away, Copy path, and what it cannot do under More options", async () => {
    show(controls());
    await openChoiceMenu(1);
    const inSight = [USE_THIS_TIME, "folder_list.action.edit", "action.open_folder", EXPORT];
    expect(entries()).toEqual([...inSight, "app.menu.more"]);
    pressMoreOptions();
    expect(entries()).toEqual([
      ...inSight,
      "folder_list.action.copy_path",
      "folder_list.action.remove",
      "modal.data_folder_delete.action",
    ]);
  });

  it("shows Export copy on Default, and its delete under More options", async () => {
    show(controls());
    await openChoiceMenu(0);
    const inSight = ["folder_list.action.edit", EXPORT];
    expect(entries()).toEqual([...inSight, "app.menu.more"]);
    pressMoreOptions();
    expect(entries()).toEqual([...inSight, "modal.data_folder_delete.action"]);
  });
});

describe("DataFolderModal export", () => {
  it("gives the nested export its own action without Apply", async () => {
    show(controls());
    await openExport(0);
    expect(footerButton("action.apply")).toBeNull();
    expect(screen.queryByRole("radio", { name: new RegExp(EXPORT) })).toBeNull();
    expect(nameInput().value).toMatch(DEFAULT_NAME);
    expect(pickFolder).not.toHaveBeenCalled();
    expect(exportButton().disabled).toBe(true);
  });

  it("keeps a pending change of the list through an independent export", async () => {
    const view = show(controls());
    await screen.findByText(ROW_TITLE);
    fireEvent.click(alwaysButton());
    await waitFor(() => expect(footerButton("action.apply")).toHaveProperty("disabled", false));
    const props = { open: true, onClose: () => {} };
    view.rerender(
      createElement(DataFolderModal, {
        ...props,
        vaultActivityBlocksChange: true,
        exportControls: controls({ job: running, canStart: false }),
      }),
    );
    expect(await screen.findByText("modal.data_folder_export.stop")).toBeDefined();
    expect(footerButton("action.apply")).toBeNull();
    view.rerender(createElement(DataFolderModal, { ...props, exportControls: controls() }));
    await waitFor(() => expect(footerButton("action.apply")).toHaveProperty("disabled", false));
    expect(apply).not.toHaveBeenCalled();
  });

  it("exports the data folder in use with what it holds", async () => {
    const exportControls = controls();
    show(exportControls);
    await openExport(0);
    fireEvent.change(folderInput(), { target: { value: " /media/usb " } });
    fireEvent.change(nameInput(), { target: { value: " trip copy.zip " } });

    act(() => exportButton().click());
    expect(exportControls.onStart).toHaveBeenCalledWith(IN_USE, "/media/usb", "trip copy", ALL);
  });

  it("exports another data folder while vault work holds the one in use", async () => {
    const exportControls = controls({ canStart: false });
    show(exportControls, { vaultActivityBlocksChange: true });
    await openExport(1);
    expect(screen.getByText("modal.data_folder_export.hold_note_other")).toBeDefined();
    fireEvent.change(folderInput(), { target: { value: "/media/usb" } });

    act(() => exportButton().click());
    expect(exportControls.onStart).toHaveBeenCalledWith(
      OTHER,
      "/media/usb",
      expect.stringMatching(DEFAULT_NAME),
      ALL,
    );
  });

  it("offers no Export of the data folder in use while vault work holds it", async () => {
    show(controls({ canStart: false }));
    await screen.findByText(ROW_TITLE);
    await waitFor(() =>
      expect(screen.getAllByText("folder_list.data_folder.valid")).toHaveLength(2),
    );
    fireEvent.click(screen.getAllByRole("button", { name: "action.row_options" })[0]);
    pressMoreOptions();
    expect(menuItem(EXPORT).disabled).toBe(true);
  });

  it("closes the panel from Cancel", async () => {
    show(controls());
    await openExport(0);
    fireEvent.click(screen.getByRole("button", { name: "action.cancel" }));
    await waitFor(() => expect(screen.queryByLabelText(NAME_LABEL)).toBeNull());
  });

  it("takes a folder from Choose folder or typed, and refuses a relative one", async () => {
    pickFolder.mockResolvedValue("/media/usb");
    show(controls());
    await openExport(0);

    fireEvent.click(screen.getByRole("button", { name: "modal.export_folder.choose" }));
    await waitFor(() => expect(folderInput().value).toBe("/media/usb"));
    expect(exportButton().disabled).toBe(false);

    fireEvent.change(folderInput(), { target: { value: "Downloads" } });
    expect(screen.getByText("modal.export_folder.not_absolute")).toBeDefined();
    expect(exportButton().disabled).toBe(true);
  });

  it("goes from the name to the folder field on Enter, then exports", async () => {
    const exportControls = controls();
    show(exportControls);
    await openExport(0);

    // A name that cannot be used keeps Enter in its field.
    fireEvent.change(nameInput(), { target: { value: "trip/copy" } });
    fireEvent.keyDown(nameInput(), { key: "Enter" });
    expect(document.activeElement).not.toBe(folderInput());

    fireEvent.change(nameInput(), { target: { value: "trip copy" } });
    fireEvent.keyDown(nameInput(), { key: "Enter" });
    expect(document.activeElement).toBe(folderInput());
    expect(exportControls.onStart).not.toHaveBeenCalled();
    fireEvent.change(folderInput(), { target: { value: "/media/usb" } });

    fireEvent.keyDown(nameInput(), { key: "Enter" });
    expect(exportControls.onStart).toHaveBeenCalledWith(IN_USE, "/media/usb", "trip copy", ALL);
    expect(pickFolder).not.toHaveBeenCalled();
  });

  it("turns Export off and says why while the name cannot be used", async () => {
    show(controls());
    await openExport(0);
    fireEvent.change(folderInput(), { target: { value: "/media/usb" } });
    expect(exportButton().disabled).toBe(false);

    fireEvent.change(nameInput(), { target: { value: "trip/copy" } });
    expect(screen.getByText("error.data_folder_export_name_invalid")).toBeDefined();
    expect(exportButton().disabled).toBe(true);

    fireEvent.change(nameInput(), { target: { value: "" } });
    expect(screen.queryByText("error.data_folder_export_name_invalid")).toBeNull();
    expect(exportButton().disabled).toBe(true);
  });

  it("keeps the panel and what was typed after a failed copy, and closes it after a written one", async () => {
    const base = controls();
    const view = show(base);
    const showWith = (patch: Partial<DataFolderExportControls>) =>
      view.rerender(
        createElement(DataFolderModal, {
          open: true,
          onClose: () => {},
          exportControls: { ...base, ...patch },
        }),
      );
    await openExport(0);
    fireEvent.change(folderInput(), { target: { value: "/media/usb" } });
    fireEvent.change(nameInput(), { target: { value: "trip copy" } });

    showWith({ job: running });
    showWith({ failure: { target: IN_USE, error: new Error("away") } });
    expect(screen.getByText("toast.data_folder_export_failed")).toBeDefined();
    expect(folderInput().value).toBe("/media/usb");
    expect(nameInput().value).toBe("trip copy");

    showWith({ job: running });
    showWith({});
    await waitFor(() => expect(screen.queryByLabelText(NAME_LABEL)).toBeNull());

    // The folder stays for the next export, and the name starts over.
    await openExport(0);
    expect(folderInput().value).toBe("/media/usb");
    expect(nameInput().value).toMatch(DEFAULT_NAME);
  });

  it("starts Include logs off at each opening and resets backup scope", async () => {
    const exportControls = controls();
    const view = show(exportControls);
    await openExport(0);
    fireEvent.click(
      screen.getByRole("switch", { name: /modal\.data_folder_export\.include_logs$/ }),
    );
    fireEvent.click(screen.getByText("backup.scope.all"));

    view.rerender(
      createElement(DataFolderModal, { open: false, onClose: () => {}, exportControls }),
    );
    view.rerender(
      createElement(DataFolderModal, { open: true, onClose: () => {}, exportControls }),
    );
    await openExport(0);
    fireEvent.change(folderInput(), { target: { value: "/media/usb" } });
    act(() => exportButton().click());
    expect(exportControls.onStart).toHaveBeenCalledWith(
      IN_USE,
      "/media/usb",
      expect.stringMatching(DEFAULT_NAME),
      { backups: "none", logs: false },
    );
  });

  it("drops the reason of an export from before when the window opens", () => {
    const exportControls = controls();
    show(exportControls);
    expect(exportControls.clearFailure).toHaveBeenCalledTimes(1);
  });

  it("opens the running copy in its choice's card with Stop, and locks the list", async () => {
    const exportControls = controls({ job: { ...running, target: OTHER } });
    show(exportControls);
    await screen.findByText(ROW_TITLE);

    const stop = await screen.findByRole("button", { name: "modal.data_folder_export.stop" });
    expect(screen.getByText("modal.data_folder_export.hold_note_other")).toBeDefined();
    expect(alwaysButton()).toHaveProperty("disabled", true);
    act(() => pressStop(stop));
    expect(exportControls.onStop).toHaveBeenCalledTimes(1);
  });

  it("says what the running copy is doing", async () => {
    const lines = [
      "modal.data_folder_export.measuring",
      "modal.data_folder_export.progress",
      "modal.data_folder_export.finishing",
    ];
    const shown = () => lines.filter((line) => screen.queryByText(line) !== null);
    const at = (progress: DataFolderExportJob["progress"]) =>
      createElement(DataFolderModal, {
        open: true,
        onClose: () => {},
        exportControls: controls({ canStart: false, job: { ...running, progress } }),
      });
    const view = render(at(null), { wrapper: DeleteProviderWrapper });
    await waitFor(() => expect(shown()).toEqual(["modal.data_folder_export.measuring"]));
    view.rerender(at({ bytesDone: 10, bytesTotal: 40, stoppable: true }));
    expect(shown()).toEqual(["modal.data_folder_export.progress"]);
    view.rerender(at({ bytesDone: 40, bytesTotal: 40, stoppable: false }));
    expect(shown()).toEqual(["modal.data_folder_export.finishing"]);
  });

  it("marks the folder in use", async () => {
    show(controls());
    await screen.findByText(ROW_TITLE);
    expect(screen.getAllByText("folder_list.badge.in_use")).toHaveLength(1);
  });
});

describe("DataFolderModal apply", () => {
  /** Put Default first while the row is in use, and apply; the apply waits for `finish`. */
  async function applyDefault(
    onClose: () => void,
    onNotice: (message: string) => void,
    firstAway: DataFolderApplied["firstAway"] = null,
    unchangedNames: DataFolderApplied["unchangedNames"] = [],
  ) {
    listed = view(1);
    let finish: () => void = () => undefined;
    apply.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () =>
            resolve({
              rootPath: "/app",
              source: "default",
              switched: firstAway === null,
              firstAway,
              ended: [],
              unchangedNames,
            });
        }),
    );
    const props = { open: true, onClose, onNotice, exportControls: controls() };
    const rendered = render(createElement(DataFolderModal, props), {
      wrapper: DeleteProviderWrapper,
    });
    await screen.findByText(ROW_TITLE);
    fireEvent.click(alwaysButton("folder_list.choice.default"));
    await waitFor(() => expect(footerButton("action.apply")).toHaveProperty("disabled", false));
    fireEvent.click(footerButton("action.apply")!);
    expect(footerButton("modal.data_folder.apply_confirm_action")).toBeNull();
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    return { rendered, props, finish: () => finish() };
  }

  it("closes at once when Apply ends, and only then starts the new data folder's opening", async () => {
    const order: string[] = [];
    const onClose = vi.fn(() => void order.push("close"));
    const onNotice = vi.fn();
    adoptDataFolder.mockImplementationOnce(() => void order.push("adopt"));
    const { finish } = await applyDefault(onClose, onNotice);
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => finish());
    expect(order).toEqual(["close", "adopt"]);
    // The Gate says it, once the new data folder is in.
    expect(adoptDataFolder).toHaveBeenCalledWith({ done: "applied", unchangedNames: [] });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("closes while Apply runs, and the opening still starts when it ends", async () => {
    const onClose = vi.fn();
    const { rendered, props, finish } = await applyDefault(onClose, vi.fn());

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    rendered.rerender(createElement(DataFolderModal, { ...props, open: false }));

    await act(async () => finish());
    expect(adoptDataFolder).toHaveBeenCalledWith({ done: "applied", unchangedNames: [] });
  });

  it("checks a saved folder that does not answer from its own card, once it is back", async () => {
    listed = { ...view(1), inUse: "default" };
    status.mockImplementation(async (path) =>
      path === "/data/other" ? { state: "missing", content: null, details: null } : VALID,
    );
    show(controls());
    await screen.findByText("folder_list.row.away");
    // The first card has one check, whatever asks for it.
    const check = screen.getByRole("button", { name: "folder_list.action.check_again" });

    status.mockClear();
    status.mockResolvedValue(VALID);
    fireEvent.click(check);
    await waitFor(() => expect(status.mock.calls).toEqual([["/data/other"]]));
    await waitFor(() =>
      expect(screen.getAllByText(/^folder_list\.data_folder\.valid/)).toHaveLength(2),
    );
    expect(screen.queryByText("folder_list.row.away")).toBeNull();
    expect(screen.queryByRole("button", { name: "folder_list.action.check_again" })).toBeNull();
  });

  it("says why the first folder is not open yet, once the list is saved", async () => {
    const onNotice = vi.fn();
    const { finish } = await applyDefault(vi.fn(), onNotice, {
      choice: { kind: "fixed", choice: "default" },
      reason: "missing",
    });
    await act(async () => finish());
    expect(onNotice).toHaveBeenCalledWith("modal.data_folder.first_away");
    // The data folder in use stays.
    expect(adoptDataFolder).not.toHaveBeenCalled();
  });

  it("says which folder did not take its new name, beside what the Apply did", async () => {
    const unchanged = { path: "/data/other", reason: "no_permission" } as const;
    const { finish } = await applyDefault(vi.fn(), vi.fn(), null, [unchanged]);
    await act(async () => finish());
    expect(adoptDataFolder).toHaveBeenCalledWith({ done: "applied", unchangedNames: [unchanged] });
  });

  it("moves a folder to first place without opening it", async () => {
    apply.mockResolvedValueOnce({
      rootPath: "/app",
      source: "default",
      switched: false,
      firstAway: null,
      ended: [],
      unchangedNames: [],
    });
    show(controls());
    await screen.findByText(ROW_TITLE);
    await waitFor(() =>
      expect(screen.getAllByText("folder_list.data_folder.valid")).toHaveLength(2),
    );
    fireEvent.keyDown(screen.getAllByRole("button", { name: "action.drag_reorder" })[1], {
      key: "ArrowUp",
    });
    await act(async () => footerButton("action.apply")!.click());
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ open: "default" }));
    expect(adoptDataFolder).not.toHaveBeenCalled();
  });

  it("keeps the data folder in use when the row that moved is renamed too", async () => {
    apply.mockResolvedValueOnce({
      rootPath: "/app",
      source: "default",
      switched: false,
      firstAway: null,
      ended: [],
      unchangedNames: [],
    });
    show(controls());
    await openChoiceMenu(1);
    fireEvent.click(menuItem("folder_list.action.edit"));
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("folder_list.field.name"), {
      target: { value: "Red drive" },
    });
    await act(async () => footerButton("action.apply")!.click());
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ open: "default" }));
  });

  describe("with another folder put at the top", () => {
    /** The name of the card that wears the accent border, the only one pressed. */
    function chosenCard(): string {
      const pressed = document.querySelectorAll("[aria-pressed=true]");
      expect(pressed).toHaveLength(1);
      return pressed[0].textContent ?? "";
    }

    async function openList() {
      show(controls());
      await screen.findByText(ROW_TITLE);
      expect(chosenCard()).toContain("folder_list.badge.in_use");
    }

    async function addFolder() {
      await openList();
      fireEvent.click(screen.getByRole("button", { name: "folder_list.action.add" }));
      fireEvent.change(await screen.findByLabelText("folder_list.field.path"), {
        target: { value: "/data/new" },
      });
      await waitFor(() => expect(footerButton("action.apply")).toHaveProperty("disabled", false));
    }

    const applied = (switched: boolean): DataFolderApplied => ({
      rootPath: switched ? "/data/new" : "/app",
      source: switched ? "row" : "default",
      switched,
      firstAway: null,
      ended: [],
      unchangedNames: [],
    });

    it("marks a new folder, which Apply opens", async () => {
      apply.mockResolvedValueOnce(applied(true));
      await addFolder();
      expect(chosenCard()).toContain("/data/new");
      await act(async () => footerButton("action.apply")!.click());
      expect(apply.mock.calls[0][0]).not.toHaveProperty("open");
      expect(adoptDataFolder).toHaveBeenCalledTimes(1);
    });

    it("marks the folder of Use always, and keeps the one in use open once that is picked", async () => {
      apply.mockResolvedValueOnce(applied(false));
      await openList();
      await foldersChecked();
      fireEvent.click(alwaysButton());
      expect(chosenCard()).toContain(ROW_TITLE);
      fireEvent.click(screen.getByText("folder_list.badge.in_use"));
      expect(chosenCard()).toContain("folder_list.badge.in_use");
      expect(screen.getByText("folder_list.session_only")).toBeDefined();
      await act(async () => footerButton("action.apply")!.click());
      expect(apply).toHaveBeenCalledWith(expect.objectContaining({ open: "default" }));
      expect(adoptDataFolder).not.toHaveBeenCalled();
    });
  });

  it.each([true, false])(
    "shows a session hint only for an explicit choice (sessionOnly=%s)",
    async (sessionOnly) => {
      listed = { ...view("default"), inUse: 1, sessionOnly };
      show(controls());
      await screen.findByText("folder_list.badge.in_use");
      expect(Boolean(screen.queryByText("folder_list.session_only"))).toBe(sessionOnly);
    },
  );

  it("keeps the pending selection on a second click and returns to first through Deselect", async () => {
    show(controls());
    const row = await screen.findByRole("button", { name: `${USE_THIS_TIME}: ${ROW_TITLE}` });
    fireEvent.click(row);
    fireEvent.click(row);
    expect(row.getAttribute("aria-pressed")).toBe("true");
    await openChoiceMenu(1);
    fireEvent.click(menuItem("folder_list.action.not_this_time"));
    expect(row.getAttribute("aria-pressed")).toBe("false");
    expect(footerButton("action.apply")).toHaveProperty("disabled", true);
    expect(apply).not.toHaveBeenCalled();
  });

  it("stages the first folder when deselecting an active session choice", async () => {
    listed = { ...view("default"), inUse: 1, sessionOnly: true };
    apply.mockResolvedValueOnce({
      rootPath: "/app",
      source: "default",
      switched: true,
      firstAway: null,
      ended: [],
      unchangedNames: [],
    });
    show(controls());
    await openChoiceMenu(1);
    fireEvent.click(menuItem("folder_list.action.not_this_time"));
    expect(apply).not.toHaveBeenCalled();
    await act(async () => footerButton("action.apply")!.click());
    expect(apply).toHaveBeenCalledWith(
      expect.objectContaining({ open: "default", changes: { groups: {} } }),
    );
  });

  it("cancels a pending choice when clicking the folder in use", async () => {
    show(controls());
    fireEvent.click(await screen.findByRole("button", { name: `${USE_THIS_TIME}: ${ROW_TITLE}` }));
    expect(screen.getByText("folder_list.badge.unsaved")).toBeDefined();
    expect(screen.getByText("folder_list.session_only")).toBeDefined();
    fireEvent.click(screen.getByText("folder_list.badge.in_use"));
    expect(screen.queryByText("folder_list.session_only")).toBeNull();
    expect(screen.queryByText("folder_list.badge.unsaved")).toBeNull();
    expect(footerButton("action.apply")).toHaveProperty("disabled", true);
    expect(apply).not.toHaveBeenCalled();
  });

  it("stages and cancels the data folder selection through the same menu action", async () => {
    show(controls());
    await openChoiceMenu(1);
    fireEvent.click(menuItem(USE_THIS_TIME));
    expect(screen.getByText("folder_list.badge.unsaved")).toBeDefined();
    await openChoiceMenu(0);
    fireEvent.click(menuItem(USE_THIS_TIME));
    expect(screen.queryByText("folder_list.badge.unsaved")).toBeNull();
    expect(apply).not.toHaveBeenCalled();
  });

  it("discards a session choice without opening the folder", async () => {
    const onClose = vi.fn();
    render(createElement(DataFolderModal, { open: true, onClose, exportControls: controls() }), {
      wrapper: DeleteProviderWrapper,
    });
    const row = await screen.findByRole("button", { name: `${USE_THIS_TIME}: ${ROW_TITLE}` });
    fireEvent.click(row);
    expect(screen.getByText("folder_list.badge.unsaved")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "action.close" }));
    fireEvent.click(screen.getByRole("button", { name: "modal.unsaved.discard" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
    expect(adoptDataFolder).not.toHaveBeenCalled();
  });

  it("opens a data folder this time, with the list as it is", async () => {
    apply.mockResolvedValue({
      rootPath: "/data/other",
      source: "row",
      switched: true,
      firstAway: null,
      ended: [],
      unchangedNames: [],
    });
    const onClose = vi.fn();
    const onNotice = vi.fn();
    render(
      createElement(DataFolderModal, {
        open: true,
        onClose,
        onNotice,
        exportControls: controls(),
      }),
      { wrapper: DeleteProviderWrapper },
    );
    const row = await screen.findByRole("button", { name: `${USE_THIS_TIME}: ${ROW_TITLE}` });
    fireEvent.click(row);
    expect(apply).not.toHaveBeenCalled();
    expect(adoptDataFolder).not.toHaveBeenCalled();
    await act(async () => footerButton("action.apply")!.click());
    expect(footerButton("modal.data_folder.apply_confirm_action")).toBeNull();
    expect(apply).toHaveBeenCalledWith({
      changes: { groups: {} },
      open: 1,
      initialSettings: { locale: createDefaultAppSettings().ui.locale },
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onNotice).not.toHaveBeenCalled();
    expect(adoptDataFolder).toHaveBeenCalledWith({ done: "opened", unchangedNames: [] });
  });

  it("keeps Select in the main menu after reordering saved choices", async () => {
    show(controls());
    await screen.findByText(ROW_TITLE);
    fireEvent.keyDown(screen.getAllByRole("button", { name: "action.drag_reorder" })[1], {
      key: "ArrowUp",
    });
    await openChoiceMenu(0);
    expect(menuItem(USE_THIS_TIME).disabled).toBe(false);
    const row = screen.getByRole("button", { name: `${USE_THIS_TIME}: ${ROW_TITLE}` });
    fireEvent.click(menuItem(USE_THIS_TIME));
    expect(row.getAttribute("aria-pressed")).toBe("true");
    expect(apply).not.toHaveBeenCalled();
  });

  it("holds Apply until the list changes", async () => {
    show(controls());
    await screen.findByText(ROW_TITLE);
    expect(footerButton("action.apply")).toHaveProperty("disabled", true);
  });

  it("locks the list and says why while a newer Upriv wrote it", async () => {
    tooNew = [{ file: "data_folder_list", formatVersion: 2, readsUpTo: 1 }];
    show(controls());
    expect(await screen.findByText("modal.data_folder.list_too_new")).toBeDefined();
    expect(screen.getByRole("button", { name: "folder_list.action.add" })).toHaveProperty(
      "disabled",
      true,
    );
  });
});
