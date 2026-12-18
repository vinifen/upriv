//! Wire / in-memory app settings (matches TS `AppSettingsConfig`).

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use super::registry::DeviceRegistry;
use crate::clipboard::{
    PASSWORD_CLEAR_SECONDS_DEFAULT, PASSWORD_CLEAR_SECONDS_MAX, PASSWORD_CLEAR_SECONDS_MIN,
};
use crate::folder_list::backup::AppBackupFolders;
use crate::folder_list::unlocked::AppUnlockedFolders;
use crate::password::{
    PASSWORD_LENGTH_MAX, PASSWORD_LENGTH_MIN, SEVEN_ZIP_PASSWORD_LENGTH, VAULT_PASSWORD_LENGTH,
};

use super::toml::{
    default_entries, default_keep, default_locale, default_log_level, default_sort,
    default_sort_dir, default_theme, default_view,
};

fn default_true() -> bool {
    true
}

fn default_false() -> bool {
    false
}

/// In-memory app settings matching the TS `AppSettingsConfig` wire shape (snake_case JSON).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppSettings {
    pub ui: UiSettings,
    #[serde(default)]
    pub passwords: PasswordSettings,
    pub logging: LoggingSettings,
    pub app: AppSectionSettings,
    /// `[unlocked_folders]`: the app's unlocked folder list, per device.
    #[serde(default)]
    pub unlocked_folders: AppUnlockedFolders,
    /// `[backups]`: the app's backup folder list, per device.
    #[serde(default)]
    pub backups: AppBackupFolders,
    /// Display metadata belongs to the active data folder.
    #[serde(skip)]
    pub devices: DeviceRegistry,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UiSettings {
    pub locale: String,
    pub theme: String,
    pub vault_list_sort: String,
    pub vault_list_sort_direction: String,
    pub vault_list_view: String,
    /// Vault list search query. Control expands only while focused.
    #[serde(default)]
    pub vault_list_search: String,
    /// UI: show the new-vault button. Default true.
    #[serde(default = "default_true")]
    pub vault_list_show_create_button: bool,
    /// UI: show the list search button. Default true.
    #[serde(default = "default_true")]
    pub vault_list_show_search_button: bool,
    /// UI: show the sort button. Default true.
    #[serde(default = "default_true")]
    pub vault_list_show_sort_button: bool,
    /// UI: show the view button. Default true.
    #[serde(default = "default_true")]
    pub vault_list_show_view_button: bool,
    /// UI: show the header overflow (⋮) menu. Default true.
    #[serde(default = "default_true")]
    pub vault_list_show_header_more_button: bool,
    /// UI: show the vault row overflow (⋯) menu. Default true.
    #[serde(default = "default_true")]
    pub vault_list_show_vault_more_button: bool,
    /// UI: show the vault row settings (gear) menu. Default true.
    #[serde(default = "default_true")]
    pub vault_list_show_vault_settings_button: bool,
    /// UI: show the group header settings (gear) menu. Default true.
    #[serde(default = "default_true")]
    pub vault_list_show_group_settings_button: bool,
    #[serde(default)]
    pub always_show_hidden_vaults: bool,
    /// UI: show vertical drag handles on the vault list (drag up/down). Default true.
    #[serde(default = "default_true")]
    pub vault_list_show_drag: bool,
    /// Dropping a vault onto a group assigns it. Default true; missing TOML/JSON → true.
    #[serde(default = "default_true")]
    pub vault_list_allow_drag_into_group: bool,
    pub file_manager_dock_expanded: bool,
    /// Close unlock/lock password dialog on Confirm (progress on the row). Default false.
    #[serde(default = "default_false")]
    pub lifecycle_close_modal_on_submit: bool,
    /// After unlock succeeds, open the file manager if no other modal is open. Default false.
    #[serde(default = "default_false")]
    pub lifecycle_open_file_manager_on_open: bool,
    /// Sleep and phone freeze do not count as inactivity. Default false — that time counts.
    #[serde(default = "default_false")]
    pub lifecycle_keep_open_on_wake: bool,
    /// Close now asks first. Default true.
    #[serde(default = "default_true")]
    pub lifecycle_confirm_close_now: bool,
    #[serde(default = "default_true")]
    pub lifecycle_confirm_quit_now: bool,
    #[serde(default = "default_true")]
    pub vault_list_keep_search: bool,
    /// Stop everywhere needs a second press. Default true.
    #[serde(default = "default_true")]
    pub lifecycle_confirm_stop: bool,
    /// Lock on a vault row needs a second click. Default false. Unlock opens
    /// its password window, so it never asks twice.
    #[serde(default = "default_false")]
    pub lifecycle_confirm_lock: bool,
}

/// `[passwords]` in `.upriv/settings.toml` — global password generator lengths
/// and sensitive password clipboard timeout.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct PasswordSettings {
    /// Seconds before a password copied from a password field is cleared from
    /// the clipboard (`10..=600`, default `120`). Always enabled.
    pub clipboard_clear_seconds: u32,
    /// Character count when generating a vault password (`12..=128`, default `18`).
    pub generated_vault_length: u32,
    /// Character count when generating a `.7z` export password (`12..=128`, default `20`).
    pub generated_seven_zip_length: u32,
}

impl Default for PasswordSettings {
    fn default() -> Self {
        Self {
            clipboard_clear_seconds: PASSWORD_CLEAR_SECONDS_DEFAULT,
            generated_vault_length: VAULT_PASSWORD_LENGTH as u32,
            generated_seven_zip_length: SEVEN_ZIP_PASSWORD_LENGTH as u32,
        }
    }
}

impl PasswordSettings {
    pub fn clamped(&self) -> Self {
        Self {
            clipboard_clear_seconds: self
                .clipboard_clear_seconds
                .clamp(PASSWORD_CLEAR_SECONDS_MIN, PASSWORD_CLEAR_SECONDS_MAX),
            generated_vault_length: self
                .generated_vault_length
                .clamp(PASSWORD_LENGTH_MIN as u32, PASSWORD_LENGTH_MAX as u32),
            generated_seven_zip_length: self
                .generated_seven_zip_length
                .clamp(PASSWORD_LENGTH_MIN as u32, PASSWORD_LENGTH_MAX as u32),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LoggingSettings {
    pub enabled: bool,
    pub level: String,
    pub entries_per_file: u32,
    pub keep_last_entries: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppSectionSettings {
    /// `[app].last_opened_vault` — always written (empty = none).
    #[serde(default)]
    pub last_opened_vault: String,
}

#[derive(Debug, Clone)]
pub struct LoadedAppSettings {
    pub settings: AppSettings,
    /// Data folder used when loading from disk (`None` = defaults, no root yet).
    pub root_path: Option<PathBuf>,
    /// A data folder is in use and the settings are its `settings.toml`'s,
    /// or the defaults standing in for one a newer Upriv wrote, which
    /// nothing writes. False before a data folder: the UI keeps its
    /// preferences in memory until one is made.
    pub on_disk: bool,
}

impl AppSettings {
    /// The settings a data folder's `settings.toml` starts with: the
    /// defaults, with the locale of `prefs` when it holds one.
    pub(crate) fn seeded(prefs: Option<&crate::paths::DataFolderBootstrapPrefs>) -> Self {
        let mut settings = Self::default();
        if let Some(locale) = prefs
            .and_then(|prefs| prefs.locale.as_deref())
            .map(str::trim)
            .filter(|locale| !locale.is_empty())
        {
            settings.ui.locale = locale.to_string();
        }
        settings
    }
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            ui: UiSettings {
                locale: default_locale(),
                theme: default_theme(),
                vault_list_sort: default_sort(),
                vault_list_sort_direction: default_sort_dir(),
                vault_list_view: default_view(),
                vault_list_search: String::new(),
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
            passwords: PasswordSettings::default(),
            logging: LoggingSettings {
                enabled: true,
                level: default_log_level(),
                entries_per_file: default_entries(),
                keep_last_entries: default_keep(),
            },
            app: AppSectionSettings {
                last_opened_vault: String::new(),
            },
            unlocked_folders: AppUnlockedFolders::default(),
            backups: AppBackupFolders::default(),
            devices: DeviceRegistry::default(),
        }
    }
}
