//! Which folders hold a vault's backups, or will: what its record and this
//! device's lists say, with no drive asked. Each folder is then asked by
//! itself ([`super::listing`]), so one that does not answer holds up no other.

use super::super::backup_folder::{kept_names, InUse};
use super::*;
use std::collections::HashMap;

/// A folder of a vault's backups.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupFolder {
    /// Names it in backup keys: `data`, a reference of the vault's record, or
    /// the row of a folder that record does not name ([`BackupPlace::key`]).
    pub folder: String,
    /// Where its record, or its list, says it is.
    #[serde(serialize_with = "crate::host_fs::serialize_path")]
    pub path: PathBuf,
    /// The name the lists keep for it; empty when it has none.
    pub name: String,
    /// The device that writes there; none for the default folder.
    pub device: Option<BackupFolderDevice>,
    /// The vault's record names a zip there, or a delete that did not finish.
    pub recorded: bool,
}

/// The device that wrote a folder's zips: its ID
/// ([`crate::device::ThisDevice::record_key`]) and its system, from which
/// the UI names it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BackupFolderDevice {
    pub id: String,
    pub system: DeviceSystem,
}

impl BackupFolderDevice {
    fn this() -> Self {
        Self {
            id: this_device().record_key(),
            system: this_device().system,
        }
    }

    fn of(folder: &BackupFolderRef) -> Self {
        Self {
            id: folder.device.clone(),
            system: folder.system,
        }
    }
}

/// The answer of [`backup_folders`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupFolders {
    /// The one this device used last, the default folder, the others the
    /// vault's record names, then the rest of this device's lists. Each folder
    /// once.
    pub folders: Vec<BackupFolder>,
    /// The folders of this device's lists, in the order a backup tries them,
    /// by [`BackupFolder::folder`].
    pub order: Vec<String>,
}

/// `backup_folders`: the folders of a vault's backups. No drive is asked.
pub fn backup_folders(root: &DataFolder, vault_id: &str) -> Result<BackupFolders> {
    let vault_dir = vault_here(root, vault_id)?;
    let saved = load_vault_persistence(&vault_dir)?;
    let known = KnownFolders::of(root, vault_id, &vault_dir, saved.as_ref());
    Ok(BackupFolders {
        folders: known.folders,
        order: known.order,
    })
}

/// The folder the next backup goes to, by [`BackupFolder::folder`], and
/// whether it can take one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BackupFolderInUse {
    pub folder: String,
    pub status: FolderState,
}

/// `backup_folder_in_use`: the first folder of this device's lists that can
/// take a backup of the vault now, or the first of them while none can.
pub fn backup_folder_in_use(root: &DataFolder, vault_id: &str) -> Result<BackupFolderInUse> {
    let vault_dir = vault_here(root, vault_id)?;
    let saved = load_vault_persistence(&vault_dir)?;
    let known = KnownFolders::of(root, vault_id, &vault_dir, saved.as_ref());
    let in_use = ask_in_use(root, vault_id, &vault_dir);
    Ok(BackupFolderInUse {
        folder: known.key_of(&in_use.target),
        status: in_use.state,
    })
}

pub(super) fn ask_in_use(root: &DataFolder, vault_id: &str, vault_dir: &Path) -> InUse {
    folder_in_use(
        root,
        vault_id,
        vault_dir,
        FOLDER_STATUS_CHECK_LIMIT,
        &|| false,
    )
}

/// The folder of the vault `vault_id`, which is there.
pub(super) fn vault_here(root: &DataFolder, vault_id: &str) -> Result<PathBuf> {
    let vault_dir = root.vault_dir(vault_id)?;
    if vault_dir.host_is_dir() {
        Ok(vault_dir)
    } else {
        Err(UprivError::VaultNotFound(vault_dir))
    }
}

/// The folders of a vault's backups, with the choices of this device's lists
/// that lead to them.
pub(super) struct KnownFolders {
    chain: Vec<BackupTarget>,
    /// The key of each of `chain`'s folders.
    order: Vec<String>,
    pub(super) folders: Vec<BackupFolder>,
}

impl KnownFolders {
    pub(super) fn of(
        root: &DataFolder,
        vault_id: &str,
        vault_dir: &Path,
        saved: Option<&VaultPersistence>,
    ) -> Self {
        let chain = targets(root, vault_id, vault_dir);
        let listed: Vec<BackupFolder> = chain
            .iter()
            .map(|target| listed_folder(target, saved))
            .collect();
        let names = kept_names(root, vault_dir);
        let recorded = saved.iter().flat_map(|saved| &saved.backup_folders);
        let recorded = recorded.map(|folder| {
            let mut listed = listed.iter();
            let listed = listed.find(|listed| listed.folder == folder.reference);
            listed
                .cloned()
                .unwrap_or_else(|| recorded_folder(folder, &names))
        });
        let default = listed
            .iter()
            .filter(|folder| folder.folder == DEFAULT_FOLDER_REF);
        let used_last = listed.iter().skip(used_last(&chain, saved)).take(1);
        let mut folders: Vec<BackupFolder> = Vec::new();
        for folder in used_last
            .chain(default)
            .cloned()
            .chain(recorded)
            .chain(listed.iter().cloned())
        {
            if !folders.iter().any(|kept| is_same(kept, &folder)) {
                folders.push(folder);
            }
        }
        let key_kept = |folder: &BackupFolder| {
            let kept = folders.iter().find(|kept| is_same(kept, folder));
            kept.unwrap_or(folder).folder.clone()
        };
        let order = listed.iter().map(key_kept).collect();
        Self {
            chain,
            order,
            folders,
        }
    }

    /// The key of the folder `target`, one of this device's lists, leads to.
    pub(super) fn key_of(&self, target: &BackupTarget) -> String {
        self.chain
            .iter()
            .zip(&self.order)
            .find(|(listed, _)| listed.place == target.place)
            .map_or_else(|| target.place.key(), |(_, key)| key.clone())
    }

    /// The folder `folder` names among those of this device's lists, where it
    /// is now, and whether it can take a zip of `needed` bytes. A row's own
    /// key names it after the vault's record does too.
    pub(super) fn reach_listed(
        &self,
        folder: &str,
        needed: Option<u64>,
    ) -> Option<(BackupTarget, FolderState)> {
        let mut listed = self.chain.iter().zip(&self.order);
        let at = listed.position(|(target, key)| key == folder || target.place.key() == folder)?;
        Some(reach(
            &self.chain,
            at,
            needed,
            FOLDER_STATUS_CHECK_LIMIT,
            &|| false,
        ))
    }

    /// Where the folder `folder` names is now, and whether it answers. `saved`
    /// is the vault's record these folders come from.
    pub(super) fn locate(
        &self,
        folder: &str,
        vault_dir: &Path,
        saved: Option<&VaultPersistence>,
    ) -> Result<(PathBuf, FolderState)> {
        if folder == DEFAULT_FOLDER_REF {
            return Ok((default_backup_folder(vault_dir), FolderState::Ok));
        }
        if let Some((target, state)) = self.reach_listed(folder, None) {
            return Ok((target.dir, state));
        }
        let recorded = saved
            .and_then(|saved| saved.folder(folder))
            .ok_or_else(|| UprivError::VaultPathNotFound(folder.into()))?;
        Ok(match recorded.candidate() {
            Some(dir) => {
                let state = check_readable(&dir, FOLDER_STATUS_CHECK_LIMIT);
                (dir, state)
            }
            None => (PathBuf::from(&recorded.path), FolderState::Missing),
        })
    }
}

/// Two drives can take one path in turn; what is at it now is one folder.
fn is_same(a: &BackupFolder, b: &BackupFolder) -> bool {
    a.folder == b.folder || a.path == b.path
}

fn listed_folder(target: &BackupTarget, saved: Option<&VaultPersistence>) -> BackupFolder {
    if target.is_default() {
        let holds_zips = |saved: &VaultPersistence| {
            saved.written_in(DEFAULT_FOLDER_REF).next().is_some()
                || saved.deleting_in(DEFAULT_FOLDER_REF).next().is_some()
        };
        return BackupFolder {
            folder: DEFAULT_FOLDER_REF.into(),
            path: target.dir.clone(),
            name: String::new(),
            device: None,
            recorded: saved.is_some_and(holds_zips),
        };
    }
    let record = saved.and_then(|saved| record_of(target, &saved.backup_folders));
    BackupFolder {
        folder: record.map_or_else(|| target.place.key(), |folder| folder.reference.clone()),
        path: record
            .and_then(BackupFolderRef::candidate)
            .unwrap_or_else(|| target.dir.clone()),
        name: target
            .place
            .row()
            .map(|row| row.name.clone())
            .unwrap_or_default(),
        device: Some(record.map_or_else(BackupFolderDevice::this, BackupFolderDevice::of)),
        recorded: record.is_some(),
    }
}

/// A folder the vault's record names and this device's lists do not.
fn recorded_folder(folder: &BackupFolderRef, names: &HashMap<String, String>) -> BackupFolder {
    BackupFolder {
        folder: folder.reference.clone(),
        path: folder
            .candidate()
            .unwrap_or_else(|| PathBuf::from(&folder.path)),
        name: folder
            .id
            .as_ref()
            .and_then(|id| names.get(id))
            .cloned()
            .unwrap_or_default(),
        device: Some(BackupFolderDevice::of(folder)),
        recorded: true,
    }
}

/// The record of the folder `target` leads to: this device's, by the ID of the
/// folder Upriv made there (its drive can have another letter since) or by its
/// path, or else another device's of that path.
fn record_of<'a>(
    target: &BackupTarget,
    folders: &'a [BackupFolderRef],
) -> Option<&'a BackupFolderRef> {
    let own = || folders.iter().filter(|folder| folder.is_this_devices());
    let name = target.dir.file_name().and_then(OsStr::to_str);
    let by_id = |folder: &&BackupFolderRef| {
        folder.id.is_some()
            && folder.id.as_deref() == target.id()
            && Some(folder.vault_folder_name()) == name
    };
    let by_path = |folder: &&BackupFolderRef| folder.is_at(&target.dir, target.id());
    own()
        .find(by_id)
        .or_else(|| own().find(by_path))
        .or_else(|| folders.iter().find(by_path))
}

/// The place in `chain` of the folder this device used last: the one that
/// stood in for the first while that one is still the first, else the first.
fn used_last(chain: &[BackupTarget], saved: Option<&VaultPersistence>) -> usize {
    let place_of = |key: &str| chain.iter().position(|target| target.place.key() == key);
    saved
        .and_then(|saved| saved.this_device_stand_in(VaultList::BackupFolder))
        .filter(|kept| place_of(&kept.first) == Some(0))
        .and_then(|kept| place_of(&kept.used))
        .unwrap_or(0)
}
