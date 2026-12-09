//! Serde mapping for `.upriv/settings.toml` (marker + app prefs).

use crate::host_fs::HostFsQuery;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{Result, UprivError};
use crate::folder_list::backup::AppBackupFolders;
use crate::folder_list::unlocked::AppUnlockedFolders;
use crate::os_name::OsNames;
use crate::paths::VAULT_ROOT_SETTINGS_REL;

use super::types::{
    AppSectionSettings, AppSettings, LoggingSettings, PasswordSettings, UiSettings,
};

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SettingsToml {
    pub(super) package: PackageToml,
    #[serde(default)]
    pub(super) ui: UiToml,
    #[serde(default)]
    pub(super) passwords: PasswordsToml,
    #[serde(default)]
    pub(super) logging: LoggingToml,
    #[serde(default)]
    pub(super) app: AppToml,
    #[serde(default)]
    pub(super) unlocked_folders: AppUnlockedFolders,
    #[serde(default)]
    pub(super) backups: AppBackupFolders,
    #[serde(default, skip_serializing_if = "OsNames::is_empty")]
    pub(super) os_names: OsNames,
}

/// `[package]`: the settings format. The data-folder layout under `.upriv/` is fixed.
#[derive(Debug, Deserialize, Serialize)]
pub(super) struct PackageToml {
    pub(super) version: u32,
}

/// The only `settings.toml` format.
pub(crate) const SETTINGS_FORMAT_VERSION: u32 = 1;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub(super) struct UiToml {
    pub(super) locale: String,
    pub(super) theme: String,
    pub(super) show_header_more_button: bool,
    pub(super) file_manager_dock_expanded: bool,
    pub(super) always_show_hidden_vaults: bool,
    pub(super) vault_list_sort: String,
    pub(super) vault_list_sort_direction: String,
    pub(super) vault_list_view: String,
    pub(super) vault_list_search: String,
    pub(super) vault_list_show_drag: bool,
    pub(super) vault_list_allow_drag_into_group: bool,
    pub(super) vault_list_show_create_button: bool,
    pub(super) vault_list_show_search_button: bool,
    pub(super) vault_list_show_sort_button: bool,
    pub(super) vault_list_show_view_button: bool,
    pub(super) vault_list_show_vault_more_button: bool,
    pub(super) vault_list_show_vault_settings_button: bool,
    pub(super) vault_list_show_group_settings_button: bool,
    /// Close unlock/lock password dialog on Confirm. Default false.
    pub(super) lifecycle_close_modal_on_submit: bool,
    /// After unlock succeeds, open the file manager if idle. Default false.
    pub(super) lifecycle_open_file_manager_on_open: bool,
    /// Sleep and phone freeze do not count as inactivity. Default false.
    pub(super) lifecycle_keep_open_on_wake: bool,
    /// Close now asks first. Default true.
    pub(super) lifecycle_confirm_close_now: bool,
    /// Stop on a vault row needs a second click. Default true.
    pub(super) lifecycle_confirm_stop: bool,
    /// Lock on a vault row needs a second click. Default false.
    pub(super) lifecycle_confirm_lock: bool,
}

impl Default for UiToml {
    fn default() -> Self {
        Self {
            locale: default_locale(),
            theme: default_theme(),
            show_header_more_button: true,
            file_manager_dock_expanded: false,
            always_show_hidden_vaults: false,
            vault_list_sort: default_sort(),
            vault_list_sort_direction: default_sort_dir(),
            vault_list_view: default_view(),
            vault_list_search: String::new(),
            vault_list_show_drag: true,
            vault_list_allow_drag_into_group: true,
            vault_list_show_create_button: true,
            vault_list_show_search_button: true,
            vault_list_show_sort_button: true,
            vault_list_show_view_button: true,
            vault_list_show_vault_more_button: true,
            vault_list_show_vault_settings_button: true,
            vault_list_show_group_settings_button: true,
            lifecycle_close_modal_on_submit: false,
            lifecycle_open_file_manager_on_open: false,
            lifecycle_keep_open_on_wake: false,
            lifecycle_confirm_close_now: true,
            lifecycle_confirm_stop: true,
            lifecycle_confirm_lock: false,
        }
    }
}

fn ui_toml_from_settings(ui: &UiSettings) -> UiToml {
    UiToml {
        locale: ui.locale.clone(),
        theme: ui.theme.clone(),
        show_header_more_button: ui.vault_list_show_header_more_button,
        file_manager_dock_expanded: ui.file_manager_dock_expanded,
        always_show_hidden_vaults: ui.always_show_hidden_vaults,
        vault_list_sort: ui.vault_list_sort.clone(),
        vault_list_sort_direction: ui.vault_list_sort_direction.clone(),
        vault_list_view: ui.vault_list_view.clone(),
        vault_list_search: ui.vault_list_search.clone(),
        vault_list_show_drag: ui.vault_list_show_drag,
        vault_list_allow_drag_into_group: ui.vault_list_allow_drag_into_group,
        vault_list_show_create_button: ui.vault_list_show_create_button,
        vault_list_show_search_button: ui.vault_list_show_search_button,
        vault_list_show_sort_button: ui.vault_list_show_sort_button,
        vault_list_show_view_button: ui.vault_list_show_view_button,
        vault_list_show_vault_more_button: ui.vault_list_show_vault_more_button,
        vault_list_show_vault_settings_button: ui.vault_list_show_vault_settings_button,
        vault_list_show_group_settings_button: ui.vault_list_show_group_settings_button,
        lifecycle_close_modal_on_submit: ui.lifecycle_close_modal_on_submit,
        lifecycle_open_file_manager_on_open: ui.lifecycle_open_file_manager_on_open,
        lifecycle_keep_open_on_wake: ui.lifecycle_keep_open_on_wake,
        lifecycle_confirm_close_now: ui.lifecycle_confirm_close_now,
        lifecycle_confirm_stop: ui.lifecycle_confirm_stop,
        lifecycle_confirm_lock: ui.lifecycle_confirm_lock,
    }
}

pub(crate) fn default_locale() -> String {
    "en".into()
}
pub(crate) fn default_theme() -> String {
    "dark".into()
}
pub(crate) fn default_sort() -> String {
    "order".into()
}
pub(crate) fn default_sort_dir() -> String {
    "asc".into()
}
pub(crate) fn default_view() -> String {
    "default".into()
}

pub(super) fn ui_settings_from_toml(ui: &UiToml) -> UiSettings {
    UiSettings {
        locale: ui.locale.clone(),
        theme: ui.theme.clone(),
        vault_list_sort: ui.vault_list_sort.clone(),
        vault_list_sort_direction: ui.vault_list_sort_direction.clone(),
        vault_list_view: ui.vault_list_view.clone(),
        vault_list_search: ui.vault_list_search.clone(),
        vault_list_show_create_button: ui.vault_list_show_create_button,
        vault_list_show_search_button: ui.vault_list_show_search_button,
        vault_list_show_sort_button: ui.vault_list_show_sort_button,
        vault_list_show_view_button: ui.vault_list_show_view_button,
        vault_list_show_header_more_button: ui.show_header_more_button,
        vault_list_show_vault_more_button: ui.vault_list_show_vault_more_button,
        vault_list_show_vault_settings_button: ui.vault_list_show_vault_settings_button,
        vault_list_show_group_settings_button: ui.vault_list_show_group_settings_button,
        always_show_hidden_vaults: ui.always_show_hidden_vaults,
        vault_list_show_drag: ui.vault_list_show_drag,
        vault_list_allow_drag_into_group: ui.vault_list_allow_drag_into_group,
        file_manager_dock_expanded: ui.file_manager_dock_expanded,
        lifecycle_close_modal_on_submit: ui.lifecycle_close_modal_on_submit,
        lifecycle_open_file_manager_on_open: ui.lifecycle_open_file_manager_on_open,
        lifecycle_keep_open_on_wake: ui.lifecycle_keep_open_on_wake,
        lifecycle_confirm_close_now: ui.lifecycle_confirm_close_now,
        lifecycle_confirm_stop: ui.lifecycle_confirm_stop,
        lifecycle_confirm_lock: ui.lifecycle_confirm_lock,
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub(super) struct PasswordsToml {
    pub(super) clipboard_clear_seconds: u32,
    pub(super) vault_length: u32,
    pub(super) seven_zip_length: u32,
}

impl Default for PasswordsToml {
    fn default() -> Self {
        let d = PasswordSettings::default();
        Self {
            clipboard_clear_seconds: d.clipboard_clear_seconds,
            vault_length: d.vault_length,
            seven_zip_length: d.seven_zip_length,
        }
    }
}

pub(super) fn password_settings_from_toml(p: &PasswordsToml) -> PasswordSettings {
    PasswordSettings {
        clipboard_clear_seconds: p.clipboard_clear_seconds,
        vault_length: p.vault_length,
        seven_zip_length: p.seven_zip_length,
    }
    .clamped()
}

fn passwords_toml_from_settings(p: &PasswordSettings) -> PasswordsToml {
    let clamped = p.clamped();
    PasswordsToml {
        clipboard_clear_seconds: clamped.clipboard_clear_seconds,
        vault_length: clamped.vault_length,
        seven_zip_length: clamped.seven_zip_length,
    }
}

#[derive(Debug, Deserialize, Serialize)]
pub(super) struct LoggingToml {
    #[serde(default = "default_true")]
    pub(super) enabled: bool,
    #[serde(default = "default_log_level")]
    pub(super) level: String,
    #[serde(default = "default_entries")]
    pub(super) entries_per_file: u32,
    #[serde(default = "default_keep")]
    pub(super) keep_last_entries: u32,
}

impl Default for LoggingToml {
    fn default() -> Self {
        Self {
            enabled: true,
            level: default_log_level(),
            entries_per_file: default_entries(),
            keep_last_entries: default_keep(),
        }
    }
}

fn default_true() -> bool {
    true
}
pub(crate) fn default_log_level() -> String {
    "info".into()
}
pub(crate) fn default_entries() -> u32 {
    1000
}
pub(crate) fn default_keep() -> u32 {
    10_000
}

#[derive(Debug, Default, Deserialize, Serialize)]
pub(super) struct AppToml {
    /// Last vault id opened in the UI (empty = none). Always written so the
    /// key stays visible in `settings.toml`. The data folder list is not here:
    /// it is `.upriv-data-folder` in the app home.
    #[serde(default)]
    pub(super) last_opened_vault: String,
}

pub(super) fn parse_settings_toml(raw: &str, path: &Path) -> Result<SettingsToml> {
    let mut parsed: SettingsToml =
        toml::from_str(raw).map_err(|error| UprivError::VaultRootIncomplete {
            path: path.to_path_buf(),
            detail: format!("invalid settings.toml: {error}"),
        })?;
    let lists = parsed
        .unlocked_folders
        .devices
        .check()
        .map_err(|detail| format!("[unlocked_folders] {detail}"))
        .and_then(|()| {
            parsed
                .backups
                .devices
                .check()
                .map_err(|detail| format!("[backups] {detail}"))
        });
    if let Err(detail) = lists {
        return Err(UprivError::VaultRootIncomplete {
            path: path.to_path_buf(),
            detail: format!("invalid settings.toml: {detail}"),
        });
    }
    if parsed.package.version != SETTINGS_FORMAT_VERSION {
        return Err(UprivError::VaultRootIncomplete {
            path: path.to_path_buf(),
            detail: format!(
                "settings.toml [package].version is {}, not {SETTINGS_FORMAT_VERSION}",
                parsed.package.version
            ),
        });
    }
    Ok(parsed)
}

/// Pure `settings.toml` → [`AppSettings`] parse, with no disk access.
///
/// A phone uses it to check the `settings.toml` bytes of a picked folder,
/// read through the platform's document access, before that folder is used.
pub fn parse_settings_toml_str(raw: &str) -> Result<AppSettings> {
    let parsed = parse_settings_toml(raw, &PathBuf::from("settings.toml"))?;
    Ok(AppSettings {
        ui: ui_settings_from_toml(&parsed.ui),
        passwords: password_settings_from_toml(&parsed.passwords),
        logging: LoggingSettings {
            enabled: parsed.logging.enabled,
            level: crate::logging::LogLevel::parse_filter(&parsed.logging.level)
                .filter_str()
                .to_string(),
            entries_per_file: parsed.logging.entries_per_file,
            keep_last_entries: parsed.logging.keep_last_entries,
        },
        app: AppSectionSettings {
            last_opened_vault: parsed.app.last_opened_vault.trim().to_string(),
        },
        unlocked_folders: parsed.unlocked_folders,
        backups: parsed.backups,
        os_names: parsed.os_names,
    })
}

/// Pure [`AppSettings`] → `settings.toml` serialization. `[app].last_opened_vault`
/// is taken from the wire value (trimmed); empty clears the pointer.
///
/// Symmetric with [`parse_settings_toml_str`] — no disk access.
pub fn serialize_settings_toml_str(settings: &AppSettings) -> Result<String> {
    let last_opened_vault = settings.app.last_opened_vault.trim().to_string();
    let file = SettingsToml {
        package: PackageToml {
            version: SETTINGS_FORMAT_VERSION,
        },
        ui: ui_toml_from_settings(&settings.ui),
        passwords: passwords_toml_from_settings(&settings.passwords),
        logging: LoggingToml {
            enabled: settings.logging.enabled,
            level: crate::logging::LogLevel::parse_filter(&settings.logging.level)
                .filter_str()
                .to_string(),
            entries_per_file: settings.logging.entries_per_file,
            keep_last_entries: settings.logging.keep_last_entries,
        },
        app: AppToml { last_opened_vault },
        unlocked_folders: settings.unlocked_folders.clone(),
        backups: settings.backups.clone(),
        os_names: settings.os_names.clone(),
    };
    let body = toml::to_string_pretty(&file).map_err(|error| {
        UprivError::Io(std::io::Error::other(format!(
            "serialize settings.toml: {error}"
        )))
    })?;
    let body = inject_package_section_comments(&body);
    let body = inject_unlocked_section_comments(&body);
    let header = "# Upriv marker + app settings (vault-root directory)\n\n";
    Ok(format!("{header}{body}"))
}

const UNLOCKED_SECTION_COMMENTS: &str = "\
# Unlocked folders: where an open vault's files appear to other apps, one list per device.
# `encrypted_vaults` is one switch for every device: encrypted vaults get a folder too.";

/// Insert the unlocked folders comment before their table.
fn inject_unlocked_section_comments(body: &str) -> String {
    let Some(index) = body.find("[unlocked_folders]") else {
        return body.to_string();
    };
    format!(
        "{}{UNLOCKED_SECTION_COMMENTS}\n{}",
        &body[..index],
        &body[index..]
    )
}

const PACKAGE_SECTION_COMMENTS: &str = "\
# List groups (optional): .upriv/vault_groups.toml — missing file = no groups.";

/// Append vault-groups pointer after `[package]` (before `[ui]`).
/// Keeps a blank line after the comment (same shape as `DEFAULT_SETTINGS_TOML`).
fn inject_package_section_comments(body: &str) -> String {
    if let Some(idx) = body.find("\n[ui]") {
        let (package, rest) = body.split_at(idx);
        // `rest` is `\n[ui]…`; extra `\n` after the comment restores the blank line
        // that `package.trim_end()` removed between `[package]` and `[ui]`.
        format!("{}\n{PACKAGE_SECTION_COMMENTS}\n{rest}", package.trim_end())
    } else {
        format!("{body}\n{PACKAGE_SECTION_COMMENTS}\n")
    }
}

/// Write the whole `settings.toml` from `settings`.
pub(super) fn write_settings_toml_only(root: &Path, settings: &AppSettings) -> Result<()> {
    let path = root.join(VAULT_ROOT_SETTINGS_REL);
    let contents = serialize_settings_toml_str(settings)?;
    // Mid-session: if `.upriv` was deleted, fail — never recreate it via create_dir_all.
    // First-time init already created `.upriv/` before this write (settings may not exist yet).
    let upriv = root.join(".upriv");
    if !upriv.host_is_dir() {
        return Err(UprivError::VaultRootNotFound(path.clone()));
    }
    crate::paths::write_bytes_atomic_existing_parent(&path, contents.as_bytes())
}

#[cfg(test)]
mod pure_toml_tests {
    use super::*;

    #[test]
    fn parse_roundtrip_preserves_ui_and_logging() {
        let raw = r#"
[package]
version = 1

[ui]
locale = "pt-BR"
theme = "dark"
file_manager_dock_expanded = true
vault_list_sort = "order"
vault_list_sort_direction = "asc"
vault_list_view = "default"

[logging]
enabled = true
level = "warn"
entries_per_file = 500
keep_last_entries = 20000

[app]
last_opened_vault = "kept"
"#;
        let settings = parse_settings_toml_str(raw).unwrap();
        assert_eq!(settings.ui.locale, "pt-BR");
        assert!(settings.ui.file_manager_dock_expanded);
        assert_eq!(settings.ui.vault_list_search, "");
        // Missing keys use serde defaults (toolbar + drag flags default true).
        assert!(settings.ui.vault_list_show_create_button);
        assert!(settings.ui.vault_list_show_search_button);
        assert!(settings.ui.vault_list_show_sort_button);
        assert!(settings.ui.vault_list_show_view_button);
        assert!(settings.ui.vault_list_show_header_more_button);
        assert!(settings.ui.vault_list_show_vault_more_button);
        assert!(settings.ui.vault_list_show_vault_settings_button);
        assert!(settings.ui.vault_list_show_group_settings_button);
        assert!(settings.ui.vault_list_show_drag);
        assert!(settings.ui.vault_list_allow_drag_into_group);
        // Omitted lifecycle prefs default false, except the Close now question
        // and the second click on a row's Stop.
        assert!(!settings.ui.lifecycle_close_modal_on_submit);
        assert!(!settings.ui.lifecycle_open_file_manager_on_open);
        assert!(!settings.ui.lifecycle_keep_open_on_wake);
        assert!(settings.ui.lifecycle_confirm_close_now);
        assert!(settings.ui.lifecycle_confirm_stop);
        assert!(!settings.ui.lifecycle_confirm_lock);
        assert_eq!(settings.logging.level, "warn");
        assert_eq!(settings.logging.entries_per_file, 500);
    }

    #[test]
    fn parse_lifecycle_ui_prefs_when_present() {
        let raw = r#"
[package]
version = 1

[ui]
locale = "en"
theme = "dark"
lifecycle_close_modal_on_submit = true
lifecycle_open_file_manager_on_open = true
lifecycle_keep_open_on_wake = true
lifecycle_confirm_close_now = false
lifecycle_confirm_stop = false
lifecycle_confirm_lock = true
"#;
        let settings = parse_settings_toml_str(raw).unwrap();
        assert!(settings.ui.lifecycle_close_modal_on_submit);
        assert!(settings.ui.lifecycle_open_file_manager_on_open);
        assert!(settings.ui.lifecycle_keep_open_on_wake);
        assert!(!settings.ui.lifecycle_confirm_close_now);
        assert!(!settings.ui.lifecycle_confirm_stop);
        assert!(settings.ui.lifecycle_confirm_lock);
        let written = serialize_settings_toml_str(&settings).unwrap();
        assert!(written.contains("lifecycle_close_modal_on_submit = true"));
        assert!(written.contains("lifecycle_open_file_manager_on_open = true"));
        assert!(written.contains("lifecycle_keep_open_on_wake = true"));
        assert!(written.contains("lifecycle_confirm_close_now = false"));
        assert!(written.contains("lifecycle_confirm_lock = true"));
    }

    #[test]
    fn a_key_the_ui_table_does_not_know_is_ignored_and_dropped_on_save() {
        let raw = "[package]\nversion = 1\n\n[ui]\nlocale = \"es\"\nnot_a_setting = true\n";
        let settings = parse_settings_toml_str(raw).unwrap();
        assert_eq!(settings.ui.locale, "es");
        let written = serialize_settings_toml_str(&settings).unwrap();
        assert!(!written.contains("not_a_setting"));
    }

    #[test]
    fn parse_reads_flat_vault_settings_button_keys() {
        let raw = r#"
[package]
version = 1

[ui]
vault_list_show_vault_settings_button = false
"#;
        let settings = parse_settings_toml_str(raw).unwrap();
        assert!(!settings.ui.vault_list_show_vault_settings_button);
        assert!(settings.ui.vault_list_show_group_settings_button);
    }

    #[test]
    fn serialize_writes_last_opened_from_the_wire() {
        let mut settings = AppSettings::default();
        settings.ui.locale = "es".into();
        settings.app.last_opened_vault = " from-wire ".into();
        let out = serialize_settings_toml_str(&settings).unwrap();
        assert!(out.contains("locale = \"es\""));
        assert!(out.contains("last_opened_vault = \"from-wire\""));
        assert!(
            out.contains("Unlocked folders: where an open vault's files appear"),
            "unlocked folders comment missing: {out}"
        );
    }

    #[test]
    fn serialize_writes_defaults() {
        let out = serialize_settings_toml_str(&AppSettings::default()).unwrap();
        assert!(out.contains("[package]\nversion = 1\n"));
        assert!(out.contains("locale = \"en\""));
        assert!(!out.contains("[ui.vault_list]"));
        assert!(out.contains("vault_list_search = \"\""));
        assert!(out.contains("always_show_hidden_vaults = false"));
        assert!(out.contains("vault_list_show_drag = true"));
        assert!(out.contains("vault_list_allow_drag_into_group = true"));
        assert!(out.contains("vault_list_show_create_button = true"));
        assert!(out.contains("vault_list_show_search_button = true"));
        assert!(out.contains("vault_list_show_sort_button = true"));
        assert!(out.contains("vault_list_show_view_button = true"));
        assert!(out.contains("show_header_more_button = true"));
        assert!(out.contains("vault_list_show_vault_more_button = true"));
        let ui_section = out
            .split("\n[ui]")
            .nth(1)
            .unwrap_or("")
            .split("\n[logging]")
            .next()
            .unwrap_or("");
        assert!(
            ui_section.contains("show_header_more_button")
                && ui_section.contains("vault_list_sort"),
            "vault-list prefs must live under flat [ui]: {out}"
        );
        assert!(out.contains("vault_list_show_vault_settings_button = true"));
        assert!(out.contains("vault_list_show_group_settings_button = true"));
        assert!(out.contains("vault_list_sort = \"order\""));
        assert!(out.contains("vault_groups.toml"));
        let ui_idx = out.find("\n[ui]").expect("[ui] section");
        let groups_idx = out.find("vault_groups.toml").expect("groups comment");
        assert!(
            groups_idx < ui_idx,
            "vault_groups comment must sit under [package], before [ui]: {out}"
        );
        assert!(
            out.contains(
                "# List groups (optional): .upriv/vault_groups.toml — missing file = no groups.\n\n[ui]"
            ),
            "blank line required after vault_groups comment: {out}"
        );
        assert!(out.contains("last_opened_vault = \"\""));
    }

    #[test]
    fn the_lists_round_trip_per_device() {
        let raw = r#"
[package]
version = 1

[unlocked_folders]
encrypted_vaults = true

[unlocked_folders.devices.3e301fc022fc5185e12822bc2a251f64]
system = "linux"
selected = 1
next_number = 2

[[unlocked_folders.devices.3e301fc022fc5185e12822bc2a251f64.rows]]
number = 1
name = "SSD"
path = "/mnt/ssd"

[backups.devices.3e301fc022fc5185e12822bc2a251f64]
system = "linux"
next_number = 1
"#;
        let settings = parse_settings_toml_str(raw).unwrap();
        assert!(settings.unlocked_folders.encrypted_vaults);
        assert_eq!(settings.unlocked_folders.devices.0.len(), 1);
        // A group with no rows stays until it is removed.
        assert_eq!(settings.backups.devices.0.len(), 1);
        let written = serialize_settings_toml_str(&settings).unwrap();
        assert!(written.contains("path = \"/mnt/ssd\""), "{written}");
        assert!(written.contains("[backups.devices"), "{written}");
        let read_again = parse_settings_toml_str(&written).unwrap();
        assert_eq!(read_again.unlocked_folders, settings.unlocked_folders);
        assert_eq!(read_again.backups, settings.backups);
    }

    #[test]
    fn a_list_whose_selection_names_no_row_is_refused() {
        let raw = r#"
[package]
version = 1

[unlocked_folders.devices.3e301fc022fc5185e12822bc2a251f64]
system = "linux"
selected = 4
next_number = 1
"#;
        let err = parse_settings_toml_str(raw).unwrap_err();
        assert!(matches!(err, UprivError::VaultRootIncomplete { .. }));
    }

    #[test]
    fn an_unknown_table_is_refused() {
        let raw = "[package]\nversion = 1\n\n[not_a_table]\nkey = 1\n";
        assert!(matches!(
            parse_settings_toml_str(raw),
            Err(UprivError::VaultRootIncomplete { .. })
        ));
    }

    #[test]
    fn parse_accepts_header_more_under_ui_table() {
        let raw = r#"
[package]
version = 1

[ui]
show_header_more_button = false
"#;
        let settings = parse_settings_toml_str(raw).unwrap();
        assert!(!settings.ui.vault_list_show_header_more_button);
    }

    #[test]
    fn parse_rejects_broken_toml() {
        let err = parse_settings_toml_str("[package\nversion = 1\n").unwrap_err();
        assert!(matches!(err, UprivError::VaultRootIncomplete { .. }));
    }

    #[test]
    fn parse_requires_package_version_1() {
        for raw in [
            "[ui]\nlocale = \"en\"\n",
            "[package]\n",
            "[package]\nversion = 2\n",
        ] {
            let err = parse_settings_toml_str(raw).unwrap_err();
            assert!(
                matches!(err, UprivError::VaultRootIncomplete { .. }),
                "{raw}: {err:?}"
            );
        }
    }

    #[test]
    fn parse_and_serialize_passwords_section_with_clamping() {
        let raw = r#"
[package]
version = 1

[passwords]
clipboard_clear_seconds = 3
vault_length = 4
seven_zip_length = 999
"#;
        let parsed = parse_settings_toml_str(raw).unwrap();
        assert_eq!(parsed.passwords.clipboard_clear_seconds, 10);
        assert_eq!(parsed.passwords.vault_length, 12);
        assert_eq!(parsed.passwords.seven_zip_length, 128);

        let mut custom = AppSettings::default();
        custom.passwords.clipboard_clear_seconds = 45;
        custom.passwords.vault_length = 24;
        custom.passwords.seven_zip_length = 30;
        let toml_text = serialize_settings_toml_str(&custom).unwrap();
        assert!(toml_text.contains("[passwords]"), "{toml_text}");
        let roundtrip = parse_settings_toml_str(&toml_text).unwrap();
        assert_eq!(roundtrip.passwords, custom.passwords);
    }
}
