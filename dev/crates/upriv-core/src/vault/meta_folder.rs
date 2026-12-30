//! `.upriv-meta/` of a `.7z` or a plain-text `.zip`: the folder its package
//! keeps beside the vault folder, so the vault folder holds the vault's own
//! files and nothing else (`super::package`). A backup keeps its
//! `upriv-backup.json` there (`super::backup_meta`).
//!
//! An export writes it only when a toggle asks for what it carries: the
//! settings, `vault_settings.toml` (the same bytes a store zip carries, without device folder lists) with
//! `export.json` (the unlock effort of the vault's header,
//! `{"format_version":1,"unlock_effort":{"memory_mib":<n>,"passes":<n>}}`),
//! and `.upriv-workspace.json` (the file manager workspace, under the name it
//! has in the vault), with a `README.md` that explains the folder. Importing
//! works with any of these missing. The settings and the effort reach the new
//! vault through the create wizard, the workspace goes back to
//! `.upriv-workspace.json`, and the folder itself is never stored.

use std::io::Read;
use std::path::Path;

use zeroize::Zeroizing;

use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::settings::tolerant::{FileKind, Version};
use crate::settings::too_new::log_met;
use crate::store::{
    probe_kdf_cost, read_logical_file, KdfCost, VaultIndex, INTERNAL_WORKSPACE_FILE, META_DIR,
    VAULT_FS_MAX_INLINE_BYTES,
};

use super::carried_settings::{
    parse_carried_vault_settings, snapshot_settings_bytes, CarriedVaultSettings,
};
use super::fs::fs_write_file;
use super::seven_zip_pack::LogicalSource;
use super::welcome::{seal_welcome_if_absent, VaultWelcome};
use crate::settings::VAULT_SETTINGS_FILE_NAME;

const EFFORT_FILE: &str = "export.json";
const README_FILE: &str = "README.md";
const README_TEXT: &str = include_str!("META-FOLDER-README.md");

/// The `format_version` of `export.json`.
const EXPORT_META_FORMAT_VERSION: u32 = 1;

/// Far above any real `vault_settings.toml`. Only this much of a carried one is read.
pub(super) const SETTINGS_MAX_BYTES: u64 = 1024 * 1024;

/// Far above any real `export.json`.
const EFFORT_MAX_BYTES: u64 = 4096;

/// `export.json`: the unlock effort of the vault an export came from.
#[derive(serde::Serialize)]
struct ExportedEffort {
    format_version: u32,
    unlock_effort: UnlockEffort,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct UnlockEffort {
    memory_mib: u32,
    passes: u32,
}

/// What an export puts in `.upriv-meta/` beside the vault folder.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ExportInclude {
    pub workspace: bool,
    pub settings: bool,
}

/// One file of `.upriv-meta/`, held in RAM until it is packed.
pub(crate) struct MetaFile {
    name: &'static str,
    pub(crate) bytes: Zeroizing<Vec<u8>>,
}

impl MetaFile {
    /// Its path from the package folder (`Package::beside`).
    pub(crate) fn path(&self) -> String {
        format!("{META_DIR}/{}", self.name)
    }
}

/// The files `include` asks for, the effort and the settings first: a `.7z`
/// password test reads only as far as the settings, and the effort on its
/// way there. Empty when there is nothing to carry, so the export holds the
/// vault's files and no folder.
pub(crate) fn meta_folder_files(
    vault_dir: &Path,
    source: LogicalSource<'_>,
    index: &VaultIndex,
    include: ExportInclude,
) -> Result<Vec<MetaFile>> {
    let mut files = Vec::new();
    if include.settings {
        // A header whose effort does not read leaves the new vault the
        // wizard's default.
        if let Some(cost) = probe_kdf_cost(source.store_dir) {
            files.push(MetaFile {
                name: EFFORT_FILE,
                bytes: Zeroizing::new(effort_file_bytes(cost)),
            });
        }
        files.push(MetaFile {
            name: VAULT_SETTINGS_FILE_NAME,
            bytes: Zeroizing::new(snapshot_settings_bytes(vault_dir)?),
        });
    }
    if include.workspace && index.find(INTERNAL_WORKSPACE_FILE).is_some() {
        let read = read_logical_file(
            source.store_dir,
            source.keys,
            index,
            INTERNAL_WORKSPACE_FILE,
        );
        match read.map(Zeroizing::new) {
            Ok(layout) if !layout.is_empty() => files.push(MetaFile {
                name: INTERNAL_WORKSPACE_FILE,
                bytes: layout,
            }),
            // A layout that cannot be read stays out: it is not vault data.
            Ok(_) | Err(UprivError::VaultFileUnreadable { .. }) => {}
            Err(error) => return Err(error),
        }
    }
    if !files.is_empty() {
        files.push(MetaFile {
            name: README_FILE,
            bytes: Zeroizing::new(README_TEXT.as_bytes().to_vec()),
        });
    }
    Ok(files)
}

/// The bytes of `export.json` for the unlock effort `cost`.
fn effort_file_bytes(cost: KdfCost) -> Vec<u8> {
    let effort = ExportedEffort {
        format_version: EXPORT_META_FORMAT_VERSION,
        unlock_effort: UnlockEffort {
            memory_mib: cost.memory_mib(),
            passes: cost.passes(),
        },
    };
    serde_json::to_vec(&effort).unwrap_or_default()
}

/// A file of `.upriv-meta/`, as an import reads it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MetaMember {
    Settings,
    /// `export.json`, the unlock effort.
    Effort,
    Workspace,
    /// The `README.md`, or a file this app does not read.
    Other,
}

/// What `name`, a path under `.upriv-meta/` (`Package::meta`), is.
pub(crate) fn meta_member(name: &str) -> MetaMember {
    match name {
        VAULT_SETTINGS_FILE_NAME => MetaMember::Settings,
        EFFORT_FILE => MetaMember::Effort,
        INTERNAL_WORKSPACE_FILE => MetaMember::Workspace,
        _ => MetaMember::Other,
    }
}

/// Up to `cap` bytes of `reader`, read to its end so a checksum behind it is
/// verified. `None` when it holds more; nothing past `cap` is kept.
fn read_capped(reader: &mut dyn Read, cap: u64) -> std::io::Result<Option<Zeroizing<Vec<u8>>>> {
    let mut bytes = Zeroizing::new(Vec::new());
    (&mut *reader).take(cap + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > cap {
        std::io::copy(reader, &mut std::io::sink())?;
        return Ok(None);
    }
    Ok(Some(bytes))
}

/// The settings a carried `vault_settings.toml` holds. One that cannot be read counts
/// as missing, and one a newer Upriv wrote is not used: the wizard then shows
/// its own defaults.
pub(crate) fn read_carried_settings(reader: &mut dyn Read) -> std::io::Result<CarriedSettings> {
    let Some(bytes) = read_capped(reader, SETTINGS_MAX_BYTES)? else {
        log_event(LogLevel::Warn, "import_settings_unreadable", &[]);
        return Ok(CarriedSettings::None);
    };
    match parse_carried_vault_settings(&bytes) {
        Ok(settings) => Ok(CarriedSettings::Read(Box::new(settings))),
        Err(UprivError::FileTooNew { format_version, .. }) => {
            log_met(FileKind::CarriedSettings, None, format_version);
            Ok(CarriedSettings::TooNew)
        }
        Err(_) => {
            log_event(LogLevel::Warn, "import_settings_unreadable", &[]);
            Ok(CarriedSettings::None)
        }
    }
}

/// A carried `vault_settings.toml`, as an import reads it.
#[derive(Debug, Clone, Default, PartialEq)]
pub enum CarriedSettings {
    /// None is carried, or the one carried does not read.
    #[default]
    None,
    /// A newer Upriv wrote it, so it is not used: the vault takes the
    /// wizard's settings.
    TooNew,
    Read(Box<CarriedVaultSettings>),
}

impl CarriedSettings {
    /// The settings, when they read.
    pub fn read(&self) -> Option<&CarriedVaultSettings> {
        match self {
            Self::Read(settings) => Some(settings.as_ref()),
            Self::None | Self::TooNew => None,
        }
    }

    /// True when a newer Upriv wrote them.
    pub fn too_new(&self) -> bool {
        matches!(self, Self::TooNew)
    }

    /// The vault's name they hold, as the person typed it.
    pub(crate) fn vault_name(&self) -> Option<&str> {
        self.read()
            .map(|carried| carried.settings.vault.display_name.as_str())
    }

    /// The settings with the effort read beside them. No settings carry no
    /// effort.
    pub(crate) fn with_effort(self, kdf: Option<KdfCost>) -> Self {
        match self {
            Self::Read(mut carried) => {
                carried.kdf = kdf;
                Self::Read(carried)
            }
            other => other,
        }
    }
}

/// The unlock effort a carried `export.json` names. Its
/// `format_version` reads first: missing is 1, and any other value but 1
/// names none, as a file that does not read, or one naming an effort Upriv
/// does not open with: the wizard then shows its default.
pub(crate) fn read_carried_effort(reader: &mut dyn Read) -> std::io::Result<Option<KdfCost>> {
    let Some(bytes) = read_capped(reader, EFFORT_MAX_BYTES)? else {
        return Ok(None);
    };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return Ok(None);
    };
    match Version::of_json(&value, EXPORT_META_FORMAT_VERSION) {
        Version::Readable => {}
        Version::TooNew(format_version) => {
            log_met(FileKind::ExportMeta, None, format_version);
            return Ok(None);
        }
        Version::Unreadable => return Ok(None),
    }
    Ok(value
        .get("unlock_effort")
        .and_then(|effort| serde_json::from_value::<UnlockEffort>(effort.clone()).ok())
        .and_then(|effort| KdfCost::new(effort.memory_mib, effort.passes)))
}

/// A carried layout, if it fits a file the session can write. `None` starts the
/// new vault with a clean layout.
pub(crate) fn read_carried_layout(
    reader: &mut dyn Read,
) -> std::io::Result<Option<Zeroizing<Vec<u8>>>> {
    Ok(read_capped(reader, VAULT_FS_MAX_INLINE_BYTES)?.filter(|bytes| !bytes.is_empty()))
}

/// What a new vault takes from an import besides the archive's files.
#[derive(Debug, Clone, Copy, Default)]
pub struct ImportExtras<'a> {
    /// Added when the archive has no `README.md` and no layout was kept.
    pub welcome: Option<VaultWelcome<'a>>,
    /// Keep the file-manager layout the archive carries.
    pub keep_workspace: bool,
}

impl ImportExtras<'_> {
    /// Refuse a welcome over its cap before a vault exists.
    pub(crate) fn check(&self) -> Result<()> {
        if let Some(welcome) = self.welcome {
            welcome.files()?;
        }
        Ok(())
    }

    /// After an import sealed its files: the layout it kept, or the welcome
    /// note. A kept layout is the person's own, so no welcome goes over it.
    pub(crate) fn seal(
        &self,
        root: &DataFolder,
        vault_id: &str,
        layout: Option<Zeroizing<Vec<u8>>>,
    ) -> Result<()> {
        if let Some(layout) = layout {
            let path = format!("/{INTERNAL_WORKSPACE_FILE}");
            fs_write_file(root, vault_id, &path, &layout)?;
        } else if let Some(welcome) = self.welcome {
            seal_welcome_if_absent(root, vault_id, welcome)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_two_files_at_its_top_are_read() {
        assert_eq!(meta_member("vault_settings.toml"), MetaMember::Settings);
        assert_eq!(meta_member(".upriv-workspace.json"), MetaMember::Workspace);
        assert_eq!(meta_member("export.json"), MetaMember::Effort);
        assert_eq!(meta_member("workspace.json"), MetaMember::Other);
        assert_eq!(meta_member("README.md"), MetaMember::Other);
        assert_eq!(meta_member("extra/vault_settings.toml"), MetaMember::Other);
    }

    #[test]
    fn a_read_stops_keeping_bytes_past_the_cap_but_reaches_the_end() {
        let mut exact: &[u8] = b"abc";
        assert_eq!(
            read_capped(&mut exact, 3).unwrap().unwrap().as_slice(),
            b"abc"
        );
        let mut over: &[u8] = b"abcd";
        assert!(read_capped(&mut over, 3).unwrap().is_none());
        assert!(over.is_empty());
    }

    #[test]
    fn carried_settings_that_cannot_be_read_count_as_missing() {
        let mut broken: &[u8] = b"not = [valid";
        assert_eq!(
            read_carried_settings(&mut broken).unwrap(),
            CarriedSettings::None
        );
        let mut settings: &[u8] = b"[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\n";
        let parsed = read_carried_settings(&mut settings).unwrap();
        assert_eq!(parsed.read().unwrap().settings.vault.display_name, "Notes");
    }

    /// A missing or invalid number reads as 1, and a newer file stays unused.
    #[test]
    fn carried_settings_follow_their_format_version() {
        let body = "[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\n";
        let read = |text: String| read_carried_settings(&mut text.as_bytes()).unwrap();
        assert!(read(body.to_string()).read().is_some());
        assert!(read(format!("format_version = 1\n{body}")).read().is_some());
        assert_eq!(
            read(format!("format_version = 2\n{body}")),
            CarriedSettings::TooNew
        );
        assert!(read(format!("format_version = \"x\"\n{body}"))
            .read()
            .is_some());
    }

    #[test]
    fn the_effort_file_names_the_effort_it_was_written_with() {
        let cost = KdfCost::new(2402, 27).unwrap();
        let bytes = effort_file_bytes(cost);
        assert_eq!(
            bytes,
            br#"{"format_version":1,"unlock_effort":{"memory_mib":2402,"passes":27}}"#
        );
        assert_eq!(
            read_carried_effort(&mut bytes.as_slice()).unwrap(),
            Some(cost)
        );
        let unnumbered = br#"{"unlock_effort":{"memory_mib":256,"passes":8}}"#;
        assert_eq!(
            read_carried_effort(&mut unnumbered.as_slice()).unwrap(),
            KdfCost::new(256, 8),
            "no number reads as 1"
        );
        let extra =
            br#"{"format_version":1,"unlock_effort":{"memory_mib":256,"passes":8},"note":1}"#;
        assert_eq!(
            read_carried_effort(&mut extra.as_slice()).unwrap(),
            KdfCost::new(256, 8),
            "a key this app does not know is ignored"
        );
    }

    /// An effort that does not read, from a newer Upriv, or that Upriv does
    /// not open with names none: the wizard shows its default.
    #[test]
    fn an_effort_file_that_does_not_read_names_none() {
        for text in [
            &b""[..],
            b"not json",
            br#"{"format_version":2,"unlock_effort":{"memory_mib":256,"passes":8}}"#,
            br#"{"format_version":"1","unlock_effort":{"memory_mib":256,"passes":8}}"#,
            br#"{"format_version":1,"unlock_effort":{"memory_mib":31,"passes":8}}"#,
            br#"{"format_version":1,"unlock_effort":{"memory_mib":256,"passes":65}}"#,
            br#"{"format_version":1,"unlock_effort":{"memory_mib":256}}"#,
            br#"{"format_version":1,"unlock_effort":{"memory_mib":1.5,"passes":8}}"#,
        ] {
            let mut reader = text;
            assert_eq!(
                read_carried_effort(&mut reader).unwrap(),
                None,
                "{}",
                String::from_utf8_lossy(text)
            );
        }
        let big = vec![b' '; EFFORT_MAX_BYTES as usize + 1];
        assert_eq!(read_carried_effort(&mut big.as_slice()).unwrap(), None);
    }

    #[test]
    fn an_empty_layout_is_not_carried() {
        let mut empty: &[u8] = b"";
        assert!(read_carried_layout(&mut empty).unwrap().is_none());
    }
}
