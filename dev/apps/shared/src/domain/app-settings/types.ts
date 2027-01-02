import type { DateOrder, TimeFormat } from "../format/datetime";
import type { VaultListSortDirection, VaultListSortMode, VaultListViewMode } from "../vault-list";
import {
  APP_BACKUP_LIST,
  APP_UNLOCKED_LIST,
  isEmptyListChanges,
  listChanges,
  type AppBackupFolders,
  type AppUnlockedFolders,
} from "../folder-lists";

export type LocaleId = "en" | "pt-BR" | "es";
export const MAIN_THEMES = ["dark", "black", "graphite", "light"] as const;
export const OTHER_THEMES = [
  "neutral",
  "wine",
  "amethyst",
  "coffee",
  "petrol",
  "sand",
  "slate",
  "amber",
  "ice",
] as const;
export const UI_THEMES = [...MAIN_THEMES, ...OTHER_THEMES] as const;
export type UiTheme = (typeof UI_THEMES)[number];
export const DEFAULT_UI_THEME: UiTheme = "dark";
/** Same four values as `LOG_LEVEL_PRESETS` / Rust `LogLevel` filter. */
export type LogLevel = "error" | "warn" | "info" | "debug";

export const APP_SETTINGS_SECTIONS = [
  "language",
  "themes",
  "general",
  "passwords",
  "unlocked_folders",
  "backup_folders",
  "vault_list",
  "groups",
  "logging",
  "hidden_vaults",
] as const;

export type AppSettingsSectionId = (typeof APP_SETTINGS_SECTIONS)[number];

export interface PasswordSettings {
  /** Seconds before a copied password is cleared from the clipboard (`10..=600`). */
  clipboard_clear_seconds: number;
  /** Generated password length for vaults (`12..=128`). */
  generated_vault_length: number;
  /** Generated password length for `.7z` exports (`12..=128`). */
  generated_seven_zip_length: number;
}

export interface AppSettings {
  ui: {
    locale: LocaleId;
    theme: UiTheme;
    /** How the UI writes an hour. Default `24h`. */
    time_format: TimeFormat;
    /** What a date of the UI starts with. Default `day`. */
    date_order: DateOrder;
    vault_list_sort: VaultListSortMode;
    vault_list_sort_direction: VaultListSortDirection;
    vault_list_view: VaultListViewMode;
    /** Vault list search query. Control expands only while focused. */
    vault_list_search: string;
    /** UI: show the new-vault button. Default true. */
    vault_list_show_create_button: boolean;
    /** UI: show the list search button. Default true. A saved query still filters if hidden. */
    vault_list_show_search_button: boolean;
    /** UI: show the sort button. Default true. Current sort stays in effect if hidden. */
    vault_list_show_sort_button: boolean;
    /** UI: show the view button. Default true. Current view stays in effect if hidden. */
    vault_list_show_view_button: boolean;
    /** UI: show the header overflow (⋮) menu. Default true. */
    vault_list_show_header_more_button: boolean;
    /** UI: show the vault row overflow (⋯) menu. Default true. */
    vault_list_show_vault_more_button: boolean;
    /** UI: show the vault row settings (gear) menu. Default true. */
    vault_list_show_vault_settings_button: boolean;
    /** UI: show the group header settings (gear) menu. Default true. */
    vault_list_show_group_settings_button: boolean;
    always_show_hidden_vaults: boolean;
    /**
     * UI: show vertical drag handles on the vault list (drag up/down).
     * Independent of sort mode; turn off to hide those handles.
     */
    vault_list_show_drag: boolean;
    /**
     * When true, dropping a vault onto a group assigns it, and dropping a grouped
     * vault onto the list (or an ungrouped vault) removes it from the group.
     * In-group reorder is independent.
     */
    vault_list_allow_drag_into_group: boolean;
    /**
     * Minimized file-manager dock expanded (chip tower vs count button).
     * Toggled from the dock itself — not an App settings checkbox.
     */
    file_manager_dock_expanded: boolean;
    /**
     * When true, after a vault successfully opens, open the in-app file manager
     * automatically — only if no other modal is open at that moment. Default false.
     */
    lifecycle_open_file_manager_on_open: boolean;
    /**
     * When true, time the computer is asleep or the phone has Upriv frozen
     * does not count as inactivity. Default false — that time counts.
     */
    lifecycle_keep_open_on_wake: boolean;
    /**
     * When true, Close now asks first. Default true. Unsaved editor tabs are
     * asked about either way.
     */
    lifecycle_confirm_close_now: boolean;
    lifecycle_confirm_quit_now: boolean;
    vault_list_keep_search: boolean;
    /**
     * When true, Stop everywhere needs a second press to confirm.
     * Default true, including dialogs.
     */
    lifecycle_confirm_stop: boolean;
    /**
     * When true, Lock on a vault row needs a second click to confirm. Default
     * false. Unlock only opens its password window, so it never asks twice.
     */
    lifecycle_confirm_lock: boolean;
    /** The vault opened last in this data folder, by its id. Empty when none was. */
    last_opened_vault: string;
  };
  passwords: PasswordSettings;
  logging: {
    enabled: boolean;
    level: LogLevel;
    entries_per_file: number;
    keep_last_entries: number;
  };
  /** `[unlocked_folders]`: the encrypted vaults switch and the app's list, per device. */
  unlocked_folders: AppUnlockedFolders;
  /** `[backup_folders]`: the app's backup folder list, per device. */
  backup_folders: AppBackupFolders;
}

export type AppSettingsPatch = {
  ui?: Partial<AppSettings["ui"]>;
  passwords?: Partial<AppSettings["passwords"]>;
  logging?: Partial<AppSettings["logging"]>;
  unlocked_folders?: Partial<AppSettings["unlocked_folders"]>;
  backup_folders?: Partial<AppSettings["backup_folders"]>;
};

/**
 * True when what the App settings window saves is the same in both.
 * `ui.last_opened_vault` is left out: the vault list writes it.
 */
export function appSettingsEqual(a: AppSettings, b: AppSettings): boolean {
  return (
    a.ui.locale === b.ui.locale &&
    a.ui.theme === b.ui.theme &&
    a.ui.time_format === b.ui.time_format &&
    a.ui.date_order === b.ui.date_order &&
    a.ui.vault_list_sort === b.ui.vault_list_sort &&
    a.ui.vault_list_sort_direction === b.ui.vault_list_sort_direction &&
    a.ui.vault_list_view === b.ui.vault_list_view &&
    a.ui.vault_list_search === b.ui.vault_list_search &&
    a.ui.vault_list_show_create_button === b.ui.vault_list_show_create_button &&
    a.ui.vault_list_show_search_button === b.ui.vault_list_show_search_button &&
    a.ui.vault_list_show_sort_button === b.ui.vault_list_show_sort_button &&
    a.ui.vault_list_show_view_button === b.ui.vault_list_show_view_button &&
    a.ui.vault_list_show_header_more_button === b.ui.vault_list_show_header_more_button &&
    a.ui.vault_list_show_vault_more_button === b.ui.vault_list_show_vault_more_button &&
    a.ui.vault_list_show_vault_settings_button === b.ui.vault_list_show_vault_settings_button &&
    a.ui.vault_list_show_group_settings_button === b.ui.vault_list_show_group_settings_button &&
    a.ui.always_show_hidden_vaults === b.ui.always_show_hidden_vaults &&
    a.ui.vault_list_show_drag === b.ui.vault_list_show_drag &&
    a.ui.vault_list_allow_drag_into_group === b.ui.vault_list_allow_drag_into_group &&
    a.ui.file_manager_dock_expanded === b.ui.file_manager_dock_expanded &&
    a.ui.lifecycle_open_file_manager_on_open === b.ui.lifecycle_open_file_manager_on_open &&
    a.ui.lifecycle_keep_open_on_wake === b.ui.lifecycle_keep_open_on_wake &&
    a.ui.lifecycle_confirm_close_now === b.ui.lifecycle_confirm_close_now &&
    a.ui.lifecycle_confirm_quit_now === b.ui.lifecycle_confirm_quit_now &&
    a.ui.vault_list_keep_search === b.ui.vault_list_keep_search &&
    a.ui.lifecycle_confirm_stop === b.ui.lifecycle_confirm_stop &&
    a.ui.lifecycle_confirm_lock === b.ui.lifecycle_confirm_lock &&
    a.passwords.clipboard_clear_seconds === b.passwords.clipboard_clear_seconds &&
    a.passwords.generated_vault_length === b.passwords.generated_vault_length &&
    a.passwords.generated_seven_zip_length === b.passwords.generated_seven_zip_length &&
    a.logging.enabled === b.logging.enabled &&
    a.logging.level === b.logging.level &&
    a.logging.entries_per_file === b.logging.entries_per_file &&
    a.logging.keep_last_entries === b.logging.keep_last_entries &&
    a.unlocked_folders.when_encrypted === b.unlocked_folders.when_encrypted &&
    isEmptyListChanges(
      listChanges(a.unlocked_folders.devices, b.unlocked_folders.devices, APP_UNLOCKED_LIST),
    ) &&
    isEmptyListChanges(
      listChanges(a.backup_folders.devices, b.backup_folders.devices, APP_BACKUP_LIST),
    )
  );
}
