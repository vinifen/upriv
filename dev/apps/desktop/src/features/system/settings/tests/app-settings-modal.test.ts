/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  catalogTranslator,
  createDefaultAppSettings,
  loadLocale,
  type ListsSaved,
} from "@upriv/shared";
import { AppSettingsModal } from "../AppSettingsModal";

const replaceSettings = vi.fn<() => Promise<ListsSaved>>();
const settings = createDefaultAppSettings();
const context = {
  settings,
  replaceSettings: () => replaceSettings(),
  showHiddenVaultsSession: false,
  setShowHiddenVaultsSession: vi.fn(),
  settingsOnDisk: true,
  reportDataFolderIntegrityFailure: vi.fn(async () => undefined),
  getSettingsSnapshot: () => settings,
};

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("../AppSettingsContext", () => ({ useAppSettingsContext: () => context }));
vi.mock("@/platform/services", () => {
  const dataFolder = {
    resolve: async () => ({ status: "found", rootPath: "/data/Upriv/.upriv" }),
    status: async () => ({ state: "ok", content: "valid", details: null }),
  };
  const device = { info: async () => ({ id: "a".repeat(32), system: "linux" }) };
  const tooNew: never[] = [];
  return {
    useDataFolderService: () => dataFolder,
    useDeviceService: () => device,
    useTooNew: () => tooNew,
  };
});

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const lockSwitch = () =>
  screen.getByRole("switch", { name: "modal.app_settings.field.lifecycle_confirm_lock" });

/** Open the window, turn a switch, and confirm Save; the save answers when the test says. */
async function save() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  replaceSettings.mockReturnValueOnce(
    new Promise((done, fail) => {
      resolve = () => done({ unchangedVaults: [], keptFolders: [] });
      reject = fail;
    }),
  );
  const props = { open: true, onClose: vi.fn(), onNotice: vi.fn() };
  const view = render(createElement(AppSettingsModal, props));
  await act(async () => undefined);
  press("modal.app_settings.section.general");
  const before = lockSwitch().getAttribute("aria-checked");
  fireEvent.click(lockSwitch());
  press("modal.settings.save");
  press("modal.settings.save_confirm_action");
  await waitFor(() => expect(replaceSettings).toHaveBeenCalledOnce());
  return {
    ...props,
    before,
    hide: () => view.rerender(createElement(AppSettingsModal, { ...props, open: false })),
    resolve: () => act(async () => resolve()),
    reject: () => act(async () => reject(new Error("no"))),
  };
}

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
beforeEach(() => replaceSettings.mockReset());
afterEach(cleanup);

describe("AppSettingsModal", () => {
  it("closes with a toast in the saved language", async () => {
    const saved = catalogTranslator(await loadLocale("en"))("modal.app_settings.saved_closed");
    const { onClose, onNotice, resolve } = await save();
    expect(onClose).not.toHaveBeenCalled();
    await resolve();
    expect(onClose).toHaveBeenCalledOnce();
    expect(onNotice).toHaveBeenCalledExactlyOnceWith(saved);
  });

  it("stays with the reason and the change when it fails, until an edit", async () => {
    const { onClose, onNotice, before, reject } = await save();
    await reject();
    expect(screen.getByRole("alert").textContent).toMatch(/^error\./);
    expect(lockSwitch().getAttribute("aria-checked")).not.toBe(before);
    expect(onClose).not.toHaveBeenCalled();
    expect(onNotice).not.toHaveBeenCalled();
    fireEvent.click(lockSwitch());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("closes while it saves, and the toast says how it ended", async () => {
    const { onClose, onNotice, hide, reject } = await save();
    press("action.close");
    expect(onClose).toHaveBeenCalledOnce();
    hide();
    await reject();
    expect(onNotice).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^error\./));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
