//! Per-vault `config.toml`: load, validate, and save.

use crate::host_fs::HostFsQuery;
mod types;

use std::path::{Path, PathBuf};

use crate::config::tolerant::{
    parse_carried_toml, read_json_object, read_toml_file, read_toml_readonly, refuse_newer_toml,
    settings_file_text, FileKind, FileRead, FileShape, Fixes, SettingsBody, SETTINGS_FILE_WARNING,
};
use crate::error::{Result, UprivError};
use crate::folder_list::model::prepare_groups;

pub(crate) use types::clamp_clipboard_clear_minutes;
pub use types::{
    AutoCloseWhenBusy, SevenZipCompression, VaultAutoCloseSection, VaultBackupRetention,
    VaultBackupSection, VaultClipboardSection, VaultConfig, VaultDeletingSection,
    VaultFileManagerSection, VaultIdentitySection, VaultImportingSection, VaultSecuritySection,
    VaultSevenZipSection, CLIPBOARD_CLEAR_MINUTES_MAX, CLIPBOARD_CLEAR_MINUTES_MIN,
    DEFAULT_CLIPBOARD_CLEAR_MINUTES,
};

const CONFIG_FILE_NAME: &str = "config.toml";

/// The first line of every `config.toml`.
const CONFIG_TITLE: &str = "# Upriv settings of this vault.";

/// The warning of the `config.toml` a copy of a vault carries.
const CARRIED_CONFIG_WARNING: &str = "\
# Written by Upriv. A copy of the vault's settings, read when a vault is made
# from it. Lines that cannot be read are left out.";

const STORAGE_COMMENT: &str = "\
# A copy of the storage choice sealed inside the vault, read before the password.
# Change it on the vault's Storage screen. If the two differ, the vault opens
# encrypted and the choice goes back to the default.";

/// The layout of `config.toml` this Upriv writes, and the highest it reads.
pub(crate) const CONFIG_FORMAT_VERSION: u32 = 1;

const UNLOCKED_DEVICES: &str = "unlocked_folder.devices";
const BACKUP_DEVICES: &str = "backup.devices";

/// The marks a vault's `config.toml` carries for work that has not ended.
const MARKS: [&str; 2] = ["deleting", "importing"];

impl FileShape for VaultConfig {
    const FILE: FileKind = FileKind::Config;
    const FORMAT_VERSION: u32 = CONFIG_FORMAT_VERSION;
    const DATA_MAPS: &'static [&'static str] = &[UNLOCKED_DEVICES, BACKUP_DEVICES];

    /// A `[deleting]` or `[importing]` key holds its mark whatever its value
    /// says, so a value that is no table reads as the mark with its
    /// defaults: a delete or an import cut in half is never forgotten.
    fn prepare(tree: &mut toml::Table, fixes: &mut Fixes) {
        prepare_groups(tree, UNLOCKED_DEVICES, fixes);
        prepare_groups(tree, BACKUP_DEVICES, fixes);
        for mark in MARKS {
            if let Some(value) = tree.get_mut(mark).filter(|value| !value.is_table()) {
                *value = toml::Value::Table(toml::Table::new());
                fixes.fixed(mark);
            }
        }
        keep_every_backup_unless_chosen(tree, fixes);
    }

    fn sanitize(&mut self, fixes: &mut Fixes) {
        self.unlocked_folder
            .devices
            .sanitize(UNLOCKED_DEVICES, fixes);
        self.backup.devices.sanitize(BACKUP_DEVICES, fixes);
        let idle = types::clamp_idle_minutes(self.auto_close.idle_minutes);
        if idle != self.auto_close.idle_minutes {
            self.auto_close.idle_minutes = idle;
            fixes.fixed("auto_close.idle_minutes");
        }
        let clear = types::clamp_clipboard_clear_minutes(self.clipboard.clear_minutes);
        if clear != self.clipboard.clear_minutes {
            self.clipboard.clear_minutes = clear;
            fixes.fixed("clipboard.clear_minutes");
        }
    }

    fn after_dropped_lines(&mut self, text: &str, fixes: &mut Fixes) {
        let (deleting, importing) = marks_in_text(text);
        if self.deleting.is_none() && deleting.is_some() {
            self.deleting = deleting;
            fixes.fixed("deleting");
        }
        if self.importing.is_none() && importing.is_some() {
            self.importing = importing;
            fixes.fixed("importing");
        }
    }
}

/// Rotation deletes backups by `[backup] retention` and `keep_last`, so a
/// file that does not say both keeps every backup until a save says them
/// again: a damaged line never deletes one.
fn keep_every_backup_unless_chosen(tree: &mut toml::Table, fixes: &mut Fixes) {
    let backup = tree
        .entry("backup")
        .or_insert_with(|| toml::Value::Table(toml::Table::new()));
    if !backup.is_table() {
        *backup = toml::Value::Table(toml::Table::new());
    }
    let Some(backup) = backup.as_table_mut() else {
        return;
    };
    let says = |key: &str, reads: fn(&toml::Value) -> bool| backup.get(key).is_some_and(reads);
    let chosen = says("retention", |value| {
        value.clone().try_into::<VaultBackupRetention>().is_ok()
    }) && says("keep_last", |value| {
        value
            .as_integer()
            .is_some_and(|count| (1..=i64::from(u32::MAX)).contains(&count))
    });
    if !chosen {
        let keep_all = toml::Value::try_from(VaultBackupRetention::KeepAll);
        backup.extend(keep_all.map(|value| ("retention".to_string(), value)));
        fixes.fixed("backup.retention");
    }
}

/// Absolute path to `vaults/<id>/config.toml`.
pub fn vault_config_path(vault_dir: impl AsRef<Path>) -> PathBuf {
    vault_dir.as_ref().join(CONFIG_FILE_NAME)
}

/// Load `vaults/<id>/config.toml` with the reader of Upriv's settings files
/// ([`crate::config::tolerant`]): a key it does not know is ignored and a
/// value that does not read takes its default. A missing or empty
/// `[vault].id` reads as the folder's name, and a missing `display_name` as
/// the name the vault's last close recorded, or else its id.
///
/// A missing file, one that does not parse, and an id that names another
/// folder are [`UprivError::VaultConfigInvalid`]: the vault list brings such
/// a folder back. A file a newer Upriv wrote is [`UprivError::FileTooNew`].
pub fn load_vault_config(vault_dir: impl AsRef<Path>) -> Result<VaultConfig> {
    let vault_dir = vault_dir.as_ref();
    let path = vault_config_path(vault_dir);
    let invalid = |detail: &str| UprivError::VaultConfigInvalid {
        path: path.clone(),
        detail: detail.into(),
    };
    if !path.host_is_file() {
        return Err(invalid("missing config.toml"));
    }
    let dir_name = vault_dir
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut config = match read_toml_file::<VaultConfig>(&path, Some(&dir_name))? {
        FileRead::Read(config) => config,
        FileRead::Missing => return Err(invalid("missing config.toml")),
        FileRead::Unparsed(_) => return Err(invalid("config.toml does not parse")),
    };
    if config.vault.id.trim().is_empty() {
        config.vault.id = dir_name.clone();
    } else if !vault_id_matches_dir(&config.vault.id, &dir_name) {
        return Err(invalid(&format!(
            "[vault].id ({}) must match directory name ({dir_name})",
            config.vault.id
        )));
    }
    config.vault.display_name = crate::paths::normalize_stored_name(&config.vault.display_name);
    if config.vault.display_name.is_empty() {
        config.vault.display_name =
            recorded_display_name(vault_dir).unwrap_or_else(|| config.vault.id.clone());
    }
    Ok(config)
}

/// Strictly read-only read of `vaults/<id>/config.toml`. Never quarantines,
/// logs, or updates `too_new`. Returns `Ok(None)` when missing or unparsed and
/// `Err(FileTooNew)` when a newer Upriv wrote it.
pub(crate) fn load_vault_config_readonly(vault_dir: &Path) -> Result<Option<VaultConfig>> {
    let path = vault_config_path(vault_dir);
    if !path.host_is_file() {
        return Ok(None);
    }
    let dir_name = vault_dir
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut config = match read_toml_readonly::<VaultConfig>(&path)? {
        FileRead::Read(config) => config,
        FileRead::Missing | FileRead::Unparsed(_) => return Ok(None),
    };
    if config.vault.id.trim().is_empty() {
        config.vault.id = dir_name.clone();
    } else if !vault_id_matches_dir(&config.vault.id, &dir_name) {
        return Ok(None);
    }
    config.vault.display_name = crate::paths::normalize_stored_name(&config.vault.display_name);
    if config.vault.display_name.is_empty() {
        config.vault.display_name =
            recorded_display_name(vault_dir).unwrap_or_else(|| config.vault.id.clone());
    }
    Ok(Some(config))
}

/// The name the vault's last close recorded in `persistence.json`, read as
/// JSON for that one key. The file is never quarantined here, and one a newer
/// Upriv wrote gives no name.
pub(crate) fn recorded_display_name(vault_dir: &Path) -> Option<String> {
    let path = crate::vault::persistence_path(vault_dir);
    let (FileRead::Read(record), _) = read_json_object(
        &path,
        FileKind::Persistence,
        crate::vault::PERSISTENCE_FORMAT_VERSION,
        |object, _| Some(object),
    )
    .ok()?
    else {
        return None;
    };
    let name = record.get("display_name")?.as_str()?;
    normalize_and_validate_display_name(name).ok()
}

/// What a vault folder's `config.toml` holds, read with no check of
/// `[vault].id` against the folder's name.
#[derive(Debug)]
pub(crate) enum ConfigFile {
    /// It reads.
    Parsed(Box<VaultConfig>),
    /// There is none, or it holds no key.
    Absent,
    /// It could not be salvaged. Holds the original bytes.
    Invalid(Vec<u8>),
    /// A newer Upriv wrote it: nothing may replace it.
    TooNew,
    /// It is a link or no regular file, or reading it failed (`EIO`,
    /// `EACCES`, …): what it holds is unknown, so nothing may replace it.
    Unknown,
}

/// Read `vaults/<id>/config.toml` of `vault_dir` as [`ConfigFile`].
pub(crate) fn read_vault_config_file(vault_dir: &Path) -> ConfigFile {
    let path = vault_config_path(vault_dir);
    match crate::host_fs::symlink_metadata(&path) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.host_is_file() => {
            return ConfigFile::Unknown;
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return ConfigFile::Absent,
        Err(_) => return ConfigFile::Unknown,
    }
    let vault = vault_dir.file_name().map(|name| name.to_string_lossy());
    match read_toml_file::<VaultConfig>(&path, vault.as_deref()) {
        Ok(FileRead::Read(config)) => ConfigFile::Parsed(Box::new(config)),
        Ok(FileRead::Missing) => ConfigFile::Absent,
        Ok(FileRead::Unparsed(bytes)) => ConfigFile::Invalid(bytes),
        Err(UprivError::FileTooNew { .. }) => ConfigFile::TooNew,
        Err(_) => ConfigFile::Unknown,
    }
}

/// The marks the text of a `config.toml` that does not parse still shows: a
/// line that, trimmed, starts with `[deleting]` or `[importing]`. The
/// defaults written in its place carry them, with their own defaults, so a
/// delete or an import cut in half is never forgotten.
pub(crate) fn marks_in_text(
    text: &str,
) -> (Option<VaultDeletingSection>, Option<VaultImportingSection>) {
    let mut deleting = None;
    let mut importing = None;
    for line in crate::config::tolerant::structural_lines(text) {
        let line = line.trim_start();
        if line.starts_with("[deleting]") {
            deleting = Some(VaultDeletingSection::default());
        } else if line.starts_with("[importing]") {
            importing = Some(VaultImportingSection::default());
        }
    }
    (deleting, importing)
}

/// The `config.toml` written for a vault folder whose own is missing or does
/// not parse: `encrypted`, its unlocked folder off, every backup kept, every
/// other setting at its default.
pub(crate) fn default_recovered_config(id: String, display_name: String) -> VaultConfig {
    let unlocked_folder = crate::folder_list::unlocked::VaultUnlockedFolder {
        when_encrypted: crate::folder_list::unlocked::EncryptedSwitch::Off,
        ..Default::default()
    };
    VaultConfig {
        vault: VaultIdentitySection {
            id,
            display_name,
            order: 0,
            hidden: false,
        },
        storage: crate::store::VaultStorage::default(),
        unlocked_folder,
        backup: VaultBackupSection {
            retention: VaultBackupRetention::KeepAll,
            ..VaultBackupSection::default()
        },
        security: VaultSecuritySection::default(),
        auto_close: VaultAutoCloseSection::default(),
        clipboard: VaultClipboardSection::default(),
        file_manager: VaultFileManagerSection::default(),
        seven_zip: VaultSevenZipSection::default(),
        deleting: None,
        importing: None,
    }
}

/// Read the text of a `config.toml` a file carries (a backup's, an export's)
/// as a vault's own is read. Its id and name are left as they are.
pub(crate) fn parse_carried_config(bytes: &[u8], path: &Path) -> Result<VaultConfig> {
    match parse_carried_toml::<VaultConfig>(bytes)? {
        FileRead::Read(config) => Ok(config),
        FileRead::Missing | FileRead::Unparsed(_) => Err(UprivError::VaultConfigInvalid {
            path: path.to_path_buf(),
            detail: "carried config.toml does not parse".into(),
        }),
    }
}

/// Trim, collapse internal whitespace, and reject empty / illegal / reserved names.
pub(crate) fn normalize_and_validate_display_name(raw: &str) -> Result<String> {
    let name = crate::paths::normalize_stored_name(raw);
    if name.is_empty() {
        return Err(UprivError::VaultConfigInvalid {
            path: PathBuf::from("config.toml"),
            detail: "[vault].display_name is empty".into(),
        });
    }
    if crate::paths::display_name_exceeds_limit(&name) {
        return Err(UprivError::VaultConfigInvalid {
            path: PathBuf::from("config.toml"),
            detail: format!(
                "[vault].display_name is too long (max {})",
                crate::paths::VAULT_NAME_MAX_LEN
            ),
        });
    }
    if name.ends_with('.') {
        return Err(UprivError::VaultConfigInvalid {
            path: PathBuf::from("config.toml"),
            detail: "[vault].display_name cannot end with a space or period".into(),
        });
    }
    if name.chars().any(|c| {
        matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control()
    }) {
        return Err(UprivError::VaultConfigInvalid {
            path: PathBuf::from("config.toml"),
            detail: "[vault].display_name contains forbidden characters".into(),
        });
    }
    if crate::paths::is_windows_reserved_device_name(&name) {
        return Err(UprivError::VaultConfigInvalid {
            path: PathBuf::from("config.toml"),
            detail: "[vault].display_name is a reserved Windows device name".into(),
        });
    }
    Ok(name)
}

/// Persist a full `config.toml`. Does not create the vault directory (parent
/// must exist). A file a newer Upriv wrote stays, and the save answers
/// [`UprivError::FileTooNew`].
pub fn save_vault_config(vault_dir: impl AsRef<Path>, config: &VaultConfig) -> Result<()> {
    let path = vault_config_path(vault_dir);
    refuse_newer_toml(&path, FileKind::Config, CONFIG_FORMAT_VERSION)?;
    let body = serialize_vault_config_toml(config)?;
    crate::paths::write_bytes_atomic_existing_parent(&path, body.as_bytes())
}

/// Set `[vault].hidden`. Returns whether the flag changed. Read and written
/// under the vault's lock, so no change another job makes to the file is
/// lost. A vault that work holds answers [`crate::UprivError::VaultBusy`]
/// at once, as a save of its settings does: the caller holds the groups'
/// lock, which that work may be waiting for.
pub fn set_vault_hidden(vault_dir: impl AsRef<Path>, hidden: bool) -> Result<bool> {
    let vault_dir = vault_dir.as_ref();
    crate::session::try_with_vault_dir_lock(vault_dir, || {
        let mut config = load_vault_config(vault_dir)?;
        if config.vault.hidden == hidden {
            return Ok(false);
        }
        config.vault.hidden = hidden;
        save_vault_config(vault_dir, &config)?;
        Ok(true)
    })
}

/// The whole `config.toml` of a vault in the data folder.
pub fn serialize_vault_config_toml(config: &VaultConfig) -> Result<String> {
    config_text(config, SETTINGS_FILE_WARNING, Some(STORAGE_COMMENT))
}

/// The whole `config.toml` a copy of a vault carries: in a store `.zip`, a
/// backup, or a `.upriv-meta/`.
pub(crate) fn serialize_carried_config_toml(config: &VaultConfig) -> Result<String> {
    config_text(config, CARRIED_CONFIG_WARNING, None)
}

fn config_text(
    config: &VaultConfig,
    warning: &str,
    storage_comment: Option<&str>,
) -> Result<String> {
    let mut config = config.clone();
    config.vault.display_name = crate::paths::normalize_stored_name(&config.vault.display_name);
    config.auto_close.idle_minutes = types::clamp_idle_minutes(config.auto_close.idle_minutes);
    config.clipboard.clear_minutes =
        types::clamp_clipboard_clear_minutes(config.clipboard.clear_minutes);
    config.unlocked_folder.devices.store_paths()?;
    config.backup.devices.store_paths()?;
    let body =
        config_body(&config, storage_comment).map_err(|error| UprivError::VaultConfigInvalid {
            path: PathBuf::from("config.toml"),
            detail: format!("serialize config.toml: {error}"),
        })?;
    Ok(settings_file_text(
        CONFIG_TITLE,
        warning,
        CONFIG_FORMAT_VERSION,
        &body,
    ))
}

/// The file below its `format_version`.
fn config_body(
    config: &VaultConfig,
    storage_comment: Option<&str>,
) -> std::result::Result<String, toml::ser::Error> {
    let VaultConfig {
        vault,
        storage,
        unlocked_folder,
        backup,
        security,
        auto_close,
        clipboard,
        file_manager,
        seven_zip,
        deleting,
        importing,
    } = config;
    let mut body = SettingsBody::default();
    body.section("vault", None, vault)?;
    body.section("storage", storage_comment, storage)?;
    body.section("unlocked_folder", None, unlocked_folder)?;
    body.section("backup", None, backup)?;
    body.section("security", None, security)?;
    body.section("auto_close", None, auto_close)?;
    body.section("clipboard", None, clipboard)?;
    body.section("file_manager", None, file_manager)?;
    body.section("seven_zip", None, seven_zip)?;
    if let Some(deleting) = deleting {
        body.section("deleting", None, deleting)?;
    }
    if let Some(importing) = importing {
        body.section("importing", None, importing)?;
    }
    Ok(body.into_text())
}

/// Folder name must equal `[vault].id` **exactly** (no casefold).
///
/// Case-insensitive volumes (Windows, default APFS) still require the same spelling
/// as the on-disk directory name. Casefolding would wrongly accept mismatched ids on
/// case-sensitive APFS / Linux.
fn vault_id_matches_dir(id: &str, dir_name: &str) -> bool {
    id == dir_name
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{VaultPlainFiles, VaultStorage, VaultStorageMode};
    use crate::test_support::{write_vault_dir, VaultSpec};

    /// Canonical layout: `<root>/.upriv/vaults/<id>/`.
    fn vault_dir_under_root(root: &Path) -> PathBuf {
        let vaults = root.join(".upriv").join("vaults");
        crate::host_fs::create_dir_all(&vaults).unwrap();
        write_vault_dir(&vaults, &VaultSpec::encrypted("notes", "Notes", 1))
    }

    #[test]
    fn display_name_stops_at_the_id_length() {
        let max = crate::paths::VAULT_NAME_MAX_LEN;
        assert!(normalize_and_validate_display_name(&"a".repeat(max)).is_ok());
        let err = normalize_and_validate_display_name(&"a".repeat(max + 1)).unwrap_err();
        let crate::error::UprivError::VaultConfigInvalid { detail, .. } = err else {
            panic!("expected VaultConfigInvalid");
        };
        assert!(detail.contains(&format!("max {max}")));
    }

    #[test]
    fn loads_encrypted_vault_config() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = write_vault_dir(
            tmp.path(),
            &VaultSpec::encrypted("my-encrypted-notes", "My Encrypted Notes", 4),
        );
        let cfg = load_vault_config(&dir).expect("encrypted config");
        assert_eq!(cfg.id(), "my-encrypted-notes");
        assert_eq!(cfg.display_name(), "My Encrypted Notes");
        assert_eq!(cfg.storage_mode(), VaultStorageMode::Encrypted);
        assert_eq!(cfg.vault.order, 4);
    }

    #[test]
    fn loads_plain_text_vault_config() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = write_vault_dir(
            tmp.path(),
            &VaultSpec::plain_text("plain-folder-demo", "Plain Folder Demo", 3),
        );
        let cfg = load_vault_config(&dir).expect("plain_text config");
        assert_eq!(cfg.storage_mode(), VaultStorageMode::PlainText);
    }

    #[test]
    fn missing_config_is_invalid() {
        let dir = tempfile::tempdir().unwrap();
        let err = load_vault_config(dir.path()).unwrap_err();
        assert!(matches!(err, UprivError::VaultConfigInvalid { .. }));
    }

    #[test]
    fn rejects_id_mismatch_with_directory_name() {
        let root = tempfile::tempdir().unwrap();
        let vault_dir = root.path().join("folder-foo");
        crate::host_fs::create_dir_all(&vault_dir).unwrap();
        crate::host_fs::write(
            vault_dir.join("config.toml"),
            r#"
[vault]
id = "folder-bar"
display_name = "Mismatch"
"#,
        )
        .unwrap();
        let err = load_vault_config(&vault_dir).unwrap_err();
        match err {
            UprivError::VaultConfigInvalid { detail, .. } => {
                assert!(
                    detail.contains("must match directory name"),
                    "unexpected detail: {detail}"
                );
            }
            other => panic!("expected VaultConfigInvalid, got {other:?}"),
        }
    }

    #[test]
    fn rejects_id_case_mismatch() {
        let root = tempfile::tempdir().unwrap();
        let vault_dir = root.path().join("Folder-Foo");
        crate::host_fs::create_dir_all(&vault_dir).unwrap();
        crate::host_fs::write(
            vault_dir.join("config.toml"),
            r#"
[vault]
id = "folder-foo"
display_name = "Case mismatch"
"#,
        )
        .unwrap();
        let err = load_vault_config(&vault_dir).unwrap_err();
        assert!(matches!(err, UprivError::VaultConfigInvalid { .. }));
    }

    #[test]
    fn a_missing_storage_section_reads_as_encrypted() {
        let cfg: VaultConfig = toml::from_str(
            r#"
[vault]
id = "x"
display_name = "X"
"#,
        )
        .expect("minimal config");
        assert_eq!(cfg.storage, VaultStorage::default());
    }

    #[test]
    fn a_storage_value_upriv_does_not_know_reads_as_encrypted_and_the_config_loads() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = write_vault_dir(tmp.path(), &VaultSpec::encrypted("notes", "Notes", 1));
        crate::host_fs::write(
            vault_config_path(&dir),
            "[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\n\n[storage]\nmode = \"future_mode\"\nplain_files = \"whole\"\nlater = 1\n",
        )
        .unwrap();
        let cfg = load_vault_config(&dir).expect("the vault still loads");
        assert_eq!(cfg.storage.mode, VaultStorageMode::Encrypted);
        assert_eq!(cfg.storage.plain_files, VaultPlainFiles::Whole);
    }

    /// `raw` read as `config.toml` is read.
    fn parse(raw: &str) -> VaultConfig {
        match parse_carried_toml::<VaultConfig>(raw.as_bytes()).unwrap() {
            FileRead::Read(config) => config,
            other => panic!("{raw}: {other:?}"),
        }
    }

    /// Rotation goes by these two lines: whatever a damaged disk or a cut
    /// write leaves of them, nothing it cannot read deletes a backup.
    #[test]
    fn a_backup_section_that_does_not_say_how_many_keeps_every_backup() {
        let whole = "[vault]\nid = \"notes\"\n[backup]\nenabled = true\n\
                     retention = \"keep_last\"\nkeep_last = 5\n";
        let kept = |raw: &str| {
            let backup = parse(raw).backup;
            (backup.retention, backup.keep_last)
        };
        assert_eq!(kept(whole), (VaultBackupRetention::KeepLast, 5));
        for (from, to) in [
            ("keep_last = 5", "keep_lost = 5"),
            ("keep_last = 5", "keep_last ? 5"),
            ("keep_last = 5", "keep_last = 5\u{1}"),
            ("keep_last = 5", "keep_last = u"),
            ("keep_last = 5", "keep_last = 0"),
            ("keep_last = 5", "keep_last = -5"),
            ("keep_last = 5", "keep_last = 5000000000"),
            ("keep_last = 5\n", ""),
            ("\"keep_last\"", "\"kaep_last\""),
            ("retention = \"keep_last\"\n", ""),
            ("[backup]", "Kbackup]"),
            ("[backup]", "[bacjup]"),
        ] {
            let damaged = whole.replacen(from, to, 1);
            assert_ne!(damaged, whole);
            assert_eq!(kept(&damaged).0, VaultBackupRetention::KeepAll, "{damaged}");
        }
        assert_eq!(
            kept("backup = 1\n[vault]\nid = \"notes\"\n").0,
            VaultBackupRetention::KeepAll
        );
        assert_eq!(
            default_recovered_config("notes".into(), "Notes".into())
                .backup
                .retention,
            VaultBackupRetention::KeepAll
        );
    }

    #[test]
    fn a_missing_clipboard_section_clears_after_two_minutes() {
        let section: VaultClipboardSection = toml::from_str("").unwrap();
        assert!(section.enabled);
        assert_eq!(section.clear_minutes, DEFAULT_CLIPBOARD_CLEAR_MINUTES);
    }

    #[test]
    fn a_missing_file_manager_section_asks_before_deleting() {
        let section: VaultFileManagerSection = toml::from_str("").unwrap();
        assert!(section.confirm_delete);
        assert!(section.confirm_suspicious_links);
    }

    #[test]
    fn a_load_ignores_keys_and_sections_it_does_not_know_and_leaves_the_file() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("notes");
        crate::host_fs::create_dir_all(&vault_dir).unwrap();
        let original = r#"
[vault]
id = "notes"
display_name = "Notes"
not_a_field = true

[backup]
enabled = false
not_a_field = true

[security]
not_a_field = 1

[auto_close]
not_a_field = 1

[clipboard]
not_a_field = 1

[file_manager]
not_a_field = 1

[not_a_section]
not_a_field = true
"#;
        crate::host_fs::write(vault_dir.join("config.toml"), original).unwrap();
        let cfg = load_vault_config(&vault_dir).unwrap();
        assert_eq!(cfg.vault.display_name, "Notes");
        assert!(!cfg.backup.enabled);
        let after = crate::host_fs::read_to_string(vault_dir.join("config.toml")).unwrap();
        assert_eq!(after, original);
        let saved = serialize_vault_config_toml(&cfg).unwrap();
        assert!(!saved.contains("not_a"), "{saved}");
    }

    #[test]
    fn load_leaves_a_current_config_untouched() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("notes");
        crate::host_fs::create_dir_all(&vault_dir).unwrap();
        let original = "\
[vault]
id = \"notes\"
display_name = \"Notes\"
";
        let path = vault_dir.join("config.toml");
        crate::host_fs::write(&path, original).unwrap();
        load_vault_config(&vault_dir).unwrap();
        let saved = crate::host_fs::read_to_string(&path).unwrap();
        assert_eq!(saved, original);
    }

    #[test]
    fn a_value_that_does_not_read_takes_its_default_and_the_file_stays() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("notes");
        crate::host_fs::create_dir_all(&vault_dir).unwrap();
        let original = r#"
[vault]
id = "notes"
display_name = "Notes"

[auto_close]
enabled = true
idle_minutes = "soon"
"#;
        let path = vault_dir.join("config.toml");
        crate::host_fs::write(&path, original).unwrap();
        let cfg = load_vault_config(&vault_dir).unwrap();
        assert!(cfg.auto_close.enabled);
        assert_eq!(
            cfg.auto_close.idle_minutes,
            VaultAutoCloseSection::default().idle_minutes
        );
        let saved = crate::host_fs::read_to_string(&path).unwrap();
        assert_eq!(saved, original);
    }

    #[test]
    fn a_config_a_newer_upriv_wrote_is_too_new_and_stays() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("notes");
        crate::host_fs::create_dir_all(&vault_dir).unwrap();
        let original = "format_version = 2\n[vault]\nid = \"notes\"\n";
        let path = vault_dir.join("config.toml");
        crate::host_fs::write(&path, original).unwrap();
        assert!(matches!(
            load_vault_config(&vault_dir),
            Err(UprivError::FileTooNew {
                file: FileKind::Config,
                format_version: 2
            })
        ));
        assert_eq!(crate::host_fs::read_to_string(&path).unwrap(), original);
    }

    #[test]
    fn an_empty_id_reads_as_the_folder_and_an_empty_name_as_the_id() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("notes");
        crate::host_fs::create_dir_all(&vault_dir).unwrap();
        crate::host_fs::write(
            vault_dir.join("config.toml"),
            "[auto_close]\nenabled = true\n",
        )
        .unwrap();
        let cfg = load_vault_config(&vault_dir).unwrap();
        assert_eq!(cfg.vault.id, "notes");
        assert_eq!(cfg.vault.display_name, "notes");
    }

    #[test]
    fn an_id_that_names_another_folder_does_not_load() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("notes");
        crate::host_fs::create_dir_all(&vault_dir).unwrap();
        crate::host_fs::write(
            vault_dir.join("config.toml"),
            "[vault]\nid = \"other\"\ndisplay_name = \"Other\"\n",
        )
        .unwrap();
        assert!(matches!(
            load_vault_config(&vault_dir),
            Err(UprivError::VaultConfigInvalid { .. })
        ));
    }

    #[test]
    fn broken_mark_headers_keep_their_marks_with_safe_defaults() {
        let cfg = parse("[vault]\nid = 'notes'\n[deleting]x\noverwrite = 'none'\n[importing]x");
        assert_eq!(cfg.vault.id, "notes");
        assert_eq!(cfg.deleting, Some(VaultDeletingSection::default()));
        assert!(cfg.importing.is_some());
    }

    #[test]
    fn a_mark_whose_value_is_not_a_table_still_marks_the_vault() {
        let cfg = parse("deleting = 1\nimporting = \"yes\"\n[vault]\nid = \"notes\"\n");
        assert!(cfg.deleting.is_some());
        assert!(cfg.importing.is_some());
    }

    #[test]
    fn load_clamps_idle_minutes_without_rewriting() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("notes");
        crate::host_fs::create_dir_all(&vault_dir).unwrap();
        let original = "\
[vault]
id = \"notes\"
display_name = \"Notes\"

[auto_close]
enabled = true
idle_minutes = 40000
";
        let path = vault_dir.join("config.toml");
        crate::host_fs::write(&path, original).unwrap();
        let cfg = load_vault_config(&vault_dir).unwrap();
        assert_eq!(cfg.auto_close.idle_minutes, types::IDLE_MINUTES_MAX);
        assert_eq!(crate::host_fs::read_to_string(&path).unwrap(), original);

        crate::host_fs::write(
            &path,
            original.replace("idle_minutes = 40000", "idle_minutes = 0"),
        )
        .unwrap();
        let raised = load_vault_config(&vault_dir).unwrap();
        assert_eq!(raised.auto_close.idle_minutes, types::IDLE_MINUTES_MIN);
        assert!(crate::host_fs::read_to_string(&path)
            .unwrap()
            .contains("idle_minutes = 0"));
        let saved = serialize_vault_config_toml(&raised).unwrap();
        assert!(saved.contains("idle_minutes = 1"));
    }

    #[test]
    fn missing_optional_sections_use_ts_defaults() {
        let cfg: VaultConfig = toml::from_str(
            r#"
[vault]
id = "x"
display_name = "X"
"#,
        )
        .expect("minimal config");
        assert!(cfg.backup.enabled);
        assert_eq!(cfg.backup.keep_last, 1);
        assert!(cfg.backup.skip_unchanged);
        assert!(cfg.backup.keep_current);
        assert!(!cfg.auto_close.enabled);
        assert_eq!(cfg.auto_close.idle_minutes, 15);
        assert_eq!(cfg.auto_close.when_busy, AutoCloseWhenBusy::Wait);
        assert!(cfg.clipboard.enabled);
        assert_eq!(cfg.clipboard.clear_minutes, DEFAULT_CLIPBOARD_CLEAR_MINUTES);
        assert!(cfg.seven_zip.encrypt_file_names);
        assert_eq!(cfg.seven_zip.compression, SevenZipCompression::None);
        assert_eq!(
            cfg.unlocked_folder.when_encrypted,
            crate::folder_list::unlocked::EncryptedSwitch::Inherit
        );
        assert!(cfg.unlocked_folder.devices.is_empty());
        assert!(cfg.backup.devices.is_empty());
        assert!(!cfg.vault.hidden);
    }

    #[test]
    fn a_list_whose_selection_names_no_row_reads_as_its_default_choice() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = vault_dir_under_root(tmp.path());
        crate::host_fs::write(
            vault_dir.join("config.toml"),
            r#"
[vault]
id = "notes"
display_name = "Notes"
[unlocked_folder.devices.3e301fc022fc5185e12822bc2a251f64]
system = "linux"
selected = 3
next_number = 1
"#,
        )
        .unwrap();
        let cfg = load_vault_config(&vault_dir).unwrap();
        let group = cfg.unlocked_folder.devices.0.values().next().unwrap();
        assert_eq!(
            group.selected,
            crate::folder_list::model::Selection::Fixed(
                crate::folder_list::unlocked::VaultUnlockedChoice::Inherit
            )
        );
        assert_eq!(group.next_number, 1);
    }

    #[test]
    fn a_row_path_that_does_not_validate_still_loads() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = vault_dir_under_root(tmp.path());
        crate::host_fs::write(
            vault_dir.join("config.toml"),
            r#"
[vault]
id = "notes"
display_name = "Notes"
[backup.devices.3e301fc022fc5185e12822bc2a251f64]
system = "linux"
selected = 1
next_number = 2
[[backup.devices.3e301fc022fc5185e12822bc2a251f64.rows]]
number = 1
path = "relative/backups"
"#,
        )
        .unwrap();
        let cfg = load_vault_config(&vault_dir).expect("a row path never fails a load");
        let rows: Vec<_> = cfg
            .backup
            .devices
            .0
            .values()
            .flat_map(|group| group.rows.iter())
            .collect();
        assert_eq!(rows[0].path, "relative/backups");
    }

    #[test]
    fn serialize_roundtrip_preserves_all_ts_sections() {
        let cfg = VaultConfig {
            vault: VaultIdentitySection {
                id: "notes".into(),
                display_name: "Notes".into(),
                order: 2,
                hidden: true,
            },
            storage: VaultStorage::default(),
            unlocked_folder: crate::folder_list::unlocked::VaultUnlockedFolder {
                when_encrypted: crate::folder_list::unlocked::EncryptedSwitch::On,
                confirm_changes: true,
                devices: Default::default(),
            },
            backup: VaultBackupSection {
                enabled: false,
                retention: VaultBackupRetention::KeepAll,
                keep_last: 5,
                skip_unchanged: false,
                keep_current: false,
                ..VaultBackupSection::default()
            },
            security: VaultSecuritySection {
                overwrite: crate::vault::DeleteMode::All,
                hide_sizes: false,
                password_changed_at: Some("2026-01-01T00:00:00Z".into()),
            },
            auto_close: VaultAutoCloseSection {
                enabled: true,
                idle_minutes: 30,
                when_busy: AutoCloseWhenBusy::Close,
            },
            clipboard: VaultClipboardSection {
                enabled: false,
                clear_minutes: 10,
            },
            file_manager: VaultFileManagerSection {
                confirm_delete: false,
                confirm_suspicious_links: false,
            },
            seven_zip: VaultSevenZipSection {
                encrypt_file_names: false,
                compression: SevenZipCompression::Medium,
            },
            deleting: Some(VaultDeletingSection {
                outside_backups: true,
                overwrite: crate::vault::DeleteMode::None,
                identity: Some(uuid::Uuid::from_u128(
                    0x0123_4567_89ab_cdef_0123_4567_89ab_cdef,
                )),
            }),
            importing: Some(VaultImportingSection {
                started_at: "2026-11-24T00:20:46.000Z".into(),
            }),
        };
        let tmp = tempfile::tempdir().unwrap();
        let vaults = tmp.path().join(".upriv").join("vaults");
        let vault_dir = vaults.join("notes");
        crate::host_fs::create_dir_all(&vault_dir).unwrap();
        let raw = serialize_vault_config_toml(&cfg).expect("serialize");
        assert!(
            raw.starts_with(&format!(
                "{CONFIG_TITLE}\n{SETTINGS_FILE_WARNING}\nformat_version = 1\n\n[vault]\n"
            )),
            "{raw}"
        );
        assert_eq!(
            raw.matches(&format!("\n\n{STORAGE_COMMENT}\n[storage]\n"))
                .count(),
            1,
            "{raw}"
        );
        for section in [
            "[backup]",
            "[security]",
            "[auto_close]",
            "[clipboard]",
            "[file_manager]",
            "[seven_zip]",
            "[unlocked_folder]",
            "[deleting]",
            "[importing]",
        ] {
            assert!(raw.contains(section), "missing {section} in:\n{raw}");
        }
        crate::host_fs::write(vault_dir.join("config.toml"), &raw).unwrap();
        let loaded = load_vault_config(&vault_dir).expect("reload");
        assert_eq!(loaded.deleting, cfg.deleting);
        assert_eq!(loaded.importing, cfg.importing);
        assert_eq!(loaded.backup, cfg.backup);
        assert_eq!(loaded.unlocked_folder, cfg.unlocked_folder);
        assert_eq!(loaded.security, cfg.security);
        assert_eq!(loaded.auto_close, cfg.auto_close);
        assert_eq!(loaded.clipboard, cfg.clipboard);
        assert_eq!(loaded.file_manager, cfg.file_manager);
        assert_eq!(loaded.seven_zip, cfg.seven_zip);
        assert!(loaded.vault.hidden);
        assert!(
            raw.contains("hidden = true"),
            "hidden must be serialized, got:\n{raw}"
        );
        for field in ["skip_unchanged = false", "keep_current = false"] {
            assert!(
                raw.contains(field),
                "{field} must be serialized, got:\n{raw}"
            );
        }
    }

    /// A delete's recorded identity that does not read is absent, and the
    /// mark with its other values stays.
    #[test]
    fn a_deleting_identity_that_does_not_read_is_absent() {
        let cfg = parse(
            "[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\n[deleting]\noverwrite = \"all\"\nidentity = \"not-a-uuid\"\n",
        );
        let deleting = cfg.deleting.expect("the mark stays");
        assert_eq!(deleting.overwrite, crate::vault::DeleteMode::All);
        assert_eq!(deleting.identity, None);
    }

    /// The Overwriting setting reads as `keys` when it is absent or names a
    /// mode Upriv does not know, so the vault still loads.
    #[test]
    fn an_absent_or_unknown_overwrite_reads_as_keys() {
        for security in ["", "[security]\noverwrite = \"shred\"\n"] {
            let cfg = parse(&format!(
                "[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\n{security}"
            ));
            assert_eq!(cfg.security.overwrite, crate::vault::DeleteMode::Keys);
        }
        let cfg = parse(
            "[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\n[security]\noverwrite = \"none\"\n",
        );
        assert_eq!(cfg.security.overwrite, crate::vault::DeleteMode::None);
    }

    /// Hide file sizes is on when the setting is absent, and reads as set.
    #[test]
    fn hide_sizes_reads_on_when_absent() {
        for (security, hidden) in [
            ("", true),
            ("[security]\noverwrite = \"keys\"\n", true),
            ("[security]\nhide_sizes = false\n", false),
            ("[security]\nhide_sizes = true\n", true),
        ] {
            let cfg: VaultConfig = toml::from_str(&format!(
                "[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\n{security}"
            ))
            .unwrap();
            assert_eq!(cfg.security.hide_sizes, hidden, "{security}");
        }
        assert!(VaultSecuritySection::default().hide_sizes);
    }

    #[test]
    fn hidden_true_parses_from_vault_section() {
        let cfg: VaultConfig = toml::from_str(
            r#"
[vault]
id = "secret"
display_name = "Secret"
hidden = true
"#,
        )
        .expect("hidden vault config");
        assert!(cfg.vault.hidden);
    }
}
