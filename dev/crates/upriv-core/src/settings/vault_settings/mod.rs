//! Per-vault `vault_settings.toml`: load, validate, and save.

use crate::host_fs::HostFsQuery;
mod types;

use std::path::{Path, PathBuf};

use crate::error::{Result, UprivError};
use crate::folder_list::model::prepare_groups;
use crate::settings::tolerant::{
    log_fixes, parse_carried_toml, read_json_object, read_toml_file, read_toml_readonly,
    refuse_newer_toml, settings_file_text, FileKind, FileRead, FileShape, Fixes, SettingsBody,
    SETTINGS_FILE_WARNING,
};

pub(crate) use types::clamp_clipboard_clear_minutes;
pub use types::{
    AutoCloseWhenBusy, SevenZipCompression, VaultAutoCloseSection, VaultBackupRetention,
    VaultBackupSection, VaultClipboardSection, VaultDeletingSection, VaultFileManagerSection,
    VaultIdentitySection, VaultImportingSection, VaultSecuritySection, VaultSettings,
    VaultSevenZipSection, CLIPBOARD_CLEAR_MINUTES_MAX, CLIPBOARD_CLEAR_MINUTES_MIN,
    DEFAULT_CLIPBOARD_CLEAR_MINUTES,
};

/// The vault settings file: in `vaults/<id>/`, and at the root of a store
/// `.zip` or a backup beside `store/`, and in `.upriv-meta/`.
pub(crate) const VAULT_SETTINGS_FILE_NAME: &str = "vault_settings.toml";

/// The first line of every `vault_settings.toml`.
const VAULT_SETTINGS_TITLE: &str = "# Upriv settings of this vault.";

/// The warning of the `vault_settings.toml` a copy of a vault carries.
const CARRIED_SETTINGS_WARNING: &str = "\
# Written by Upriv. A copy of the vault's settings, read when a vault is made
# from it. Lines that cannot be read are left out.";

const STORAGE_COMMENT: &str = "\
# A copy of the storage choice sealed inside the vault, read before the password.
# Change it on the vault's Storage screen. If the two differ, the vault opens
# encrypted and the choice goes back to the default.";

/// The layout of `vault_settings.toml` this Upriv writes, and the highest it reads.
pub(crate) const VAULT_SETTINGS_FORMAT_VERSION: u32 = 1;

const UNLOCKED_DEVICES: &str = "unlocked_folder.devices";
const BACKUP_DEVICES: &str = "backup.devices";

/// The marks a vault's `vault_settings.toml` carries for work that has not ended.
const MARKS: [&str; 2] = ["deleting", "importing"];

impl FileShape for VaultSettings {
    const FILE: FileKind = FileKind::VaultSettings;
    const FORMAT_VERSION: u32 = VAULT_SETTINGS_FORMAT_VERSION;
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

/// Absolute path to `vaults/<id>/vault_settings.toml`.
pub fn vault_settings_path(vault_dir: impl AsRef<Path>) -> PathBuf {
    vault_dir.as_ref().join(VAULT_SETTINGS_FILE_NAME)
}

/// Load `vaults/<id>/vault_settings.toml` with the reader of Upriv's settings files
/// ([`crate::settings::tolerant`]): a key it does not know is ignored and a
/// value that does not read takes its default. A missing or empty
/// `[vault].id` reads as the folder's name, and a `display_name` whose id is
/// another one as the name [`name_of_id`] finds.
///
/// A folder whose name is no vault id, a missing file, one that does not
/// parse, and an id that names another folder are
/// [`UprivError::VaultSettingsInvalid`]: the vault list brings such a folder
/// back. A file a newer Upriv wrote is [`UprivError::FileTooNew`].
pub fn load_vault_settings(vault_dir: impl AsRef<Path>) -> Result<VaultSettings> {
    let vault_dir = vault_dir.as_ref();
    let path = vault_settings_path(vault_dir);
    let invalid = |detail: &str| UprivError::VaultSettingsInvalid {
        path: path.clone(),
        detail: detail.into(),
    };
    if !path.host_is_file() {
        return Err(invalid("missing vault_settings.toml"));
    }
    let dir_name = vault_dir
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    if !crate::paths::vault_id_is_valid(&dir_name) {
        return Err(invalid("the folder's name is no vault id"));
    }
    let mut settings = match read_toml_file::<VaultSettings>(&path, Some(&dir_name))? {
        FileRead::Read(settings) => settings,
        FileRead::Missing => return Err(invalid("missing vault_settings.toml")),
        FileRead::Unparsed(_) => return Err(invalid("vault_settings.toml does not parse")),
    };
    if settings.vault.id.trim().is_empty() {
        settings.vault.id = dir_name.clone();
    } else if !vault_id_matches_dir(&settings.vault.id, &dir_name) {
        return Err(invalid(&format!(
            "[vault].id ({}) must match directory name ({dir_name})",
            settings.vault.id
        )));
    }
    if settle_display_name(vault_dir, &mut settings) {
        let mut fixes = Fixes::default();
        fixes.fixed("vault.display_name");
        log_fixes(FileKind::VaultSettings, Some(&settings.vault.id), &fixes);
    }
    Ok(settings)
}

/// Strictly read-only read of `vaults/<id>/vault_settings.toml`. Never quarantines,
/// logs, or updates `too_new`. Returns `Ok(None)` when missing or unparsed and
/// `Err(FileTooNew)` when a newer Upriv wrote it.
pub(crate) fn load_vault_settings_readonly(vault_dir: &Path) -> Result<Option<VaultSettings>> {
    let path = vault_settings_path(vault_dir);
    if !path.host_is_file() {
        return Ok(None);
    }
    let dir_name = vault_dir
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut settings = match read_toml_readonly::<VaultSettings>(&path)? {
        FileRead::Read(settings) => settings,
        FileRead::Missing | FileRead::Unparsed(_) => return Ok(None),
    };
    if settings.vault.id.trim().is_empty() {
        settings.vault.id = dir_name.clone();
    } else if !vault_id_matches_dir(&settings.vault.id, &dir_name) {
        return Ok(None);
    }
    settle_display_name(vault_dir, &mut settings);
    Ok(Some(settings))
}

/// The name of the vault `id`, whose folder is `vault_dir`: the first of
/// `in_settings`, the one its last close recorded, and `folder_name` that is a
/// name of that id, or else the id itself.
pub(crate) fn name_of_id(
    vault_dir: &Path,
    id: &str,
    in_settings: &str,
    folder_name: &str,
) -> String {
    let name_of_id = |raw: &str| {
        normalize_and_validate_display_name(raw)
            .ok()
            .filter(|name| crate::paths::vault_id_of(name) == id)
    };
    name_of_id(in_settings)
        .or_else(|| name_of_id(&recorded_display_name(vault_dir)?))
        .or_else(|| name_of_id(folder_name))
        .unwrap_or_else(|| id.to_string())
}

/// Give `settings`, read from `vault_dir`, the name of its id. Whether that
/// took the place of a name the file holds.
fn settle_display_name(vault_dir: &Path, settings: &mut VaultSettings) -> bool {
    let vault = &mut settings.vault;
    let name = name_of_id(vault_dir, &vault.id, &vault.display_name, &vault.id);
    let held = std::mem::replace(&mut vault.display_name, name);
    let held = crate::paths::normalize_stored_name(&held);
    !held.is_empty() && held != vault.display_name
}

/// The name the vault's last close recorded in `persistence.json`, read as
/// JSON for that one key. The file is never quarantined here, and one a newer
/// Upriv wrote gives no name.
fn recorded_display_name(vault_dir: &Path) -> Option<String> {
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
    Some(record.get("display_name")?.as_str()?.to_string())
}

/// What a vault folder's `vault_settings.toml` holds, read with no check of
/// `[vault].id` against the folder's name.
#[derive(Debug)]
pub(crate) enum VaultSettingsFile {
    /// It reads.
    Parsed(Box<VaultSettings>),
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

/// Read `vaults/<id>/vault_settings.toml` of `vault_dir` as [`VaultSettingsFile`].
pub(crate) fn read_vault_settings_file(vault_dir: &Path) -> VaultSettingsFile {
    let path = vault_settings_path(vault_dir);
    match crate::host_fs::symlink_metadata(&path) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.host_is_file() => {
            return VaultSettingsFile::Unknown;
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return VaultSettingsFile::Absent
        }
        Err(_) => return VaultSettingsFile::Unknown,
    }
    let vault = vault_dir.file_name().map(|name| name.to_string_lossy());
    match read_toml_file::<VaultSettings>(&path, vault.as_deref()) {
        Ok(FileRead::Read(settings)) => VaultSettingsFile::Parsed(Box::new(settings)),
        Ok(FileRead::Missing) => VaultSettingsFile::Absent,
        Ok(FileRead::Unparsed(bytes)) => VaultSettingsFile::Invalid(bytes),
        Err(UprivError::FileTooNew { .. }) => VaultSettingsFile::TooNew,
        Err(_) => VaultSettingsFile::Unknown,
    }
}

/// The marks the text of a `vault_settings.toml` that does not parse still shows: a
/// line that, trimmed, starts with `[deleting]` or `[importing]`. The
/// defaults written in its place carry them, with their own defaults, so a
/// delete or an import cut in half is never forgotten.
pub(crate) fn marks_in_text(
    text: &str,
) -> (Option<VaultDeletingSection>, Option<VaultImportingSection>) {
    let mut deleting = None;
    let mut importing = None;
    for line in crate::settings::tolerant::structural_lines(text) {
        let line = line.trim_start();
        if line.starts_with("[deleting]") {
            deleting = Some(VaultDeletingSection::default());
        } else if line.starts_with("[importing]") {
            importing = Some(VaultImportingSection::default());
        }
    }
    (deleting, importing)
}

/// The `vault_settings.toml` written for a vault folder whose own is missing or does
/// not parse: `encrypted`, its unlocked folder off, every backup kept, every
/// other setting at its default.
pub(crate) fn default_recovered_settings(id: String, display_name: String) -> VaultSettings {
    let unlocked_folder = crate::folder_list::unlocked::VaultUnlockedFolder {
        when_encrypted: crate::folder_list::unlocked::EncryptedSwitch::Off,
        ..Default::default()
    };
    VaultSettings {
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

/// Read the text of a `vault_settings.toml` a file carries (a backup's, an export's)
/// as a vault's own is read. Its id and name are left as they are.
pub(crate) fn parse_carried_settings(bytes: &[u8], path: &Path) -> Result<VaultSettings> {
    match parse_carried_toml::<VaultSettings>(bytes)? {
        FileRead::Read(settings) => Ok(settings),
        FileRead::Missing | FileRead::Unparsed(_) => Err(UprivError::VaultSettingsInvalid {
            path: path.to_path_buf(),
            detail: "carried vault_settings.toml does not parse".into(),
        }),
    }
}

/// The name of a vault as Upriv keeps it. Refused when it is empty or too
/// long, holds a character some system refuses, or gives an id no vault may
/// have: an empty one, a Windows device name, or one of Upriv's own folders.
pub(crate) fn normalize_and_validate_display_name(raw: &str) -> Result<String> {
    let name = crate::paths::normalize_stored_name(raw);
    if name.is_empty() {
        return Err(UprivError::VaultSettingsInvalid {
            path: PathBuf::from(VAULT_SETTINGS_FILE_NAME),
            detail: "[vault].display_name is empty".into(),
        });
    }
    if crate::paths::display_name_exceeds_limit(&name) {
        return Err(UprivError::VaultSettingsInvalid {
            path: PathBuf::from(VAULT_SETTINGS_FILE_NAME),
            detail: format!(
                "[vault].display_name is too long (max {})",
                crate::paths::VAULT_NAME_MAX_LEN
            ),
        });
    }
    if name.ends_with('.') {
        return Err(UprivError::VaultSettingsInvalid {
            path: PathBuf::from(VAULT_SETTINGS_FILE_NAME),
            detail: "[vault].display_name cannot end with a space or period".into(),
        });
    }
    if name.contains(crate::paths::is_refused_in_a_name) {
        return Err(UprivError::VaultSettingsInvalid {
            path: PathBuf::from(VAULT_SETTINGS_FILE_NAME),
            detail: "[vault].display_name contains forbidden characters".into(),
        });
    }
    if !crate::paths::vault_id_is_valid(&crate::paths::vault_id_of(&name)) {
        return Err(UprivError::VaultSettingsInvalid {
            path: PathBuf::from(VAULT_SETTINGS_FILE_NAME),
            detail: "[vault].display_name gives an id no vault may have".into(),
        });
    }
    Ok(name)
}

/// Persist a full `vault_settings.toml`. Does not create the vault directory (parent
/// must exist). A file a newer Upriv wrote stays, and the save answers
/// [`UprivError::FileTooNew`].
pub fn save_vault_settings(vault_dir: impl AsRef<Path>, settings: &VaultSettings) -> Result<()> {
    let path = vault_settings_path(vault_dir);
    refuse_newer_toml(
        &path,
        FileKind::VaultSettings,
        VAULT_SETTINGS_FORMAT_VERSION,
    )?;
    let body = serialize_vault_settings_toml(settings)?;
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
        let mut settings = load_vault_settings(vault_dir)?;
        if settings.vault.hidden == hidden {
            return Ok(false);
        }
        settings.vault.hidden = hidden;
        save_vault_settings(vault_dir, &settings)?;
        Ok(true)
    })
}

/// The whole `vault_settings.toml` of a vault in the data folder.
pub fn serialize_vault_settings_toml(settings: &VaultSettings) -> Result<String> {
    settings_text(settings, SETTINGS_FILE_WARNING, Some(STORAGE_COMMENT))
}

/// The whole `vault_settings.toml` a copy of a vault carries: in a store `.zip`, a
/// backup, or a `.upriv-meta/`.
pub(crate) fn serialize_carried_settings_toml(settings: &VaultSettings) -> Result<String> {
    settings_text(settings, CARRIED_SETTINGS_WARNING, None)
}

fn settings_text(
    settings: &VaultSettings,
    warning: &str,
    storage_comment: Option<&str>,
) -> Result<String> {
    let mut settings = settings.clone();
    settings.vault.display_name = crate::paths::normalize_stored_name(&settings.vault.display_name);
    settings.auto_close.idle_minutes = types::clamp_idle_minutes(settings.auto_close.idle_minutes);
    settings.clipboard.clear_minutes =
        types::clamp_clipboard_clear_minutes(settings.clipboard.clear_minutes);
    settings.unlocked_folder.devices.store_paths()?;
    settings.backup.devices.store_paths()?;
    let body = settings_body(&settings, storage_comment).map_err(|error| {
        UprivError::VaultSettingsInvalid {
            path: PathBuf::from(VAULT_SETTINGS_FILE_NAME),
            detail: format!("serialize vault_settings.toml: {error}"),
        }
    })?;
    Ok(settings_file_text(
        VAULT_SETTINGS_TITLE,
        warning,
        VAULT_SETTINGS_FORMAT_VERSION,
        &body,
    ))
}

/// The file below its `format_version`.
fn settings_body(
    settings: &VaultSettings,
    storage_comment: Option<&str>,
) -> std::result::Result<String, toml::ser::Error> {
    let VaultSettings {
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
    } = settings;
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
        let crate::error::UprivError::VaultSettingsInvalid { detail, .. } = err else {
            panic!("expected VaultSettingsInvalid");
        };
        assert!(detail.contains(&format!("max {max}")));
    }

    #[test]
    fn loads_an_encrypted_vault() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = write_vault_dir(
            tmp.path(),
            &VaultSpec::encrypted("my-encrypted-notes", "My Encrypted Notes", 4),
        );
        let settings = load_vault_settings(&dir).expect("encrypted settings");
        assert_eq!(settings.id(), "my-encrypted-notes");
        assert_eq!(settings.display_name(), "My Encrypted Notes");
        assert_eq!(settings.storage_mode(), VaultStorageMode::Encrypted);
        assert_eq!(settings.vault.order, 4);
    }

    #[test]
    fn loads_a_plain_text_vault() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = write_vault_dir(
            tmp.path(),
            &VaultSpec::plain_text("plain-folder-demo", "Plain Folder Demo", 3),
        );
        let settings = load_vault_settings(&dir).expect("plain_text settings");
        assert_eq!(settings.storage_mode(), VaultStorageMode::PlainText);
    }

    #[test]
    fn missing_settings_are_invalid() {
        let dir = tempfile::tempdir().unwrap();
        let err = load_vault_settings(dir.path()).unwrap_err();
        assert!(matches!(err, UprivError::VaultSettingsInvalid { .. }));
    }

    #[test]
    fn rejects_id_mismatch_with_directory_name() {
        let root = tempfile::tempdir().unwrap();
        let vault_dir = root.path().join("folder-foo");
        crate::host_fs::create_dir_all(&vault_dir).unwrap();
        crate::host_fs::write(
            vault_dir.join("vault_settings.toml"),
            r#"
[vault]
id = "folder-bar"
display_name = "Mismatch"
"#,
        )
        .unwrap();
        let err = load_vault_settings(&vault_dir).unwrap_err();
        match err {
            UprivError::VaultSettingsInvalid { detail, .. } => {
                assert!(
                    detail.contains("must match directory name"),
                    "unexpected detail: {detail}"
                );
            }
            other => panic!("expected VaultSettingsInvalid, got {other:?}"),
        }
    }

    #[test]
    fn rejects_id_case_mismatch() {
        let root = tempfile::tempdir().unwrap();
        let vault_dir = root.path().join("Folder-Foo");
        crate::host_fs::create_dir_all(&vault_dir).unwrap();
        crate::host_fs::write(
            vault_dir.join("vault_settings.toml"),
            r#"
[vault]
id = "folder-foo"
display_name = "Case mismatch"
"#,
        )
        .unwrap();
        let err = load_vault_settings(&vault_dir).unwrap_err();
        assert!(matches!(err, UprivError::VaultSettingsInvalid { .. }));
    }

    #[test]
    fn a_missing_storage_section_reads_as_encrypted() {
        let settings: VaultSettings = toml::from_str(
            r#"
[vault]
id = "x"
display_name = "X"
"#,
        )
        .expect("minimal settings");
        assert_eq!(settings.storage, VaultStorage::default());
    }

    #[test]
    fn a_storage_value_upriv_does_not_know_reads_as_encrypted_and_the_rest_loads() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = write_vault_dir(tmp.path(), &VaultSpec::encrypted("notes", "Notes", 1));
        crate::host_fs::write(
            vault_settings_path(&dir),
            "[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\n\n[storage]\nmode = \"future_mode\"\nplain_files = \"whole\"\nlater = 1\n",
        )
        .unwrap();
        let settings = load_vault_settings(&dir).expect("the vault still loads");
        assert_eq!(settings.storage.mode, VaultStorageMode::Encrypted);
        assert_eq!(settings.storage.plain_files, VaultPlainFiles::Whole);
    }

    /// `raw` read as `vault_settings.toml` is read.
    fn parse(raw: &str) -> VaultSettings {
        match parse_carried_toml::<VaultSettings>(raw.as_bytes()).unwrap() {
            FileRead::Read(settings) => settings,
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
            default_recovered_settings("notes".into(), "Notes".into())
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
        crate::host_fs::write(vault_dir.join("vault_settings.toml"), original).unwrap();
        let settings = load_vault_settings(&vault_dir).unwrap();
        assert_eq!(settings.vault.display_name, "Notes");
        assert!(!settings.backup.enabled);
        let after = crate::host_fs::read_to_string(vault_dir.join("vault_settings.toml")).unwrap();
        assert_eq!(after, original);
        let saved = serialize_vault_settings_toml(&settings).unwrap();
        assert!(!saved.contains("not_a"), "{saved}");
    }

    #[test]
    fn a_load_leaves_settings_that_read_untouched() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("notes");
        crate::host_fs::create_dir_all(&vault_dir).unwrap();
        let original = "\
[vault]
id = \"notes\"
display_name = \"Notes\"
";
        let path = vault_dir.join("vault_settings.toml");
        crate::host_fs::write(&path, original).unwrap();
        load_vault_settings(&vault_dir).unwrap();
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
        let path = vault_dir.join("vault_settings.toml");
        crate::host_fs::write(&path, original).unwrap();
        let settings = load_vault_settings(&vault_dir).unwrap();
        assert!(settings.auto_close.enabled);
        assert_eq!(
            settings.auto_close.idle_minutes,
            VaultAutoCloseSection::default().idle_minutes
        );
        let saved = crate::host_fs::read_to_string(&path).unwrap();
        assert_eq!(saved, original);
    }

    #[test]
    fn settings_a_newer_upriv_wrote_are_too_new_and_stay() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("notes");
        crate::host_fs::create_dir_all(&vault_dir).unwrap();
        let original = "format_version = 2\n[vault]\nid = \"notes\"\n";
        let path = vault_dir.join("vault_settings.toml");
        crate::host_fs::write(&path, original).unwrap();
        assert!(matches!(
            load_vault_settings(&vault_dir),
            Err(UprivError::FileTooNew {
                file: FileKind::VaultSettings,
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
            vault_dir.join("vault_settings.toml"),
            "[auto_close]\nenabled = true\n",
        )
        .unwrap();
        let settings = load_vault_settings(&vault_dir).unwrap();
        assert_eq!(settings.vault.id, "notes");
        assert_eq!(settings.vault.display_name, "notes");
    }

    #[test]
    fn an_id_that_names_another_folder_does_not_load() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("notes");
        crate::host_fs::create_dir_all(&vault_dir).unwrap();
        crate::host_fs::write(
            vault_dir.join("vault_settings.toml"),
            "[vault]\nid = \"other\"\ndisplay_name = \"Other\"\n",
        )
        .unwrap();
        assert!(matches!(
            load_vault_settings(&vault_dir),
            Err(UprivError::VaultSettingsInvalid { .. })
        ));
    }

    #[test]
    fn broken_mark_headers_keep_their_marks_with_safe_defaults() {
        let settings =
            parse("[vault]\nid = 'notes'\n[deleting]x\noverwrite = 'none'\n[importing]x");
        assert_eq!(settings.vault.id, "notes");
        assert_eq!(settings.deleting, Some(VaultDeletingSection::default()));
        assert!(settings.importing.is_some());
    }

    #[test]
    fn a_mark_whose_value_is_not_a_table_still_marks_the_vault() {
        let settings = parse("deleting = 1\nimporting = \"yes\"\n[vault]\nid = \"notes\"\n");
        assert!(settings.deleting.is_some());
        assert!(settings.importing.is_some());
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
        let path = vault_dir.join("vault_settings.toml");
        crate::host_fs::write(&path, original).unwrap();
        let settings = load_vault_settings(&vault_dir).unwrap();
        assert_eq!(settings.auto_close.idle_minutes, types::IDLE_MINUTES_MAX);
        assert_eq!(crate::host_fs::read_to_string(&path).unwrap(), original);

        crate::host_fs::write(
            &path,
            original.replace("idle_minutes = 40000", "idle_minutes = 0"),
        )
        .unwrap();
        let raised = load_vault_settings(&vault_dir).unwrap();
        assert_eq!(raised.auto_close.idle_minutes, types::IDLE_MINUTES_MIN);
        assert!(crate::host_fs::read_to_string(&path)
            .unwrap()
            .contains("idle_minutes = 0"));
        let saved = serialize_vault_settings_toml(&raised).unwrap();
        assert!(saved.contains("idle_minutes = 1"));
    }

    #[test]
    fn missing_optional_sections_use_ts_defaults() {
        let settings: VaultSettings = toml::from_str(
            r#"
[vault]
id = "x"
display_name = "X"
"#,
        )
        .expect("minimal settings");
        assert!(settings.backup.enabled);
        assert_eq!(settings.backup.keep_last, 2);
        assert!(settings.backup.skip_unchanged);
        assert!(settings.backup.keep_current);
        assert!(!settings.auto_close.enabled);
        assert_eq!(settings.auto_close.idle_minutes, 15);
        assert_eq!(settings.auto_close.when_busy, AutoCloseWhenBusy::Wait);
        assert!(settings.clipboard.enabled);
        assert_eq!(
            settings.clipboard.clear_minutes,
            DEFAULT_CLIPBOARD_CLEAR_MINUTES
        );
        assert!(settings.seven_zip.encrypt_file_names);
        assert_eq!(settings.seven_zip.compression, SevenZipCompression::None);
        assert_eq!(
            settings.unlocked_folder.when_encrypted,
            crate::folder_list::unlocked::EncryptedSwitch::Inherit
        );
        assert!(settings.unlocked_folder.devices.is_empty());
        assert!(settings.backup.devices.is_empty());
        assert!(!settings.vault.hidden);
    }

    #[test]
    fn an_order_that_names_no_row_reads_as_the_lists_default() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = vault_dir_under_root(tmp.path());
        crate::host_fs::write(
            vault_dir.join("vault_settings.toml"),
            r#"
[vault]
id = "notes"
display_name = "Notes"
[unlocked_folder.devices.3e301fc022fc5185e12822bc2a251f64]
system = "linux"
order = [3]
next_number = 1
"#,
        )
        .unwrap();
        let settings = load_vault_settings(&vault_dir).unwrap();
        let group = settings.unlocked_folder.devices.0.values().next().unwrap();
        assert_eq!(
            group.order,
            [crate::folder_list::Choice::Fixed(
                crate::folder_list::unlocked::VaultUnlockedChoice::Inherit
            )]
        );
        assert_eq!(group.next_number, 1);
    }

    #[test]
    fn a_row_path_that_does_not_validate_still_loads() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = vault_dir_under_root(tmp.path());
        crate::host_fs::write(
            vault_dir.join("vault_settings.toml"),
            r#"
[vault]
id = "notes"
display_name = "Notes"
[backup.devices.3e301fc022fc5185e12822bc2a251f64]
system = "linux"
order = [1]
next_number = 2
[[backup.devices.3e301fc022fc5185e12822bc2a251f64.rows]]
number = 1
path = "relative/backups"
"#,
        )
        .unwrap();
        let settings = load_vault_settings(&vault_dir).expect("a row path never fails a load");
        let rows: Vec<_> = settings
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
        let settings = VaultSettings {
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
        let raw = serialize_vault_settings_toml(&settings).expect("serialize");
        assert!(
            raw.starts_with(&format!(
                "{VAULT_SETTINGS_TITLE}\n{SETTINGS_FILE_WARNING}\nformat_version = 1\n\n[vault]\n"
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
        crate::host_fs::write(vault_dir.join("vault_settings.toml"), &raw).unwrap();
        let loaded = load_vault_settings(&vault_dir).expect("reload");
        assert_eq!(loaded.deleting, settings.deleting);
        assert_eq!(loaded.importing, settings.importing);
        assert_eq!(loaded.backup, settings.backup);
        assert_eq!(loaded.unlocked_folder, settings.unlocked_folder);
        assert_eq!(loaded.security, settings.security);
        assert_eq!(loaded.auto_close, settings.auto_close);
        assert_eq!(loaded.clipboard, settings.clipboard);
        assert_eq!(loaded.file_manager, settings.file_manager);
        assert_eq!(loaded.seven_zip, settings.seven_zip);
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
        let settings = parse(
            "[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\n[deleting]\noverwrite = \"all\"\nidentity = \"not-a-uuid\"\n",
        );
        let deleting = settings.deleting.expect("the mark stays");
        assert_eq!(deleting.overwrite, crate::vault::DeleteMode::All);
        assert_eq!(deleting.identity, None);
    }

    /// The Overwriting setting reads as `keys` when it is absent or names a
    /// mode Upriv does not know, so the vault still loads.
    #[test]
    fn an_absent_or_unknown_overwrite_reads_as_keys() {
        for security in ["", "[security]\noverwrite = \"shred\"\n"] {
            let settings = parse(&format!(
                "[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\n{security}"
            ));
            assert_eq!(settings.security.overwrite, crate::vault::DeleteMode::Keys);
        }
        let settings = parse(
            "[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\n[security]\noverwrite = \"none\"\n",
        );
        assert_eq!(settings.security.overwrite, crate::vault::DeleteMode::None);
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
            let settings: VaultSettings = toml::from_str(&format!(
                "[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\n{security}"
            ))
            .unwrap();
            assert_eq!(settings.security.hide_sizes, hidden, "{security}");
        }
        assert!(VaultSecuritySection::default().hide_sizes);
    }

    #[test]
    fn hidden_true_parses_from_vault_section() {
        let settings: VaultSettings = toml::from_str(
            r#"
[vault]
id = "secret"
display_name = "Secret"
hidden = true
"#,
        )
        .expect("hidden vault settings");
        assert!(settings.vault.hidden);
    }
}
