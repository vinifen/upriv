//! `vaults/<id>/persistence.json` — what the vault's last close recorded.
//!
//! A record file: each entry of its lists, and each device's record, reads
//! on its own. One that does not read is left out, so nothing acts on it,
//! and the next write drops it; a key the file does not know is ignored. A
//! value the file can do without that does not read is none. A file that
//! does not parse is quarantined, and the next write starts a new record.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::calls::{CallGuard, CallLock};
use crate::device::{this_device, DeviceId, DeviceSystem};
use crate::error::Result;
use crate::folder_list::folder_file::is_folder_id;
use crate::folder_list::StandIn;
use crate::paths;
use crate::settings::file_notices::NoticeVault;
use crate::settings::tolerant::{
    json_version_readable, read_json_file, record_file_text, settle, FileKind, FileShape, Fixes,
};
use crate::time::utc_timestamp_iso_millis;

use super::erase::DeleteMode;

pub const PERSISTENCE_FILE_NAME: &str = "persistence.json";
/// The layout of `persistence.json` this Upriv writes, and the highest it
/// reads.
pub(crate) const PERSISTENCE_FORMAT_VERSION: u32 = 1;

/// The reference of the data folder's backups: the same folder on every
/// device, so it names no device.
pub const DEFAULT_FOLDER_REF: &str = "data";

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
    /// The backup folder, which holds `rotating/` and `saves/`.
    pub path: String,
    /// The ID of the folder Upriv made there
    /// ([`crate::folder_list::folder_file`]): it finds the zips again when
    /// their drive has another letter or mount point.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

impl BackupFolderRef {
    pub(super) fn candidate(&self) -> Option<PathBuf> {
        if paths::stored::marker(self.system, &self.path).is_some() {
            if self.device != this_device().record_key() || self.system != DeviceSystem::current() {
                return None;
            }
            return paths::stored::expand_here(&self.path)
                .map(|path| crate::host_fs::exact_path(Path::new(&path)));
        }
        let path = Path::new(&self.path);
        (path.is_absolute()
            && !path
                .components()
                .any(|c| c == std::path::Component::ParentDir))
        .then(|| crate::host_fs::exact_path(path))
    }

    /// Whether this names the folder `dir`, whose ID is `id` where it is
    /// known. Two drives take the same path in turn: their IDs tell them
    /// apart.
    pub(super) fn is_at(&self, dir: &Path, id: Option<&str>) -> bool {
        let another = matches!((self.id.as_deref(), id), (Some(own), Some(id)) if own != id);
        !another && self.candidate().as_deref() == Some(dir)
    }

    /// This device wrote there.
    pub(super) fn is_this_devices(&self) -> bool {
        self.device == this_device().record_key()
    }

    /// The vault's own folder in the `upriv-backups` there, by name.
    pub(super) fn vault_folder_name(&self) -> &str {
        let separators = self.separators();
        let path = self.path.trim_end_matches(separators);
        path.rsplit(separators).next().unwrap_or(path)
    }

    /// What separates two names in `path`, on the system that wrote it.
    fn separators(&self) -> &'static [char] {
        match self.system {
            DeviceSystem::Windows => &['/', '\\'],
            _ => &['/'],
        }
    }

    /// The folder as the app shows it.
    pub(super) fn shown_path(&self) -> String {
        self.candidate()
            .map_or_else(|| self.path.clone(), |dir| crate::host_fs::path_text(&dir))
    }

    /// The vault, whose id is `vault_id`, was renamed, and its folder there
    /// still has the name of its earlier id.
    pub(super) fn waits_for(&self, vault_id: &str) -> bool {
        self.vault_folder_name() != vault_id
    }

    /// The vault's folder there has the name `vault_id`.
    pub(super) fn follow_rename(&mut self, vault_id: &str) {
        let kept = self.path.trim_end_matches(self.separators()).len();
        self.path.truncate(kept - self.vault_folder_name().len());
        self.path.push_str(vault_id);
    }

    /// Whether this names the folder `other` names. The ID tells so whichever
    /// device wrote each path; without it only the same path does.
    pub(super) fn is_folder_of(&self, other: &Self) -> bool {
        let same_id = self.id.is_some() && self.id == other.id;
        (same_id && self.vault_folder_name() == other.vault_folder_name())
            || other
                .candidate()
                .is_some_and(|dir| self.is_at(&dir, other.id.as_deref()))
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

/// When the backup zip at `path` says it was written, as a record keeps it.
/// `Ok(None)` when the file reads and holds no backup.
pub(super) fn backup_written_at(path: &Path) -> Result<Option<String>> {
    Ok(super::zip_io::backup_written(path)?
        .and_then(|stamp| crate::time::filename_stamp_to_iso_millis(&stamp)))
}

/// Another file took the name of the zip written at `written_at`: the one at
/// `path` reads, and says another time or holds no backup. A copy of that zip
/// on another drive is that zip. A read that failed says nothing.
pub(super) fn holds_another(path: &Path, written_at: &str) -> bool {
    backup_written_at(path).is_ok_and(|found| found.as_deref() != Some(written_at))
}

/// A zip Upriv wrote, and the folder it is in.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct WrittenZip {
    /// When it was written, as the zip itself says ([`backup_written_at`]): a
    /// file that takes its name later is never rotated or deleted for it.
    pub written_at: String,
    /// The `<name>.partial` it is written as, until that file has its name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending: Option<crate::runtime_state::PartialIdentity>,
    pub name: String,
    /// [`DEFAULT_FOLDER_REF`] or a [`BackupFolderRef::reference`].
    pub folder: String,
    /// The tree it holds, as [`VaultPersistence::index_hash`] names one.
    /// `None` for a tree not known when it was written, and for a zip from
    /// before a password change, an Unlock effort change, or a rebuild
    /// rewrote the store: it does not hold the vault as it is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index_hash: Option<String>,
    /// The blobs of that tree it is known not to hold whole, by file id,
    /// sorted: what the disk did not read while it was written, and what the
    /// vault had marked, or was still to read through, by then. Rotation
    /// removes no older zip that holds one of them better
    /// (`super::lost_data`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub damaged: Vec<String>,
}

impl WrittenZip {
    /// Note the blobs `file_ids` as ones this zip does not hold whole.
    pub(super) fn note_damaged(&mut self, file_ids: impl IntoIterator<Item = String>) {
        self.damaged.extend(file_ids);
        self.damaged.sort_unstable();
        self.damaged.dedup();
    }
}

/// A zip of this vault whose delete started and did not finish. It sits in
/// `saves/` of its folder when `pinned`, else in its `rotating/`, as
/// `<name>.deleting` or still under `<name>`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DeletingZip {
    /// When it was written, as the zip itself said ([`WrittenZip::written_at`]).
    /// `None` for a set-aside zip found with no record.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub written_at: Option<String>,
    /// The zip's file name: `<stamp>-<id>.zip`, or `<name>.zip` once named.
    pub name: String,
    /// [`DEFAULT_FOLDER_REF`] or a [`BackupFolderRef::reference`].
    pub folder: String,
    /// In the folder's `saves/`: a zip of the same name can sit in its
    /// `rotating/`, and that one is another backup.
    #[serde(default, rename = "saved", skip_serializing_if = "std::ops::Not::not")]
    pub pinned: bool,
    /// How it goes, in the values of `[security] overwrite`. Absent or unknown
    /// reads as `keys`.
    #[serde(default, deserialize_with = "crate::store::known_or_default")]
    pub overwrite: DeleteMode,
}

/// What one device knows about its last backup, a close's or Back up now's.
/// A data folder on a USB drive moves between devices that do not share a
/// drive. Which zip holds which tree is on each zip's own record.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct BackupDeviceRecord {
    /// The tree that backup holds, as [`VaultPersistence::index_hash`] names
    /// one, or, before this device wrote one, the tree its first open of the
    /// vault found: a close of that same tree changed no file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index_hash: Option<String>,
    /// This device wrote a backup of the vault.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub backed_up: bool,
    /// A password change, an Unlock effort change, or a rebuild rewrote the
    /// store after that backup: with `[backup] keep_current` a close of
    /// unchanged files says so when it writes a zip for it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub rewritten: bool,
}

/// The choices one device uses in place of the first of this vault's lists,
/// since a drive was away. Empty while each first folder works.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct StandIns {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup_folder: Option<StandIn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unlocked_folder: Option<StandIn>,
}

/// A folder list of a vault, for [`note_folder_in_use`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum VaultList {
    BackupFolder,
    UnlockedFolder,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct VaultPersistence {
    /// The vault id its last close recorded: where a folder renamed outside
    /// Upriv came from.
    #[serde(default)]
    pub vault_id: String,
    /// The name its last close recorded, for a vault whose `vault_settings.toml`
    /// is gone.
    #[serde(default)]
    pub display_name: String,
    /// Both header files and the primary index, as Upriv last wrote them
    /// ([`crate::store::content_hash_hex`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
    /// The tree of the store `content_hash` names, and always written with
    /// it ([`crate::store::index_logical_hash`], which ignores
    /// `.upriv-workspace.json`). `None` when that write had no tree open, as
    /// an import that copies a store.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index_hash: Option<String>,
    /// About what the vault's files hold, in bytes, as the index counts them
    /// ([`recorded_files_bytes`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files_bytes: Option<u64>,
    /// The save count of the tree a normal close sealed and then overwrote
    /// every dead span of (`VaultIndex::saves`): the next unlock of that same
    /// tree empties its rewritten list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spans_overwritten_save: Option<u64>,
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
    /// Which choice of a list each device uses in place of the first one, by
    /// device ID, so the person hears of a switch once.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub stand_ins: BTreeMap<DeviceId, StandIns>,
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
            index_hash: None,
            files_bytes: None,
            spans_overwritten_save: None,
            backup_folders: Vec::new(),
            backups_written: Vec::new(),
            backups_deleting: Vec::new(),
            last_backups: BTreeMap::new(),
            stand_ins: BTreeMap::new(),
            changed_blobs: Vec::new(),
            last_close_ok_at: Some(utc_timestamp_iso_millis()),
        }
    }

    /// A close recorded the store as it is now: its content `hash`, and the
    /// `tree` it sealed.
    pub(super) fn mark_closed(
        &mut self,
        vault_id: String,
        display_name: String,
        hash: String,
        tree: String,
    ) {
        self.vault_id = vault_id;
        self.display_name = display_name;
        self.content_hash = Some(hash);
        self.index_hash = Some(tree);
        self.last_close_ok_at = Some(utc_timestamp_iso_millis());
    }

    /// This device's record, when it has one. An unknown device has none.
    pub(super) fn this_device_record(&self) -> Option<&BackupDeviceRecord> {
        self.last_backups.get(this_device().id.as_ref()?)
    }

    /// The choice of `list` this device used last in place of the first one.
    pub(super) fn this_device_stand_in(&self, list: VaultList) -> Option<&StandIn> {
        let kept = self.stand_ins.get(this_device().id.as_ref()?)?;
        match list {
            VaultList::BackupFolder => kept.backup_folder.as_ref(),
            VaultList::UnlockedFolder => kept.unlocked_folder.as_ref(),
        }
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
            .any(|written| written.folder != DEFAULT_FOLDER_REF && written.pending.is_none())
    }

    /// The folder `reference` names, outside the data folder.
    pub(super) fn folder(&self, reference: &str) -> Option<&BackupFolderRef> {
        self.backup_folders
            .iter()
            .find(|folder| folder.reference == reference)
    }

    /// The folders this device wrote to that still have the name of an earlier
    /// id of the vault `vault_id` ([`BackupFolderRef::waits_for`]).
    pub(super) fn waiting_here<'a>(
        &'a self,
        vault_id: &'a str,
    ) -> impl Iterator<Item = &'a BackupFolderRef> + 'a {
        self.backup_folders
            .iter()
            .filter(move |folder| folder.is_this_devices() && folder.waits_for(vault_id))
    }

    /// The references that name the folder `folder` names.
    pub(super) fn refs_of(&self, folder: &BackupFolderRef) -> HashSet<String> {
        self.backup_folders
            .iter()
            .filter(|other| other.is_folder_of(folder))
            .map(|other| other.reference.clone())
            .collect()
    }

    /// The reference this device writes to the folder `dir` under, whose ID
    /// is `id` where it is known, made when missing. The ID leads to the
    /// reference of that folder at another path, which `dir` is now.
    pub(super) fn folder_ref_for(&mut self, dir: &Path, id: Option<&str>) -> String {
        let device = this_device();
        let key = device.record_key();
        let same = |folder: &BackupFolderRef| {
            id.is_some()
                && folder.id.as_deref() == id
                && folder
                    .candidate()
                    .is_some_and(|found| found.file_name() == dir.file_name())
        };
        let folders = &mut self.backup_folders;
        let found = folders
            .iter()
            .position(|folder| folder.device == key && same(folder))
            .or_else(|| {
                folders
                    .iter()
                    .position(|folder| folder.device == key && folder.is_at(dir, id))
            });
        if let Some(found) = found.and_then(|at| folders.get_mut(at)) {
            found.path = crate::host_fs::path_text(dir);
            if id.is_some() {
                found.id = id.map(str::to_string);
            }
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
            reference: reference.clone(),
            device: key,
            system: device.system,
            path: crate::host_fs::path_text(dir),
            id: id.map(str::to_string),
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
    /// names.
    pub(super) fn drop_empty_folders(&mut self) {
        let named: HashSet<&str> = self
            .backups_written
            .iter()
            .map(|written| written.folder.as_str())
            .chain(
                self.backups_deleting
                    .iter()
                    .map(|deleting| deleting.folder.as_str()),
            )
            .collect();
        self.backup_folders
            .retain(|folder| named.contains(folder.reference.as_str()));
    }

    /// Drop every backup record that could reach a file outside this vault's
    /// backup folders, so a record names at most one file of an Upriv backup
    /// folder whose name ends in `.zip`: a folder that is not an Upriv backup
    /// folder ([`crate::folder_list::backup::is_backup_folder`]), a zip name
    /// that is not one file name of a zip ([`super::backup::is_zip_file_name`]),
    /// and a record whose folder is neither the data folder nor one left,
    /// each counted in `fixes`.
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
        let known: HashSet<String> = self
            .backup_folders
            .iter()
            .map(|folder| folder.reference.clone())
            .chain([DEFAULT_FOLDER_REF.to_string()])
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
        for folder in &mut self.backup_folders {
            if folder.id.as_deref().is_some_and(|id| !is_folder_id(id)) {
                folder.id = None;
                fixes.fixed("backup_folders.*.id");
            }
        }
    }

    /// The store was rewritten: no zip holds it as it is now. Each device's
    /// record keeps the tree of its last backup, so its next close can tell a
    /// rewrite alone from changed files.
    fn mark_store_rewritten(&mut self) {
        for written in &mut self.backups_written {
            written.index_hash = None;
        }
        for record in self.last_backups.values_mut() {
            record.rewritten = true;
        }
    }
}

impl FileShape for VaultPersistence {
    const FILE: FileKind = FileKind::Persistence;
    const FORMAT_VERSION: u32 = PERSISTENCE_FORMAT_VERSION;
    const DATA_MAPS: &'static [&'static str] = &["last_backups", "stand_ins"];
    const RECORDS: &'static [&'static str] = &[
        "backup_folders",
        "backups_written",
        "backups_deleting",
        "last_backups",
        "stand_ins",
        "changed_blobs",
    ];

    fn sanitize(&mut self, fixes: &mut Fixes) {
        self.drop_unsound_records(fixes);
    }
}

/// The store has a new write key and the same files: `old_hash`, what their
/// tree was named under the key before, is `new_hash` under this one. Every
/// zip's and every device's record of that tree follows, after
/// [`record_store_hash`] or [`record_store_rewritten`] recorded the store.
pub(super) fn rekey_backup_index_hashes(
    vault_dir: &Path,
    vault_id: &str,
    old_hash: &str,
    new_hash: &str,
) -> Result<()> {
    update_vault_persistence(vault_dir, vault_id, |persistence| {
        let zips = persistence.backups_written.iter_mut();
        let devices = persistence.last_backups.values_mut();
        let hashes = zips
            .map(|written| &mut written.index_hash)
            .chain(devices.map(|record| &mut record.index_hash));
        for hash in hashes.filter(|hash| hash.as_deref() == Some(old_hash)) {
            *hash = Some(new_hash.to_string());
        }
    })
}

/// The tree the closed vault's `store/` holds, as its record names it. `None`
/// when the record names none, or when `store/` is not as Upriv last recorded
/// it: a session a crash cut off, or a change outside Upriv.
pub(super) fn recorded_tree(vault_dir: &Path) -> Option<String> {
    let saved = load_vault_persistence(vault_dir).ok().flatten()?;
    let on_disk =
        crate::store::content_hash_hex(vault_dir.join(crate::paths::STORE_DIR_NAME)).ok()?;
    saved
        .index_hash
        .filter(|_| saved.content_hash == Some(on_disk))
}

pub fn persistence_path(vault_dir: impl AsRef<Path>) -> PathBuf {
    vault_dir.as_ref().join(PERSISTENCE_FILE_NAME)
}

/// Strictly read-only read of `persistence.json`. Never quarantines, logs, or
/// updates `too_new`. Returns `Err(FileTooNew)` when a newer Upriv wrote it.
pub(crate) fn load_vault_persistence_readonly(
    vault_dir: &Path,
) -> Result<Option<VaultPersistence>> {
    let path = persistence_path(vault_dir);
    match crate::settings::tolerant::read_json_readonly::<VaultPersistence>(&path)? {
        crate::settings::tolerant::FileRead::Read(saved) => Ok(Some(saved)),
        crate::settings::tolerant::FileRead::Missing
        | crate::settings::tolerant::FileRead::Unparsed(_) => Ok(None),
    }
}

/// Read the vault's record: `None` when there is none, or when it did not
/// parse and was quarantined, with its notice. What does not read is left
/// out ([`VaultPersistence`]'s module), and so is a backup record that could
/// reach a file outside the vault's backup folders, so no reader ever sees
/// one; the read logs what it left out (`file_read_corrected`), and the next
/// write drops it from the disk. A file a newer Upriv wrote is
/// [`crate::error::UprivError::FileTooNew`], and stays as it is.
pub fn load_vault_persistence(vault_dir: impl AsRef<Path>) -> Result<Option<VaultPersistence>> {
    let vault_dir = vault_dir.as_ref();
    let path = persistence_path(vault_dir);
    let id = folder_id(vault_dir);
    let read = || read_json_file::<VaultPersistence>(&path, id.as_deref());
    let first = read()?;
    let name = matches!(first, crate::settings::tolerant::FileRead::Unparsed(_))
        .then(|| crate::settings::load_vault_settings(vault_dir).ok())
        .flatten()
        .map(|settings| settings.vault.display_name);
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
    use crate::settings::tolerant::FileRead;
    let path = persistence_path(vault_dir);
    let mut saved =
        match read_json_file::<VaultPersistence>(&path, folder_id(vault_dir).as_deref())? {
            FileRead::Read(saved) => saved,
            FileRead::Missing => return Ok(None),
            FileRead::Unparsed(_) => {
                return Err(crate::error::UprivError::DataFolderExportInvalidRecord)
            }
        };
    // A transported save never participates in rotation or skip-unchanged.
    saved.backups_written.clear();
    saved.last_backups.clear();
    saved.stand_ins.clear();
    saved.drop_empty_folders();
    Ok(Some(persistence_text(&saved)?.into_bytes()))
}

/// Held from the read of a record to its write ([`hold_records`]), so a
/// close's records and those of a move of the vault's backups never undo one
/// another.
static UPDATE_GATE: CallLock = CallLock::new();

/// Hold every record for a read and the write that follows it. No
/// [`update_vault_persistence`] runs until the guard goes, so its holder calls
/// none.
pub(super) fn hold_records() -> CallGuard<'static> {
    UPDATE_GATE.lock()
}

/// Read this vault's record, change it, and write it back. A vault with no
/// record yet, or one whose record did not parse, gets a closed one.
pub(super) fn update_vault_persistence(
    vault_dir: &Path,
    vault_id: &str,
    change: impl FnOnce(&mut VaultPersistence),
) -> Result<()> {
    let _held = hold_records();
    let mut persistence = load_or_new_record(vault_dir, vault_id)?;
    change(&mut persistence);
    write_vault_persistence(&persistence_path(vault_dir), &persistence)
}

/// The vault's record. For a vault with none, a closed one named as its
/// `vault_settings.toml` names it, or by its id.
pub(super) fn load_or_new_record(vault_dir: &Path, vault_id: &str) -> Result<VaultPersistence> {
    if let Some(saved) = load_vault_persistence(vault_dir)? {
        return Ok(saved);
    }
    let display_name = crate::settings::load_vault_settings(vault_dir)
        .map(|settings| settings.vault.display_name)
        .unwrap_or_else(|_| vault_id.to_string());
    Ok(VaultPersistence::closed(
        vault_id.to_string(),
        display_name,
        None,
    ))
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

/// Read the vault's record for a close, which then writes it under the same
/// [`hold_records`]: `None` when there is none, or when it did not parse and
/// was quarantined. A file a newer Upriv wrote, or one that cannot be read, is
/// skipped and logged (`vault_persistence_skipped`), never written over.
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
/// not read the write as a change outside Upriv, with the `tree` the index
/// holds, or `None` when the writer could not open it.
pub(crate) fn record_store_hash(
    vault_dir: &Path,
    vault_id: &str,
    tree: Option<String>,
) -> Result<()> {
    let hash = crate::store::content_hash_hex(vault_dir.join(crate::paths::STORE_DIR_NAME))?;
    update_vault_persistence(vault_dir, vault_id, |persistence| {
        persistence.content_hash = Some(hash);
        persistence.index_hash = tree;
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
/// change, a rebuild): the store's new content `hash` is recorded with the
/// `tree` it holds, so the list does not read the change as a crash, and no
/// zip written before counts as the store as it is, so with `[backup]
/// keep_current` the next close writes one unless Back up now did. A rebuild
/// also records what its new tree holds (`files_bytes`).
pub(super) fn record_store_rewritten(
    vault_dir: &Path,
    vault_id: &str,
    display_name: &str,
    hash: &str,
    tree: Option<String>,
    files_bytes: Option<u64>,
) -> Result<()> {
    update_vault_persistence(vault_dir, vault_id, |persistence| {
        persistence.vault_id = vault_id.to_string();
        persistence.display_name = display_name.to_string();
        persistence.content_hash = Some(hash.to_string());
        persistence.index_hash = tree;
        if files_bytes.is_some() {
            persistence.files_bytes = files_bytes;
        }
        persistence.mark_store_rewritten();
    })?;
    forget_skipped_hash(vault_dir);
    Ok(())
}

/// Drop the last-backup records of `devices`: their backup groups were removed.
pub(crate) fn forget_device_records(
    vault_dir: &Path,
    vault_id: &str,
    devices: &[DeviceId],
) -> Result<()> {
    let Some(saved) = load_vault_persistence(vault_dir)? else {
        return Ok(());
    };
    let named = |id| saved.last_backups.contains_key(id) || saved.stand_ins.contains_key(id);
    if !devices.iter().any(named) {
        return Ok(());
    }
    update_vault_persistence(vault_dir, vault_id, |persistence| {
        for id in devices {
            persistence.last_backups.remove(id);
            persistence.stand_ins.remove(id);
        }
    })
}

/// This device used the choice `used` of the vault's `list`, whose first one
/// is `first` (the two by their [`StandIn`] names). Whether the person is
/// told: a record that does not read or write tells again rather than never.
pub(super) fn note_folder_in_use(
    vault_dir: &Path,
    vault_id: &str,
    list: VaultList,
    first: &str,
    used: &str,
) -> bool {
    let now = StandIn::between(first, used);
    let Some(device) = this_device().id.clone() else {
        return now.is_some();
    };
    let before = load_vault_persistence(vault_dir)
        .ok()
        .flatten()
        .and_then(|saved| saved.this_device_stand_in(list).cloned());
    if before == now {
        return false;
    }
    let news = StandIn::is_news(before.as_ref(), now.as_ref(), first);
    let _ = update_vault_persistence(vault_dir, vault_id, |saved| {
        let kept = saved.stand_ins.entry(device).or_default();
        match list {
            VaultList::BackupFolder => kept.backup_folder = now,
            VaultList::UnlockedFolder => kept.unlocked_folder = now,
        }
        saved
            .stand_ins
            .retain(|_, kept| *kept != StandIns::default());
    });
    news
}

#[cfg(test)]
mod tests {
    use super::*;

    fn written(name: &str, folder: &str) -> WrittenZip {
        WrittenZip {
            written_at: "2026-01-01T00:00:00.000Z".into(),
            pending: None,
            name: name.into(),
            folder: folder.into(),
            index_hash: None,
            damaged: Vec::new(),
        }
    }

    /// `<tmp>/notes`, a vault folder of its own.
    fn notes_dir(tmp: &tempfile::TempDir) -> PathBuf {
        let dir = tmp.path().join("notes");
        crate::host_fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A move of the vault's backups records its steps while a close writes
    /// what it did: the close reads and writes the records in one hold.
    #[test]
    fn a_close_waits_for_the_records_and_keeps_what_was_written() {
        use crate::test_support::{data_folder_with, quiet_settings, FAST_KDF};
        use crate::vault::{close_vault, create_vault, open_vault};

        let password = b"pass-word-ok";
        let (_tmp, root) = data_folder_with(&[]);
        let id = "records-held";
        create_vault(&root, quiet_settings(id, id), password, FAST_KDF).unwrap();
        open_vault(&root, id, password).unwrap();
        let dir = root.vault_dir(id).unwrap();
        let held = hold_records();
        std::thread::scope(|scope| {
            let close = scope.spawn(|| close_vault(&root, id));
            std::thread::sleep(std::time::Duration::from_millis(500));
            assert!(!close.is_finished());
            let mut saved = load_vault_persistence(&dir)
                .unwrap()
                .unwrap_or_else(|| VaultPersistence::closed(id.into(), "Notes".into(), None));
            saved.backups_written = vec![written("20260101000000-notes.zip", DEFAULT_FOLDER_REF)];
            save_vault_persistence(&dir, &saved).unwrap();
            drop(held);
            close.join().unwrap().unwrap();
        });
        let saved = load_vault_persistence(&dir).unwrap().unwrap();
        assert_eq!(saved.backups_written.len(), 1);
        assert!(saved.content_hash.is_some());
    }

    #[test]
    fn a_record_round_trips_with_its_format_version_first() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = notes_dir(&tmp);
        let mut saved = VaultPersistence::closed("notes".into(), "Notes".into(), Some("h".into()));
        saved.backups_written = vec![written("20260101000000-notes.zip", DEFAULT_FOLDER_REF)];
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
        let at = "2026-01-01T00:00:00.000Z";
        let body = serde_json::json!({
            "format_version": 1,
            "future_field": 1,
            "vault_id": "notes",
            "display_name": "Notes",
            "content_hash": 7,
            "index_hash": 7,
            "files_bytes": "many",
            "backups_written": [
                { "written_at": at, "name": "20260101000000-notes.zip", "folder": "data", "future_field": 1 },
                { "written_at": at, "name": "20260102000000-notes.zip" },
                { "name": "20260102000000-notes.zip", "folder": "data" },
                { "written_at": at, "name": "20260102000000-notes.zip", "folder": "data", "index_hash": 7 },
                { "written_at": at, "name": "20260103000000-notes.zip", "folder": "data" },
            ],
            "backups_deleting": [
                { "name": "20260104000000-notes.zip", "folder": "data", "saved": "yes" },
            ],
            "last_backups": {
                laptop.as_str(): { "index_hash": "tree", "rewritten": "no" },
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
        assert_eq!(read.index_hash, None);
        assert_eq!(read.files_bytes, None);
        assert_eq!(
            read.backups_written,
            vec![
                written("20260101000000-notes.zip", DEFAULT_FOLDER_REF),
                written("20260103000000-notes.zip", DEFAULT_FOLDER_REF),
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
        saved.backups_written = vec![written("20260101000000-notes.zip", DEFAULT_FOLDER_REF)];
        save_vault_persistence(dir.path(), &saved).unwrap();

        update_vault_persistence(dir.path(), "notes", |persistence| {
            persistence.content_hash = Some("hash".into());
        })
        .unwrap();

        let loaded = load_vault_persistence(dir.path()).unwrap().unwrap();
        assert_eq!(loaded.content_hash.as_deref(), Some("hash"));
        assert_eq!(loaded.backups_written, saved.backups_written);
    }

    /// A vault whose one zip holds `tree`, as two devices last backed it up.
    fn backed_up_by_two_devices(tree: &str) -> VaultPersistence {
        let mut saved = VaultPersistence::closed("notes".into(), "Notes".into(), None);
        saved.backups_written = vec![WrittenZip {
            index_hash: Some(tree.into()),
            ..written("20260101000000-notes.zip", DEFAULT_FOLDER_REF)
        }];
        for machine in [b"laptop".as_slice(), b"desk"] {
            saved.last_backups.insert(
                DeviceId::from_machine_id(machine),
                BackupDeviceRecord {
                    index_hash: Some(tree.into()),
                    backed_up: true,
                    rewritten: false,
                },
            );
        }
        saved
    }

    #[test]
    fn a_rewritten_store_is_in_no_zip_and_marks_every_device() {
        let dir = tempfile::tempdir().unwrap();
        let saved = backed_up_by_two_devices("tree");
        save_vault_persistence(dir.path(), &saved).unwrap();

        let tree = Some("rebuilt".to_string());
        record_store_rewritten(dir.path(), "notes", "Notes", "new", tree, None).unwrap();

        let loaded = load_vault_persistence(dir.path()).unwrap().unwrap();
        assert_eq!(loaded.content_hash.as_deref(), Some("new"));
        assert_eq!(loaded.index_hash.as_deref(), Some("rebuilt"));
        // The zip stays recorded, and holds the store as it is no more.
        assert_eq!(
            loaded.backups_written,
            vec![written("20260101000000-notes.zip", DEFAULT_FOLDER_REF)]
        );
        assert_eq!(loaded.last_backups.len(), 2);
        for record in loaded.last_backups.values() {
            assert_eq!(
                record,
                &BackupDeviceRecord {
                    index_hash: Some("tree".into()),
                    backed_up: true,
                    rewritten: true,
                }
            );
        }
    }

    /// A new write key names the same files anew: every record of that tree
    /// follows, and a record of other files stays.
    #[test]
    fn a_new_write_key_renames_a_tree_on_every_record_of_it() {
        let dir = tempfile::tempdir().unwrap();
        let mut saved = backed_up_by_two_devices("old");
        let other = WrittenZip {
            index_hash: Some("other".into()),
            ..written("20260102000000-notes.zip", DEFAULT_FOLDER_REF)
        };
        let unknown = written("20260103000000-notes.zip", DEFAULT_FOLDER_REF);
        saved
            .backups_written
            .extend([other.clone(), unknown.clone()]);
        save_vault_persistence(dir.path(), &saved).unwrap();

        rekey_backup_index_hashes(dir.path(), "notes", "old", "new").unwrap();

        let loaded = load_vault_persistence(dir.path()).unwrap().unwrap();
        let mut expected = backed_up_by_two_devices("new");
        expected.backups_written.extend([other, unknown]);
        assert_eq!(loaded.backups_written, expected.backups_written);
        assert_eq!(loaded.last_backups, expected.last_backups);
    }

    #[test]
    fn a_folder_gets_one_reference_per_device_and_goes_with_its_last_zip() {
        let mut saved = VaultPersistence::closed("notes".into(), "Notes".into(), None);
        let (b, c) = if cfg!(windows) {
            (r"\\?\B:\upriv-backups\notes", r"\\?\C:\upriv-backups\notes")
        } else {
            ("/mnt/b/upriv-backups/notes", "/mnt/c/upriv-backups/notes")
        };
        let mut reference = |dir: &str, id| saved.folder_ref_for(Path::new(dir), id);
        assert_eq!(reference(b, None), "f1");
        assert_eq!(reference(b, None), "f1");
        assert_eq!(reference(c, None), "f2");
        saved.backups_written = vec![written("20260101000000-notes.zip", "f2")];
        saved.drop_empty_folders();
        assert!(saved.folder("f1").is_none());
        assert!(saved.folder("f2").is_some());
        assert_eq!(saved.folder_ref_for(Path::new(b), None), "f3");
        saved.backups_written.clear();
        saved.drop_empty_folders();
        assert!(saved.backup_folders.is_empty());
    }

    #[test]
    fn a_zip_whose_delete_did_not_finish_keeps_its_folder_and_shows_no_outside_backup() {
        let mut saved = VaultPersistence::closed("notes".into(), "Notes".into(), None);
        let reference = saved.folder_ref_for(Path::new("/mnt/b/upriv-backups/notes"), None);
        saved.backups_deleting = vec![DeletingZip {
            written_at: None,
            name: "20260101000000-notes.zip".into(),
            folder: reference.clone(),
            pinned: false,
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
            written_at: "2026-01-01T00:00:00.000Z".into(),
            pending: Some(pending),
            name: "20260102000000-notes.zip".into(),
            folder: reference.clone(),
            index_hash: None,
            damaged: Vec::new(),
        }];
        assert!(!saved.has_outside_backups(), "a pending write is no backup");
        saved.backups_written = vec![written("20260102000000-notes.zip", &reference)];
        assert!(saved.has_outside_backups());
        saved.backups_written = vec![written("20260102000000-notes.zip", DEFAULT_FOLDER_REF)];
        assert!(!saved.has_outside_backups());
    }

    #[test]
    fn a_record_reads_its_mode_and_an_absent_or_unknown_one_as_keys() {
        let dir = tempfile::tempdir().unwrap();
        let mut saved = VaultPersistence::closed("notes".into(), "Notes".into(), None);
        saved.backups_deleting = vec![DeletingZip {
            written_at: None,
            name: "20260101000000-notes.zip".into(),
            folder: DEFAULT_FOLDER_REF.into(),
            pinned: true,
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
            reference: reference.into(),
            device: "desk".into(),
            system: DeviceSystem::Linux,
            path: path.into(),
            id: None,
        };
        let deleting = |name: &str, folder: &str| DeletingZip {
            written_at: None,
            name: name.into(),
            folder: folder.into(),
            pinned: false,
            overwrite: DeleteMode::Keys,
        };
        let mut saved = VaultPersistence::closed("notes".into(), "Notes".into(), None);
        saved.backup_folders = vec![
            folder("f1", "/mnt/b/upriv-backups/notes"),
            folder("f2", "/home/alice"),
        ];
        saved.backups_written = vec![
            written("20260101000000-notes.zip", "f1"),
            written("20260102000000-notes.zip", "f2"),
            written("/home/alice/.ssh/id_ed25519", DEFAULT_FOLDER_REF),
        ];
        saved.backups_deleting = vec![
            deleting("Trip.zip", DEFAULT_FOLDER_REF),
            deleting(
                "20260104000000-notes x/../../../etc/passwd.zip",
                DEFAULT_FOLDER_REF,
            ),
            deleting("../../20260105000000-notes.zip", DEFAULT_FOLDER_REF),
            deleting("20260106000000-notes.zip", "f9"),
            // On Windows a drive-relative name drops the folder it is joined
            // to, a colon names a stream of another file, and a device name
            // is no file at all.
            deleting("C:x.zip", DEFAULT_FOLDER_REF),
            deleting("a.zip:b.zip", DEFAULT_FOLDER_REF),
            deleting("CON.zip", DEFAULT_FOLDER_REF),
            deleting(".zip", DEFAULT_FOLDER_REF),
            deleting("notes.txt", DEFAULT_FOLDER_REF),
        ];
        save_vault_persistence(dir.path(), &saved).unwrap();

        let loaded = load_vault_persistence(dir.path()).unwrap().unwrap();
        assert_eq!(
            loaded.backup_folders,
            vec![folder("f1", "/mnt/b/upriv-backups/notes")]
        );
        assert_eq!(
            loaded.backups_written,
            vec![written("20260101000000-notes.zip", "f1")]
        );
        assert_eq!(
            loaded.backups_deleting,
            vec![deleting("Trip.zip", DEFAULT_FOLDER_REF)]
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
        forget_device_records(dir.path(), "notes", std::slice::from_ref(&laptop)).unwrap();
        let loaded = load_vault_persistence(dir.path()).unwrap().unwrap();
        assert_eq!(loaded.last_backups.keys().collect::<Vec<_>>(), vec![&desk]);
    }
}
