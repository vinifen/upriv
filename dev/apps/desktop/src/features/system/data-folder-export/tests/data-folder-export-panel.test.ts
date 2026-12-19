/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DataFolderExportTarget } from "@upriv/shared";
import { DataFolderExportPanel } from "../DataFolderExportPanel";
import type {
  DataFolderExportControls,
  DataFolderExportDestination,
} from "../dataFolderExportTypes";

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/platform/services", () => ({ useDataFolderService: () => ({}) }));

const BACKUPS = "modal.data_folder_export.include_backups";
const LOGS = "modal.data_folder_export.include_logs";
const EXPORT = "modal.data_folder_export.confirm";
const IN_USE: DataFolderExportTarget = { row: null, inUse: true };
const OTHER: DataFolderExportTarget = { row: 2, inUse: false };

function controls(patch: Partial<DataFolderExportControls> = {}): DataFolderExportControls {
  return {
    canStart: true,
    job: null,
    written: null,
    clearWritten: vi.fn(),
    onStart: vi.fn(() => true),
    onStop: vi.fn(),
    ...patch,
  };
}

function destination(
  patch: Partial<DataFolderExportDestination> = {},
): DataFolderExportDestination {
  return {
    folder: {
      path: "/media/usb",
      setPath: vi.fn(),
      picking: false,
      pickFailed: false,
      fieldRef: { current: null },
      choose: vi.fn(),
      chooseIfMissing: vi.fn(() => false),
      cancelPick: vi.fn(),
    },
    zipName: "trip copy",
    setZipName: vi.fn(),
    resetZipName: vi.fn(),
    includeBackups: true,
    setIncludeBackups: vi.fn(),
    includeLogs: false,
    setIncludeLogs: vi.fn(),
    ...patch,
  };
}

function show({
  panelControls = controls(),
  panelDestination = destination(),
  target = IN_USE,
  blocked = false,
}: {
  panelControls?: DataFolderExportControls;
  panelDestination?: DataFolderExportDestination;
  target?: DataFolderExportTarget;
  blocked?: boolean;
} = {}) {
  const onClose = vi.fn();
  render(
    createElement(DataFolderExportPanel, {
      controls: panelControls,
      destination: panelDestination,
      target,
      blocked,
      onClose,
    }),
  );
  return { panelControls, panelDestination, onClose };
}

const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

describe("DataFolderExportPanel", () => {
  afterEach(cleanup);

  it("starts with backups in and logs out, and asks for each change", () => {
    const { panelDestination } = show();
    const backups = screen.getByLabelText(BACKUPS);
    const logs = screen.getByLabelText(LOGS);
    expect(backups.getAttribute("aria-checked")).toBe("true");
    expect(logs.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(backups);
    fireEvent.click(logs);
    expect(panelDestination.setIncludeBackups).toHaveBeenCalledWith(false);
    expect(panelDestination.setIncludeLogs).toHaveBeenCalledWith(true);
  });

  it("exports its choice with what it holds, from Export and from Enter", () => {
    const { panelControls } = show({
      target: OTHER,
      panelDestination: destination({ includeBackups: false, includeLogs: true }),
    });
    fireEvent.click(button(EXPORT));
    fireEvent.keyDown(screen.getByDisplayValue("trip copy"), { key: "Enter" });
    expect(panelControls.onStart).toHaveBeenCalledTimes(2);
    expect(panelControls.onStart).toHaveBeenCalledWith(OTHER, "/media/usb", "trip copy", {
      backups: false,
      logs: true,
    });
  });

  it("says what the copy holds back: every vault for the data folder in use, the list otherwise", () => {
    show();
    expect(screen.getByText("modal.data_folder_export.hold_note")).toBeDefined();
    cleanup();
    show({ target: OTHER });
    expect(screen.getByText("modal.data_folder_export.hold_note_other")).toBeDefined();
  });

  it("waits on vault work only for the data folder in use", () => {
    show({ panelControls: controls({ canStart: false }) });
    expect(button(EXPORT).disabled).toBe(true);
    cleanup();
    show({ panelControls: controls({ canStart: false }), target: OTHER });
    expect(button(EXPORT).disabled).toBe(false);
    cleanup();
    show({ target: OTHER, blocked: true });
    expect(button(EXPORT).disabled).toBe(true);
  });

  it("closes from Cancel", () => {
    const { onClose } = show();
    fireEvent.click(button("action.cancel"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows the running copy with Stop copy in Export copy's place, and no Cancel", () => {
    show({
      target: OTHER,
      panelControls: controls({
        job: { id: "job-1", target: OTHER, startedAt: 1, progress: null, stoppingSince: null },
      }),
    });
    expect(screen.getByText("modal.data_folder_export.stop")).toBeDefined();
    expect(screen.queryByRole("button", { name: EXPORT })).toBeNull();
    expect(screen.queryByRole("button", { name: "action.cancel" })).toBeNull();
    expect(screen.queryByLabelText(BACKUPS)).toBeNull();
  });

  it("shows the saved line only in the card of the choice it copied", () => {
    const written = { path: "/media/usb/trip copy.zip", size: 10, target: OTHER };
    show({ target: OTHER, panelControls: controls({ written }) });
    expect(screen.getByText("modal.data_folder_export.done")).toBeDefined();
    cleanup();
    show({ target: IN_USE, panelControls: controls({ written }) });
    expect(screen.queryByText("modal.data_folder_export.done")).toBeNull();
  });
});
