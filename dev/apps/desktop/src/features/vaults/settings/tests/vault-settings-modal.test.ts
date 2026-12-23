/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultAppSettings,
  type VaultListItem,
  type VaultSettingsConfig,
} from "@upriv/shared";
import { VaultSettingsModal } from "../VaultSettingsModal";

const rename = vi.fn<(id: string, name: string) => Promise<{ id: string; displayName: string }>>();
const context = {
  settings: createDefaultAppSettings(),
  showHiddenVaultsSession: false,
  reloadSettings: vi.fn(async () => undefined),
};

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params?.name ? `${key}:${params.name}` : key,
    locale: "en",
  }),
}));
vi.mock("@/features/system/settings", () => ({ useAppSettingsContext: () => context }));
vi.mock("@/platform/services", () => {
  const vault = {
    canPersistSettings: true,
    getSettings: async () => SETTINGS,
    registerSettings: vi.fn(),
    rename: (id: string, name: string) => rename(id, name),
  };
  const device = { info: async () => ({ id: "a".repeat(32), system: "linux" }) };
  const none = {};
  return {
    useVaultService: () => vault,
    useDeviceService: () => device,
    useDataFolderService: () => none,
    useOptionalClipboardService: () => null,
  };
});

const SETTINGS: VaultSettingsConfig = {
  vault: { id: "notes", display_name: "Notes", order: 1, hidden: false },
  storage: { mode: "encrypted", plain_files: "chosen" },
  unlocked_folder: { when_encrypted: "inherit", confirm_changes: true, devices: {} },
  backup: {
    enabled: true,
    retention: "keep_last",
    keep_last: 1,
    skip_unchanged: true,
    keep_current: true,
    devices: {},
  },
  security: { overwrite: "keys", hide_sizes: true },
  auto_close: { enabled: false, idle_minutes: 15, when_busy: "wait" },
  clipboard: { enabled: true, clear_minutes: 2 },
  file_manager: { confirm_delete: true, confirm_suspicious_links: true },
  seven_zip: { encrypt_file_names: true, compression: "none" },
};

const NOTES: VaultListItem = {
  id: "notes",
  displayName: "Notes",
  session: null,
  storageMode: "encrypted",
  lastAccessedWhen: "just now",
  lastAccessedAt: "2026-06-01T12:00:00.000Z",
};

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const nameInput = () => screen.getByDisplayValue(/^(Notes|Work)$/) as HTMLInputElement;

/** Open the window, name the vault Work, and confirm Save; the rename answers when the test says. */
async function saveNewName() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  rename.mockReturnValueOnce(
    new Promise((done, fail) => {
      resolve = () => done({ id: "work", displayName: "Work" });
      reject = fail;
    }),
  );
  const props = {
    vault: NOTES,
    area: "preferences" as const,
    open: true,
    onClose: vi.fn(),
    onNotice: vi.fn(),
  };
  const view = render(createElement(VaultSettingsModal, props));
  fireEvent.click(await screen.findByRole("button", { name: "modal.settings.section.vault" }));
  fireEvent.change(nameInput(), { target: { value: "Work" } });
  press("modal.settings.save");
  press("modal.settings.save_confirm_action");
  await waitFor(() => expect(rename).toHaveBeenCalledWith("notes", "Work"));
  return {
    ...props,
    hide: () => view.rerender(createElement(VaultSettingsModal, { ...props, open: false })),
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
beforeEach(() => rename.mockReset());
afterEach(cleanup);

describe("VaultSettingsModal", () => {
  it("closes with a toast once the settings are saved", async () => {
    const { onClose, onNotice, resolve } = await saveNewName();
    expect(onClose).not.toHaveBeenCalled();
    await resolve();
    expect(onClose).toHaveBeenCalledOnce();
    expect(onNotice).toHaveBeenCalledExactlyOnceWith("toast.settings_saved_for:Work");
  });

  it("stays with the reason and what was typed when it fails, until an edit", async () => {
    const { onClose, onNotice, reject } = await saveNewName();
    await reject();
    expect(screen.getByRole("alert").textContent).toBe("error.settings_save_failed");
    expect(nameInput().value).toBe("Work");
    expect(onClose).not.toHaveBeenCalled();
    expect(onNotice).not.toHaveBeenCalled();
    fireEvent.change(nameInput(), { target: { value: "Notes" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("closes while it saves, and the toast says how it ended", async () => {
    const { onClose, onNotice, hide, reject } = await saveNewName();
    press("action.close");
    expect(onClose).toHaveBeenCalledOnce();
    hide();
    await reject();
    expect(onNotice).toHaveBeenCalledExactlyOnceWith("error.settings_save_failed");
    expect(onClose).toHaveBeenCalledOnce();
  });
});
