/** @vitest-environment jsdom */
import { act, cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  RpcError,
  createDefaultAppSettings,
  dataFolderNoticeText,
  type DataFolderApplied,
  type DataFolderResolveResult,
  type DataFolderReturned,
  type DataFolderSwitch,
  type UnchangedName,
} from "@upriv/shared";
import { DATA_FOLDER_RETURNED_POLL_MS, useDataFolderNotice } from "@upriv/shared/react";
import type { SetupScreen } from "../DataFolderSetupModal";
import { DataFolderGate } from "../DataFolderGate";

const resolve = vi.fn<(options: unknown) => Promise<DataFolderResolveResult>>();
const apply = vi.fn<(request: unknown) => Promise<DataFolderApplied>>();
const returned = vi.fn<() => Promise<DataFolderReturned>>();
const adoptDataFolder = vi.fn(async () => {});
let dataFolderEpoch = 0;

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params?.names ? `${key} ${params.names}` : key,
  }),
}));

vi.mock("../../settings/AppSettingsContext", () => ({
  useAppSettingsContext: () => ({
    settings: createDefaultAppSettings(),
    settingsReady: true,
    settingsLoadFailed: false,
    get dataFolderEpoch() {
      return dataFolderEpoch;
    },
    reloadSettings: async () => {},
    adoptDataFolder,
  }),
}));

const service = { resolve, apply, returned };
vi.mock("@/platform/services", () => ({ useDataFolderService: () => service }));

/**
 * Setup as a button that says which screen it shows; a click lands a data
 * folder with `change`, naming the vaults the resolve said ended and the
 * folders that kept their name.
 */
let change: DataFolderSwitch | null = null;
let unchangedNames: UnchangedName[] = [];
vi.mock("../DataFolderSetupModal", () => ({
  DataFolderSetupModal: (props: {
    open: boolean;
    screen: SetupScreen | null;
    ended: readonly string[];
    onConfigured: (
      change: DataFolderSwitch | null,
      ended: readonly string[],
      unchangedNames: readonly UnchangedName[],
    ) => void;
  }) =>
    props.open && props.screen
      ? createElement(
          "button",
          { onClick: () => props.onConfigured(change, props.ended, unchangedNames) },
          props.screen.kind,
        )
      : null,
}));

const firstRun: DataFolderResolveResult = {
  status: "needs_setup",
  distribution: "dev",
  ended: [],
  fileNotices: [],
  tooNew: [],
};

const usbFailed = {
  status: "choice_failed",
  choice: { kind: "row", number: 2, place: 2, name: "USB", path: "/mnt/USB" },
  reason: "missing",
  ended: [],
  fileNotices: [],
  tooNew: [],
} satisfies DataFolderResolveResult;

const found = {
  status: "found",
  rootPath: "/home/Music",
  source: "row",
  switch: null,
  awaiting: false,
  fileNotices: [],
  tooNew: [],
} satisfies DataFolderResolveResult;

const USB = { kind: "row", number: 2, place: 2, name: "USB", path: "/mnt/USB" } as const;

/** The first folder is back, so Upriv opened it; the USB drive was used last time. */
const openedDefault: DataFolderSwitch = {
  list: "data_folder",
  to: { kind: "fixed", choice: "default" },
  skipped: null,
  last: USB,
};

/** What the vault list draws of the notice. */
function Notice() {
  const { notice, open, dismiss } = useDataFolderNotice();
  if (!notice) return null;
  const text = dataFolderNoticeText(notice, (key) => key);
  return createElement("div", null, [
    createElement("p", { key: "text" }, text),
    createElement("button", { key: "open", onClick: open }, "open"),
    createElement("button", { key: "dismiss", onClick: dismiss }, "dismiss"),
  ]);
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
  vi.useRealTimers();
  for (const mock of [resolve, apply, returned]) mock.mockReset();
  adoptDataFolder.mockClear();
  dataFolderEpoch = 0;
  change = null;
  unchangedNames = [];
});

describe("DataFolderGate", () => {
  it("shows the first run, and resolves again once Setup applies", async () => {
    resolve.mockResolvedValue(firstRun);
    render(createElement(DataFolderGate, null, createElement("main")));
    const setup = await screen.findByText("first_run");

    resolve.mockResolvedValue(found);
    const before = resolve.mock.calls.length;
    await act(async () => setup.click());
    expect(resolve.mock.calls.length).toBeGreaterThan(before);
    expect(screen.queryByText("first_run")).toBeNull();
  });

  it("shows the list with the search when the choice to open did not answer", async () => {
    resolve.mockResolvedValue(usbFailed);
    render(createElement(DataFolderGate, null, createElement("main")));
    expect(await screen.findByText("choice_failed")).toBeDefined();
  });

  it("says which data folder a search opened, and opens the last one from there", async () => {
    resolve.mockResolvedValue(usbFailed);
    render(createElement(DataFolderGate, null, createElement(Notice)));
    const setup = await screen.findByText("choice_failed");
    change = openedDefault;
    resolve.mockResolvedValue(found);
    await act(async () => setup.click());
    expect(
      screen.getByText(/data_folder_opened folder_list\.switch\.data_folder_last/),
    ).toBeDefined();

    apply.mockResolvedValue({
      rootPath: "/usb/Upriv",
      source: "row",
      switched: true,
      firstAway: null,
      ended: [],
      unchangedNames: [],
    });
    await act(async () => screen.getByText("open").click());
    // The list stays as the person ordered it.
    expect(apply).toHaveBeenCalledWith({
      changes: { groups: {} },
      open: 2,
      initialSettings: { locale: createDefaultAppSettings().ui.locale },
    });
    expect(adoptDataFolder).toHaveBeenCalledTimes(1);
  });

  it("says which folder did not take the name typed for it at Setup", async () => {
    resolve.mockResolvedValue(firstRun);
    render(createElement(DataFolderGate, null, createElement("main")));
    const setup = await screen.findByText("first_run");
    unchangedNames = [{ path: "/usb", reason: "no_permission" }];
    resolve.mockResolvedValue(found);
    await act(async () => setup.click());
    expect(screen.getByText("folder_list.toast.name_unchanged")).toBeDefined();
  });

  it("says why the offered data folder did not open, and keeps the notice", async () => {
    resolve.mockResolvedValue({ ...found, switch: openedDefault });
    apply.mockRejectedValue(new RpcError("data_folder_switch_busy", "busy"));
    render(createElement(DataFolderGate, null, createElement(Notice)));
    const open = await screen.findByText("open");
    await act(async () => open.click());
    expect(screen.getByText("modal.data_folder.blocked_vault_activity")).toBeDefined();
    expect(adoptDataFolder).not.toHaveBeenCalled();
    await act(async () => screen.getByText("dismiss").click());
    expect(screen.queryByText("open")).toBeNull();
  });

  it("offers a data folder that is back, without opening it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    resolve.mockResolvedValue({ ...found, awaiting: true });
    returned.mockResolvedValue({ choice: null, waiting: true });
    render(createElement(DataFolderGate, null, createElement(Notice)));
    await vi.waitFor(() => expect(resolve).toHaveBeenCalled());
    await act(async () => vi.advanceTimersByTimeAsync(DATA_FOLDER_RETURNED_POLL_MS));
    expect(returned).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("open")).toBeNull();

    returned.mockResolvedValue({ choice: USB, waiting: false });
    await act(async () => vi.advanceTimersByTimeAsync(DATA_FOLDER_RETURNED_POLL_MS));
    expect(screen.getByText("modal.data_folder.returned")).toBeDefined();
    expect(apply).not.toHaveBeenCalled();

    // Nothing is left to wait for.
    await act(async () => vi.advanceTimersByTimeAsync(3 * DATA_FOLDER_RETURNED_POLL_MS));
    expect(returned).toHaveBeenCalledTimes(2);
  });

  it("sends the UI locale with each resolve, for a settings file it writes new", async () => {
    resolve.mockResolvedValue(found);
    render(createElement(DataFolderGate, null, createElement("main")));
    await vi.waitFor(() =>
      expect(resolve).toHaveBeenCalledWith({
        initialSettings: { locale: createDefaultAppSettings().ui.locale },
      }),
    );
  });

  it("offers Retry, and no Setup, when the resolve fails", async () => {
    resolve.mockRejectedValue(new RpcError("io_error", "unreadable"));
    render(createElement(DataFolderGate, null, createElement("main")));
    const retry = await screen.findByText("action.retry");
    expect(screen.queryByText("first_run")).toBeNull();
    expect(screen.queryByText("choice_failed")).toBeNull();

    resolve.mockResolvedValue(firstRun);
    await act(async () => retry.click());
    expect(await screen.findByText("first_run")).toBeDefined();
  });

  it("searches again when the data folder goes while Upriv runs, and names the vaults it closed", async () => {
    resolve.mockResolvedValue(found);
    const { rerender } = render(
      createElement(DataFolderGate, null, createElement("main", null, "app-content")),
    );
    expect(await screen.findByText("app-content")).toBeDefined();

    // The list stays: the next resolve finds the folder failing, as at launch,
    // and names the vault that ended with it.
    resolve.mockResolvedValue({ ...usbFailed, ended: ["Notes"] });
    dataFolderEpoch = 1;
    await act(async () => {
      rerender(createElement(DataFolderGate, null, createElement("main", null, "app-content")));
    });
    const setup = await screen.findByText("choice_failed");
    const main = screen.getByText("app-content");
    expect(main.parentElement?.getAttribute("aria-hidden")).toBe("true");

    resolve.mockResolvedValue(found);
    await act(async () => setup.click());
    expect(screen.getByText("modal.data_folder_setup.sessions_ended Notes")).toBeDefined();
  });
});
