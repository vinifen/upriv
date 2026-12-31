//! Which of the folders Upriv makes in rows a list of this device still names.
//!
//! Upriv removes such a folder once it is empty, and only while nothing leads
//! to it: a row keeps its folder, and the ID in it, which finds it again on
//! another drive letter or mount point.

use std::path::{Path, PathBuf};

use crate::device::this_device;
use crate::error::Result;
use crate::folder_list::backup::BackupPlace;
use crate::folder_list::folder_file::folder_id;
use crate::folder_list::unlocked::{UnlockedPlace, UnlockedRow};
use crate::paths::DataFolder;
use crate::settings::app_settings::read_app_settings_at;
use crate::settings::{known_vault_ids, load_vault_settings, VaultSettings};

/// The folder Upriv makes in a row, with the ID the row keeps of it.
type Named = (PathBuf, Option<String>);

/// The folders of one kind that this device's rows name, in the app's list
/// and in every vault's.
#[derive(Clone, Debug)]
pub(crate) struct NamedFolders {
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
            for settings in vaults_but(root, None)? {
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
            folders: read().ok(),
        }
    }

    /// The backups folders the rows name, but for those of the vault
    /// `leaving`, whose delete takes its lists away.
    pub(super) fn backups(root: &DataFolder, leaving: &str) -> Self {
        let device = this_device();
        let read = || -> Result<Vec<Named>> {
            let app = read_app_settings_at(root.root())?;
            let mut rows = app.backup_folders.devices.rows_here(device).to_vec();
            for settings in vaults_but(root, Some(leaving))? {
                rows.extend_from_slice(settings.backup.devices.rows_here(device));
            }
            let named = rows.into_iter().filter_map(|row| {
                let id = row.id.clone();
                Some((BackupPlace::AppRow(row).upriv_folder()?, id))
            });
            Ok(named.collect())
        };
        Self {
            folders: read().ok(),
        }
    }

    /// No backups folder: the lists go too.
    pub(super) fn no_backups() -> Self {
        Self {
            folders: Some(Vec::new()),
        }
    }

    /// Whether a row leads to `upriv_folder`: by its path, or by the ID in it.
    pub(super) fn hold(&self, upriv_folder: &Path) -> bool {
        let Some(folders) = &self.folders else {
            return true;
        };
        let id = folder_id(upriv_folder).ok().flatten();
        folders
            .iter()
            .any(|(path, kept)| path == upriv_folder || (id.is_some() && *kept == id))
    }
}

/// The settings of every vault but `leaving`.
fn vaults_but(root: &DataFolder, leaving: Option<&str>) -> Result<Vec<VaultSettings>> {
    known_vault_ids(root)?
        .iter()
        .filter(|id| leaving != Some(id.as_str()))
        .map(|id| load_vault_settings(root.vault_dir(id)?))
        .collect()
}
