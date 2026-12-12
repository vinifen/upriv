//! Load and save `settings.toml` of the data folder this device uses.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use crate::error::{Result, UprivError};
use crate::paths::{DataFolder, DATA_FOLDER_SETTINGS_REL};

use super::toml::{read_settings_or_quarantine, write_settings_toml_only};
use super::types::{AppSettings, LoadedAppSettings, PasswordSettings};
use crate::config::list_saves::{
    apply_app_lists, carry_device_removals, release_unlocked_rows, reuse_selected_backup_folders,
    selects_here, AppListChanges, ListsSaved,
};

/// Serializes load-modify-save of settings.toml (UniFFI may dispatch RPCs concurrently).
static SETTINGS_WRITE_LOCK: Mutex<()> = Mutex::new(());

fn lock_settings_write() -> MutexGuard<'static, ()> {
    SETTINGS_WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(crate) fn clean_settings(root: &Path) {
    let _guard = lock_settings_write();
    let path = root.join(DATA_FOLDER_SETTINGS_REL);
    crate::config::tolerant::clean_toml(&path, None, |file: super::toml::SettingsToml, bytes| {
        let text = super::serialize_settings_toml_str(&file.into_settings())?;
        crate::paths::write_corrected(&path, bytes, &text)
    });
}

/// The data folder this device uses: the explicit one, or its choice in the
/// data folder list. `None` while that choice holds no data folder that
/// answers (the first run, a selected choice that does not answer).
pub fn discover_bootstrap_root() -> Result<Option<DataFolder>> {
    crate::paths::chosen_data_folder()
}

/// Load settings from the data folder in use, or defaults when there is none
/// yet (`on_disk: false`): the Gate decides what to show. I/O other than
/// absence (`NotFound`) is propagated (e.g. `PermissionDenied`): unreadable
/// settings are not “needs setup”.
pub fn load_app_settings() -> Result<LoadedAppSettings> {
    match discover_bootstrap_root() {
        Ok(Some(root)) => load_app_settings_at(root.root()),
        Ok(None) => Ok(defaults()),
        Err(UprivError::Io(ref error)) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(defaults())
        }
        Err(error) => Err(error),
    }
}

fn defaults() -> LoadedAppSettings {
    LoadedAppSettings {
        settings: AppSettings::default(),
        root_path: None,
        on_disk: false,
    }
}

/// Read `[passwords]` from the active data folder's `settings.toml`, or
/// defaults when no data folder is active or settings cannot be read.
pub fn current_password_settings() -> PasswordSettings {
    load_app_settings()
        .map(|loaded| loaded.settings.passwords.clamped())
        .unwrap_or_default()
}

/// Load `.upriv/settings.toml` at `root`, keeping the settings that read.
/// A missing file and one that cannot be salvaged read as defaults in RAM.
/// Only a save, the resolve, and an apply write it.
///
/// A file a newer Upriv wrote reads as the defaults too: Upriv goes by them
/// in RAM, and nothing writes that file (each writer reads it with
/// [`read_app_settings_at`], which refuses it). The data folder is in use all
/// the same (`on_disk` true); the answers' newer-file set names the file.
pub fn load_app_settings_at(root: &Path) -> Result<LoadedAppSettings> {
    let settings = match read_app_settings_at(root) {
        Ok(settings) => settings,
        Err(UprivError::FileTooNew { .. }) => AppSettings::default(),
        Err(error) => return Err(error),
    };
    Ok(LoadedAppSettings {
        settings,
        root_path: Some(root.to_path_buf()),
        on_disk: true,
    })
}

/// The settings of `settings.toml` at `root`, as a writer reads them before
/// it writes: [`UprivError::FileTooNew`] for a file a newer Upriv wrote.
fn read_app_settings_at(root: &Path) -> Result<AppSettings> {
    crate::paths::validate_data_folder(root)?;
    Ok(read_settings_or_quarantine(&root.join(DATA_FOLDER_SETTINGS_REL))?.unwrap_or_default())
}

/// Write the defaults of a missing or quarantined `settings.toml`,
/// seeded from `prefs`, with the notice that says
/// so. A file that reads stays as it is, and so does one a newer Upriv wrote.
pub(crate) fn write_missing_settings(
    root: &Path,
    prefs: Option<&crate::paths::DataFolderBootstrapPrefs>,
) -> Result<()> {
    let _guard = lock_settings_write();
    match read_settings_or_quarantine(&root.join(DATA_FOLDER_SETTINGS_REL)) {
        Ok(Some(_)) | Err(UprivError::FileTooNew { .. }) => return Ok(()),
        Ok(None) => {}
        Err(error) => return Err(error),
    }
    write_settings_toml_only(root, &AppSettings::seeded(prefs))?;
    crate::config::file_notices::note_missing(crate::config::tolerant::FileKind::Settings, None);
    crate::logging::log_event(
        crate::logging::LogLevel::Warn,
        "file_recreated",
        &[("file", "settings")],
    );
    Ok(())
}

/// Change `settings.toml` at `root` from a fresh read, under the settings
/// write lock. For core's own writes: a pointer, a switch. A file a newer
/// Upriv wrote is [`UprivError::FileTooNew`], and stays as it is.
pub(crate) fn update_app_settings(
    root: &Path,
    change: impl FnOnce(&mut AppSettings),
) -> Result<()> {
    let _guard = lock_settings_write();
    let mut settings = read_app_settings_at(root)?;
    change(&mut settings);
    write_settings_toml_only(root, &settings)
}

/// Note this device's OS name in `settings.toml` at `root`, from a fresh read
/// under the settings write lock. Written only when its line says something
/// else. A file a newer Upriv wrote is left as it is: its read logged it.
pub(crate) fn note_os_name_in_settings(root: &Path) -> Result<()> {
    let _guard = lock_settings_write();
    let mut settings = match read_app_settings_at(root) {
        Err(UprivError::FileTooNew { .. }) => return Ok(()),
        read => read?,
    };
    if settings
        .os_names
        .note_here(crate::device::this_device(), crate::os_name::this_os_name())
    {
        write_settings_toml_only(root, &settings)?;
    }
    Ok(())
}

/// Write settings.toml at `root` from `settings`, with `lists` applied to the
/// lists as the file holds them now. The settings lock is let go before any
/// vault's file is written, so a vault that saves a switch meanwhile never
/// waits on this save.
pub fn save_app_settings_at(
    root: &Path,
    settings: &AppSettings,
    lists: &AppListChanges,
) -> Result<ListsSaved> {
    let data_folder = DataFolder::new(root);
    let leaving = {
        let _guard = lock_settings_write();
        let saved = read_app_settings_at(root)?;
        let mut after = settings.clone();
        after.passwords = after.passwords.clamped();
        // Each device writes its own OS name: a save keeps the file's.
        after.os_names = saved.os_names.clone();
        let leaving = apply_app_lists(&data_folder, &saved, &mut after, lists)?;
        write_settings_toml_only(root, &after)?;
        leaving
    };
    if selects_here(&lists.backups) {
        let ids = crate::config::known_vault_ids(&data_folder).unwrap_or_default();
        reuse_selected_backup_folders(&data_folder, &ids);
    }
    Ok(ListsSaved {
        unchanged_vaults: carry_device_removals(&data_folder, lists),
        kept_folders: release_unlocked_rows(&data_folder, &leaving),
    })
}

/// Save to the data folder in use.
///
/// - `Ok(Some(_))` — wrote `settings.toml`
/// - `Ok(None)` — **only** before this process ever had a data folder (the
///   first run): the preferences stay in memory until Setup makes one
/// - `Err(DataFolderNotFound)` — the data folder was ready this process and is
///   gone (case B)
pub fn save_app_settings_session(
    settings: &AppSettings,
    lists: &AppListChanges,
) -> Result<Option<ListsSaved>> {
    let saved = match discover_bootstrap_root()? {
        Some(root) => Some(save_app_settings_at(root.root(), settings, lists)?),
        None if crate::logging::data_folder_was_ready() => {
            return Err(crate::paths::data_folder_lost());
        }
        None => None,
    };
    crate::clipboard::reconfigure_password_timer(
        settings.passwords.clamped().clipboard_clear_seconds,
    );
    Ok(saved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::{initialize_data_folder, ENV_LOCK};

    fn save_app_settings(root: &Path, settings: &AppSettings) -> Result<ListsSaved> {
        save_app_settings_at(root, settings, &AppListChanges::default())
    }

    #[test]
    fn roundtrip_settings_toml() {
        let dir = tempfile::tempdir().unwrap();
        initialize_data_folder(dir.path()).unwrap();
        let mut settings = AppSettings::default();
        settings.ui.locale = "pt-BR".into();
        settings.passwords.clipboard_clear_seconds = 90;
        settings.passwords.generated_vault_length = 22;
        settings.passwords.generated_seven_zip_length = 28;
        save_app_settings(dir.path(), &settings).unwrap();

        let loaded = load_app_settings_at(dir.path()).unwrap();
        assert_eq!(loaded.settings.ui.locale, "pt-BR");
        assert_eq!(loaded.settings.passwords.clipboard_clear_seconds, 90);
        assert_eq!(loaded.settings.passwords.generated_vault_length, 22);
        assert_eq!(loaded.settings.passwords.generated_seven_zip_length, 28);
        assert!(loaded.on_disk);
    }

    #[test]
    fn each_device_notes_its_own_os_name_and_a_save_keeps_every_name() {
        let dir = tempfile::tempdir().unwrap();
        initialize_data_folder(dir.path()).unwrap();
        let settings_path = dir.path().join(".upriv/settings.toml");
        let laptop = crate::device::DeviceId::from_machine_id(b"laptop");
        let mut raw = crate::host_fs::read_to_string(&settings_path).unwrap();
        raw.push_str(&format!(
            "\n[os_names]\n{} = \"Windows 11 Pro\"\n",
            laptop.as_str()
        ));
        crate::host_fs::write(&settings_path, raw).unwrap();

        note_os_name_in_settings(dir.path()).unwrap();
        let noted = load_app_settings_at(dir.path()).unwrap().settings.os_names;
        assert_eq!(noted.get(&laptop), Some("Windows 11 Pro"));
        if let Some(here) = crate::device::this_device().id.as_ref() {
            assert_eq!(noted.get(here), crate::os_name::this_os_name());
        }

        // A save from the UI carries no names: the file keeps its own.
        save_app_settings(dir.path(), &AppSettings::default()).unwrap();
        assert_eq!(
            load_app_settings_at(dir.path()).unwrap().settings.os_names,
            noted
        );
    }

    #[test]
    fn load_and_save_normalize_logging_level_preset() {
        let dir = tempfile::tempdir().unwrap();
        initialize_data_folder(dir.path()).unwrap();
        let settings_path = dir.path().join(".upriv/settings.toml");
        let mut raw = crate::host_fs::read_to_string(&settings_path).unwrap();
        raw = raw.replace("level = \"info\"", "level = \"ERROR\"");
        if !raw.contains("level = \"ERROR\"") {
            // Fresh default may use different formatting — force a logging section.
            raw.push_str("\n[logging]\nenabled = true\nlevel = \"ERROR\"\nentries_per_file = 1000\nkeep_last_entries = 10000\n");
        }
        crate::host_fs::write(&settings_path, raw).unwrap();

        let loaded = load_app_settings_at(dir.path()).unwrap();
        assert_eq!(loaded.settings.logging.level, "error");

        save_app_settings(dir.path(), &loaded.settings).unwrap();
        let persisted = crate::host_fs::read_to_string(&settings_path).unwrap();
        assert!(
            persisted.contains("level = \"error\""),
            "persisted={persisted}"
        );
    }

    #[test]
    fn a_session_save_writes_the_data_folder_in_use_and_never_makes_one() {
        let _guard = ENV_LOCK.lock().unwrap();
        let _clip = crate::clipboard::CLIPBOARD_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let _env = crate::paths::EnvGuard::capture(&[
            "APPIMAGE",
            "UPRIV_DEFAULT_DATA_FOLDER_ANCHOR",
            "UPRIV_DATA_FOLDER",
        ]);
        let home = tempfile::tempdir().unwrap();
        std::env::remove_var("APPIMAGE");
        std::env::remove_var("UPRIV_DATA_FOLDER");
        std::env::set_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", home.path());

        // The first run keeps its preferences in memory: nothing is made.
        crate::logging::reset_data_folder_ready();
        assert!(
            save_app_settings_session(&AppSettings::default(), &AppListChanges::default())
                .unwrap()
                .is_none()
        );
        assert!(!home.path().join(".upriv").exists());

        initialize_data_folder(home.path()).unwrap();
        let mut settings = AppSettings::default();
        settings.ui.locale = "es".into();
        assert!(
            save_app_settings_session(&settings, &AppListChanges::default())
                .unwrap()
                .is_some()
        );
        let raw = crate::host_fs::read_to_string(home.path().join(".upriv/settings.toml")).unwrap();
        assert!(raw.contains("locale = \"es\""));
    }

    #[test]
    fn a_session_save_after_the_data_folder_is_gone_fails_loud() {
        let _guard = ENV_LOCK.lock().unwrap();
        let _clip = crate::clipboard::CLIPBOARD_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let _env = crate::paths::EnvGuard::capture(&[
            "APPIMAGE",
            "UPRIV_DEFAULT_DATA_FOLDER_ANCHOR",
            "UPRIV_DATA_FOLDER",
        ]);
        let home = tempfile::tempdir().unwrap();
        std::env::remove_var("APPIMAGE");
        std::env::remove_var("UPRIV_DATA_FOLDER");
        std::env::set_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", home.path());
        initialize_data_folder(home.path()).unwrap();
        crate::logging::log_data_folder_ready("default", &home.path().display().to_string());

        crate::host_fs::remove_dir_all(home.path().join(".upriv")).unwrap();
        let err = save_app_settings_session(&AppSettings::default(), &AppListChanges::default())
            .unwrap_err();
        crate::logging::reset_data_folder_ready();
        assert!(matches!(err, UprivError::DataFolderNotFound(_)), "{err:?}");
    }

    #[test]
    fn a_save_writes_the_settings_of_an_upriv_folder_that_had_none() {
        let _guard = ENV_LOCK.lock().unwrap();
        let _clip = crate::clipboard::CLIPBOARD_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let _env = crate::paths::EnvGuard::capture(&[
            "APPIMAGE",
            "UPRIV_DEFAULT_DATA_FOLDER_ANCHOR",
            "UPRIV_DATA_FOLDER",
        ]);
        let home = tempfile::tempdir().unwrap();
        std::env::remove_var("APPIMAGE");
        std::env::remove_var("UPRIV_DATA_FOLDER");
        std::env::set_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", home.path());
        crate::host_fs::create_dir_all(home.path().join(".upriv")).unwrap();
        let mut settings = AppSettings::default();
        settings.ui.locale = "es".into();
        save_app_settings_session(&settings, &AppListChanges::default())
            .unwrap()
            .expect("a data folder is in use");
        assert_eq!(
            load_app_settings_at(home.path())
                .unwrap()
                .settings
                .ui
                .locale,
            "es"
        );
    }

    #[test]
    fn a_read_quarantines_settings_that_do_not_parse_and_writes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        initialize_data_folder(dir.path()).unwrap();
        let path = dir.path().join(".upriv/settings.toml");
        crate::host_fs::write(&path, "[ui\n").unwrap();

        let loaded = load_app_settings_at(dir.path()).unwrap();
        assert_eq!(loaded.settings, AppSettings::default());
        assert!(!path.exists(), "the read moves it aside and writes none");
        assert!(load_app_settings_at(dir.path()).unwrap().on_disk);
    }

    #[test]
    fn settings_a_newer_upriv_wrote_read_as_the_defaults_of_a_data_folder_in_use() {
        let dir = tempfile::tempdir().unwrap();
        initialize_data_folder(dir.path()).unwrap();
        let path = dir.path().join(".upriv/settings.toml");
        let newer = crate::host_fs::read_to_string(&path)
            .unwrap()
            .replacen("format_version = 1", "format_version = 2", 1)
            .replacen("theme = \"dark\"", "theme = \"light\"", 1);
        crate::host_fs::write(&path, &newer).unwrap();

        let loaded = load_app_settings_at(dir.path()).unwrap();
        assert_eq!(loaded.settings, AppSettings::default());
        assert!(loaded.on_disk, "the data folder is in use");
        assert!(matches!(
            save_app_settings(dir.path(), &AppSettings::default()),
            Err(UprivError::FileTooNew { .. })
        ));
        assert_eq!(crate::host_fs::read_to_string(&path).unwrap(), newer);
    }

    #[test]
    fn the_resolve_writes_missing_settings_once_with_the_prefs() {
        let dir = tempfile::tempdir().unwrap();
        crate::host_fs::create_dir_all(dir.path().join(".upriv")).unwrap();
        let prefs = crate::paths::DataFolderBootstrapPrefs {
            locale: Some("pt-BR".into()),
        };
        write_missing_settings(dir.path(), Some(&prefs)).unwrap();
        let path = dir.path().join(".upriv/settings.toml");
        let written = crate::host_fs::read_to_string(&path).unwrap();
        assert!(written.contains("locale = \"pt-BR\""));

        let other = crate::paths::DataFolderBootstrapPrefs {
            locale: Some("es".into()),
        };
        write_missing_settings(dir.path(), Some(&other)).unwrap();
        assert_eq!(crate::host_fs::read_to_string(&path).unwrap(), written);
    }

    /// A change of this device's group in the app's unlocked folders: one row
    /// on `drive`, selected.
    fn ssd_row_here(id: &crate::device::DeviceId, drive: &Path) -> AppListChanges {
        let mut lists = AppListChanges::default();
        lists.unlocked_folders.groups.insert(
            id.clone(),
            crate::folder_list::GroupChange {
                remove: false,
                rows: Some(vec![crate::folder_list::Row {
                    number: 1,
                    name: "SSD".into(),
                    path: drive.display().to_string(),
                }]),
                next_number: None,
                selected: Some(crate::folder_list::Selection::Row(1)),
            },
        );
        lists
    }

    #[test]
    fn a_save_applies_list_changes_to_the_file_as_it_is_now() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let device = crate::device::this_device();
        let Some(id) = device.id.clone() else {
            return;
        };
        let drive = tempfile::tempdir().unwrap();
        let lists = ssd_row_here(&id, drive.path());
        // The settings the window holds carry no list: the file's lists are kept.
        let settings = load_app_settings_at(root.root()).unwrap().settings;
        save_app_settings_at(root.root(), &settings, &lists).unwrap();
        update_app_settings(root.root(), |settings| settings.ui.locale = "es".into()).unwrap();

        let saved = load_app_settings_at(root.root()).unwrap().settings;
        assert_eq!(saved.ui.locale, "es");
        let group = saved.unlocked_folders.devices.here(device).unwrap();
        assert_eq!(group.rows[0].name, "SSD");
        assert_eq!(group.selected, crate::folder_list::Selection::Row(1));

        // A save that changes no list keeps the rows.
        save_app_settings_at(root.root(), &settings, &AppListChanges::default()).unwrap();
        let saved = load_app_settings_at(root.root()).unwrap().settings;
        assert_eq!(saved.unlocked_folders.devices.rows_here(device).len(), 1);
    }

    #[test]
    fn this_devices_unlocked_folders_wait_while_a_vault_of_this_data_folder_is_open() {
        let device = crate::device::this_device();
        let Some(id) = device.id.clone() else {
            return;
        };
        let drive = tempfile::tempdir().unwrap();
        let lists = ssd_row_here(&id, drive.path());
        let (_tmp, root) =
            crate::test_support::open_vault_overwriting(crate::vault::DeleteMode::Keys);
        let settings = load_app_settings_at(root.root()).unwrap().settings;
        assert!(matches!(
            save_app_settings_at(root.root(), &settings, &lists),
            Err(UprivError::VaultConfigBusy { ref target }) if target == "unlocked_folders"
        ));
        // The rest of the settings saves meanwhile.
        save_app_settings(root.root(), &settings).unwrap();

        crate::vault::close_vault(&root, "notes").unwrap();
        save_app_settings_at(root.root(), &settings, &lists).unwrap();
        let saved = load_app_settings_at(root.root()).unwrap().settings;
        assert_eq!(saved.unlocked_folders.devices.rows_here(device).len(), 1);
    }

    #[test]
    fn a_row_inside_upriv_is_refused_on_save() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let device = crate::device::this_device();
        let Some(id) = device.id.clone() else {
            return;
        };
        let mut lists = AppListChanges::default();
        lists.backups.groups.insert(
            id,
            crate::folder_list::GroupChange {
                remove: false,
                rows: Some(vec![crate::folder_list::Row {
                    number: 1,
                    name: String::new(),
                    path: root.root().join(".upriv/mine").display().to_string(),
                }]),
                next_number: None,
                selected: None,
            },
        );
        let settings = load_app_settings_at(root.root()).unwrap().settings;
        assert!(matches!(
            save_app_settings_at(root.root(), &settings, &lists),
            Err(UprivError::FolderPathRefused { .. })
        ));
    }
}
