/** @vitest-environment jsdom */
import { act, cleanup, render, screen } from "@testing-library/react";
import { createElement, useEffect, useLayoutEffect } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OPENING_COVER_FADE_MS,
  OPENING_COVER_MIN_MS,
  OPENING_GIVE_UP_AFTER_MS,
  OPERATION_LIMIT_MS,
  RpcError,
  createDefaultAppSettings,
  dataFolderNoticeText,
  type AppSettingsLoadResult,
  type DataFolderApplied,
  type DataFolderNews,
  type DataFolderResolveResult,
  type DataFolderGivenUp,
  type DataFolderReturned,
  type DataFolderSwitch,
  type UiTheme,
} from "@upriv/shared";
import {
  DATA_FOLDER_RETURNED_POLL_MS,
  useDataFolderListing,
  useDataFolderNotice,
  type DataFolderSetup,
} from "@upriv/shared/react";
import { AppSettingsProvider, useAppSettingsContext } from "../../settings/AppSettingsContext";
import { DataFolderGate } from "../DataFolderGate";

const resolve = vi.fn<(options: unknown) => Promise<DataFolderResolveResult>>();
const apply = vi.fn<(request: unknown) => Promise<DataFolderApplied>>();
const returned = vi.fn<() => Promise<DataFolderReturned>>();
const giveUp = vi.fn<() => Promise<DataFolderGivenUp>>();
const load = vi.fn<() => Promise<AppSettingsLoadResult>>();
const save = vi.fn();
/** The vault list's read of the vaults and groups. */
const list = vi.fn<() => Promise<void>>();

const services = vi.hoisted(() => ({ dataFolder: {}, appSettings: {} }));
vi.mock("@/platform/services", () => ({
  useDataFolderService: () => services.dataFolder,
  useAppSettingsService: () => services.appSettings,
  useServices: () => ({ tooNew: { get: () => [] } }),
}));

/** Every text says its language, then its key and the folders it names. */
vi.mock("@/i18n", async () => {
  const { createContext, useContext } = await import("react");
  const Locale = createContext("en");
  return {
    I18nProvider: ({ locale, children }: { locale: string; children: unknown }) =>
      createElement(Locale.Provider, { value: locale }, children as never),
    useTranslation: () => {
      const locale = useContext(Locale);
      return {
        t: (key: string, params: Record<string, string | number> = {}) =>
          [
            locale === "en" ? key : `${locale}:${key}`,
            ...["folder", "last", "names"].flatMap((name) => params[name] ?? []),
          ].join(" "),
      };
    },
  };
});

/** Setup as a button that says which screen it shows; a click opens a data folder. */
let setupOpens: { change: DataFolderSwitch | null; news: DataFolderNews };
vi.mock("../DataFolderSetupModal", () => ({
  DataFolderSetupModal: ({
    setup,
    onOpened,
  }: {
    setup: DataFolderSetup | null;
    onOpened: (change: DataFolderSwitch | null, news: DataFolderNews) => void;
  }) =>
    setup
      ? createElement(
          "button",
          { onClick: () => onOpened(setupOpens.change, setupOpens.news) },
          [setup.screen.kind, ...setup.ended].join(" "),
        )
      : null,
}));

const DEFAULT = { kind: "fixed", choice: "default" } as const;
const USB = { kind: "row", number: 2, place: 2, name: "USB", path: "/mnt/USB" } as const;
const answers = { ended: [], fileNotices: [], tooNew: [] };

const firstRun = {
  status: "needs_setup",
  distribution: "dev",
  ...answers,
} satisfies DataFolderResolveResult;
const usbFailed = {
  status: "choice_failed",
  choice: USB,
  reason: "missing",
  ...answers,
} satisfies DataFolderResolveResult;
const found = {
  status: "found",
  rootPath: "/home/Upriv",
  source: "default",
  choice: DEFAULT,
  switch: null,
  awaiting: false,
  fileNotices: [],
  tooNew: [],
} satisfies DataFolderResolveResult;
const foundUsb = {
  ...found,
  rootPath: "/mnt/USB",
  source: "row",
  choice: USB,
} satisfies DataFolderResolveResult;
const applied: DataFolderApplied = {
  rootPath: "/mnt/USB",
  source: "row",
  switched: true,
  firstAway: null,
  ended: [],
  unchangedNames: [],
};

/** Default is back, so Upriv opened it; the USB drive was used last time. */
const openedDefault: DataFolderSwitch = {
  list: "data_folder",
  to: DEFAULT,
  skipped: null,
  last: USB,
};

function settingsOf(theme: UiTheme, locale: "en" | "pt-BR" = "en"): AppSettingsLoadResult {
  const settings = createDefaultAppSettings();
  settings.ui = { ...settings.ui, theme, locale };
  return { settings, onDisk: true, rootPath: null, deviceRegistry: {}, activation: null };
}

const cover = () => document.querySelector(".bg-background.fixed");
const covered = () => cover()?.getAttribute("aria-busy") === "true";

let app: ReturnType<typeof useAppSettingsContext>;
/** Whether the cover was up at each change of the theme on screen. */
let themes: { theme: UiTheme; covered: boolean }[];

/** The vault list, as far as the Gate knows it. */
function List() {
  app = useAppSettingsContext();
  const listing = useDataFolderListing();
  const { notice, open, dismiss } = useDataFolderNotice();
  const { theme } = app.settings.ui;
  useLayoutEffect(() => {
    themes.push({ theme, covered: covered() });
  }, [theme]);
  useEffect(() => {
    if (listing) list().then(listing.done, listing.failed);
  }, [listing]);
  return createElement("main", null, [
    "app-content",
    notice
      ? createElement("div", { key: "notice" }, [
          createElement(
            "p",
            { key: "text" },
            dataFolderNoticeText(notice, (key) => key),
          ),
          createElement("button", { key: "open", onClick: open }, "open"),
          createElement("button", { key: "dismiss", onClick: dismiss }, "dismiss"),
        ])
      : null,
  ]);
}

const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
/** The cover keeps its shortest time, then fades. */
async function coverGoes() {
  // Each step is an act of its own: a timer a render sets starts after it.
  for (const ms of [0, 0, OPENING_COVER_MIN_MS, OPENING_COVER_FADE_MS]) await pass(ms);
}

function launch() {
  render(
    createElement(
      AppSettingsProvider,
      null,
      createElement(DataFolderGate, null, createElement(List)),
    ),
  );
}

/** The app with Default open, and nothing of the launch left in the mocks. */
async function launched() {
  launch();
  await coverGoes();
  expect(cover()).toBeNull();
  for (const mock of [resolve, load, list]) mock.mockClear();
  themes = [];
}

function deferred<T>() {
  let settle!: (value: T) => void;
  let fail!: (error: unknown) => void;
  const promise = new Promise<T>((done, failed) => {
    settle = done;
    fail = failed;
  });
  return { promise, settle, fail };
}

const blocked = () => screen.getByRole("main", { hidden: true }).parentElement?.inert === true;

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(services.dataFolder, { resolve, apply, returned, giveUp });
  Object.assign(services.appSettings, { load, save });
  resolve.mockResolvedValue(found);
  load.mockResolvedValue(settingsOf("dark"));
  list.mockResolvedValue(undefined);
  apply.mockResolvedValue(applied);
  returned.mockResolvedValue({ choice: null, waiting: true });
  giveUp.mockResolvedValue({ choice: USB, ended: [] });
  setupOpens = { change: null, news: {} };
  themes = [];
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  for (const mock of [resolve, apply, returned, giveUp, load, save, list]) mock.mockReset();
});

describe("the icon while a data folder opens", () => {
  it("covers the launch until the settings, the vaults, and the groups are in", async () => {
    const vaults = deferred<void>();
    list.mockReturnValue(vaults.promise);
    launch();
    expect(covered()).toBe(true);
    await coverGoes();
    expect(load).toHaveBeenCalledTimes(1);
    expect(covered()).toBe(true);
    expect(blocked()).toBe(true);
    // No scroll bar of the page under it shows beside the icon.
    expect(document.documentElement.style.overflow).toBe("hidden");

    await act(async () => vaults.settle());
    await pass(0);
    expect(covered()).toBe(false);
    expect(blocked()).toBe(false);
    expect(document.documentElement.style.overflow).toBe("");
    await pass(OPENING_COVER_FADE_MS);
    expect(cover()).toBeNull();
  });

  const failed = new RpcError("data_folder_not_found", "gone");
  it.each<[string, () => void | Promise<void>]>([
    ["an apply", () => app.adoptDataFolder({ done: "applied" })],
    ["the notice's button", () => screen.getByText("open").click()],
    ["a data folder that is gone", () => app.reportDataFolderIntegrityFailure(failed)],
    ["a deleted data folder", () => app.leaveDeletedDataFolder({ reset: true })],
  ])("comes up before anything changes, and goes with it all in, after %s", async (_way, enter) => {
    resolve.mockResolvedValue({ ...found, switch: openedDefault });
    load.mockResolvedValue(settingsOf("sand"));
    await launched();
    resolve.mockResolvedValue(foundUsb);
    const settings = deferred<AppSettingsLoadResult>();
    load.mockReturnValue(settings.promise);
    const vaults = deferred<void>();
    list.mockReturnValue(vaults.promise);

    await act(async () => void (await enter()));
    expect(covered()).toBe(true);
    await coverGoes();
    expect(covered()).toBe(true);
    await act(async () => settings.settle(settingsOf("light")));
    expect(list).toHaveBeenCalledTimes(1);
    expect(covered()).toBe(true);
    await act(async () => vaults.settle());
    await pass(0);
    expect(covered()).toBe(false);

    expect(themes.at(-1)?.theme).toBe("light");
    expect(themes.every((change) => change.covered)).toBe(true);
  });

  it("stays away from a change that opens no other data folder", async () => {
    resolve.mockResolvedValue({ ...found, switch: openedDefault });
    await launched();
    apply.mockRejectedValue(new RpcError("data_folder_switch_busy", "busy"));
    await act(async () => screen.getByText("open").click());
    expect(cover()).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
    expect(screen.getByText("modal.data_folder.blocked_vault_activity")).toBeDefined();
    await act(async () => screen.getByText("dismiss").click());
    expect(screen.queryByText("open")).toBeNull();
  });

  it("keeps one icon through two switches in a row, and drops the answers of the first", async () => {
    await launched();
    const first = deferred<DataFolderResolveResult>();
    resolve.mockReturnValueOnce(first.promise);
    await act(async () => app.adoptDataFolder({}));
    const icon = cover();
    await pass(OPENING_COVER_MIN_MS);

    const vaults = deferred<void>();
    list.mockReturnValue(vaults.promise);
    await act(async () => app.adoptDataFolder({}));
    expect(cover()).toBe(icon);
    expect(list).toHaveBeenCalledTimes(1);
    await act(async () => first.settle(usbFailed));
    expect(screen.queryByText("choice_failed")).toBeNull();
    expect(covered()).toBe(true);

    await act(async () => vaults.settle());
    await coverGoes();
    expect(cover()).toBeNull();
  });

  it("says what was done once the icon is gone, in the new language", async () => {
    await launched();
    resolve.mockResolvedValue(foundUsb);
    load.mockResolvedValue(settingsOf("light", "pt-BR"));
    await act(async () =>
      app.adoptDataFolder({
        done: "opened",
        unchangedNames: [{ path: "/usb", reason: "no_permission" }],
      }),
    );
    await pass(OPENING_COVER_MIN_MS);
    expect(screen.queryByText(/data_folder_opened/)).toBeNull();
    await pass(OPENING_COVER_FADE_MS);
    expect(
      screen.getByText(
        /^pt-BR:folder_list\.switch\.data_folder_opened USB pt-BR:folder_list\.toast\.name_unchanged/,
      ),
    ).toBeDefined();
  });

  it("saves nothing between two data folders", async () => {
    await launched();
    const settings = deferred<AppSettingsLoadResult>();
    load.mockReturnValue(settings.promise);
    await act(async () => app.adoptDataFolder({}));
    await act(async () => void (await app.patchSettings({ ui: { theme: "sand" } })));
    expect(save).not.toHaveBeenCalled();
    await act(async () => settings.settle(settingsOf("light")));
    expect(app.settings.ui.theme).toBe("light");
  });
});

describe("a data folder that does not open", () => {
  const broken = new RpcError("io_error", "cannot read");

  it("goes back to the one before, for this run only, and says so", async () => {
    await launched();
    resolve.mockResolvedValueOnce(foundUsb);
    list.mockRejectedValueOnce(broken);
    await act(async () => app.adoptDataFolder({ done: "applied" }));
    // The list stays as the person ordered it.
    expect(apply).toHaveBeenCalledWith({
      changes: { groups: {} },
      open: "default",
      initialSettings: { locale: "en" },
    });
    expect(covered()).toBe(true);
    await coverGoes();
    expect(cover()).toBeNull();
    expect(blocked()).toBe(false);
    expect(
      screen.getByText("toast.data_folder_went_back USB folder_list.choice.default"),
    ).toBeDefined();
  });

  it("goes back once, then shows the list", async () => {
    await launched();
    resolve.mockResolvedValue(foundUsb);
    list.mockRejectedValue(broken);
    await act(async () => app.adoptDataFolder({}));
    await coverGoes();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(screen.getByText("open_failed")).toBeDefined();
    expect(blocked()).toBe(true);
  });

  it("shows the list when the one before does not open either", async () => {
    await launched();
    resolve.mockResolvedValue(foundUsb);
    load.mockRejectedValue(broken);
    apply.mockRejectedValue(new RpcError("data_folder_unavailable", "away"));
    await act(async () => app.adoptDataFolder({}));
    await coverGoes();
    expect(screen.getByText("open_failed")).toBeDefined();
  });

  it("goes back from one that takes too long", async () => {
    await launched();
    resolve.mockResolvedValueOnce(foundUsb);
    list.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => app.adoptDataFolder({}));
    await pass(OPERATION_LIMIT_MS - 1);
    expect(giveUp).not.toHaveBeenCalled();
    await pass(1);
    // Core stops waiting for it before it opens the one before.
    expect(giveUp).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
    await coverGoes();
    expect(screen.getByText(/^toast\.data_folder_went_back/)).toBeDefined();
  });

  it("shows the list at launch, where there is none to go back to, and saves nothing there", async () => {
    list.mockRejectedValue(broken);
    launch();
    await coverGoes();
    expect(screen.getByText("open_failed")).toBeDefined();
    expect(apply).not.toHaveBeenCalled();
    await act(async () => void (await app.patchSettings({ ui: { locale: "pt-BR" } })));
    expect(save).not.toHaveBeenCalled();
  });

  it("never goes back to one that is gone: the list names the vaults that closed", async () => {
    await launched();
    resolve.mockResolvedValue({ ...usbFailed, ended: ["Notes"] });
    await act(async () =>
      app.reportDataFolderIntegrityFailure(new RpcError("data_folder_not_found", "gone")),
    );
    await coverGoes();
    expect(apply).not.toHaveBeenCalled();
    const setup = screen.getByText("choice_failed Notes");
    expect(blocked()).toBe(true);
    // What is lost is said once the icon is gone, and has been read by then.
    expect(screen.getByText("modal.data_folder_setup.lost")).toBeDefined();
    await act(async () => screen.getByLabelText("action.close").click());

    resolve.mockResolvedValue(found);
    setupOpens.news = { ended: ["Notes"] };
    await act(async () => setup.click());
    await coverGoes();
    expect(screen.getByText("modal.data_folder_setup.sessions_ended Notes")).toBeDefined();
  });

  it("offers Retry under the icon when core does not answer, and no list", async () => {
    resolve.mockRejectedValue(new RpcError("io_error", "unreadable"));
    launch();
    await coverGoes();
    expect(screen.getByRole("alert").textContent).toBe("modal.data_folder_setup.error_io");
    expect(covered()).toBe(true);

    resolve.mockResolvedValue(firstRun);
    await act(async () => screen.getByText("action.retry").click());
    await coverGoes();
    expect(screen.getByText("first_run")).toBeDefined();
  });

  it("offers Retry, and no list, for the data folder the environment sets", async () => {
    resolve.mockResolvedValue({ ...found, source: "explicit", choice: null });
    list.mockRejectedValueOnce(broken);
    launch();
    await coverGoes();
    expect(screen.queryByText("open_failed")).toBeNull();
    await act(async () => screen.getByText("action.retry").click());
    await coverGoes();
    expect(cover()).toBeNull();
    expect(screen.getByText("modal.data_folder_setup.env_override")).toBeDefined();
  });
});

describe("a data folder that never answers", () => {
  const button = () => screen.queryByText("loading.give_up_opening");
  const hangs = () => new Promise<never>(() => {});

  it("offers the list past 30 s at launch, and opens nothing late", async () => {
    const late = deferred<DataFolderResolveResult>();
    resolve.mockReturnValueOnce(late.promise);
    launch();
    await pass(OPENING_GIVE_UP_AFTER_MS - 1);
    expect(button()).toBeNull();
    // The icon alone; only a screen reader hears what goes on.
    expect(screen.getByRole("status").className).toBe("sr-only");
    await pass(1);
    expect(screen.getByRole("status").textContent).toBe("loading.opening_slow");
    expect(giveUp).not.toHaveBeenCalled();

    giveUp.mockResolvedValueOnce({ choice: USB, ended: ["Notes"] });
    await act(async () => button()?.click());
    await coverGoes();
    expect(screen.getByText("open_failed Notes")).toBeDefined();
    expect(apply).not.toHaveBeenCalled();

    await act(async () => late.settle(foundUsb));
    await coverGoes();
    expect(load).not.toHaveBeenCalled();
    expect(screen.getByText("open_failed Notes")).toBeDefined();
  });

  it("leaves a switch for the list, and never for the one before", async () => {
    await launched();
    resolve.mockResolvedValueOnce(foundUsb);
    list.mockImplementationOnce(hangs);
    await act(async () => app.adoptDataFolder({}));
    await pass(OPENING_GIVE_UP_AFTER_MS);
    await act(async () => button()?.click());
    await coverGoes();
    expect(giveUp).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
    expect(screen.getByText("open_failed")).toBeDefined();
  });

  it("leaves the way back too", async () => {
    await launched();
    resolve.mockResolvedValueOnce(foundUsb);
    list.mockRejectedValueOnce(new RpcError("io_error", "cannot read"));
    apply.mockImplementationOnce(hangs);
    await act(async () => app.adoptDataFolder({}));
    await pass(OPENING_GIVE_UP_AFTER_MS);
    await act(async () => button()?.click());
    await coverGoes();
    expect(giveUp).toHaveBeenCalledTimes(1);
    expect(screen.getByText("open_failed")).toBeDefined();
  });

  it("offers Retry for the data folder the environment sets, with 30 s of its own", async () => {
    resolve.mockImplementationOnce(hangs);
    giveUp.mockResolvedValueOnce({ choice: null, ended: [] });
    launch();
    await pass(OPENING_GIVE_UP_AFTER_MS);
    await act(async () => button()?.click());
    expect(screen.getByRole("alert").textContent).toBe("loading.timed_out");
    expect(button()).toBeNull();

    resolve.mockImplementationOnce(hangs);
    await act(async () => screen.getByText("action.retry").click());
    await pass(OPENING_GIVE_UP_AFTER_MS - 1);
    expect(button()).toBeNull();
    await pass(1);
    expect(button()).not.toBeNull();
  });
});

describe("the data folder list", () => {
  it("shows at the first run, and goes once it opened a data folder", async () => {
    resolve.mockResolvedValue(firstRun);
    launch();
    await coverGoes();
    const setup = screen.getByText("first_run");
    expect(cover()).toBeNull();

    resolve.mockResolvedValue(found);
    setupOpens.news = { unchangedNames: [{ path: "/usb", reason: "no_permission" }] };
    await act(async () => setup.click());
    expect(covered()).toBe(true);
    expect(screen.queryByText("first_run")).toBeNull();
    await coverGoes();
    expect(blocked()).toBe(false);
    expect(screen.getByText("folder_list.toast.name_unchanged")).toBeDefined();
  });

  it("says which data folder its search opened, and opens the last one from there", async () => {
    resolve.mockResolvedValue(usbFailed);
    launch();
    await coverGoes();
    setupOpens.change = openedDefault;
    resolve.mockResolvedValue(found);
    await act(async () => screen.getByText("choice_failed").click());
    await coverGoes();
    expect(
      screen.getByText(/data_folder_opened folder_list\.switch\.data_folder_last/),
    ).toBeDefined();

    resolve.mockResolvedValue(foundUsb);
    await act(async () => screen.getByText("open").click());
    expect(apply).toHaveBeenCalledWith({
      changes: { groups: {} },
      open: 2,
      initialSettings: { locale: "en" },
    });
    await coverGoes();
    expect(screen.getByText("folder_list.switch.data_folder_opened USB")).toBeDefined();
  });

  it("gets the language on screen into a settings file a resolve writes new", async () => {
    launch();
    await pass(0);
    expect(resolve).toHaveBeenCalledWith({ initialSettings: { locale: "en" } });
  });
});

it("offers a data folder that is back, without opening it", async () => {
  resolve.mockResolvedValue({ ...found, awaiting: true });
  await launched();
  await pass(DATA_FOLDER_RETURNED_POLL_MS);
  expect(returned).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("open")).toBeNull();

  returned.mockResolvedValue({ choice: USB, waiting: false });
  await pass(DATA_FOLDER_RETURNED_POLL_MS);
  expect(screen.getByText("modal.data_folder.returned")).toBeDefined();
  expect(apply).not.toHaveBeenCalled();

  // Nothing is left to wait for.
  await pass(3 * DATA_FOLDER_RETURNED_POLL_MS);
  expect(returned).toHaveBeenCalledTimes(2);
});
