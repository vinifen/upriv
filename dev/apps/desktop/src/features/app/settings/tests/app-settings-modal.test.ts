/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NO_LISTS_SAVED,
  OTHER_THEMES,
  catalogTranslator,
  createDefaultAppSettings,
  loadLocale,
  type ListsSaved,
} from "@upriv/shared";
import { AppSettingsModal } from "../AppSettingsModal";

const fuseInstall = vi.fn<() => Promise<boolean>>();
vi.mock("@/lib/invoke", async (original) => ({
  ...(await original<typeof import("@/lib/invoke")>()),
  isElectronRenderer: () => true,
}));
vi.mock("@/lib/rpc", async (original) => ({
  ...(await original<typeof import("@/lib/rpc")>()),
  rpcFuseStatus: async () => ({ applicable: true, installed: false }),
  rpcFuseInstall: () => fuseInstall(),
}));

const replaceSettings = vi.fn<() => Promise<ListsSaved>>();
const settings = createDefaultAppSettings();
const session = vi.fn(async (_list: string, _vault: string | null, pick?: unknown) => pick ?? null);
const folders = { session, status: async () => ({ state: "ok", details: null }) };
const context = {
  settings,
  replaceSettings: () => replaceSettings(),
  showHiddenVaultsSession: false,
  setShowHiddenVaultsSession: vi.fn(),
  settingsOnDisk: true,
  reportDataFolderIntegrityFailure: vi.fn(async () => undefined),
  getSettingsSnapshot: () => settings,
};

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    locale: "en",
    dateFormat: { locale: "en", timeFormat: "24h", dateOrder: "day" },
  }),
}));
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
    useFolderListService: () => folders,
    useTooNew: () => tooNew,
  };
});

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const lockSwitch = () =>
  screen.getByRole("switch", { name: "modal.app_settings.field.lifecycle_confirm_lock" });

/** The choices of this run a save sent, apart from the reads. */
const sentChoices = () => session.mock.calls.filter(([, , change]) => change !== undefined);

/** Open the window, turn a switch, and press Save; the save answers when the test says. */
async function save() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  replaceSettings.mockReturnValueOnce(
    new Promise((done, fail) => {
      resolve = () => done(NO_LISTS_SAVED);
      reject = fail;
    }),
  );
  const props = { open: true, onClose: vi.fn(), onNotice: vi.fn() };
  const view = render(createElement(AppSettingsModal, props));
  await act(async () => undefined);
  press("modal.app_settings.section.general");
  const before = lockSwitch().getAttribute("aria-checked");
  fireEvent.click(lockSwitch());
  press("action.save");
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
  it("selects On without installing FUSE and waits for an explicit successful install", async () => {
    const id = "a".repeat(32);
    settings.unlocked_folders.devices[id] = {
      system: "linux",
      order: ["beside_data_folder"],
      next_number: 1,
      rows: [],
    };
    try {
      fuseInstall.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      render(createElement(AppSettingsModal, { open: true, onClose: vi.fn(), onNotice: vi.fn() }));
      await act(async () => undefined);
      press("modal.app_settings.section.unlocked_folders");
      const radio = screen.getByRole<HTMLInputElement>("radio", { name: /when_encrypted.on/ });
      const saveButton = screen.getByRole<HTMLButtonElement>("button", {
        name: "action.save",
      });
      const install = "modal.app_settings.action.install_fuse";
      const button = screen.getByRole("button", { name: install });
      expect(button.matches(":disabled")).toBe(true);
      fireEvent.click(radio);
      expect(radio.checked).toBe(true);
      expect(screen.getByText("unlocked_folder.driver.fuse_missing")).toBeTruthy();
      expect(button.matches(":disabled")).toBe(false);
      expect(fuseInstall).not.toHaveBeenCalled();
      expect(saveButton.disabled).toBe(true);
      await act(async () => press(install));
      expect(fuseInstall).toHaveBeenCalledOnce();
      expect(screen.getByRole("alert").textContent).toBe("unlocked_folder.driver.fuse_unavailable");
      expect(saveButton.disabled).toBe(true);
      fireEvent.click(screen.getByRole("radio", { name: /when_encrypted.off/ }));
      expect(button.matches(":disabled")).toBe(true);
      fireEvent.click(radio);
      expect(fuseInstall).toHaveBeenCalledOnce();
      await act(async () => press(install));
      expect(fuseInstall).toHaveBeenCalledTimes(2);
      expect(screen.queryByText(install)).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByText("unlocked_folder.driver.ready")).toBeTruthy();
      expect(saveButton.disabled).toBe(false);
    } finally {
      delete settings.unlocked_folders.devices[id];
    }
  });

  it("remembers the dropdown theme when switching between the five radios", async () => {
    const modal = (open: boolean) =>
      createElement(AppSettingsModal, { open, onClose: vi.fn(), onNotice: vi.fn() });
    const { rerender } = render(modal(true));
    await act(async () => undefined);
    press("modal.app_settings.section.themes");
    expect(screen.getAllByRole("radio")).toHaveLength(5);
    const other = screen.getByRole("radio", { name: /option.theme.other/ });
    const picker = screen.getByRole<HTMLButtonElement>("combobox", { name: /option.theme.other/ });
    expect(picker.disabled).toBe(true);
    fireEvent.click(other);
    expect(picker.disabled).toBe(false);
    // Give the dropdown a visible anchor in jsdom.
    picker.getBoundingClientRect = () => new DOMRect(100, 100, 260, 40);
    fireEvent.click(picker);
    expect(await screen.findAllByRole("option")).toHaveLength(OTHER_THEMES.length);
    fireEvent.click(screen.getByRole("option", { name: /option.theme.sand/ }));
    fireEvent.click(screen.getByRole("radio", { name: /option.theme.black/ }));
    expect(picker.disabled).toBe(true);
    fireEvent.click(other);
    expect(picker.textContent).toContain("option.theme.sand");

    fireEvent.click(screen.getByRole("radio", { name: /option.theme.black/ }));
    rerender(modal(false));
    rerender(modal(true));
    await act(async () => undefined);
    press("modal.app_settings.section.themes");
    const reopened = screen.getByRole("combobox", { name: /option.theme.other/ });
    expect(reopened.textContent).toContain("option.theme.sand");
  });

  it("offers Graphite in Themes and keeps theme choices out of General", async () => {
    render(createElement(AppSettingsModal, { open: true, onClose: vi.fn(), onNotice: vi.fn() }));
    await act(async () => undefined);
    press("modal.app_settings.section.general");
    const group = { name: "modal.app_settings.field.theme" };
    expect(screen.queryByRole("radiogroup", group)).toBeNull();
    press("modal.app_settings.section.themes");
    const graphite = screen.getByRole<HTMLInputElement>("radio", { name: /option.theme.graphite/ });
    fireEvent.click(graphite);
    expect(graphite.checked).toBe(true);
  });

  it("moves the second backup path up while keeping the active path for this session", async () => {
    const id = "a".repeat(32);
    settings.backup_folders.devices[id] = {
      system: "linux",
      order: ["default", 1],
      next_number: 2,
      rows: [{ number: 1, path: "/media/usb", name: "USB" }],
    };
    try {
      replaceSettings.mockResolvedValueOnce(NO_LISTS_SAVED);
      const onClose = vi.fn();
      render(createElement(AppSettingsModal, { open: true, onClose, onNotice: vi.fn() }));
      await act(async () => undefined);
      press("modal.app_settings.section.backup_folders");
      await screen.findByText("USB");
      session.mockClear();
      fireEvent.keyDown(screen.getAllByRole("button", { name: "action.drag_reorder" })[1], {
        key: "ArrowUp",
      });
      expect(
        screen
          .getByText("folder_list.choice.default")
          .closest("li")
          ?.classList.contains("border-[var(--accent)]"),
      ).toBe(true);
      const usb = screen.getByRole("button", { name: "folder_list.action.use_this_time: USB" });
      const current = screen.getByText("folder_list.choice.default");
      fireEvent.click(usb);
      expect(usb.closest("button")?.getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(screen.getAllByRole("button", { name: "action.row_options" })[1]);
      fireEvent.click(screen.getByText("folder_list.action.use_this_time"));
      expect(current.closest("button")?.getAttribute("aria-pressed")).toBe("true");
      expect(screen.getAllByText("folder_list.badge.unsaved")).toHaveLength(2);
      expect(session).not.toHaveBeenCalled();
      press("action.save");
      await screen.findByRole("button", { name: "action.saved" });
      expect(onClose).not.toHaveBeenCalled();
      expect(replaceSettings).toHaveBeenCalledOnce();
      expect(sentChoices()).toEqual([
        [
          "backup_folder",
          null,
          {
            choice: "default",
            path: null,
          },
        ],
      ]);
    } finally {
      delete settings.backup_folders.devices[id];
    }
  });

  it("keeps the active path for this session when the row that moved is renamed too", async () => {
    const id = "a".repeat(32);
    settings.backup_folders.devices[id] = {
      system: "linux",
      order: ["default", 1],
      next_number: 2,
      rows: [{ number: 1, path: "/media/usb", name: "USB" }],
    };
    try {
      replaceSettings.mockResolvedValueOnce(NO_LISTS_SAVED);
      const onClose = vi.fn();
      render(createElement(AppSettingsModal, { open: true, onClose, onNotice: vi.fn() }));
      await act(async () => undefined);
      press("modal.app_settings.section.backup_folders");
      await screen.findByText("USB");
      session.mockClear();
      fireEvent.click(screen.getAllByRole("button", { name: "action.row_options" })[1]);
      fireEvent.click(screen.getByText("folder_list.action.edit"));
      fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "1" } });
      fireEvent.change(screen.getByLabelText("folder_list.field.name"), {
        target: { value: "Red drive" },
      });
      press("action.save");
      await screen.findByRole("button", { name: "action.saved" });
      expect(onClose).not.toHaveBeenCalled();
      expect(sentChoices()).toEqual([
        [
          "backup_folder",
          null,
          {
            choice: "default",
            path: null,
          },
        ],
      ]);
    } finally {
      delete settings.backup_folders.devices[id];
    }
  });

  it("uses the backup path only after Save and leaves settings on disk alone", async () => {
    const id = "a".repeat(32);
    settings.backup_folders.devices[id] = {
      system: "linux",
      order: ["default", 1],
      next_number: 2,
      rows: [{ number: 1, path: "/media/usb", name: "USB" }],
    };
    try {
      const onClose = vi.fn();
      render(createElement(AppSettingsModal, { open: true, onClose, onNotice: vi.fn() }));
      await act(async () => undefined);
      press("modal.app_settings.section.backup_folders");
      const row = await screen.findByText("USB");
      const current = screen.getByText("folder_list.choice.default");
      const accent = "border-[var(--accent)]";
      expect(current.closest("li")?.classList.contains(accent)).toBe(true);
      session.mockClear();
      fireEvent.click(row);
      expect(row.closest("li")?.classList.contains(accent)).toBe(true);
      expect(screen.getByText("folder_list.session_only").closest("li")).toBe(row.closest("li"));
      expect(current.closest("li")?.classList.contains(accent)).toBe(false);
      fireEvent.click(current);
      expect(current.closest("li")?.classList.contains(accent)).toBe(true);
      expect(screen.queryByText("folder_list.badge.unsaved")).toBeNull();
      expect(screen.queryByText("folder_list.session_only")).toBeNull();
      fireEvent.click(row);
      expect(session).not.toHaveBeenCalled();
      expect(screen.getByText("folder_list.badge.unsaved")).toBeDefined();
      press("action.save");
      await screen.findByRole("button", { name: "action.saved" });
      expect(onClose).not.toHaveBeenCalled();
      expect(sentChoices()).toEqual([
        [
          "backup_folder",
          null,
          {
            choice: 1,
            path: "/media/usb",
          },
        ],
      ]);
      expect(replaceSettings).not.toHaveBeenCalled();
    } finally {
      delete settings.backup_folders.devices[id];
    }
  });

  it("stays open once one press saved, and its button says so until an edit", async () => {
    const { onClose, onNotice, resolve } = await save();
    const fields = lockSwitch().closest("[aria-busy]")!;
    expect(fields.hasAttribute("inert")).toBe(true);
    await resolve();
    expect(fields.hasAttribute("inert")).toBe(false);
    expect(screen.getByRole("button", { name: "action.saved" }).matches(":disabled")).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(onNotice).not.toHaveBeenCalled();
    fireEvent.click(lockSwitch());
    expect(screen.getByRole("button", { name: "action.save" })).toBeDefined();
  });

  it("says in the saved language that it saved when it closed meanwhile", async () => {
    const saved = catalogTranslator(await loadLocale("en"))("toast.app_settings_saved");
    const { onNotice, hide, resolve } = await save();
    hide();
    await resolve();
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
