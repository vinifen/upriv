import { APP_BACKUP_LIST, APP_UNLOCKED_LIST, parseDeviceGroups } from "../folder-lists";
import {
  LOG_ENTRIES_PER_FILE,
  LOG_KEEP_LAST_DEFAULT,
  normalizeLogKeepLastEntries,
  normalizeLogLevel,
} from "./logging";
import { DEFAULT_PASSWORD_SETTINGS, normalizePasswordSettings } from "./passwords";
import { DEFAULT_UI_THEME, type AppSettingsConfig } from "./types";

/** Max characters for `[ui].vault_list_search` (matches vault display-name cap). */
export const VAULT_LIST_SEARCH_MAX_LENGTH = 128;

/** Debounce before writing the list search query to `settings.toml`. */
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
export function createDefaultAppSettings(): AppSettingsConfig {
  return {
    ui: {
      locale: "en",
      theme: DEFAULT_UI_THEME,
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
      lifecycle_close_modal_on_submit: false,
      lifecycle_open_file_manager_on_open: false,
      lifecycle_keep_open_on_wake: false,
      lifecycle_confirm_close_now: true,
      lifecycle_confirm_quit_now: true,
      vault_list_keep_search: true,
      lifecycle_confirm_stop: true,
      lifecycle_confirm_lock: false,
    },
    passwords: { ...DEFAULT_PASSWORD_SETTINGS },
    logging: {
      enabled: true,
      level: "info",
      entries_per_file: LOG_ENTRIES_PER_FILE,
      keep_last_entries: LOG_KEEP_LAST_DEFAULT,
    },
    app: {
      last_opened_vault: "",
    },
    unlocked_folders: { when_encrypted: false, devices: {} },
    backups: { devices: {} },
  };
}

/** Fill what the wire leaves out and drop what it cannot hold. */
export function normalizeAppSettings(config: AppSettingsConfig): AppSettingsConfig {
  const logging = {
    ...config.logging,
    level: normalizeLogLevel(
      typeof config.logging.level === "string" ? config.logging.level : undefined,
    ),
    entries_per_file: config.logging.entries_per_file || LOG_ENTRIES_PER_FILE,
    keep_last_entries: normalizeLogKeepLastEntries(config.logging.keep_last_entries),
  };

  const normalized: AppSettingsConfig = {
    ...config,
    ui: {
      ...config.ui,
      vault_list_search:
        config.ui.vault_list_keep_search === false
          ? ""
          : normalizeVaultListSearch(config.ui.vault_list_search),
      vault_list_show_create_button: config.ui.vault_list_show_create_button !== false,
      vault_list_show_search_button: config.ui.vault_list_show_search_button !== false,
      vault_list_show_sort_button: config.ui.vault_list_show_sort_button !== false,
      vault_list_show_view_button: config.ui.vault_list_show_view_button !== false,
      vault_list_show_header_more_button: config.ui.vault_list_show_header_more_button !== false,
      vault_list_show_vault_more_button: config.ui.vault_list_show_vault_more_button !== false,
      vault_list_show_vault_settings_button:
        config.ui.vault_list_show_vault_settings_button !== false,
      vault_list_show_group_settings_button:
        config.ui.vault_list_show_group_settings_button !== false,
      vault_list_show_drag: config.ui.vault_list_show_drag !== false,
      vault_list_allow_drag_into_group: config.ui.vault_list_allow_drag_into_group !== false,
      file_manager_dock_expanded: config.ui.file_manager_dock_expanded === true,
      lifecycle_close_modal_on_submit: config.ui.lifecycle_close_modal_on_submit === true,
      lifecycle_open_file_manager_on_open: config.ui.lifecycle_open_file_manager_on_open === true,
      lifecycle_keep_open_on_wake: config.ui.lifecycle_keep_open_on_wake === true,
      lifecycle_confirm_close_now: config.ui.lifecycle_confirm_close_now !== false,
      lifecycle_confirm_quit_now: config.ui.lifecycle_confirm_quit_now !== false,
      vault_list_keep_search: config.ui.vault_list_keep_search !== false,
      lifecycle_confirm_stop: config.ui.lifecycle_confirm_stop !== false,
      lifecycle_confirm_lock: config.ui.lifecycle_confirm_lock === true,
    },
    passwords: normalizePasswordSettings(config.passwords),
    logging,
    app: {
      last_opened_vault:
        typeof config.app?.last_opened_vault === "string"
          ? config.app.last_opened_vault.trim()
          : "",
    },
    unlocked_folders: {
      when_encrypted: config.unlocked_folders?.when_encrypted === true,
      devices: parseDeviceGroups(config.unlocked_folders?.devices, APP_UNLOCKED_LIST),
    },
    backups: { devices: parseDeviceGroups(config.backups?.devices, APP_BACKUP_LIST) },
  };
  return normalized;
}
