//! App settings: load and save `.upriv/app_settings.toml` (`[ui]`, `[passwords]`,
//! `[logging]`, `[devices]`, `[unlocked_folders]`, `[backup_folders]`).
//!
//! This is **not** per-vault `vault_settings.toml` (see [`crate::settings::vault_settings`]).
//! Which data folder a device uses is not in it either: that is the data
//! folder list in the app home ([`crate::folder_list::data_folder`]).

mod load_save;
mod registry;
pub(crate) use registry::reconcile_devices;
pub use registry::{rename_device, DeviceEdit, DeviceRegistry};
mod toml;
mod types;

pub(crate) use load_save::{
    clean_app_settings, read_app_settings_at, update_app_settings, write_missing_app_settings,
};
pub use load_save::{
    current_password_settings, load_app_settings, load_app_settings_at, save_app_settings_at,
    save_app_settings_session,
};
pub(crate) use toml::{read_app_settings_readonly, serialize_app_settings_toml};
pub use types::{AppSettings, LoadedAppSettings, LoggingSettings, PasswordSettings, UiSettings};
