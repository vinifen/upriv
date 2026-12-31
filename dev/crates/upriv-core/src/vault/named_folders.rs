//! Which of the folders Upriv makes in rows a list of this device still names.
//!
//! Upriv removes such a folder once it is empty, and only while nothing leads
//! to it: a row keeps its folder, and the ID in it, which finds it again on
//! another drive letter or mount point.

use std::path::{Path, PathBuf};

use crate::device::this_device;
use crate::error::Result;
use crate::folder_list::backup::BackupPlace;
use crate::folder_list::folder_id::{folder_id, IdFile};
use crate::folder_list::unlocked::{UnlockedPlace, UnlockedRow};
use crate::paths::DataFolder;
use crate::settings::app_settings::read_app_settings_at;
use crate::settings::{known_vault_ids, load_vault_settings, VaultSettings};

use super::backup_folder::backup_folder_id;

/// The folder Upriv makes in a row, with the ID the row keeps of it.
type Named = (PathBuf, Option<String>);

/// The folders of one kind that this device's rows name, in the app's list
/// and in every vault's.
#[derive(Clone, Debug)]
pub(crate) struct NamedFolders {
    kind: IdFile,
    /// `None` when some settings did not read: a row of theirs may name any
    /// folder.
    folders: Option<Vec<Named>>,
}

impl NamedFolders {
    /// The `upriv-unlocked` folders the rows name.
    pub(super) fn unlocked(root: &DataFolder) -> Self {
        let device = this_device();
        let read = || -> Result<Vec<Named>> {
            let app = read_app_settings_at(root.root())?;
            let mut rows = app.unlocked_folders.devices.rows_here(device).to_vec();
            for (_, settings) in vaults_but(root, None)? {
                rows.extend_from_slice(settings.unlocked_folder.devices.rows_here(device));
            }
            let named = rows.into_iter().map(|row| {
                let id = row.id.clone();
                let place = UnlockedPlace::AppRow(UnlockedRow::new(row, None));
                (place.upriv_folder(root.root()), id)
            });
            Ok(named.collect())
        };
        Self {
            kind: IdFile::Unlocked,
            folders: read().ok(),
        }
    }

    /// The backups folders the rows name, but for those of the vault
    /// `leaving`, whose delete takes its lists away.
    pub(super) fn backups(root: &DataFolder, leaving: &str) -> Self {
        let device = this_device();
        let read = || -> Result<Vec<Named>> {
            let app = read_app_settings_at(root.root())?;
            let rows = app.backup_folders.devices.rows_here(device).iter();
            // An app row's folder is the same for every vault.
            let mut places: Vec<_> = rows
                .map(|row| (BackupPlace::AppRow(row.clone()), String::new()))
                .collect();
            for (vault_dir, settings) in vaults_but(root, Some(leaving))? {
                let folder_id = backup_folder_id(&vault_dir, &settings.vault.id);
                let rows = settings.backup.devices.rows_here(device).iter();
                places.extend(
                    rows.map(|row| (BackupPlace::VaultRow(row.clone()), folder_id.clone())),
                );
            }
            let named = places.iter().filter_map(|(place, folder_id)| {
                Some((place.upriv_folder(folder_id)?, place.row()?.id.clone()))
            });
            Ok(named.collect())
        };
        Self {
            kind: IdFile::Backups,
            folders: read().ok(),
        }
    }

    /// No backups folder: the lists go too.
    pub(super) fn no_backups() -> Self {
        Self {
            kind: IdFile::Backups,
            folders: Some(Vec::new()),
        }
    }

    /// Whether a row leads to `upriv_folder`: by its path, or by the ID in it.
    pub(super) fn hold(&self, upriv_folder: &Path) -> bool {
        let Some(folders) = &self.folders else {
            return true;
        };
        let id = folder_id(upriv_folder, self.kind).ok().flatten();
        folders
            .iter()
            .any(|(path, kept)| path == upriv_folder || (id.is_some() && *kept == id))
    }
}

/// The folder and the settings of every vault but `leaving`.
fn vaults_but(root: &DataFolder, leaving: Option<&str>) -> Result<Vec<(PathBuf, VaultSettings)>> {
    known_vault_ids(root)?
        .iter()
        .filter(|id| leaving != Some(id.as_str()))
        .map(|id| {
            let vault_dir = root.vault_dir(id)?;
            let settings = load_vault_settings(&vault_dir)?;
            Ok((vault_dir, settings))
        })
        .collect()
}
