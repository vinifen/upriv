//! What the create wizard is told about a chosen archive or folder before a
//! vault is made from it: whether it holds a vault, and what it carries for
//! the new one.

use std::cell::Cell;
use std::io::{Read, Seek};

use zip::ZipArchive;

use crate::error::Result;
use crate::paths::DataFolder;
use crate::session::{Job, JobKind};

use super::archive_import::{zip_error, NotedSource};
use super::files_zip::probe_files_zip;
use super::folder_vault::{look_into, ChosenFolder};
use super::found_vault::{in_zip, Found};
use super::import::ChosenZip;
use super::meta_folder::{read_carried_settings, CarriedSettings, SETTINGS_MAX_BYTES};
use super::os_import::ChosenItem;
use super::package::imported_vault_name;
use super::vault_source::{header_effort, VaultSource, ZipVault};
use super::zip_io::buffered_zip_reader;
use crate::settings::VAULT_SETTINGS_FILE_NAME;

/// What was chosen is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportProbeKind {
    /// A vault, which comes in as it is and keeps its password.
    Store,
    /// A `.zip` of files that go into a new vault.
    FilesZip,
    /// A `.7z`, whose files go into a new vault.
    SevenZip,
    /// A folder of files that go into a new vault.
    Folder,
}

impl ImportProbeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Store => "store",
            Self::FilesZip => "files_zip",
            Self::SevenZip => "seven_zip",
            Self::Folder => "folder",
        }
    }
}

/// Why files that hold a vault go in as files.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportNote {
    SeveralVaults,
    /// It holds a data folder, whose vaults open from the Data folder window.
    DataFolder,
    /// A `.7z` is read as files only: extracted, its folder is a vault.
    VaultIn7z,
}

impl ImportNote {
    /// Why what `found` says goes in as files, whatever holds it. `None` for
    /// one vault, and for files that hold none.
    pub(super) fn of(found: &Found) -> Option<Self> {
        match found {
            Found::SeveralVaults => Some(Self::SeveralVaults),
            Found::DataFolder => Some(Self::DataFolder),
            Found::Vault(_) | Found::Files => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::SeveralVaults => "several_vaults",
            Self::DataFolder => "data_folder",
            Self::VaultIn7z => "vault_in_7z",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ImportProbe {
    pub kind: ImportProbeKind,
    /// The settings it carries, with the unlock effort beside them. Settings
    /// that do not read count as missing.
    pub settings: CarriedSettings,
    /// The name the new vault takes: the one its settings hold, as the person
    /// typed it, or else the vault's folder (`super::package`). `None` when
    /// it shows neither.
    pub vault_name: Option<String>,
    /// A `.zip` of files carries a file manager layout.
    pub workspace: bool,
    /// The backups a vault brings.
    pub backups: usize,
    /// The files and folders chosen with a vault that are not the vault's.
    pub other_items: usize,
    pub note: Option<ImportNote>,
}

impl ImportProbe {
    /// A `kind` that carries nothing.
    pub(super) fn of(kind: ImportProbeKind) -> Self {
        Self {
            kind,
            settings: CarriedSettings::None,
            vault_name: None,
            workspace: false,
            backups: 0,
            other_items: 0,
            note: None,
        }
    }

    /// The vault in `source`. `FileTooNew` when its header is a newer
    /// Upriv's: no vault is made from it.
    fn of_vault<S: VaultSource>(source: &mut S) -> Result<Self> {
        let effort = header_effort(source)?;
        let settings = source
            .read_small(VAULT_SETTINGS_FILE_NAME, SETTINGS_MAX_BYTES)
            .and_then(|bytes| read_carried_settings(&mut bytes.as_slice()).ok())
            .unwrap_or_default()
            .with_effort(effort);
        let backups = source.count_backups();
        let found = source.found();
        Ok(Self {
            vault_name: imported_vault_name(settings.vault_name(), found.folder_name()),
            settings,
            backups,
            other_items: found.other_items,
            ..Self::of(ImportProbeKind::Store)
        })
    }
}

/// Examine the `.zip` that `source` names, a path or a backup's locator
/// (`super::import::parse_backup_import_path`). Reads its list of files, and
/// of its files only what it carries about the vault. A `.zip` of files none
/// of which can be read is refused.
pub fn probe_import_zip(root: &DataFolder, source: &str) -> Result<ImportProbe> {
    let chosen = ChosenZip::open(root, source)?;
    probe_zip(buffered_zip_reader(chosen.file)?, chosen.len)
}

/// Examine the folder `chosen`, as the job `job_id`: what it holds
/// ([`look_into`]), and what its vault carries.
pub fn probe_import_folder(chosen: ChosenItem<'_>, job_id: &str) -> Result<ImportProbe> {
    Job::run(job_id, JobKind::ImportProbe, None, |job| {
        match look_into(chosen, job)? {
            ChosenFolder::Vault(mut vault) => ImportProbe::of_vault(&mut vault),
            ChosenFolder::Files(note) => Ok(ImportProbe {
                note,
                ..ImportProbe::of(ImportProbeKind::Folder)
            }),
        }
    })
}

/// [`probe_import_zip`] of a `.zip` in memory.
#[cfg(test)]
pub(super) fn probe_import_zip_bytes(zip_bytes: &[u8]) -> Result<ImportProbe> {
    probe_zip(std::io::Cursor::new(zip_bytes), zip_bytes.len() as u64)
}

pub(super) fn probe_zip<R: Read + Seek>(reader: R, packed: u64) -> Result<ImportProbe> {
    let source_failed = Cell::new(false);
    let mut archive = ZipArchive::new(NotedSource::new(reader, &source_failed))
        .map_err(|error| zip_error(error, &source_failed))?;
    match in_zip(&archive) {
        Found::Vault(found) => {
            ImportProbe::of_vault(&mut ZipVault::new(archive, &source_failed, found, packed))
        }
        found => Ok(ImportProbe {
            note: ImportNote::of(&found),
            ..probe_files_zip(&mut archive, &source_failed)?
        }),
    }
}
