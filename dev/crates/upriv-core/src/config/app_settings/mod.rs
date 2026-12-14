//! System / app settings: load / save `.upriv/settings.toml` (`[ui]`, `[passwords]`, `[logging]`, `[app]`).
//!
//! This is **not** per-vault `config.toml` (see [`crate::config::vault_config`]).
//! Which data folder a device uses is not in it either: that is the data
//! folder list in the app home ([`crate::folder_list::data_folder`]).

mod load_save;
mod registry;
pub(crate) use registry::reconcile_devices;
pub use registry::{rename_device, DeviceEdit, DeviceRegistry};
mod toml;
mod types;

pub(crate) use load_save::{clean_settings, update_app_settings, write_missing_settings};
pub use load_save::{
    current_password_settings, discover_bootstrap_root, load_app_settings, load_app_settings_at,
    save_app_settings_at, save_app_settings_session,
};
pub(crate) use toml::{read_settings_readonly, serialize_settings_toml_str};
pub use types::{
    AppSectionSettings, AppSettings, LoadedAppSettings, LoggingSettings, PasswordSettings,
    UiSettings,
};
