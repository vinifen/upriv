import { createElement, useEffect, type ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MODAL_CLOSE_MS,
  OPENING_COVER_FADE_MS,
  OPENING_COVER_MIN_MS,
  OPENING_GIVE_UP_AFTER_MS,
  RpcError,
  createDefaultAppSettings,
  type AppSettingsLoadResult,
  type DataFolderApplied,
  type DataFolderGivenUp,
  type DataFolderNews,
  type DataFolderResolveResult,
  type DataFolderSwitch,
} from "@upriv/shared";
import { useDataFolderListing, type DataFolderSetup } from "@upriv/shared/react";
import { AppSettingsProvider, useAppSettingsContext } from "../../settings/AppSettingsContext";
import { DataFolderGate } from "../DataFolderGate";

const resolve = vi.fn<(options: unknown) => Promise<DataFolderResolveResult>>();
const apply = vi.fn<(request: unknown) => Promise<DataFolderApplied>>();
const giveUp = vi.fn<() => Promise<DataFolderGivenUp>>();
const load = vi.fn<() => Promise<AppSettingsLoadResult>>();
/** The vault list's read of the vaults and groups. */
const list = vi.fn<() => Promise<void>>();

const services = vi.hoisted(() => ({
  dataFolder: {},
  appSettings: {},
  fileNotices: { subscribe: () => () => {} },
  tooNew: { get: () => [] },
}));
vi.mock("@/platform/services", () => ({
  useServices: () => services,
  useAppSettingsService: () => services.appSettings,
}));
vi.mock("react-native", () => {
  class Value {
    setValue() {}
  }
  return {
    ActivityIndicator: "spinner",
    Animated: { View: "cover", Value, timing: () => ({ start: () => {}, stop: () => {} }) },
    Dimensions: { get: () => ({ height: 800 }) },
    Easing: { bezier: () => undefined },
    Image: "image",
    StatusBar: "statusbar",
    StyleSheet: { create: (styles: unknown) => styles, absoluteFillObject: {} },
    Text: "text",
    View: "view",
  };
});
vi.mock("@/features/app/settings", () => import("../../settings/AppSettingsContext"));
vi.mock("@/components/folder-list", () => ({ shownPath: (path: string) => path }));
vi.mock("@/components/ui", () => ({
  Button: "button",
  CoveredScreen: "screen",
  FloatingToast: ({ toast }: { toast: { message: string } | null }) =>
    toast ? createElement("toast", { over: "windows" }, toast.message) : null,
  Modal: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? createElement("modal", null, children) : null,
  ModalFooterActions: "footer",
  Toast: ({ toast }: { toast: { message: string } | null }) =>
    toast ? createElement("toast", { over: "app" }, toast.message) : null,
}));
vi.mock("@/theme", () => ({
  ThemeScope: ({ children }: { children: ReactNode }) => children,
  colorsForTheme: () => ({}),
  useTheme: () => ({ colors: {}, typography: {} }),
}));
vi.mock("@/i18n", () => {
  const t = (key: string, params: Record<string, string> = {}) =>
    [key, ...["folder", "last"].flatMap((name) => params[name] ?? [])].join(" ");
  return {
    I18nProvider: ({ children }: { children: ReactNode }) => children,
    useTranslation: () => ({ t }),
  };
});
const splash = vi.hoisted(() => ({ visible: true }));
vi.mock("@/lib/nativeSplash", () => ({
  hideNativeSplash: () => {
    splash.visible = false;
  },
  isNativeSplashVisible: () => splash.visible,
  msSinceLaunch: () => 0,
}));

/** Setup as what it shows, and what it calls once it opened a data folder. */
vi.mock("../DataFolderSetupScreen", () => ({
  DataFolderSetupScreen: (props: {
    setup: DataFolderSetup | null;
    onOpened: (change: DataFolderSwitch | null, news: DataFolderNews) => void;
  }) => (props.setup ? createElement("setup", props) : null),
}));

const DEFAULT = { kind: "fixed", choice: "default" } as const;
const CARD = { kind: "row", number: 1, place: 1, name: "Card", path: "content://card" } as const;
const found = {
  status: "found",
  rootPath: "/upriv-saf-root",
  source: "default",
  choice: DEFAULT,
  switch: null,
  awaiting: false,
  fileNotices: [],
  tooNew: [],
} satisfies DataFolderResolveResult;
const foundCard = { ...found, source: "row", choice: CARD } satisfies DataFolderResolveResult;

const loaded = (): AppSettingsLoadResult => ({
  settings: createDefaultAppSettings(),
  onDisk: true,
  rootPath: null,
  deviceRegistry: {},
  activation: null,
});

let tree: ReactTestRenderer;
let app: ReturnType<typeof useAppSettingsContext>;
function List() {
  app = useAppSettingsContext();
  const listing = useDataFolderListing();
  useEffect(() => {
    if (listing) list().then(listing.done, listing.failed);
  }, [listing]);
  return createElement("list");
}

const all = (type: string) => tree.root.findAll((node) => node.type === type);
const covered = () => all("cover")[0]?.props.accessibilityViewIsModal === true;
const toasts = () => all("toast").map((node) => [node.props.over, node.props.children]);
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
async function coverGoes() {
  // Each step is an act of its own: a timer a render sets starts after it.
  for (const ms of [MODAL_CLOSE_MS, 0, OPENING_COVER_MIN_MS, OPENING_COVER_FADE_MS]) await pass(ms);
}

async function launch() {
  await act(async () => {
    tree = create(
      createElement(
        AppSettingsProvider,
        null,
        createElement(DataFolderGate, null, createElement(List)),
      ),
      {
        createNodeMock: () => ({
          measureInWindow: (at: (x: number, y: number) => void) => at(0, 0),
        }),
      },
    );
  });
}

async function launched() {
  await launch();
  await coverGoes();
  expect(all("cover")).toEqual([]);
  for (const mock of [resolve, load, list]) mock.mockClear();
}

beforeEach(() => {
  vi.useFakeTimers();
  splash.visible = true;
  Object.assign(services.dataFolder, { resolve, apply, giveUp, returned: vi.fn() });
  Object.assign(services.appSettings, { load, save: vi.fn() });
  resolve.mockResolvedValue(found);
  load.mockImplementation(async () => loaded());
  list.mockResolvedValue(undefined);
});

afterEach(() => {
  act(() => tree.unmount());
  vi.useRealTimers();
  for (const mock of [resolve, apply, giveUp, load, list]) mock.mockReset();
});

describe("the icon while a data folder opens on the phone", () => {
  it("keeps the system's splash until the list is in, then fades straight into the app", async () => {
    let inPlace: () => void = () => {};
    list.mockReturnValue(new Promise((done) => (inPlace = done)));
    await launch();
    await pass(OPENING_COVER_MIN_MS);
    expect(splash.visible).toBe(true);
    expect(covered()).toBe(true);

    await act(async () => inPlace());
    await pass(0);
    expect(splash.visible).toBe(false);
    expect(covered()).toBe(false);
    await pass(OPENING_COVER_FADE_MS);
    expect(all("cover")).toEqual([]);
  });

  it("takes over from the system's splash when it has something to say", async () => {
    list.mockReturnValue(new Promise(() => {}));
    await launch();
    await act(async () => all("cover")[0].props.onLayout());
    await pass(OPENING_GIVE_UP_AFTER_MS - 1);
    expect(splash.visible).toBe(true);
    expect(all("text")).toEqual([]);
    await pass(1);
    expect(splash.visible).toBe(false);
    expect(all("text").map((node) => node.props.children)).toEqual(["loading.opening_slow"]);
  });

  it("offers the list past 30 s, and leaves a data folder that never answers for it", async () => {
    resolve.mockReturnValue(new Promise(() => {}));
    giveUp.mockResolvedValue({ choice: CARD, ended: [] });
    await launch();
    await act(async () => all("cover")[0].props.onLayout());
    await pass(OPENING_GIVE_UP_AFTER_MS - 1);
    expect(all("button")).toEqual([]);
    await pass(1);
    const [button] = all("button");
    expect(button.props.label).toBe("loading.give_up_opening");
    await act(async () => button.props.onPress());
    await coverGoes();
    expect(giveUp).toHaveBeenCalledTimes(1);
    expect(all("setup")[0].props.setup.screen).toEqual({ kind: "open_failed", choice: CARD });
  });

  it("waits for the window that switched to close before the settings load", async () => {
    await launched();
    resolve.mockResolvedValue(foundCard);
    await act(async () => app.adoptDataFolder({ done: "opened" }));
    expect(covered()).toBe(true);
    await pass(MODAL_CLOSE_MS - 1);
    expect(resolve).not.toHaveBeenCalled();
    await pass(1);
    expect(load).toHaveBeenCalledTimes(1);
    expect(toasts()).toEqual([]);
    await coverGoes();
    expect(all("cover")).toEqual([]);
    expect(toasts()).toEqual([["app", "folder_list.switch.data_folder_opened Card"]]);
  });

  it("covers a data folder that is gone, then shows the list over it", async () => {
    await launched();
    resolve.mockResolvedValue({
      status: "choice_failed",
      choice: DEFAULT,
      reason: "not_responding",
      ended: [],
      fileNotices: [],
      tooNew: [],
    });
    await act(async () =>
      app.reportDataFolderIntegrityFailure(new RpcError("data_folder_not_found", "gone")),
    );
    expect(covered()).toBe(true);
    await coverGoes();
    expect(all("setup")[0].props.setup.screen.kind).toBe("choice_failed");
    expect(all("screen")[0].props.covered).toBe(true);
    expect(apply).not.toHaveBeenCalled();

    resolve.mockResolvedValue(foundCard);
    await act(async () =>
      all("setup")[0].props.onOpened(null, {
        unchangedNames: [{ path: "content://card", reason: "no_permission" }],
      }),
    );
    expect(all("setup")).toEqual([]);
    expect(covered()).toBe(true);
    await coverGoes();
    expect(all("screen")[0].props.covered).toBe(false);
    expect(toasts()).toEqual([["app", "folder_list.toast.name_unchanged"]]);
  });

  it("goes back to the data folder before, and says so", async () => {
    await launched();
    resolve.mockResolvedValueOnce(foundCard);
    list.mockRejectedValueOnce(new RpcError("io_error", "cannot read"));
    apply.mockResolvedValue({
      rootPath: "/upriv-saf-root",
      source: "default",
      switched: true,
      firstAway: null,
      ended: [],
      unchangedNames: [],
    });
    await act(async () => app.adoptDataFolder({ done: "applied" }));
    await coverGoes();
    await coverGoes();
    expect(apply).toHaveBeenCalledWith({
      changes: { groups: {} },
      open: "default",
      initialSettings: { locale: "en" },
    });
    expect(all("cover")).toEqual([]);
    expect(toasts()).toEqual([
      ["app", "toast.data_folder_went_back Card folder_list.choice.default"],
    ]);
  });
});
