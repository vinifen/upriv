/** @vitest-environment jsdom */
import { act, cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  RpcError,
  createDefaultAppSettings,
  type FolderSwitch,
  type DataFolderResolveResult,
} from "@upriv/shared";
import type { SetupScreen } from "../DataFolderSetupModal";
import { DataFolderGate } from "../DataFolderGate";

const resolve = vi.fn<(options: unknown) => Promise<DataFolderResolveResult>>();
let dataFolderEpoch = 0;

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params?.names ? `${key} ${params.names}` : key,
  }),
}));

vi.mock("../AppSettingsContext", () => ({
  useAppSettingsContext: () => ({
    settings: createDefaultAppSettings(),
    settingsReady: true,
    settingsLoadFailed: false,
    get dataFolderEpoch() {
      return dataFolderEpoch;
    },
    reloadSettings: async () => {},
  }),
}));

vi.mock("@/platform/services", () => ({
  useDataFolderService: () => ({ resolve }),
}));

/**
 * Setup as a button that says which screen it shows; a click lands a data
 * folder with `change`, naming the vaults the resolve said ended.
 */
let change: FolderSwitch | null = null;
vi.mock("../DataFolderSetupModal", () => ({
  DataFolderSetupModal: (props: {
    open: boolean;
    screen: SetupScreen | null;
    ended: readonly string[];
    onConfigured: (change: FolderSwitch | null, ended: readonly string[]) => void;
  }) =>
    props.open && props.screen
      ? createElement(
          "button",
          { onClick: () => props.onConfigured(change, props.ended) },
          props.screen.kind,
        )
      : null,
}));

const firstRun: DataFolderResolveResult = {
  status: "needs_setup",
  defaultDataFolderAnchor: "/app",
  distribution: "dev",
  ended: [],
  fileNotices: [],
  tooNew: [],
};

const usbFailed = {
  status: "selected_failed",
  choice: { kind: "row", number: 2, name: "USB" },
  reason: "missing",
  ended: [],
  fileNotices: [],
  tooNew: [],
} satisfies DataFolderResolveResult;

const found: DataFolderResolveResult = {
  status: "found",
  rootPath: "/home/Music",
  source: "row",
  fileNotices: [],
  tooNew: [],
};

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
  resolve.mockReset();
  dataFolderEpoch = 0;
  change = null;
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

  it("shows the list with the search when the selected choice did not answer", async () => {
    resolve.mockResolvedValue(usbFailed);
    render(createElement(DataFolderGate, null, createElement("main")));
    expect(await screen.findByText("selected_failed")).toBeDefined();
  });

  it("toasts the switch a search made", async () => {
    resolve.mockResolvedValue(usbFailed);
    render(createElement(DataFolderGate, null, createElement("main")));
    const setup = await screen.findByText("selected_failed");
    change = {
      list: "data_folder",
      level: "app",
      from: { kind: "row", number: 2, name: "USB" },
      to: { kind: "fixed", choice: "default" },
      reason: "missing",
      saved: true,
    };
    resolve.mockResolvedValue(found);
    await act(async () => setup.click());
    expect(screen.getByText("folder_list.switch.data_folder_app")).toBeDefined();
  });

  it("sends the UI locale with each resolve, for a settings file it writes new", async () => {
    resolve.mockResolvedValue(found);
    render(createElement(DataFolderGate, null, createElement("main")));
    await vi.waitFor(() =>
      expect(resolve).toHaveBeenCalledWith({
        bootstrap: { locale: createDefaultAppSettings().ui.locale },
      }),
    );
  });

  it("offers Retry, and no Setup, when the resolve fails", async () => {
    resolve.mockRejectedValue(new RpcError("io_error", "unreadable"));
    render(createElement(DataFolderGate, null, createElement("main")));
    const retry = await screen.findByText("action.retry");
    expect(screen.queryByText("first_run")).toBeNull();
    expect(screen.queryByText("selected_failed")).toBeNull();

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

    // The selection stays: the next resolve finds it failing, as at launch,
    // and names the vault that ended with it.
    resolve.mockResolvedValue({ ...usbFailed, ended: ["Notes"] });
    dataFolderEpoch = 1;
    await act(async () => {
      rerender(createElement(DataFolderGate, null, createElement("main", null, "app-content")));
    });
    const setup = await screen.findByText("selected_failed");
    const main = screen.getByText("app-content");
    expect(main.parentElement?.getAttribute("aria-hidden")).toBe("true");

    resolve.mockResolvedValue(found);
    await act(async () => setup.click());
    expect(screen.getByText("modal.data_folder_setup.sessions_ended Notes")).toBeDefined();
  });
});
