//! Serde mapping for `.upriv/settings.toml`, the app's settings in the data
//! folder.

use crate::host_fs::HostFsQuery;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::registry::DeviceRegistry;
use crate::config::tolerant::{
    read_toml_or_quarantine, read_toml_readonly, settings_file_text, FileKind, FileRead, FileShape,
    Fixes, SettingsBody, SETTINGS_FILE_WARNING,
};
use crate::error::{Result, UprivError};
use crate::folder_list::backup::AppBackupFolders;
use crate::folder_list::model::prepare_groups;
use crate::folder_list::unlocked::AppUnlockedFolders;
use crate::paths::DATA_FOLDER_SETTINGS_REL;

use super::types::{
    AppSectionSettings, AppSettings, LoggingSettings, PasswordSettings, UiSettings,
};

#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct SettingsToml {
    pub(super) ui: UiToml,
    pub(super) passwords: PasswordsToml,
    pub(super) logging: LoggingToml,
    pub(super) app: AppToml,
    pub(super) unlocked_folders: AppUnlockedFolders,
    pub(super) backups: AppBackupFolders,
    pub(super) devices: DeviceRegistry,
}

/// The `format_version` of `settings.toml`.
pub(crate) const SETTINGS_FORMAT_VERSION: u32 = 1;

const UNLOCKED_DEVICES: &str = "unlocked_folders.devices";
const BACKUP_DEVICES: &str = "backups.devices";

impl FileShape for SettingsToml {
    const FILE: FileKind = FileKind::Settings;
    const FORMAT_VERSION: u32 = SETTINGS_FORMAT_VERSION;
    const DATA_MAPS: &'static [&'static str] = &[UNLOCKED_DEVICES, BACKUP_DEVICES, "devices"];

    fn prepare(tree: &mut toml::Table, fixes: &mut Fixes) {
        super::registry::prepare(tree, fixes);
        prepare_groups(tree, UNLOCKED_DEVICES, fixes);
        prepare_groups(tree, BACKUP_DEVICES, fixes);
    }

    fn sanitize(&mut self, fixes: &mut Fixes) {
        self.unlocked_folders
            .devices
            .sanitize(UNLOCKED_DEVICES, fixes);
        self.backups.devices.sanitize(BACKUP_DEVICES, fixes);
        let passwords = password_settings_from_toml(&self.passwords);
        for (field, read, kept) in [
            (
                "passwords.clipboard_clear_seconds",
                self.passwords.clipboard_clear_seconds,
                passwords.clipboard_clear_seconds,
            ),
            (
                "passwords.generated_vault_length",
                self.passwords.generated_vault_length,
                passwords.generated_vault_length,
            ),
            (
                "passwords.generated_seven_zip_length",
                self.passwords.generated_seven_zip_length,
                passwords.generated_seven_zip_length,
            ),
        ] {
            if read != kept {
                fixes.fixed(field);
            }
        }
        self.passwords = passwords_toml_from_settings(&passwords);
        let level = log_level_preset(&self.logging.level);
        if level != self.logging.level {
            self.logging.level = level;
            fixes.fixed("logging.level");
        }
        let entries = entries_per_file_in_range(self.logging.entries_per_file);
        if entries != self.logging.entries_per_file {
            self.logging.entries_per_file = entries;
            fixes.fixed("logging.entries_per_file");
        }
    }
}

impl SettingsToml {
    /// The file below its `format_version`.
    fn body(&self) -> std::result::Result<String, toml::ser::Error> {
        let Self {
            ui,
            passwords,
            logging,
            app,
            unlocked_folders,
            backups,
            devices,
        } = self;
        let mut body = SettingsBody::default();
        body.section("ui", None, ui)?;
        body.section("passwords", None, passwords)?;
        body.section("logging", None, logging)?;
        body.section("app", None, app)?;
        body.section("unlocked_folders", Some(UNLOCKED_COMMENT), unlocked_folders)?;
        body.section("backups", Some(BACKUPS_COMMENT), backups)?;
        if !devices.is_empty() {
            body.section("devices", None, devices)?;
        }
        Ok(body.into_text())
    }

    pub(super) fn into_settings(self) -> AppSettings {
        AppSettings {
            ui: ui_settings_from_toml(&self.ui),
            passwords: password_settings_from_toml(&self.passwords),
            logging: LoggingSettings {
                enabled: self.logging.enabled,
                level: self.logging.level,
                entries_per_file: self.logging.entries_per_file,
                keep_last_entries: self.logging.keep_last_entries,
            },
            app: AppSectionSettings {
                last_opened_vault: self.app.last_opened_vault.trim().to_string(),
            },
            unlocked_folders: self.unlocked_folders,
            backups: self.backups,
            devices: self.devices,
        }
    }
}

/// `[logging] level` as one of its presets: anything else is `info`.
fn log_level_preset(level: &str) -> String {
    crate::logging::LogLevel::parse_filter(level)
        .filter_str()
        .to_string()
}

/// Lines per log file: 1 to 1000, where 0 is the default, 1000.
fn entries_per_file_in_range(entries: u32) -> u32 {
    match entries {
        0 => default_entries(),
        n => n.min(default_entries()),
    }
}

/// Read `settings.toml` at `path`, quarantining one that cannot be salvaged:
/// `None` for a file missing or quarantined.
pub(super) fn read_settings_or_quarantine(path: &Path) -> Result<Option<AppSettings>> {
    Ok(read_toml_or_quarantine::<SettingsToml>(path, None)?.map(SettingsToml::into_settings))
}

/// Strictly read-only read of `.upriv/settings.toml` at `root`. Never
/// quarantines, writes, logs, or updates `too_new`.
pub(crate) fn read_settings_readonly(root: &Path) -> Result<Option<AppSettings>> {
    match read_toml_readonly::<SettingsToml>(&root.join(DATA_FOLDER_SETTINGS_REL))? {
        FileRead::Read(file) => Ok(Some(file.into_settings())),
        FileRead::Missing | FileRead::Unparsed(_) => Ok(None),
    }
}

/// Read `settings.toml` text (no disk access).
#[cfg(test)]
pub(crate) fn parse_settings_text(raw: &str) -> Result<FileRead<AppSettings>> {
    Ok(
        crate::config::tolerant::parse_toml::<SettingsToml>(raw.as_bytes(), None)?
            .map(SettingsToml::into_settings),
    )
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct UiToml {
    pub(super) locale: String,
    pub(super) theme: String,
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
    pub(super) vault_list_show_header_more_button: bool,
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
    pub(super) lifecycle_confirm_quit_now: bool,
    pub(super) vault_list_keep_search: bool,
    /// Stop everywhere needs a second press. Default true.
    pub(super) lifecycle_confirm_stop: bool,
    /// Lock on a vault row needs a second click. Default false.
    pub(super) lifecycle_confirm_lock: bool,
}

impl Default for UiToml {
    fn default() -> Self {
        Self {
            locale: default_locale(),
            theme: default_theme(),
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
            vault_list_show_header_more_button: true,
            vault_list_show_vault_more_button: true,
            vault_list_show_vault_settings_button: true,
            vault_list_show_group_settings_button: true,
            lifecycle_close_modal_on_submit: false,
            lifecycle_open_file_manager_on_open: false,
            lifecycle_keep_open_on_wake: false,
            lifecycle_confirm_close_now: true,
            lifecycle_confirm_quit_now: true,
            vault_list_keep_search: true,
            lifecycle_confirm_stop: true,
            lifecycle_confirm_lock: false,
        }
    }
}

fn ui_toml_from_settings(ui: &UiSettings) -> UiToml {
    UiToml {
        locale: ui.locale.clone(),
        theme: ui.theme.clone(),
        file_manager_dock_expanded: ui.file_manager_dock_expanded,
        always_show_hidden_vaults: ui.always_show_hidden_vaults,
        vault_list_sort: ui.vault_list_sort.clone(),
        vault_list_sort_direction: ui.vault_list_sort_direction.clone(),
        vault_list_view: ui.vault_list_view.clone(),
        vault_list_search: if ui.vault_list_keep_search {
            ui.vault_list_search.clone()
        } else {
            String::new()
        },
        vault_list_show_drag: ui.vault_list_show_drag,
        vault_list_allow_drag_into_group: ui.vault_list_allow_drag_into_group,
        vault_list_show_create_button: ui.vault_list_show_create_button,
        vault_list_show_search_button: ui.vault_list_show_search_button,
        vault_list_show_sort_button: ui.vault_list_show_sort_button,
        vault_list_show_view_button: ui.vault_list_show_view_button,
        vault_list_show_header_more_button: ui.vault_list_show_header_more_button,
        vault_list_show_vault_more_button: ui.vault_list_show_vault_more_button,
        vault_list_show_vault_settings_button: ui.vault_list_show_vault_settings_button,
        vault_list_show_group_settings_button: ui.vault_list_show_group_settings_button,
        lifecycle_close_modal_on_submit: ui.lifecycle_close_modal_on_submit,
        lifecycle_open_file_manager_on_open: ui.lifecycle_open_file_manager_on_open,
        lifecycle_keep_open_on_wake: ui.lifecycle_keep_open_on_wake,
        lifecycle_confirm_close_now: ui.lifecycle_confirm_close_now,
        lifecycle_confirm_quit_now: ui.lifecycle_confirm_quit_now,
        vault_list_keep_search: ui.vault_list_keep_search,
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
        vault_list_search: if ui.vault_list_keep_search {
            ui.vault_list_search.clone()
        } else {
            String::new()
        },
        vault_list_show_create_button: ui.vault_list_show_create_button,
        vault_list_show_search_button: ui.vault_list_show_search_button,
        vault_list_show_sort_button: ui.vault_list_show_sort_button,
        vault_list_show_view_button: ui.vault_list_show_view_button,
        vault_list_show_header_more_button: ui.vault_list_show_header_more_button,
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
        lifecycle_confirm_quit_now: ui.lifecycle_confirm_quit_now,
        vault_list_keep_search: ui.vault_list_keep_search,
        lifecycle_confirm_stop: ui.lifecycle_confirm_stop,
        lifecycle_confirm_lock: ui.lifecycle_confirm_lock,
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct PasswordsToml {
    pub(super) clipboard_clear_seconds: u32,
    pub(super) generated_vault_length: u32,
    pub(super) generated_seven_zip_length: u32,
}

impl Default for PasswordsToml {
    fn default() -> Self {
        let d = PasswordSettings::default();
        Self {
            clipboard_clear_seconds: d.clipboard_clear_seconds,
            generated_vault_length: d.generated_vault_length,
            generated_seven_zip_length: d.generated_seven_zip_length,
        }
    }
}

pub(super) fn password_settings_from_toml(p: &PasswordsToml) -> PasswordSettings {
    PasswordSettings {
        clipboard_clear_seconds: p.clipboard_clear_seconds,
        generated_vault_length: p.generated_vault_length,
        generated_seven_zip_length: p.generated_seven_zip_length,
    }
    .clamped()
}

fn passwords_toml_from_settings(p: &PasswordSettings) -> PasswordsToml {
    let clamped = p.clamped();
    PasswordsToml {
        clipboard_clear_seconds: clamped.clipboard_clear_seconds,
        generated_vault_length: clamped.generated_vault_length,
        generated_seven_zip_length: clamped.generated_seven_zip_length,
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct LoggingToml {
    pub(super) enabled: bool,
    pub(super) level: String,
    pub(super) entries_per_file: u32,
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
#[serde(default, deny_unknown_fields)]
pub(super) struct AppToml {
    /// Last vault id opened in the UI (empty = none). Always written so the
    /// key stays visible in `settings.toml`.
    pub(super) last_opened_vault: String,
}

/// The first line of `settings.toml`.
const SETTINGS_TITLE: &str = "# Upriv settings of this data folder.";

const UNLOCKED_COMMENT: &str = "\
# Unlocked folders: where an open vault's files appear to other apps, one list per device.
# `when_encrypted` is one switch for every device: encrypted vaults get a folder too.";

const BACKUPS_COMMENT: &str = "\
# Backups: folders for new backups, one list per device.
# A device with no list uses upriv-backups/ beside .upriv.";

/// [`AppSettings`] as `settings.toml` text (no disk access).
/// `[app].last_opened_vault` is taken from the wire value (trimmed); empty
/// clears the pointer.
pub(crate) fn serialize_settings_toml_str(settings: &AppSettings) -> Result<String> {
    let last_opened_vault = settings.app.last_opened_vault.trim().to_string();
    let mut file = SettingsToml {
        ui: ui_toml_from_settings(&settings.ui),
        passwords: passwords_toml_from_settings(&settings.passwords),
        logging: LoggingToml {
            enabled: settings.logging.enabled,
            level: log_level_preset(&settings.logging.level),
            entries_per_file: entries_per_file_in_range(settings.logging.entries_per_file),
            keep_last_entries: settings.logging.keep_last_entries,
        },
        app: AppToml { last_opened_vault },
        unlocked_folders: settings.unlocked_folders.clone(),
        backups: settings.backups.clone(),
        devices: settings.devices.clone(),
    };
    file.unlocked_folders.devices.store_paths()?;
    file.backups.devices.store_paths()?;
    let body = file.body().map_err(|error| {
        UprivError::Io(std::io::Error::other(format!(
            "serialize settings.toml: {error}"
        )))
    })?;
    Ok(settings_file_text(
        SETTINGS_TITLE,
        SETTINGS_FILE_WARNING,
        SETTINGS_FORMAT_VERSION,
        &body,
    ))
}

/// Write the whole `settings.toml` from `settings`.
pub(super) fn write_settings_toml_only(root: &Path, settings: &AppSettings) -> Result<()> {
    let path = root.join(DATA_FOLDER_SETTINGS_REL);
    let contents = serialize_settings_toml_str(settings)?;
    // Mid-session: if `.upriv` was deleted, fail — never recreate it via create_dir_all.
    // First-time init already created `.upriv/` before this write (settings may not exist yet).
    let upriv = root.join(".upriv");
    if !upriv.host_is_dir() {
        return Err(UprivError::DataFolderNotFound(path.clone()));
    }
    crate::paths::write_bytes_atomic_existing_parent(&path, contents.as_bytes())
}

#[cfg(test)]
mod pure_toml_tests {
    use super::*;

    fn parse(raw: &str) -> AppSettings {
        match parse_settings_text(raw).unwrap() {
            FileRead::Read(settings) => settings,
            other => panic!("{raw}: {other:?}"),
        }
    }

    #[test]
    fn parse_roundtrip_preserves_ui_and_logging() {
        let raw = r#"
format_version = 1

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
        let settings = parse(raw);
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
        // and the second press on Stop.
        assert!(!settings.ui.lifecycle_close_modal_on_submit);
        assert!(!settings.ui.lifecycle_open_file_manager_on_open);
        assert!(!settings.ui.lifecycle_keep_open_on_wake);
        assert!(settings.ui.lifecycle_confirm_close_now);
        assert!(settings.ui.lifecycle_confirm_quit_now);
        assert!(settings.ui.vault_list_keep_search);
        assert!(settings.ui.lifecycle_confirm_stop);
        assert!(!settings.ui.lifecycle_confirm_lock);
        assert_eq!(settings.logging.level, "warn");
        assert_eq!(settings.logging.entries_per_file, 500);
    }

    #[test]
    fn parse_lifecycle_ui_prefs_when_present() {
        let raw = r#"
format_version = 1

[ui]
locale = "en"
theme = "dark"
lifecycle_close_modal_on_submit = true
lifecycle_open_file_manager_on_open = true
lifecycle_keep_open_on_wake = true
lifecycle_confirm_close_now = false
lifecycle_confirm_quit_now = false
vault_list_keep_search = false
lifecycle_confirm_stop = false
lifecycle_confirm_lock = true
"#;
        let settings = parse(raw);
        assert!(settings.ui.lifecycle_close_modal_on_submit);
        assert!(settings.ui.lifecycle_open_file_manager_on_open);
        assert!(settings.ui.lifecycle_keep_open_on_wake);
        assert!(!settings.ui.lifecycle_confirm_close_now);
        assert!(!settings.ui.lifecycle_confirm_quit_now);
        assert!(!settings.ui.vault_list_keep_search);
        assert!(!settings.ui.lifecycle_confirm_stop);
        assert!(settings.ui.lifecycle_confirm_lock);
        let written = serialize_settings_toml_str(&settings).unwrap();
        assert!(written.contains("lifecycle_close_modal_on_submit = true"));
        assert!(written.contains("lifecycle_open_file_manager_on_open = true"));
        assert!(written.contains("lifecycle_keep_open_on_wake = true"));
        assert!(written.contains("lifecycle_confirm_close_now = false"));
        assert!(written.contains("lifecycle_confirm_quit_now = false"));
        assert!(written.contains("vault_list_keep_search = false"));
        assert!(written.contains("lifecycle_confirm_lock = true"));
    }

    #[test]
    fn a_key_or_a_table_the_file_does_not_know_is_ignored_and_dropped_on_save() {
        let raw = "[ui]\nlocale = \"es\"\nnot_a_setting = true\n\n[not_a_table]\nkey = 1\n";
        let settings = parse(raw);
        assert_eq!(settings.ui.locale, "es");
        let written = serialize_settings_toml_str(&settings).unwrap();
        assert!(!written.contains("not_a_setting"));
        assert!(!written.contains("not_a_table"));
    }

    #[test]
    fn a_value_that_does_not_read_takes_its_default_and_keeps_the_rest() {
        let raw = "[ui]\nlocale = \"pt-BR\"\nvault_list_show_drag = \"yes\"\n\n\
                   [logging]\nentries_per_file = 0\nlevel = \"LOUD\"\nkeep_last_entries = 5000\n";
        let settings = parse(raw);
        assert_eq!(settings.ui.locale, "pt-BR");
        assert!(settings.ui.vault_list_show_drag);
        assert_eq!(settings.logging.entries_per_file, 1000);
        assert_eq!(settings.logging.level, "info");
        assert_eq!(settings.logging.keep_last_entries, 5000);
    }

    #[test]
    fn parse_reads_flat_vault_settings_button_keys() {
        let raw = r#"
format_version = 1

[ui]
vault_list_show_vault_settings_button = false
"#;
        let settings = parse(raw);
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
    }

    #[test]
    fn each_folder_list_is_explained_once_right_above_it_whatever_the_search_holds() {
        for search in [
            "",
            "[unlocked_folders]",
            "[backups]",
            "one\n[unlocked_folders]\nthree",
            "one\n[backups]\n\"\"\"\nthree",
        ] {
            let mut settings = AppSettings::default();
            settings.ui.vault_list_search = search.into();
            let out = serialize_settings_toml_str(&settings).unwrap();
            for above in [
                format!("\n\n{UNLOCKED_COMMENT}\n[unlocked_folders]\nwhen_encrypted = false\n"),
                format!("\n\n{BACKUPS_COMMENT}\n[backups]\n"),
            ] {
                assert_eq!(out.matches(&above).count(), 1, "{out}");
            }
            assert_eq!(out.matches(UNLOCKED_COMMENT).count(), 1, "{out}");
            assert_eq!(out.matches(BACKUPS_COMMENT).count(), 1, "{out}");
            assert_eq!(parse(&out), settings, "{out}");
        }
    }

    #[test]
    fn session_search_is_neither_loaded_nor_saved() {
        let mut settings =
            parse("[ui]\nvault_list_keep_search = false\nvault_list_search = 'private'");
        assert!(settings.ui.vault_list_search.is_empty());
        settings.ui.vault_list_search = "private".into();
        assert!(!serialize_settings_toml_str(&settings)
            .unwrap()
            .contains("private"));
    }

    #[test]
    fn serialize_writes_defaults() {
        let out = serialize_settings_toml_str(&AppSettings::default()).unwrap();
        assert!(
            out.starts_with(&format!(
                "{SETTINGS_TITLE}\n{SETTINGS_FILE_WARNING}\nformat_version = 1\n\n[ui]"
            )),
            "{out}"
        );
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
        assert!(out.contains("vault_list_show_header_more_button = true"));
        assert!(out.contains("vault_list_show_vault_more_button = true"));
        let ui_section = out
            .split("\n[ui]")
            .nth(1)
            .unwrap_or("")
            .split("\n[logging]")
            .next()
            .unwrap_or("");
        assert!(
            ui_section.contains("vault_list_show_header_more_button")
                && ui_section.contains("vault_list_sort"),
            "vault-list prefs must live under flat [ui]: {out}"
        );
        assert!(out.contains("vault_list_show_vault_settings_button = true"));
        assert!(out.contains("vault_list_show_group_settings_button = true"));
        assert!(out.contains("vault_list_sort = \"order\""));
        assert!(!out.contains("vault_groups.toml"));
        assert!(out.contains("last_opened_vault = \"\""));
        assert_eq!(parse(&out), AppSettings::default());
    }

    #[test]
    fn the_lists_round_trip_per_device() {
        let raw = r#"
format_version = 1

[unlocked_folders]
when_encrypted = true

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
        let settings = parse(raw);
        assert!(settings.unlocked_folders.when_encrypted);
        assert_eq!(settings.unlocked_folders.devices.0.len(), 1);
        // A group with no rows stays until it is removed.
        assert_eq!(settings.backups.devices.0.len(), 1);
        let written = serialize_settings_toml_str(&settings).unwrap();
        assert!(written.contains("path = \"/mnt/ssd\""), "{written}");
        assert!(
            written.contains(&format!("\n\n{BACKUPS_COMMENT}\n[backups.devices")),
            "{written}"
        );
        let read_again = parse(&written);
        assert_eq!(read_again.unlocked_folders, settings.unlocked_folders);
        assert_eq!(read_again.backups, settings.backups);
    }

    #[test]
    fn a_list_read_from_the_file_is_fixed_and_a_device_key_that_is_no_id_is_dropped() {
        let raw = r#"
[unlocked_folders.devices.3e301fc022fc5185e12822bc2a251f64]
system = "linux"
selected = 4
next_number = 1

[[unlocked_folders.devices.3e301fc022fc5185e12822bc2a251f64.rows]]
path = "/mnt/a"

[[unlocked_folders.devices.3e301fc022fc5185e12822bc2a251f64.rows]]
number = 3
name = "no path"

[backups.devices.not-a-device]
system = "linux"
"#;
        let settings = parse(raw);
        let groups = &settings.unlocked_folders.devices.0;
        let group = groups.values().next().unwrap();
        assert_eq!(group.rows.len(), 1, "a row without a path is dropped");
        assert_eq!(group.rows[0].number, 1);
        assert_eq!(group.next_number, 2);
        assert_eq!(group.selected, Default::default());
        assert!(settings.backups.devices.0.is_empty());
    }

    #[test]
    fn format_version_above_this_upriv_s_is_too_new_and_another_value_reads_as_one() {
        assert!(matches!(
            parse_settings_text("format_version = 2\n"),
            Err(UprivError::FileTooNew {
                file: FileKind::Settings,
                format_version: 2
            })
        ));
        for raw in ["format_version = 0\n", "format_version = \"1\"\n"] {
            assert!(matches!(
                parse_settings_text(raw).unwrap(),
                FileRead::Read(_)
            ));
        }
    }

    #[test]
    fn parse_accepts_header_more_under_ui_table() {
        let raw = r#"
format_version = 1

[ui]
vault_list_show_header_more_button = false
"#;
        let settings = parse(raw);
        assert!(!settings.ui.vault_list_show_header_more_button);
    }

    #[test]
    fn broken_toml_does_not_parse_and_a_file_with_no_key_is_missing() {
        assert!(matches!(
            parse_settings_text("[ui\nlocale = 1\n").unwrap(),
            FileRead::Unparsed(_)
        ));
        assert!(matches!(
            parse_settings_text("# only a comment\n").unwrap(),
            FileRead::Missing
        ));
    }

    #[test]
    fn parse_and_serialize_passwords_section_with_clamping() {
        let raw = r#"
format_version = 1

[passwords]
clipboard_clear_seconds = 3
generated_vault_length = 4
generated_seven_zip_length = 999
"#;
        let parsed = parse(raw);
        assert_eq!(parsed.passwords.clipboard_clear_seconds, 10);
        assert_eq!(parsed.passwords.generated_vault_length, 12);
        assert_eq!(parsed.passwords.generated_seven_zip_length, 128);

        let mut custom = AppSettings::default();
        custom.passwords.clipboard_clear_seconds = 45;
        custom.passwords.generated_vault_length = 24;
        custom.passwords.generated_seven_zip_length = 30;
        let toml_text = serialize_settings_toml_str(&custom).unwrap();
        assert!(toml_text.contains("[passwords]"), "{toml_text}");
        let roundtrip = parse(&toml_text);
        assert_eq!(roundtrip.passwords, custom.passwords);
    }
}
