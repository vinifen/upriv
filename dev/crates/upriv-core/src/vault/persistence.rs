//! `vaults/<id>/persistence.json` — what the vault's last close recorded.
//!
//! A record file: each entry of its lists, and each device's record, reads
//! on its own. One that does not read is left out, so nothing acts on it,
//! and the next write drops it; a key the file does not know is ignored. A
//! value the file can do without that does not read is none. A file that
//! does not parse is quarantined, and the next write starts a new record.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::config::file_notices::NoticeVault;
use crate::config::tolerant::{
    json_version_readable, read_json_file, record_file_text, settle, FileKind, FileShape, Fixes,
};
use crate::device::{this_device, DeviceId, DeviceSystem};
use crate::error::Result;
use crate::paths;
use crate::time::utc_timestamp_iso_millis;

use super::erase::DeleteMode;

pub const PERSISTENCE_FILE_NAME: &str = "persistence.json";
/// The layout of `persistence.json` this Upriv writes, and the highest it
/// reads.
pub(crate) const PERSISTENCE_FORMAT_VERSION: u32 = 1;

/// The reference of the data folder's backups: the same folder on every
/// device, so it names no device.
pub const DATA_FOLDER_REF: &str = "data";

/// A folder outside the data folder that holds zips of this vault.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct BackupFolderRef {
    /// Names the folder in backup keys and in `backups_written`.
    #[serde(rename = "ref")]
    pub reference: String,
    /// The device that wrote there ([`crate::device::ThisDevice::record_key`]),
    /// and its system: with the start of the ID, how the UI names it.
    pub device: String,
    pub system: DeviceSystem,
    /// The folder that holds the zips and `saves/`.
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub marker: Option<String>,
    /// The person selected this folder's row again: the next backup makes the
    /// vault's folder there when it is missing. Without it, a vault folder
    /// missing from a folder this device wrote to means its drive is away.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub recreate_folder: bool,
}

impl BackupFolderRef {
    pub(super) fn candidate(&self) -> Option<PathBuf> {
        if paths::stored::marker(self.system, &self.path).is_some() {
            if self.device != this_device().record_key() || self.system != DeviceSystem::current() {
                return None;
            }
            return paths::stored::expand_here(&self.path).map(PathBuf::from);
        }
        let path = Path::new(&self.path);
        (path.is_absolute()
            && !path
                .components()
                .any(|c| c == std::path::Component::ParentDir))
        .then(|| path.to_owned())
    }

    pub(super) fn verified(&self) -> Option<PathBuf> {
        let path = self.candidate()?;
        if let Some(expected) = &self.marker {
            if read_marker(&path).ok()?.as_ref() != Some(expected) {
                return None;
            }
        } else if paths::stored::marker(self.system, &self.path).is_some() {
            return None;
        }
        Some(path)
    }

    fn valid_layout(&self) -> bool {
        let text = if self.system == DeviceSystem::Windows {
            self.path.replace('\\', "/")
        } else {
            self.path.clone()
        };
        if text.split('/').any(|part| part == "..") {
            return false;
        }
        let folded = if matches!(
            self.system,
            DeviceSystem::Windows | DeviceSystem::Macos | DeviceSystem::Ios
        ) {
            text.to_ascii_lowercase()
        } else {
            text
        };
        crate::folder_list::backup::is_backup_folder(Path::new(&folded))
    }
}

const MARKER: &str = ".upriv-backup-id";
pub(super) fn read_marker(dir: &Path) -> std::io::Result<Option<String>> {
    use crate::host_fs as fs;
    if fs::symlink_metadata(dir)?.file_type().is_symlink() {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    let path = dir.join(MARKER);
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Ok(m) if m.is_file() && m.len() == 32 => {}
        _ => return Err(std::io::ErrorKind::InvalidData.into()),
    }
    let text = fs::read_to_string(path)?;
    if text.len() != 32 || !text.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    Ok(Some(text))
}

/// Create continuity evidence only for an empty account-relative folder.
pub(super) fn backup_marker(dir: &Path) -> Result<Option<String>> {
    use crate::host_fs as fs;
    let text = dir
        .to_str()
        .ok_or(std::io::ErrorKind::InvalidInput)
        .map_err(std::io::Error::from)?;
    let stored = paths::stored::stored_here(text)?;
    if paths::stored::marker(DeviceSystem::current(), &stored).is_none() {
        return Ok(None);
    }
    fs::create_dir_all_private(dir)?;
    if let Some(marker) = read_marker(dir)? {
        return Ok(Some(marker));
    }
    if fs::read_dir(dir)?.next().is_some() {
        return Err(std::io::Error::from(std::io::ErrorKind::InvalidData).into());
    }
    create_backup_marker(dir).map(Some)
}

pub(super) fn create_backup_marker(dir: &Path) -> Result<String> {
    let marker = uuid::Uuid::new_v4().simple().to_string();
    write_marker(dir, &marker)?;
    Ok(marker)
}

fn write_marker(dir: &Path, marker: &str) -> std::io::Result<()> {
    use std::io::Write;
    let mut f = crate::host_fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dir.join(MARKER))?;
    f.write_all(marker.as_bytes())?;
    f.sync_all()
}

/// Remove a backup folder that holds nothing but its ID file, with that
/// file. A folder that holds anything else, or is a link, stays as it is; when
/// the folder itself cannot go, its ID goes back in.
pub(super) fn remove_backup_folder_if_empty(dir: &Path) {
    use crate::host_fs as fs;
    if !fs::symlink_metadata(dir).is_ok_and(|meta| meta.is_dir()) {
        return;
    }
    let Ok(mut entries) = fs::read_dir(dir) else {
        return;
    };
    if entries.any(|entry| !entry.is_ok_and(|entry| entry.file_name() == MARKER)) {
        return;
    }
    let marker = read_marker(dir).ok().flatten();
    let _ = fs::remove_file(dir.join(MARKER));
    if fs::remove_dir(dir).is_err() {
        if let Some(marker) = marker {
            let _ = write_marker(dir, &marker);
        }
    }
}

/// A zip Upriv wrote, and the folder it is in.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct WrittenZip {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending: Option<crate::runtime_state::PartialIdentity>,
    pub name: String,
    /// [`DATA_FOLDER_REF`] or a [`BackupFolderRef::reference`].
    pub folder: String,
}

/// A zip of this vault whose delete started and did not finish. It sits in
/// its folder, or in that folder's `saves/` when `saved`, as
/// `<name>.deleting` or still under `<name>`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DeletingZip {
    /// The zip's file name: `<stamp>-<id>.zip`, or `<name>.zip` once named.
    pub name: String,
    /// [`DATA_FOLDER_REF`] or a [`BackupFolderRef::reference`].
    pub folder: String,
    /// In the folder's `saves/`: a zip of the same name can sit in the
    /// folder itself, and that one is another backup.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub saved: bool,
    /// How it goes, in the values of `[security] overwrite`. Absent or unknown
    /// reads as `keys`.
    #[serde(default, deserialize_with = "crate::store::known_or_default")]
    pub overwrite: DeleteMode,
}

/// What one device knows about its last backup. A data folder on a USB
/// drive moves between devices that do not share a drive.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct BackupDeviceRecord {
    /// Logical index hash of this device's last finished backup, ignoring
    /// `.upriv-workspace.json`; `None` when that close did not compare.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index_hash: Option<String>,
    /// The file name of that zip. Naming the backup renames its file, and
    /// this follows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The folder it is in. A close skips its zip only while this is the
    /// folder in use.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    /// A password change, an Unlock effort change, or a rebuild rewrote the
    /// store after that zip, so no zip holds it as it is: with `[backup]
    /// keep_current` the next close writes one, and says why when the files
    /// match `index_hash`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub rewritten: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct VaultPersistence {
    /// The vault id its last close recorded: where a folder renamed outside
    /// Upriv came from.
    #[serde(default)]
    pub vault_id: String,
    /// The name its last close recorded, for a vault whose `config.toml`
    /// is gone.
    #[serde(default)]
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
    /// About what the vault's files hold, in bytes, as the index counts them
    /// ([`recorded_files_bytes`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files_bytes: Option<u64>,
    /// The save count of the tree a normal close sealed and then overwrote
    /// every dead span of (`VaultIndex::saves`): the next unlock of that same
    /// tree empties its rewritten list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spans_overwritten_save: Option<u64>,
    /// The vault id at its first backup outside the data folder, which names
    /// this vault's folder there while any outside folder reference remains.
    /// A rename keeps it until those folders are empty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup_folder_id: Option<String>,
    /// The folders outside the data folder that hold zips Upriv wrote.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub backup_folders: Vec<BackupFolderRef>,
    /// The zips Upriv wrote, oldest first. Retention and partial cleanup
    /// touch only these; outside the data folder, Delete vault touches these
    /// and the zips of [`VaultPersistence::backups_deleting`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub backups_written: Vec<WrittenZip>,
    /// The zips whose delete started and did not finish. A backup delete
    /// records each zip before it touches it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub backups_deleting: Vec<DeletingZip>,
    /// Each device's last backup, by device ID.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub last_backups: BTreeMap<DeviceId, BackupDeviceRecord>,
    /// Blobs whose bytes changed on the disk though Upriv last wrote them
    /// well before an older backup, by file id, as a close's rotation found
    /// them (`vault::lost_data`): the pass after the next open reads each
    /// file that holds data in one through, so a part that no longer opens
    /// marks it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub changed_blobs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_close_ok_at: Option<String>,
}

impl VaultPersistence {
    pub fn closed(vault_id: String, display_name: String, content_hash: Option<String>) -> Self {
        Self {
            vault_id,
            display_name,
            content_hash,
            files_bytes: None,
            spans_overwritten_save: None,
            backup_folder_id: None,
            backup_folders: Vec::new(),
            backups_written: Vec::new(),
            backups_deleting: Vec::new(),
            last_backups: BTreeMap::new(),
            changed_blobs: Vec::new(),
            last_close_ok_at: Some(utc_timestamp_iso_millis()),
        }
    }

    /// A close recorded the store as it is now.
    pub(super) fn mark_closed(&mut self, vault_id: String, display_name: String, hash: String) {
        self.vault_id = vault_id;
        self.display_name = display_name;
        self.content_hash = Some(hash);
        self.last_close_ok_at = Some(utc_timestamp_iso_millis());
    }

    /// This device's record, when it has one. An unknown device has none.
    pub(super) fn this_device_record(&self) -> Option<&BackupDeviceRecord> {
        self.last_backups.get(this_device().id.as_ref()?)
    }

    /// This device's record, made when missing. `None` for an unknown
    /// device, which records nothing.
    pub(super) fn this_device_record_mut(&mut self) -> Option<&mut BackupDeviceRecord> {
        let id = this_device().id.clone()?;
        Some(self.last_backups.entry(id).or_default())
    }

    /// Add `file_ids` to the blobs whose bytes changed outside Upriv, each
    /// once.
    pub(super) fn note_changed_blobs(&mut self, file_ids: impl IntoIterator<Item = String>) {
        for file_id in file_ids {
            if !self.changed_blobs.contains(&file_id) {
                self.changed_blobs.push(file_id);
            }
        }
    }

    /// True while finished zips this vault wrote are recorded outside the data
    /// folder. Unfinished writes and deletes are excluded.
    pub fn has_outside_backups(&self) -> bool {
        self.backups_written
            .iter()
            .any(|written| written.folder != DATA_FOLDER_REF && written.pending.is_none())
    }

    /// The folder `reference` names, outside the data folder.
    pub(super) fn folder(&self, reference: &str) -> Option<&BackupFolderRef> {
        self.backup_folders
            .iter()
            .find(|folder| folder.reference == reference)
    }

    /// The reference this device writes to `path` under, made when missing.
    pub(super) fn folder_ref_for(&mut self, path: &str, marker: Option<String>) -> String {
        let device = this_device();
        let key = device.record_key();
        if let Some(found) = self.backup_folders.iter_mut().find(|folder| {
            folder.candidate().as_deref() == Some(Path::new(path))
                && folder.device == key
                && folder.marker == marker
        }) {
            found.recreate_folder = false;
            return found.reference.clone();
        }
        let next = self
            .backup_folders
            .iter()
            .filter_map(|folder| folder.reference.strip_prefix('f')?.parse::<u32>().ok())
            .max()
            .unwrap_or(0)
            + 1;
        let reference = format!("f{next}");
        self.backup_folders.push(BackupFolderRef {
            marker,
            reference: reference.clone(),
            device: key,
            system: device.system,
            path: path.to_string(),
            recreate_folder: false,
        });
        reference
    }

    /// The written zips in `folder`.
    pub(super) fn written_in<'a>(
        &'a self,
        folder: &'a str,
    ) -> impl Iterator<Item = &'a WrittenZip> + 'a {
        self.backups_written
            .iter()
            .filter(move |written| written.folder == folder && written.pending.is_none())
    }

    /// The zips in `folder` whose delete did not finish.
    pub(super) fn deleting_in<'a>(
        &'a self,
        folder: &'a str,
    ) -> impl Iterator<Item = &'a DeletingZip> + 'a {
        self.backups_deleting
            .iter()
            .filter(move |deleting| deleting.folder == folder)
    }

    /// Drop the references that no written zip and no unfinished delete
    /// names, each device's last backup in them, and `backup_folder_id` once
    /// no outside folder reference remains.
    pub(super) fn drop_empty_folders(&mut self) {
        let named: std::collections::HashSet<&str> = self
            .backups_written
            .iter()
            .map(|written| written.folder.as_str())
            .chain(
                self.backups_deleting
                    .iter()
                    .map(|deleting| deleting.folder.as_str()),
            )
            .collect();
        let gone: Vec<String> = self
            .backup_folders
            .iter()
            .filter(|folder| !named.contains(folder.reference.as_str()))
            .map(|folder| folder.reference.clone())
            .collect();
        self.backup_folders
            .retain(|folder| !gone.contains(&folder.reference));
        if self.backup_folders.is_empty() {
            self.backup_folder_id = None;
        }
        self.last_backups.retain(|_, record| {
            if record
                .folder
                .as_ref()
                .is_some_and(|folder| gone.contains(folder))
            {
                record.folder = None;
                record.name = None;
            }
            // The baseline can still drive the next backup without a list.
            record != &BackupDeviceRecord::default()
        });
    }

    /// Drop every backup record that could reach a file outside this vault's
    /// backup folders, so a record names at most one file of an Upriv backup
    /// folder whose name ends in `.zip`: a folder that is not an Upriv backup
    /// folder ([`crate::folder_list::backup::is_backup_folder`]), a zip name
    /// that is not one file name of a zip ([`super::backup::is_zip_file_name`]),
    /// and a record whose folder is neither the data folder nor one left; a
    /// device's last zip and folder go the same way, each counted in `fixes`.
    /// The file is plain JSON in the data folder, which anyone who can write
    /// that folder can edit, and these names are joined to folders that
    /// rotation and Delete vault overwrite in.
    fn drop_unsound_records(&mut self, fixes: &mut Fixes) {
        fn keep<T>(list: &mut Vec<T>, field: &str, fixes: &mut Fixes, sound: impl Fn(&T) -> bool) {
            list.retain(|entry| {
                let kept = sound(entry);
                if !kept {
                    fixes.dropped(field);
                }
                kept
            });
        }
        keep(
            &mut self.backup_folders,
            "backup_folders.*",
            fixes,
            BackupFolderRef::valid_layout,
        );
        let known: std::collections::HashSet<String> = self
            .backup_folders
            .iter()
            .map(|folder| folder.reference.clone())
            .chain([DATA_FOLDER_REF.to_string()])
            .collect();
        keep(
            &mut self.backups_written,
            "backups_written.*",
            fixes,
            |written| {
                known.contains(&written.folder) && super::backup::is_zip_file_name(&written.name)
            },
        );
        keep(
            &mut self.backups_deleting,
            "backups_deleting.*",
            fixes,
            |deleting| {
                known.contains(&deleting.folder) && super::backup::is_zip_file_name(&deleting.name)
            },
        );
        for record in self.last_backups.values_mut() {
            if record
                .folder
                .take_if(|folder| !known.contains(folder.as_str()))
                .is_some()
            {
                fixes.dropped("last_backups.*.folder");
            }
            if record
                .name
                .take_if(|name| !super::backup::is_zip_file_name(name))
                .is_some()
            {
                fixes.dropped("last_backups.*.name");
            }
        }
    }

    /// The store was rewritten: no zip holds it as it is now. Each record
    /// keeps its last zip and what its files held, so the next close can
    /// tell a rewrite alone from changed files.
    fn mark_store_rewritten(&mut self) {
        for record in self.last_backups.values_mut() {
            record.rewritten = true;
        }
    }
}

impl FileShape for VaultPersistence {
    const FILE: FileKind = FileKind::Persistence;
    const FORMAT_VERSION: u32 = PERSISTENCE_FORMAT_VERSION;
    const DATA_MAPS: &'static [&'static str] = &["last_backups"];
    const RECORDS: &'static [&'static str] = &[
        "backup_folders",
        "backups_written",
        "backups_deleting",
        "last_backups",
        "changed_blobs",
    ];

    fn sanitize(&mut self, fixes: &mut Fixes) {
        self.drop_unsound_records(fixes);
    }
}

/// Re-key every device's `index_hash` that matched `old_hash` to `new_hash`
/// after a key rotation (password change) whose logical files did not change.
pub(super) fn rekey_backup_index_hashes(
    vault_dir: &Path,
    vault_id: &str,
    old_hash: &str,
    new_hash: &str,
) -> Result<()> {
    let Some(saved) = load_vault_persistence(vault_dir)? else {
        return Ok(());
    };
    if !saved
        .last_backups
        .values()
        .any(|record| record.index_hash.as_deref() == Some(old_hash))
    {
        return Ok(());
    }
    update_vault_persistence(vault_dir, vault_id, |persistence| {
        for record in persistence.last_backups.values_mut() {
            if record.index_hash.as_deref() == Some(old_hash) {
                record.index_hash = Some(new_hash.to_string());
            }
        }
    })
}

pub fn persistence_path(vault_dir: impl AsRef<Path>) -> PathBuf {
    vault_dir.as_ref().join(PERSISTENCE_FILE_NAME)
}

/// Read the vault's record: `None` when there is none, or when it did not
/// parse and was quarantined, with its notice. What does not read is left
/// out ([`VaultPersistence`]'s module), and so is a backup record that could
/// reach a file outside the vault's backup folders, so no reader ever sees
/// one; the read logs what it left out (`file_read_corrected`), and the next
/// write drops it from the disk. A file a newer Upriv wrote is
/// [`crate::error::UprivError::FileTooNew`], and stays as it is.
/// Strictly read-only read of `persistence.json`. Never quarantines, logs, or
/// updates `too_new`. Returns `Err(FileTooNew)` when a newer Upriv wrote it.
pub(crate) fn load_vault_persistence_readonly(
    vault_dir: &Path,
) -> Result<Option<VaultPersistence>> {
    let path = persistence_path(vault_dir);
    match crate::config::tolerant::read_json_readonly::<VaultPersistence>(&path)? {
        crate::config::tolerant::FileRead::Read(saved) => Ok(Some(saved)),
        crate::config::tolerant::FileRead::Missing
        | crate::config::tolerant::FileRead::Unparsed(_) => Ok(None),
    }
}

pub fn load_vault_persistence(vault_dir: impl AsRef<Path>) -> Result<Option<VaultPersistence>> {
    let vault_dir = vault_dir.as_ref();
    let path = persistence_path(vault_dir);
    let id = folder_id(vault_dir);
    let read = || read_json_file::<VaultPersistence>(&path, id.as_deref());
    let first = read()?;
    let name = matches!(first, crate::config::tolerant::FileRead::Unparsed(_))
        .then(|| crate::config::load_vault_config(vault_dir).ok())
        .flatten()
        .map(|config| config.vault.display_name);
    let vault = id.as_deref().map(|id| NoticeVault {
        id,
        name: name.as_deref(),
    });
    settle(first, &path, FileKind::Persistence, vault, read)
}

/// The vault id `vault_dir`'s name gives, for the log and the notices.
fn folder_id(vault_dir: &Path) -> Option<String> {
    vault_dir
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::to_string)
}

/// Write the vault's record, unless the file on the disk is one a newer
/// Upriv wrote: that one stays, and the save answers
/// [`crate::error::UprivError::FileTooNew`].
pub fn save_vault_persistence(
    vault_dir: impl AsRef<Path>,
    persistence: &VaultPersistence,
) -> Result<()> {
    let path = persistence_path(vault_dir);
    json_version_readable(&path, FileKind::Persistence, PERSISTENCE_FORMAT_VERSION)?;
    write_vault_persistence(&path, persistence)
}

/// Write the record to `path`, for a caller that read the file's number in
/// the same step.
fn write_vault_persistence(path: &Path, persistence: &VaultPersistence) -> Result<()> {
    paths::write_bytes_atomic(path, persistence_text(persistence)?.as_bytes())
}

/// The file's text, with this device's folders under their stored markers.
fn persistence_text(persistence: &VaultPersistence) -> Result<String> {
    let mut stored = persistence.clone();
    for folder in &mut stored.backup_folders {
        if folder.device == this_device().record_key() && folder.system == DeviceSystem::current() {
            folder.path = paths::stored::stored_here(&folder.path)?;
        }
    }
    record_file_text(PERSISTENCE_FORMAT_VERSION, &stored)
}

/// Read without quarantine. Only unfinished deletes may still reference
/// outside folders in a copy of the data folder.
pub(crate) fn export_copy(vault_dir: &Path) -> Result<Option<Vec<u8>>> {
    use crate::config::tolerant::FileRead;
    let path = persistence_path(vault_dir);
    let mut saved =
        match read_json_file::<VaultPersistence>(&path, folder_id(vault_dir).as_deref())? {
            FileRead::Read(saved) => saved,
            FileRead::Missing => return Ok(None),
            FileRead::Unparsed(_) => {
                return Err(crate::error::UprivError::DataFolderExportInvalidRecord)
            }
        };
    saved
        .backups_written
        .retain(|written| written.folder == DATA_FOLDER_REF);
    saved.drop_empty_folders();
    Ok(Some(persistence_text(&saved)?.into_bytes()))
}

/// Read this vault's record, change it, and write it back. A vault with no
/// record yet, or one whose record did not parse, gets a closed one.
pub(super) fn update_vault_persistence(
    vault_dir: &Path,
    vault_id: &str,
    change: impl FnOnce(&mut VaultPersistence),
) -> Result<()> {
    let mut persistence =
        load_vault_persistence(vault_dir)?.unwrap_or_else(|| fresh_record(vault_dir, vault_id));
    change(&mut persistence);
    write_vault_persistence(&persistence_path(vault_dir), &persistence)
}

/// A closed record for a vault with none, named as its `config.toml` names
/// it, or by its id.
fn fresh_record(vault_dir: &Path, vault_id: &str) -> VaultPersistence {
    let display_name = crate::config::load_vault_config(vault_dir)
        .map(|config| config.vault.display_name)
        .unwrap_or_else(|_| vault_id.to_string());
    VaultPersistence::closed(vault_id.to_string(), display_name, None)
}

/// Why a close left the vault's record as it was, and wrote no backup.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PersistenceSkipped {
    /// A newer Upriv wrote it.
    TooNew,
    /// It could not be read: a drive or permission error.
    IoError,
}

impl PersistenceSkipped {
    fn as_str(self) -> &'static str {
        match self {
            Self::TooNew => "too_new",
            Self::IoError => "io_error",
        }
    }
}

/// Read the vault's record for a close, which then writes it: `None` when
/// there is none, or when it did not parse and was quarantined. A file a
/// newer Upriv wrote, or one that cannot be read, is skipped and logged
/// (`vault_persistence_skipped`), never written over.
pub(super) fn read_for_close(
    vault_dir: &Path,
    vault_id: &str,
) -> std::result::Result<Option<VaultPersistence>, PersistenceSkipped> {
    load_vault_persistence(vault_dir).map_err(|error| {
        let skipped = match error {
            crate::error::UprivError::FileTooNew { .. } => PersistenceSkipped::TooNew,
            _ => PersistenceSkipped::IoError,
        };
        crate::logging::log_event(
            crate::logging::LogLevel::Warn,
            "vault_persistence_skipped",
            &[("id", vault_id), ("reason", skipped.as_str())],
        );
        skipped
    })
}

/// The last seal while its record could not be read. A later write of the
/// store hash makes the on-disk record authoritative again.
static SKIPPED_HASHES: Mutex<BTreeMap<PathBuf, String>> = Mutex::new(BTreeMap::new());

pub(super) fn remember_skipped_hash(vault_dir: &Path, hash: String) {
    if let Some(key) = super::lost_sessions::vault_key(vault_dir) {
        crate::session::lock_table(&SKIPPED_HASHES).insert(key, hash);
    }
}

pub(super) fn skipped_hash(vault_dir: &Path) -> Option<String> {
    let key = super::lost_sessions::vault_key(vault_dir)?;
    crate::session::lock_table(&SKIPPED_HASHES)
        .get(&key)
        .cloned()
}

pub(super) fn forget_skipped_hash(vault_dir: &Path) {
    if let Some(key) = super::lost_sessions::vault_key(vault_dir) {
        crate::session::lock_table(&SKIPPED_HASHES).remove(&key);
    }
}

pub(super) fn move_skipped_hash(from: &Path, to: &Path) {
    use super::lost_sessions::vault_key;
    if let (Some(old), Some(new)) = (vault_key(from), vault_key(to)) {
        let mut hashes = crate::session::lock_table(&SKIPPED_HASHES);
        hashes.remove(&new);
        if let Some(hash) = hashes.remove(&old) {
            hashes.insert(new, hash);
        }
    }
}

/// Write the record a close read with [`read_for_close`] and changed.
pub(super) fn write_after_close(vault_dir: &Path, persistence: &VaultPersistence) -> Result<()> {
    write_vault_persistence(&persistence_path(vault_dir), persistence)?;
    forget_skipped_hash(vault_dir);
    Ok(())
}

/// The header or index files of the closed vault at `vault_dir` were written
/// with its content unchanged: an unlock that repaired a twin file, a pass
/// that sealed its end. The hash they have now is recorded, so the list does
/// not read the write as a change outside Upriv.
pub(crate) fn record_store_hash(vault_dir: &Path, vault_id: &str) -> Result<()> {
    let hash = crate::store::content_hash_hex(vault_dir.join(crate::paths::STORE_DIR_NAME))?;
    update_vault_persistence(vault_dir, vault_id, |persistence| {
        persistence.content_hash = Some(hash);
    })?;
    forget_skipped_hash(vault_dir);
    Ok(())
}

/// What the vault's files hold, `bytes`, as `persistence.json` records it:
/// rounded up by Padmé while Hide file sizes is on, since the file reads
/// without the password and must tell no more than the padded blobs do.
pub(super) fn recorded_files_bytes(bytes: u64, hide_sizes: bool) -> u64 {
    if hide_sizes {
        crate::store::padme(bytes)
    } else {
        bytes
    }
}

/// After `store/` was written with no session (a password or Unlock effort
/// change, a rebuild): the store's new content `hash` is recorded, so the list
/// does not read the change as a crash, and every machine's last backup is
/// marked rewritten, so with `[backup] keep_current` the next close writes a
/// zip of the store as it is now. A rebuild also records what its new tree
/// holds (`files_bytes`).
pub(super) fn record_store_rewritten(
    vault_dir: &Path,
    vault_id: &str,
    display_name: &str,
    hash: &str,
    files_bytes: Option<u64>,
) -> Result<()> {
    update_vault_persistence(vault_dir, vault_id, |persistence| {
        persistence.vault_id = vault_id.to_string();
        persistence.display_name = display_name.to_string();
        persistence.content_hash = Some(hash.to_string());
        if files_bytes.is_some() {
            persistence.files_bytes = files_bytes;
        }
        persistence.mark_store_rewritten();
    })?;
    forget_skipped_hash(vault_dir);
    Ok(())
}

/// Drop the last-backup records of `devices`: their backup groups were removed.
pub(crate) fn forget_last_backups(
    vault_dir: &Path,
    vault_id: &str,
    devices: &[DeviceId],
) -> Result<()> {
    let Some(saved) = load_vault_persistence(vault_dir)? else {
        return Ok(());
    };
    if !devices.iter().any(|id| saved.last_backups.contains_key(id)) {
        return Ok(());
    }
    update_vault_persistence(vault_dir, vault_id, |persistence| {
        persistence
            .last_backups
            .retain(|id, _| !devices.contains(id));
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn written(name: &str, folder: &str) -> WrittenZip {
        WrittenZip {
            pending: None,
            name: name.into(),
            folder: folder.into(),
        }
    }

    /// `<tmp>/notes`, a vault folder of its own.
    fn notes_dir(tmp: &tempfile::TempDir) -> PathBuf {
        let dir = tmp.path().join("notes");
        crate::host_fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_record_round_trips_with_its_format_version_first() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = notes_dir(&tmp);
        let mut saved = VaultPersistence::closed("notes".into(), "Notes".into(), Some("h".into()));
        saved.backups_written = vec![written("20260101000000-notes.zip", DATA_FOLDER_REF)];
        save_vault_persistence(&dir, &saved).unwrap();
        let text = crate::host_fs::read_to_string(persistence_path(&dir)).unwrap();
        assert!(text.starts_with("{\n  \"format_version\": 1,"), "{text}");
        assert_eq!(load_vault_persistence(&dir).unwrap(), Some(saved));
    }

    #[test]
    fn a_file_a_newer_upriv_wrote_is_too_new_and_stays() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = notes_dir(&tmp);
        let newer = br#"{"format_version":2,"vault_id":"notes","display_name":"Notes"}"#;
        crate::host_fs::write(persistence_path(&dir), newer).unwrap();
        for _ in 0..2 {
            assert!(matches!(
                load_vault_persistence(&dir),
                Err(crate::error::UprivError::FileTooNew {
                    file: FileKind::Persistence,
                    format_version: 2
                })
            ));
        }
        let saved = VaultPersistence::closed("notes".into(), "Notes".into(), None);
        assert!(matches!(
            save_vault_persistence(&dir, &saved),
            Err(crate::error::UprivError::FileTooNew { .. })
        ));
        assert!(update_vault_persistence(&dir, "notes", |_| {}).is_err());
        assert_eq!(crate::host_fs::read(persistence_path(&dir)).unwrap(), newer);
    }

    #[test]
    fn invalid_format_numbers_keep_the_record_without_rewriting_it() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = notes_dir(&tmp);
        for number in ["0", r#""x""#, "-1", "1.5"] {
            let body = format!(r#"{{"format_version":{number},"content_hash":"saved"}}"#);
            crate::host_fs::write(persistence_path(&dir), body.as_bytes()).unwrap();
            let saved = load_vault_persistence(&dir).unwrap().unwrap();
            assert_eq!(saved.content_hash.as_deref(), Some("saved"));
            assert_eq!(
                crate::host_fs::read(persistence_path(&dir)).unwrap(),
                body.as_bytes()
            );
        }
    }

    #[test]
    fn a_file_that_does_not_parse_is_quarantined_and_reads_as_none() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = notes_dir(&tmp);
        for body in ["{not json", "[1, 2]"] {
            crate::host_fs::write(persistence_path(&dir), body.as_bytes()).unwrap();
            assert_eq!(load_vault_persistence(&dir).unwrap(), None, "{body}");
            assert!(!persistence_path(&dir).exists(), "{body}");
        }
        let invalid = b"{\"display_name\":\"Notes \xff\"}";
        crate::host_fs::write(persistence_path(&dir), invalid).unwrap();
        assert_eq!(load_vault_persistence(&dir).unwrap(), None);
        let set_aside: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.unwrap().file_name().into_string().ok())
            .filter(|name| name.starts_with("persistence.json.corrupt."))
            .collect();
        assert_eq!(set_aside.len(), 3);
        assert!(set_aside
            .iter()
            .any(|name| crate::host_fs::read(dir.join(name)).unwrap() == invalid));

        // The next write starts a new record.
        update_vault_persistence(&dir, "notes", |persistence| {
            persistence.content_hash = Some("h".into());
        })
        .unwrap();
        let fresh = load_vault_persistence(&dir).unwrap().unwrap();
        assert_eq!(fresh.vault_id, "notes");
        assert_eq!(fresh.content_hash.as_deref(), Some("h"));
    }

    #[test]
    fn a_key_it_does_not_know_keeps_every_record_and_a_bad_one_is_left_out() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = notes_dir(&tmp);
        let laptop = DeviceId::from_machine_id(b"laptop");
        let body = serde_json::json!({
            "format_version": 1,
            "future_field": 1,
            "vault_id": "notes",
            "display_name": "Notes",
            "content_hash": 7,
            "files_bytes": "many",
            "backups_written": [
                { "name": "20260101000000-notes.zip", "folder": "data", "future_field": 1 },
                { "name": "20260102000000-notes.zip" },
                { "name": "20260103000000-notes.zip", "folder": "data" },
            ],
            "backups_deleting": [
                { "name": "20260104000000-notes.zip", "folder": "data", "saved": "yes" },
            ],
            "last_backups": {
                laptop.as_str(): { "name": "20260103000000-notes.zip", "rewritten": "no" },
                "not-a-device": {},
            },
            "changed_blobs": ["a", 3, "b"],
        });
        crate::host_fs::write(persistence_path(&dir), body.to_string().as_bytes()).unwrap();
        let before = crate::host_fs::read(persistence_path(&dir)).unwrap();

        let read = load_vault_persistence(&dir).unwrap().unwrap();
        assert_eq!(
            crate::host_fs::read(persistence_path(&dir)).unwrap(),
            before,
            "a read writes nothing"
        );
        assert_eq!(read.content_hash, None);
        assert_eq!(read.files_bytes, None);
        assert_eq!(
            read.backups_written,
            vec![
                written("20260101000000-notes.zip", DATA_FOLDER_REF),
                written("20260103000000-notes.zip", DATA_FOLDER_REF),
            ]
        );
        assert!(read.backups_deleting.is_empty(), "never continued");
        assert!(read.last_backups.is_empty());
        assert_eq!(read.changed_blobs, ["a", "b"]);

        update_vault_persistence(&dir, "notes", |_| {}).unwrap();
        let raw = crate::host_fs::read_to_string(persistence_path(&dir)).unwrap();
        for gone in [
            "future_field",
            "20260102",
            "20260104",
            "not-a-device",
            "many",
        ] {
            assert!(!raw.contains(gone), "{gone}");
        }
    }

    #[test]
    fn an_update_keeps_what_it_does_not_change() {
        let dir = tempfile::tempdir().unwrap();
        let mut saved = VaultPersistence::closed("notes".into(), "Notes".into(), None);
        saved.backups_written = vec![written("20260101000000-notes.zip", DATA_FOLDER_REF)];
        saved.backup_folder_id = Some("notes".into());
        save_vault_persistence(dir.path(), &saved).unwrap();

        update_vault_persistence(dir.path(), "notes", |persistence| {
            persistence.content_hash = Some("hash".into());
        })
        .unwrap();

        let loaded = load_vault_persistence(dir.path()).unwrap().unwrap();
        assert_eq!(loaded.content_hash.as_deref(), Some("hash"));
        assert_eq!(loaded.backups_written, saved.backups_written);
        assert_eq!(loaded.backup_folder_id, saved.backup_folder_id);
    }

    #[test]
    fn a_rewritten_store_marks_every_devices_last_backup_and_keeps_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        let mut saved = VaultPersistence::closed("notes".into(), "Notes".into(), None);
        saved.backups_written = vec![written("20260101000000-notes.zip", DATA_FOLDER_REF)];
        for machine in [b"laptop".as_slice(), b"desk"] {
            saved.last_backups.insert(
                DeviceId::from_machine_id(machine),
                BackupDeviceRecord {
                    index_hash: Some("hash".into()),
                    name: Some("20260101000000-notes.zip".into()),
                    folder: Some(DATA_FOLDER_REF.into()),
                    rewritten: false,
                },
            );
        }
        save_vault_persistence(dir.path(), &saved).unwrap();

        record_store_rewritten(dir.path(), "notes", "Notes", "new", None).unwrap();

        let loaded = load_vault_persistence(dir.path()).unwrap().unwrap();
        assert_eq!(loaded.content_hash.as_deref(), Some("new"));
        assert_eq!(loaded.backups_written, saved.backups_written);
        assert_eq!(loaded.last_backups.len(), 2);
        for record in loaded.last_backups.values() {
            assert_eq!(
                record,
                &BackupDeviceRecord {
                    index_hash: Some("hash".into()),
                    name: Some("20260101000000-notes.zip".into()),
                    folder: Some(DATA_FOLDER_REF.into()),
                    rewritten: true,
                }
            );
        }
    }

    #[test]
    fn a_marker_cannot_be_replaced_or_reassigned_by_path() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("upriv-notes-backups");
        std::fs::create_dir(&dir).unwrap();
        let original = create_backup_marker(&dir).unwrap();
        assert!(create_backup_marker(&dir).is_err());
        let mut saved = VaultPersistence::closed("notes".into(), "Notes".into(), None);
        let key = saved.folder_ref_for(dir.to_str().unwrap(), Some(original.clone()));
        let folder = saved.folder(&key).unwrap();
        assert_eq!(folder.verified(), Some(dir.clone()));
        std::fs::rename(&dir, tmp.path().join("original")).unwrap();
        std::fs::create_dir(&dir).unwrap();
        assert_eq!(folder.verified(), None);
        assert_ne!(create_backup_marker(&dir).unwrap(), original);
        assert_eq!(folder.verified(), None);
        std::fs::write(dir.join(MARKER), b"invalid").unwrap();
        assert!(read_marker(&dir).is_err());
        assert!(create_backup_marker(&dir).is_err());
    }

    #[test]
    fn a_backup_folder_left_with_only_its_id_goes_with_it() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("upriv-notes-backups");
        std::fs::create_dir(&dir).unwrap();
        let marker = create_backup_marker(&dir).unwrap();
        std::fs::write(dir.join("other.txt"), b"not ours").unwrap();
        remove_backup_folder_if_empty(&dir);
        assert_eq!(read_marker(&dir).unwrap(), Some(marker));
        std::fs::remove_file(dir.join("other.txt")).unwrap();
        remove_backup_folder_if_empty(&dir);
        assert!(!dir.exists());
        assert!(tmp.path().exists());
    }

    #[test]
    fn a_folder_gets_one_reference_per_device_and_goes_with_its_last_zip() {
        let mut saved = VaultPersistence::closed("notes".into(), "Notes".into(), None);
        let first = saved.folder_ref_for("/mnt/b/upriv-backups/notes", None);
        assert_eq!(first, "f1");
        assert_eq!(
            saved.folder_ref_for("/mnt/b/upriv-backups/notes", None),
            "f1"
        );
        assert_eq!(
            saved.folder_ref_for("/mnt/c/upriv-notes-backups", None),
            "f2"
        );
        saved.backup_folder_id = Some("notes".into());
        saved.backups_written = vec![written("20260101000000-notes.zip", "f2")];
        let stale = DeviceId::parse(&"1".repeat(32)).unwrap();
        let active = DeviceId::parse(&"2".repeat(32)).unwrap();
        let old = BackupDeviceRecord {
            folder: Some(first.clone()),
            name: Some("old.zip".into()),
            ..Default::default()
        };
        saved.last_backups.insert(stale.clone(), old.clone());
        saved.last_backups.insert(
            active.clone(),
            BackupDeviceRecord {
                index_hash: Some("baseline".into()),
                ..old
            },
        );
        saved.drop_empty_folders();
        assert!(!saved.last_backups.contains_key(&stale));
        assert_eq!(
            saved.last_backups[&active].index_hash.as_deref(),
            Some("baseline")
        );
        assert!(saved.last_backups[&active].name.is_none());
        assert!(saved.folder("f1").is_none());
        assert!(saved.folder("f2").is_some());
        assert_eq!(saved.backup_folder_id.as_deref(), Some("notes"));
        assert_eq!(
            saved.folder_ref_for("/mnt/b/upriv-backups/notes", None),
            "f3"
        );
        saved.backups_written.clear();
        saved.drop_empty_folders();
        assert!(saved.backup_folders.is_empty());
        assert!(saved.backup_folder_id.is_none());
    }

    #[test]
    fn a_zip_whose_delete_did_not_finish_keeps_its_folder_and_shows_no_outside_backup() {
        let mut saved = VaultPersistence::closed("notes".into(), "Notes".into(), None);
        let reference = saved.folder_ref_for("/mnt/b/upriv-notes-backups", None);
        saved.backups_deleting = vec![DeletingZip {
            name: "20260101000000-notes.zip".into(),
            folder: reference.clone(),
            saved: false,
            overwrite: DeleteMode::All,
        }];
        saved.drop_empty_folders();
        assert!(saved.folder(&reference).is_some());
        assert!(!saved.has_outside_backups(), "a record is no backup");
        assert_eq!(saved.deleting_in(&reference).count(), 1);

        let partial_dir = tempfile::tempdir().unwrap();
        let partial_path = partial_dir.path().join("pending.partial");
        let partial_file = crate::host_fs::File::create(&partial_path).unwrap();
        let pending =
            crate::runtime_state::PartialIdentity::capture(&partial_path, &partial_file).unwrap();
        saved.backups_written = vec![WrittenZip {
            pending: Some(pending),
            name: "20260102000000-notes.zip".into(),
            folder: reference.clone(),
        }];
        assert!(!saved.has_outside_backups(), "a pending write is no backup");
        saved.backups_written = vec![written("20260102000000-notes.zip", &reference)];
        assert!(saved.has_outside_backups());
        saved.backups_written = vec![written("20260102000000-notes.zip", DATA_FOLDER_REF)];
        assert!(!saved.has_outside_backups());
    }

    #[test]
    fn a_record_reads_its_mode_and_an_absent_or_unknown_one_as_keys() {
        let dir = tempfile::tempdir().unwrap();
        let mut saved = VaultPersistence::closed("notes".into(), "Notes".into(), None);
        saved.backups_deleting = vec![DeletingZip {
            name: "20260101000000-notes.zip".into(),
            folder: DATA_FOLDER_REF.into(),
            saved: true,
            overwrite: DeleteMode::None,
        }];
        save_vault_persistence(dir.path(), &saved).unwrap();
        assert_eq!(load_vault_persistence(dir.path()).unwrap(), Some(saved));

        for record in [
            r#"{"name":"20260101000000-notes.zip","folder":"data"}"#,
            r#"{"name":"20260101000000-notes.zip","folder":"data","overwrite":"shred"}"#,
        ] {
            let file = format!(
                r#"{{"format_version":1,"vault_id":"notes","display_name":"Notes","backups_deleting":[{record}]}}"#
            );
            crate::host_fs::write(persistence_path(dir.path()), file.as_bytes()).unwrap();
            let loaded = load_vault_persistence(dir.path()).unwrap().unwrap();
            assert_eq!(
                loaded.backups_deleting[0].overwrite,
                DeleteMode::Keys,
                "{record}"
            );
        }

        // A file with no record writes none.
        let empty = VaultPersistence::closed("notes".into(), "Notes".into(), None);
        save_vault_persistence(dir.path(), &empty).unwrap();
        let raw = crate::host_fs::read_to_string(persistence_path(dir.path())).unwrap();
        assert!(!raw.contains("backups_deleting"));
    }

    #[test]
    fn a_record_that_could_reach_outside_the_backup_folders_is_left_out() {
        let dir = tempfile::tempdir().unwrap();
        let folder = |reference: &str, path: &str| BackupFolderRef {
            marker: None,
            reference: reference.into(),
            device: "desk".into(),
            system: DeviceSystem::Linux,
            path: path.into(),
            recreate_folder: false,
        };
        let deleting = |name: &str, folder: &str| DeletingZip {
            name: name.into(),
            folder: folder.into(),
            saved: false,
            overwrite: DeleteMode::Keys,
        };
        let desk = DeviceId::from_machine_id(b"desk");
        let mut saved = VaultPersistence::closed("notes".into(), "Notes".into(), None);
        saved.backup_folders = vec![
            folder("f1", "/mnt/b/upriv-notes-backups"),
            folder("f2", "/home/alice"),
        ];
        saved.backups_written = vec![
            written("20260101000000-notes.zip", "f1"),
            written("20260102000000-notes.zip", "f2"),
            written("/home/alice/.ssh/id_ed25519", DATA_FOLDER_REF),
        ];
        saved.backups_deleting = vec![
            deleting("Trip.zip", DATA_FOLDER_REF),
            deleting(
                "20260104000000-notes x/../../../etc/passwd.zip",
                DATA_FOLDER_REF,
            ),
            deleting("../../20260105000000-notes.zip", DATA_FOLDER_REF),
            deleting("20260106000000-notes.zip", "f9"),
            // On Windows a drive-relative name drops the folder it is joined
            // to, a colon names a stream of another file, and a device name
            // is no file at all.
            deleting("C:x.zip", DATA_FOLDER_REF),
            deleting("a.zip:b.zip", DATA_FOLDER_REF),
            deleting("CON.zip", DATA_FOLDER_REF),
            deleting(".zip", DATA_FOLDER_REF),
            deleting("notes.txt", DATA_FOLDER_REF),
        ];
        saved.last_backups.insert(
            desk.clone(),
            BackupDeviceRecord {
                folder: Some("f2".into()),
                name: Some("C:x.zip".into()),
                ..BackupDeviceRecord::default()
            },
        );
        let laptop = DeviceId::from_machine_id(b"laptop");
        saved.last_backups.insert(
            laptop.clone(),
            BackupDeviceRecord {
                folder: Some("f1".into()),
                name: Some("Trip.zip".into()),
                ..BackupDeviceRecord::default()
            },
        );
        save_vault_persistence(dir.path(), &saved).unwrap();

        let loaded = load_vault_persistence(dir.path()).unwrap().unwrap();
        assert_eq!(
            loaded.backup_folders,
            vec![folder("f1", "/mnt/b/upriv-notes-backups")]
        );
        assert_eq!(
            loaded.backups_written,
            vec![written("20260101000000-notes.zip", "f1")]
        );
        assert_eq!(
            loaded.backups_deleting,
            vec![deleting("Trip.zip", DATA_FOLDER_REF)]
        );
        assert_eq!(loaded.last_backups[&desk].folder, None);
        assert_eq!(loaded.last_backups[&desk].name, None);
        assert_eq!(loaded.last_backups[&laptop].folder.as_deref(), Some("f1"));
        assert_eq!(
            loaded.last_backups[&laptop].name.as_deref(),
            Some("Trip.zip")
        );

        // The next write of the file holds none of them.
        update_vault_persistence(dir.path(), "notes", |_| {}).unwrap();
        let raw = crate::host_fs::read_to_string(persistence_path(dir.path())).unwrap();
        for gone in [
            "/home/alice",
            "passwd",
            "../",
            "f2",
            "f9",
            "C:x",
            "a.zip:b",
            "CON",
            "notes.txt",
        ] {
            assert!(!raw.contains(gone), "{gone}");
        }
    }

    #[test]
    fn a_removed_device_group_drops_its_last_backup() {
        let dir = tempfile::tempdir().unwrap();
        let laptop = DeviceId::from_machine_id(b"laptop");
        let desk = DeviceId::from_machine_id(b"desk");
        let mut saved = VaultPersistence::closed("notes".into(), "Notes".into(), None);
        for id in [&laptop, &desk] {
            saved
                .last_backups
                .insert(id.clone(), BackupDeviceRecord::default());
        }
        save_vault_persistence(dir.path(), &saved).unwrap();
        forget_last_backups(dir.path(), "notes", std::slice::from_ref(&laptop)).unwrap();
        let loaded = load_vault_persistence(dir.path()).unwrap().unwrap();
        assert_eq!(loaded.last_backups.keys().collect::<Vec<_>>(), vec![&desk]);
    }
}
