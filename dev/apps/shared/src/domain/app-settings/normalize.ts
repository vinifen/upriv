import { DATE_ORDERS, TIME_FORMATS } from "../format/datetime";
import { APP_BACKUP_LIST, APP_UNLOCKED_LIST, parseDeviceGroups, sentGroups } from "../folder-lists";
import {
  LOG_ENTRIES_PER_FILE,
  LOG_KEEP_LAST_DEFAULT,
  normalizeLogKeepLastEntries,
  normalizeLogLevel,
} from "./logging";
import { DEFAULT_PASSWORD_SETTINGS, normalizePasswordSettings } from "./passwords";
import { DEFAULT_UI_THEME, UI_THEMES, type AppSettings } from "./types";

/** Max characters for `[ui].vault_list_search`: twice a vault name's cap. */
export const VAULT_LIST_SEARCH_MAX_LENGTH = 128;

/** Debounce before writing the list search query to `app_settings.toml`. */
export const VAULT_LIST_SEARCH_PERSIST_MS = 400;

/** Strip controls, cap length; keep spaces so typing is not trimmed mid-edit. */
export function normalizeVaultListSearch(value: unknown): string {
  if (typeof value !== "string") return "";
  let out = "";
  for (let i = 0; i < value.length && out.length < VAULT_LIST_SEARCH_MAX_LENGTH; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) continue;
    out += value[i];
  }
  return out;
}

/** Cross-platform defaults before the first `AppSettingsService.load()`. */
export function createDefaultAppSettings(): AppSettings {
  return {
    ui: {
      locale: "en",
      theme: DEFAULT_UI_THEME,
      time_format: TIME_FORMATS[0],
      date_order: DATE_ORDERS[0],
      vault_list_sort: "order",
      vault_list_sort_direction: "asc",
      vault_list_view: "default",
      vault_list_search: "",
      vault_list_show_create_button: true,
      vault_list_show_search_button: true,
      vault_list_show_sort_button: true,
      vault_list_show_view_button: true,
      vault_list_show_header_more_button: true,
      vault_list_show_vault_more_button: true,
      vault_list_show_vault_settings_button: true,
      vault_list_show_group_settings_button: true,
      always_show_hidden_vaults: false,
      vault_list_show_drag: true,
      vault_list_allow_drag_into_group: true,
      file_manager_dock_expanded: false,
      lifecycle_open_file_manager_on_open: false,
      lifecycle_keep_open_on_wake: false,
      lifecycle_confirm_close_now: true,
      lifecycle_confirm_quit_now: true,
      vault_list_keep_search: true,
      lifecycle_confirm_stop: true,
      lifecycle_confirm_lock: false,
      last_opened_vault: "",
    },
    passwords: { ...DEFAULT_PASSWORD_SETTINGS },
    logging: {
      enabled: true,
      level: "info",
      entries_per_file: LOG_ENTRIES_PER_FILE,
      keep_last_entries: LOG_KEEP_LAST_DEFAULT,
    },
    unlocked_folders: { when_encrypted: false, devices: {} },
    backup_folders: { devices: {} },
  };
}

/** `value` when it is one of `choices`, whose first is the default. */
function oneOf<T extends string>(choices: readonly [T, ...T[]], value: T): T {
  return choices.includes(value) ? value : choices[0];
}

/** Fill what the wire leaves out and drop what it cannot hold. */
export function normalizeAppSettings(settings: AppSettings): AppSettings {
  const logging = {
    ...settings.logging,
    level: normalizeLogLevel(
      typeof settings.logging.level === "string" ? settings.logging.level : undefined,
    ),
    entries_per_file: settings.logging.entries_per_file || LOG_ENTRIES_PER_FILE,
    keep_last_entries: normalizeLogKeepLastEntries(settings.logging.keep_last_entries),
  };

  const normalized: AppSettings = {
    ...settings,
    ui: {
      ...settings.ui,
      theme: UI_THEMES.includes(settings.ui.theme) ? settings.ui.theme : DEFAULT_UI_THEME,
      time_format: oneOf(TIME_FORMATS, settings.ui.time_format),
      date_order: oneOf(DATE_ORDERS, settings.ui.date_order),
      vault_list_search:
        settings.ui.vault_list_keep_search === false
          ? ""
          : normalizeVaultListSearch(settings.ui.vault_list_search),
      vault_list_show_create_button: settings.ui.vault_list_show_create_button !== false,
      vault_list_show_search_button: settings.ui.vault_list_show_search_button !== false,
      vault_list_show_sort_button: settings.ui.vault_list_show_sort_button !== false,
      vault_list_show_view_button: settings.ui.vault_list_show_view_button !== false,
      vault_list_show_header_more_button: settings.ui.vault_list_show_header_more_button !== false,
      vault_list_show_vault_more_button: settings.ui.vault_list_show_vault_more_button !== false,
      vault_list_show_vault_settings_button:
        settings.ui.vault_list_show_vault_settings_button !== false,
      vault_list_show_group_settings_button:
        settings.ui.vault_list_show_group_settings_button !== false,
      vault_list_show_drag: settings.ui.vault_list_show_drag !== false,
      vault_list_allow_drag_into_group: settings.ui.vault_list_allow_drag_into_group !== false,
      file_manager_dock_expanded: settings.ui.file_manager_dock_expanded === true,
      lifecycle_open_file_manager_on_open: settings.ui.lifecycle_open_file_manager_on_open === true,
      lifecycle_keep_open_on_wake: settings.ui.lifecycle_keep_open_on_wake === true,
      lifecycle_confirm_close_now: settings.ui.lifecycle_confirm_close_now !== false,
      lifecycle_confirm_quit_now: settings.ui.lifecycle_confirm_quit_now !== false,
      vault_list_keep_search: settings.ui.vault_list_keep_search !== false,
      lifecycle_confirm_stop: settings.ui.lifecycle_confirm_stop !== false,
      lifecycle_confirm_lock: settings.ui.lifecycle_confirm_lock === true,
      last_opened_vault:
        typeof settings.ui.last_opened_vault === "string"
          ? settings.ui.last_opened_vault.trim()
          : "",
    },
    passwords: normalizePasswordSettings(settings.passwords),
    logging,
    unlocked_folders: {
      when_encrypted: settings.unlocked_folders?.when_encrypted === true,
      devices: parseDeviceGroups(settings.unlocked_folders?.devices, APP_UNLOCKED_LIST),
    },
    backup_folders: {
      devices: parseDeviceGroups(settings.backup_folders?.devices, APP_BACKUP_LIST),
    },
  };
  return normalized;
}

/** `settings` as core reads them, without what only a draft of the lists holds. */
export function sentAppSettings(settings: AppSettings): AppSettings {
  const { unlocked_folders, backup_folders } = settings;
  return {
    ...settings,
    unlocked_folders: { ...unlocked_folders, devices: sentGroups(unlocked_folders.devices) },
    backup_folders: { devices: sentGroups(backup_folders.devices) },
  };
}
