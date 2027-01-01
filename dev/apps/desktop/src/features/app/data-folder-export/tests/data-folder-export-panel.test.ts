/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement, createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackupService, DataFolderExportTarget } from "@upriv/shared";
import { backupPreviewRow } from "@/lib/tests/backupStubs";
import { DataFolderExportPanel } from "../DataFolderExportPanel";
import type {
  DataFolderExportControls,
  DataFolderExportDestination,
} from "../dataFolderExportTypes";

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const service = vi.hoisted(() => ({ preview: vi.fn<BackupService["preview"]>() }));
vi.mock("@/platform/services", () => ({
  useBackupService: () => service,
  useDataFolderService: () => ({}),
}));

const BACKUPS = "backup.scope.all";
const LOGS = "modal.data_folder_export.include_logs";
const EXPORT = "modal.data_folder_export.confirm";
const IN_USE: DataFolderExportTarget = { row: null, inUse: true };
const OTHER: DataFolderExportTarget = { row: 2, inUse: false };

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
      cancelPick: vi.fn(),
    },
    zipName: "trip copy",
    setZipName: vi.fn(),
    resetZipName: vi.fn(),
    includeBackups: "none",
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
  beforeEach(() => {
    service.preview = vi.fn().mockResolvedValue([backupPreviewRow()]);
  });
  afterEach(cleanup);

  it("requires an explicit choice to omit offline folders and resets consent on retry", async () => {
    service.preview = vi.fn().mockResolvedValue([
      { vault: "notes", path: "/local", active: true, availability: "ready", count: 1, bytes: 12 },
      {
        vault: "photos",
        path: "/drive",
        active: false,
        availability: "skippable",
        count: 0,
        bytes: 0,
      },
    ]);
    const { panelDestination } = show({
      target: OTHER,
      panelDestination: destination({ includeBackups: "all" }),
    });
    const consent = await screen.findByLabelText("backup.scope.partial");
    expect(service.preview).toHaveBeenCalledWith({ row: 2 });
    expect(consent.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(consent);
    expect(panelDestination.setIncludeBackups).toHaveBeenLastCalledWith("available_all");
    fireEvent.click(button("action.retry"));
    expect(panelDestination.setIncludeBackups).toHaveBeenLastCalledWith("all");
    expect(service.preview).toHaveBeenCalledTimes(2);
    await screen.findByLabelText("backup.scope.partial");
  });
  it.each([
    ["refused", "backup.scope.refused"],
    ["too_new", "vault.status.too_new"],
  ])(
    "blocks %s even when some backups were listed and partial export was accepted",
    async (availability, message) => {
      service.preview = vi
        .fn()
        .mockResolvedValue([
          { vault: "notes", path: "/drive", active: false, availability, count: 2, bytes: 50 },
        ]);
      const { panelControls } = show({
        panelDestination: destination({ includeBackups: "available_all" }),
      });
      await screen.findByText(`notes · /drive ${message}`);
      expect(screen.queryByLabelText("backup.scope.partial")).toBeNull();
      expect(button(EXPORT).disabled).toBe(true);
      fireEvent.keyDown(screen.getByDisplayValue("trip copy"), { key: "Enter" });
      expect(panelControls.onStart).not.toHaveBeenCalled();
    },
  );
  it("holds the room of what each option takes until the folders answer", async () => {
    let answer = (_rows: unknown) => {};
    service.preview = vi.fn(() => new Promise<unknown>((resolve) => (answer = resolve)));
    const blocked = show({ panelDestination: destination({ includeBackups: "all" }) });
    expect(screen.getAllByRole("status", { name: "modal.info.loading" })).toHaveLength(2);
    expect(button(EXPORT).disabled).toBe(true);
    fireEvent.click(button(EXPORT));
    expect(blocked.panelControls.onStart).not.toHaveBeenCalled();

    await act(async () => answer([backupPreviewRow()]));
    expect(screen.queryByRole("status", { name: "modal.info.loading" })).toBeNull();
    expect(screen.getAllByText(/\/data\/upriv-backups\/notes/)).toHaveLength(2);
    expect(button(EXPORT).disabled).toBe(false);
  });

  it("does not offer partial consent for a failed preview", async () => {
    service.preview = vi.fn().mockRejectedValue(new Error("offline"));
    show({ panelDestination: destination({ includeBackups: "in_use" }) });
    const retries = await screen.findAllByRole<HTMLButtonElement>("button", {
      name: "action.retry",
    });
    // Each option shows its own step; only the chosen one's answers.
    expect(retries.map((retry) => retry.closest("fieldset")?.disabled)).toEqual([false, true]);
    expect(screen.queryByLabelText("backup.scope.partial")).toBeNull();
  });

  it("shows what an option holds before it is chosen", async () => {
    service.preview = vi.fn().mockResolvedValue([
      {
        vault: "photos",
        path: "/drive",
        active: false,
        availability: "skippable",
        count: 1,
        bytes: 5,
      },
    ]);
    const { panelDestination } = show({ target: OTHER });
    const consent = await screen.findByLabelText("backup.scope.partial");
    expect(consent.closest("fieldset")?.disabled).toBe(true);
    expect(screen.getByText(/^photos · \/drive/)).toBeDefined();
    fireEvent.click(screen.getByText("backup.scope.all"));
    expect(panelDestination.setIncludeBackups).toHaveBeenLastCalledWith("all");
  });

  it("names every folder that holds a backup or does not answer in the option's card", async () => {
    const folder = (vault: string, availability: string, count: number) => ({
      vault,
      path: `/${vault}`,
      active: vault === "notes",
      availability,
      count,
      bytes: count,
    });
    service.preview = vi
      .fn()
      .mockResolvedValue([
        folder("notes", "ready", 1),
        folder("photos", "ready", 2),
        folder("empty", "ready", 0),
        folder("away", "skippable", 0),
      ]);
    show();
    // One folder: its path, then what it holds.
    await screen.findByText("notes · /notes backup.scope.summary_one");
    const all = screen.getByText(/· \/photos ·/).textContent?.split("\n");
    expect(all).toEqual([
      "backup.scope.summary",
      "backup.scope.unavailable",
      "notes · /notes · backup.scope.summary_one",
      "photos · /photos · backup.scope.summary",
      "away · /away · folder_list.status.other",
    ]);
  });

  it("starts with backups out and logs out, and asks for each change", () => {
    const { panelDestination } = show();
    const backups = screen.getByText(BACKUPS);
    const logs = screen.getByLabelText(LOGS);
    expect(screen.getByText("backup.scope.none")).toBeDefined();
    expect(logs.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(backups);
    fireEvent.click(logs);
    expect(panelDestination.setIncludeBackups).toHaveBeenCalledWith("all");
    expect(panelDestination.setIncludeLogs).toHaveBeenCalledWith(true);
  });

  it("exports its choice with what it holds, from Export and from Enter", () => {
    const { panelControls } = show({
      target: OTHER,
      panelDestination: destination({ includeBackups: "none", includeLogs: true }),
    });
    fireEvent.click(button(EXPORT));
    fireEvent.keyDown(screen.getByDisplayValue("trip copy"), { key: "Enter" });
    expect(panelControls.onStart).toHaveBeenCalledTimes(2);
    expect(panelControls.onStart).toHaveBeenCalledWith(OTHER, "/media/usb", "trip copy", {
      backups: "none",
      logs: true,
    });
  });

  it("moves to the folder field from Enter in the name while the folder is missing", () => {
    const base = destination().folder;
    const panelDestination = destination({
      folder: { ...base, path: "", fieldRef: createRef<HTMLInputElement>() },
    });
    const { panelControls } = show({ panelDestination });
    fireEvent.keyDown(screen.getByDisplayValue("trip copy"), { key: "Enter" });
    expect(document.activeElement).toBe(screen.getByLabelText("modal.export_folder.label"));
    expect(panelDestination.folder.choose).not.toHaveBeenCalled();
    expect(panelControls.onStart).not.toHaveBeenCalled();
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

  it("says why a copy failed only in the card of the choice it copied", () => {
    const failure = { target: OTHER, error: new Error("away") };
    show({ target: OTHER, panelControls: controls({ failure }) });
    expect(screen.getByRole("alert").textContent).toBe("toast.data_folder_export_failed");
    expect(screen.getByDisplayValue("trip copy")).toBeDefined();
    cleanup();
    show({ target: IN_USE, panelControls: controls({ failure }) });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
