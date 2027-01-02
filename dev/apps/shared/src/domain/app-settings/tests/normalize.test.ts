import { describe, expect, it } from "vitest";
import {
  DEFAULT_UI_THEME,
  UI_THEMES,
  VAULT_LIST_SEARCH_MAX_LENGTH,
  createDefaultAppSettings,
  normalizeAppSettings,
  normalizeVaultListSearch,
} from "..";

describe("normalizeVaultListSearch", () => {
  it("strips controls, keeps spaces, and caps length", () => {
    expect(normalizeVaultListSearch("  notes  ")).toBe("  notes  ");
    expect(normalizeVaultListSearch("a\u0000b")).toBe("ab");
    expect(normalizeVaultListSearch(1)).toBe("");
    expect(normalizeVaultListSearch("x".repeat(200)).length).toBe(VAULT_LIST_SEARCH_MAX_LENGTH);
  });
});

describe("normalizeAppSettings", () => {
  it.each(UI_THEMES)("preserves the %s theme", (theme) => {
    const settings = createDefaultAppSettings();
    settings.ui.theme = theme;
    expect(normalizeAppSettings(settings).ui.theme).toBe(theme);
  });

  it("uses the default for an unknown theme", () => {
    const settings = createDefaultAppSettings();
    Object.assign(settings.ui, { theme: "unknown" });
    expect(normalizeAppSettings(settings).ui.theme).toBe(DEFAULT_UI_THEME);
  });

  it("keeps each form of dates and hours, and takes the default for an unknown one", () => {
    const settings = createDefaultAppSettings();
    expect(settings.ui).toMatchObject({ date_order: "day", time_format: "24h" });
    settings.ui.date_order = "year";
    settings.ui.time_format = "12h";
    expect(normalizeAppSettings(settings).ui).toMatchObject({
      date_order: "year",
      time_format: "12h",
    });
    Object.assign(settings.ui, { date_order: "week", time_format: undefined });
    expect(normalizeAppSettings(settings).ui).toMatchObject({
      date_order: "day",
      time_format: "24h",
    });
  });

  it("reads the lists of every device and fills what the wire leaves out", () => {
    const id = "a".repeat(32);
    const wire = {
      ...createDefaultAppSettings(),
      unlocked_folders: {
        when_encrypted: true,
        devices: {
          [id]: {
            system: "linux",
            next_number: 2,
            rows: [{ number: 1, name: "", path: "/mnt/ssd" }],
          },
        },
      },
      backup_folders: undefined,
    } as unknown as Parameters<typeof normalizeAppSettings>[0];
    const settings = normalizeAppSettings(wire);
    expect(settings.unlocked_folders.when_encrypted).toBe(true);
    // Beside the data folder is in the app's list only when its order names it.
    expect(settings.unlocked_folders.devices[id].order).toEqual([1]);
    expect(settings.backup_folders).toEqual({ devices: {} });
  });

  it("defaults lifecycle_keep_open_on_wake to false", () => {
    const settings = createDefaultAppSettings();
    expect(settings.ui.lifecycle_keep_open_on_wake).toBe(false);
    const omitted = {
      ...settings,
      ui: { ...settings.ui, lifecycle_keep_open_on_wake: undefined as unknown as boolean },
    };
    expect(normalizeAppSettings(omitted).ui.lifecycle_keep_open_on_wake).toBe(false);
    settings.ui.lifecycle_keep_open_on_wake = true;
    expect(normalizeAppSettings(settings).ui.lifecycle_keep_open_on_wake).toBe(true);
  });

  it("defaults to two presses for Stop and one for Lock", () => {
    const settings = normalizeAppSettings(createDefaultAppSettings());
    expect(settings.ui.lifecycle_confirm_stop).toBe(true);
    expect(settings.ui.lifecycle_confirm_lock).toBe(false);
    const omitted = {
      ...settings,
      ui: {
        ...settings.ui,
        lifecycle_confirm_stop: undefined as unknown as boolean,
        lifecycle_confirm_lock: undefined as unknown as boolean,
      },
    };
    expect(normalizeAppSettings(omitted).ui.lifecycle_confirm_stop).toBe(true);
    expect(normalizeAppSettings(omitted).ui.lifecycle_confirm_lock).toBe(false);
    settings.ui.lifecycle_confirm_stop = false;
    settings.ui.lifecycle_confirm_lock = true;
    expect(normalizeAppSettings(settings).ui.lifecycle_confirm_stop).toBe(false);
    expect(normalizeAppSettings(settings).ui.lifecycle_confirm_lock).toBe(true);
  });

  it("defaults lifecycle_confirm_close_now to true", () => {
    const settings = createDefaultAppSettings();
    expect(settings.ui.lifecycle_confirm_close_now).toBe(true);
    const omitted = {
      ...settings,
      ui: { ...settings.ui, lifecycle_confirm_close_now: undefined as unknown as boolean },
    };
    expect(normalizeAppSettings(omitted).ui.lifecycle_confirm_close_now).toBe(true);
    settings.ui.lifecycle_confirm_close_now = false;
    expect(normalizeAppSettings(settings).ui.lifecycle_confirm_close_now).toBe(false);
  });

  it("defaults lifecycle_open_file_manager_on_open to false", () => {
    const settings = createDefaultAppSettings();
    expect(settings.ui.lifecycle_open_file_manager_on_open).toBe(false);
    const omitted = {
      ...settings,
      ui: { ...settings.ui, lifecycle_open_file_manager_on_open: undefined as unknown as boolean },
    };
    expect(normalizeAppSettings(omitted).ui.lifecycle_open_file_manager_on_open).toBe(false);
    settings.ui.lifecycle_open_file_manager_on_open = true;
    expect(normalizeAppSettings(settings).ui.lifecycle_open_file_manager_on_open).toBe(true);
  });

  it("coerces file_manager_dock_expanded to boolean (default false)", () => {
    const settings = createDefaultAppSettings();
    expect(settings.ui.file_manager_dock_expanded).toBe(false);
    const omitted = {
      ...settings,
      ui: { ...settings.ui, file_manager_dock_expanded: undefined as unknown as boolean },
    };
    expect(normalizeAppSettings(omitted).ui.file_manager_dock_expanded).toBe(false);
    settings.ui.file_manager_dock_expanded = true;
    expect(normalizeAppSettings(settings).ui.file_manager_dock_expanded).toBe(true);
  });
});

it("keeps the quit warning independent of locking and clears session-only search", () => {
  const settings = createDefaultAppSettings();
  expect(settings.ui.vault_list_keep_search).toBe(true);
  settings.ui.vault_list_keep_search = false;
  settings.ui.vault_list_search = "private";
  settings.ui.lifecycle_confirm_close_now = false;
  const { ui } = normalizeAppSettings(settings);
  expect(ui.vault_list_search).toBe("");
  expect(ui.lifecycle_confirm_quit_now).toBe(true);
});
