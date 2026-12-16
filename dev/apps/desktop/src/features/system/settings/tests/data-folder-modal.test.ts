/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultAppSettings,
  type DataFolderApplied,
  type DataFolderListView,
  type DataFolderStatus,
  type TooNewFile,
} from "@upriv/shared";
import { DataFolderDeleteProvider, type DataFolderExportJob } from "@upriv/shared/react";
import type { DataFolderExportControls } from "@/features/system/data-folder-export";
import { pressStop } from "@/lib/tests/pressStop";
import { DataFolderModal } from "../DataFolderModal";

const HERE = "a".repeat(32);
const pickFolder = vi.fn<(initial: string | null, title: string) => Promise<string | null>>();
const apply = vi.fn<() => Promise<DataFolderApplied>>();
const adoptDataFolder = vi.fn(async () => undefined);

/** This device keeps one row, `Other`; `selected` is the data folder in use. */
function view(selected: 1 | "default"): DataFolderListView {
  return {
    groups: {
      [HERE]: {
        system: "linux",
        selected,
        next_number: 2,
        rows: [{ number: 1, name: "Other", path: "/data/other" }],
      },
    },
    defaultFolder: "/app",
    explicit: null,
  };
}
let listed = view("default");
let tooNew: TooNewFile[] = [];
const VALID: DataFolderStatus = { state: "ok", content: "valid", details: null };

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("@/lib/appVersion", () => ({
  getAppVersion: async () => ({ distribution: "portable" }),
  getSessionAppVersion: () => null,
}));
vi.mock("../AppSettingsContext", () => ({
  useAppSettingsContext: () => ({ settings: createDefaultAppSettings(), adoptDataFolder }),
}));
vi.mock("@/platform/services", () => {
  // One object each, as the real provider gives: effects keyed on them run once.
  const service = {
    pickFolder: (initial: string | null, title: string) => pickFolder(initial, title),
    list: async () => listed,
    status: async () => VALID,
    apply: () => apply(),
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
    useDataFolderService: () => service,
    useJobService: () => jobs,
    useDeviceService: () => device,
    useTooNew: () => tooNew,
  };
});

const DEFAULT_TITLE = "folder_list.choice.default";
const ROW_TITLE = "Other";
const EXPORT_TITLE = "modal.data_folder_export.title";

function controls(patch: Partial<DataFolderExportControls> = {}): DataFolderExportControls {
  return {
    canStart: true,
    job: null,
    written: null,
    clearWritten: vi.fn(),
    outsideBackups: 0,
    onStart: vi.fn(() => true),
    onStop: vi.fn(),
    ...patch,
  };
}

const running: DataFolderExportJob = {
  id: "job-running",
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
    apply: () => apply(),
    search: async () => ({ found: false, switch: null, ended: [] }),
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
  pickFolder.mockReset();
  apply.mockReset();
  listed = view("default");
  tooNew = [];
});

function nameInput(): HTMLInputElement {
  return screen.getByLabelText("modal.data_folder_export.name_label");
}

function folderInput(): HTMLInputElement {
  return screen.getByLabelText("modal.export_folder.label");
}

/** Disabled by itself or by the option's fieldset. */
function inactive(element: HTMLElement): boolean {
  return element.matches(":disabled");
}

/** The option's card wears the attention border: chosen and a step is left. */
function needsStep(title: string): boolean {
  const card = screen.getByText(title).closest("label");
  return card?.className.includes("vault-status-recovery") ?? false;
}

const DEFAULT_NAME = /^upriv-\d{4}-\d{2}-\d{2}-\d{6}$/;

describe("DataFolderModal export choice", () => {
  it("swaps Apply for Export, and a folder option brings Apply back", async () => {
    show(controls());
    await screen.findByText(ROW_TITLE);
    expect(footerButton("action.apply")).not.toBeNull();

    fireEvent.click(screen.getByText(EXPORT_TITLE));
    expect(footerButton("action.apply")).toBeNull();
    expect(footerButton("modal.data_folder_export.confirm")).toHaveProperty("disabled", true);

    fireEvent.click(screen.getByText(DEFAULT_TITLE));
    await waitFor(() => expect(footerButton("action.apply")).not.toBeNull());
    expect(footerButton("modal.data_folder_export.confirm")).toBeNull();
  });

  it("drops a folder draft when Export a copy is chosen", async () => {
    const onDirtyChange = vi.fn();
    show(controls(), { onDirtyChange });

    fireEvent.click(await screen.findByText(ROW_TITLE));
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));

    fireEvent.click(screen.getByText(EXPORT_TITLE));
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
    expect(footerButton("modal.data_folder_export.confirm")).not.toBeNull();
  });

  it("shows Export a copy's fields before it is chosen, inactive until then", () => {
    show(controls());
    expect(inactive(nameInput())).toBe(true);
    expect(inactive(folderInput())).toBe(true);
    expect(inactive(screen.getByRole("button", { name: "modal.export_folder.choose" }))).toBe(true);

    fireEvent.click(screen.getByText(EXPORT_TITLE));
    expect(inactive(nameInput())).toBe(false);
    expect(inactive(folderInput())).toBe(false);
  });

  it("opens nothing when Export a copy is chosen, and marks it until a folder is set", () => {
    show(controls());

    fireEvent.click(screen.getByText(EXPORT_TITLE));
    expect(pickFolder).not.toHaveBeenCalled();
    expect(needsStep(EXPORT_TITLE)).toBe(true);
    expect(footerButton("modal.data_folder_export.confirm")).toHaveProperty("disabled", true);

    fireEvent.change(folderInput(), { target: { value: "/media/usb" } });
    expect(needsStep(EXPORT_TITLE)).toBe(false);
    expect(footerButton("modal.data_folder_export.confirm")).toHaveProperty("disabled", false);
  });

  it("takes a folder from Choose folder or typed, and refuses a relative one", async () => {
    pickFolder.mockResolvedValue("/media/usb");
    show(controls());
    fireEvent.click(screen.getByText(EXPORT_TITLE));

    fireEvent.click(screen.getByRole("button", { name: "modal.export_folder.choose" }));
    await waitFor(() => expect(folderInput().value).toBe("/media/usb"));

    fireEvent.change(folderInput(), { target: { value: "Downloads" } });
    expect(screen.getByText("modal.export_folder.not_absolute")).toBeDefined();
    expect(needsStep(EXPORT_TITLE)).toBe(true);
    expect(footerButton("modal.data_folder_export.confirm")).toHaveProperty("disabled", true);
  });

  it("exports the named zip into the chosen folder from the footer", () => {
    const exportControls = controls();
    show(exportControls);

    fireEvent.click(screen.getByText(EXPORT_TITLE));
    expect(nameInput().value).toMatch(DEFAULT_NAME);
    fireEvent.change(folderInput(), { target: { value: " /media/usb " } });
    fireEvent.change(nameInput(), { target: { value: " trip copy.zip " } });

    act(() => {
      footerButton("modal.data_folder_export.confirm")?.click();
    });
    expect(exportControls.onStart).toHaveBeenCalledWith("/media/usb", "trip copy", true);
  });

  it("goes from the name to the folder picker on Enter, then exports", async () => {
    pickFolder.mockResolvedValue("/media/usb");
    const exportControls = controls();
    show(exportControls);
    fireEvent.click(screen.getByText(EXPORT_TITLE));

    // A name that cannot be used keeps Enter in its field.
    fireEvent.change(nameInput(), { target: { value: "trip/copy" } });
    fireEvent.keyDown(nameInput(), { key: "Enter" });
    expect(pickFolder).not.toHaveBeenCalled();

    fireEvent.change(nameInput(), { target: { value: "trip copy" } });
    fireEvent.keyDown(nameInput(), { key: "Enter" });
    expect(pickFolder).toHaveBeenCalledWith(null, "modal.data_folder_export.picker_title");
    expect(document.activeElement).toBe(folderInput());
    expect(exportControls.onStart).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(footerButton("modal.data_folder_export.confirm")).toHaveProperty("disabled", false),
    );
    expect(folderInput().value).toBe("/media/usb");

    fireEvent.keyDown(nameInput(), { key: "Enter" });
    expect(exportControls.onStart).toHaveBeenCalledWith("/media/usb", "trip copy", true);
    expect(pickFolder).toHaveBeenCalledOnce();
  });

  it("keeps the folder after an export, while the name starts over", () => {
    const exportControls = controls();
    const view = show(exportControls);
    fireEvent.click(screen.getByText(EXPORT_TITLE));
    fireEvent.change(folderInput(), { target: { value: "/media/usb" } });
    fireEvent.change(nameInput(), { target: { value: "trip copy" } });
    act(() => {
      footerButton("modal.data_folder_export.confirm")?.click();
    });

    view.rerender(
      createElement(DataFolderModal, {
        open: true,
        onClose: () => {},
        exportControls: {
          ...exportControls,
          written: { path: "/media/usb/trip copy.zip", size: 1 },
        },
      }),
    );
    expect(folderInput().value).toBe("/media/usb");
    expect(nameInput().value).toMatch(DEFAULT_NAME);
    expect(footerButton("modal.data_folder_export.confirm")).toHaveProperty("disabled", false);
  });

  it("turns Export off and says why while the name cannot be used", () => {
    show(controls());
    fireEvent.click(screen.getByText(EXPORT_TITLE));
    fireEvent.change(folderInput(), { target: { value: "/media/usb" } });
    expect(footerButton("modal.data_folder_export.confirm")).toHaveProperty("disabled", false);

    fireEvent.change(nameInput(), { target: { value: "trip/copy" } });
    expect(needsStep(EXPORT_TITLE)).toBe(true);
    expect(screen.getByText("error.data_folder_export_name_invalid")).toBeDefined();
    expect(footerButton("modal.data_folder_export.confirm")).toHaveProperty("disabled", true);

    fireEvent.change(nameInput(), { target: { value: "" } });
    expect(screen.queryByText("error.data_folder_export_name_invalid")).toBeNull();
    expect(footerButton("modal.data_folder_export.confirm")).toHaveProperty("disabled", true);
  });

  it("starts a fresh name after an export, and keeps a typed one after a failure", () => {
    const exportControls = controls();
    const view = show(exportControls);
    fireEvent.click(screen.getByText(EXPORT_TITLE));
    fireEvent.change(nameInput(), { target: { value: "trip copy" } });

    // A failed export ends with nothing written.
    view.rerender(
      createElement(DataFolderModal, {
        open: true,
        onClose: () => {},
        exportControls: { ...exportControls },
      }),
    );
    expect(nameInput().value).toBe("trip copy");

    view.rerender(
      createElement(DataFolderModal, {
        open: true,
        onClose: () => {},
        exportControls: {
          ...exportControls,
          written: { path: "/media/usb/trip copy.zip", size: 1 },
        },
      }),
    );
    expect(nameInput().value).toMatch(DEFAULT_NAME);
  });

  it("says the zip was saved by name, without its path", () => {
    show(controls({ written: { path: "/media/usb/trip copy.zip", size: 1 } }));
    expect(screen.getByText("modal.data_folder_export.done")).toBeDefined();
    expect(screen.queryByDisplayValue("/media/usb/trip copy.zip")).toBeNull();
  });

  it("drops the saved line when the window opens and when it closes", () => {
    const exportControls = controls();
    const view = show(exportControls);
    expect(exportControls.clearWritten).toHaveBeenCalledTimes(1);

    view.rerender(
      createElement(DataFolderModal, { open: false, onClose: () => {}, exportControls }),
    );
    expect(exportControls.clearWritten).toHaveBeenCalledTimes(2);
  });

  it("keeps Export a copy chosen while it runs and offers Stop", async () => {
    const exportControls = controls({ canStart: false, job: running });
    show(exportControls, { vaultActivityBlocksChange: true });

    fireEvent.click(await screen.findByText(DEFAULT_TITLE));
    expect(footerButton("action.apply")).toBeNull();

    const stop = footerButton("modal.data_folder_export.stop");
    expect(stop).not.toBeNull();
    act(() => pressStop(stop as HTMLElement));
    expect(exportControls.onStop).toHaveBeenCalledTimes(1);
  });

  it("says what the running copy is doing", () => {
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
    expect(shown()).toEqual(["modal.data_folder_export.measuring"]);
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

  it("titles Export a copy apart from the folder list, with a subtitle", async () => {
    show(controls());
    const defaultOption = await screen.findByText(DEFAULT_TITLE);
    const heading = screen.getByRole("heading", { name: "modal.data_folder.copy_heading" });
    const hint = screen.getByText("modal.data_folder.copy_hint");
    const exportOption = screen.getByText(EXPORT_TITLE);
    const follows = (before: Node, after: Node) =>
      Boolean(before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(defaultOption, heading)).toBe(true);
    expect(follows(heading, hint)).toBe(true);
    expect(follows(hint, exportOption)).toBe(true);
  });
});

describe("DataFolderModal apply", () => {
  /** Apply Default while the row is in use; the apply waits for `finish`. */
  async function applyDefault(onClose: () => void, onNotice: (message: string) => void) {
    listed = view(1);
    let finish: () => void = () => undefined;
    apply.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () =>
            resolve({ rootPath: "/app", source: "default", switched: true, ended: [] });
        }),
    );
    const props = { open: true, onClose, onNotice, exportControls: controls() };
    const rendered = render(createElement(DataFolderModal, props), {
      wrapper: DeleteProviderWrapper,
    });
    fireEvent.click(await screen.findByText(DEFAULT_TITLE));
    // Default's check settles first; Apply waits for it.
    await waitFor(() => {
      const button = footerButton("action.apply");
      if (button) fireEvent.click(button);
      expect(footerButton("modal.data_folder.apply_confirm_action")).not.toBeNull();
    });
    fireEvent.click(footerButton("modal.data_folder.apply_confirm_action") as HTMLElement);
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    return { rendered, props, finish: () => finish() };
  }

  it("closes while Apply runs, and the list toast reports how it ended", async () => {
    const onClose = vi.fn();
    const onNotice = vi.fn();
    const { rendered, props, finish } = await applyDefault(onClose, onNotice);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    rendered.rerender(createElement(DataFolderModal, { ...props, open: false }));

    await act(async () => finish());
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("modal.data_folder.applied"));
    expect(adoptDataFolder).toHaveBeenCalled();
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
    const radio = screen.getByText(DEFAULT_TITLE).closest("label")?.querySelector("input");
    expect(radio).toHaveProperty("disabled", true);
  });
});
