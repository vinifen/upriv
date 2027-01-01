//! Frozen ciphertext copies of `store/` as Stored zips with no zip password.
//!
//! A vault's backups go to the first folder of its backup list on this device
//! that works: the default folder (`upriv-backups/<id>/` beside `.upriv`) or a
//! row ([`super::backup_folder`]). Each folder holds two
//! ([`crate::folder_list::backup_dirs`]): `rotating/`, where each close writes
//! `<stamp>-<id>.zip` and rotation deletes the oldest, and `saves/`, where
//! nothing is deleted on its own. A named backup is `saves/<name>.zip`, its
//! file name the name the window shows. A backup stays in the folder it was
//! written to: zips elsewhere stay listed, and only the folder in use rotates.
//!
//! A backup is known by what it holds, never by its file name: a regular file
//! whose name ends in `.zip`, whose central directory holds a store envelope
//! (`super::zip_io::StoreEnvelope`), and whose `upriv-backup.json` beside
//! the vault folder reads (`super::backup_meta`), which says when it was
//! written.
//! Anything else in a backup folder is no backup: it is not listed, rotated,
//! renamed, or exported as one, and Upriv never deletes it on its own.
//!
//! A key names a zip by its folder's reference, never by a path:
//! `<folder>/rotating/<name>` or `<folder>/saves/<name>`, with `data` for the
//! data folder and a row's own key for the folder in use before a zip of this
//! vault is recorded there.
//!
//! Upriv deletes on its own only the zips on the list it keeps of what it
//! wrote (`backups_written`), so a person's own files, and a copy of the data
//! folder that shares a folder, are left alone.

use crate::host_fs::HostFsQuery;
use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use serde::Serialize;

use super::backup_delete::{
    drop_records, erase_targets, mode_counts, record_targets, set_targets_aside, Target,
};
use super::backup_folder::{
    away_or_another, check_readable, check_target, folder_in_use, follow_moved_folders,
    load_persistence_following, reach, reachable_targets, ready_upriv_folder, remove_if_empty,
    targets, zip_bytes_of, BackupTarget, InUse,
};
use super::carried_backups::{CarriedBackup, CarriedNames};
use super::carried_settings::snapshot_settings_bytes;
use super::erase::{DeleteMode, Eraser, Reach};
use super::export_folder::{
    check_export_folder, ExportedFile, NumberedExportName, NumberedExportTarget,
};
use super::lost_data::{lost_since, LostData};
use super::named_folders::NamedFolders;
use super::partial::{discard_partial, PartialWork};
use super::persistence::{
    backup_written_at, holds_another, load_vault_persistence, note_folder_in_use, recorded_tree,
    update_vault_persistence, BackupDeviceRecord, BackupFolderRef, DeletingZip, VaultList,
    VaultPersistence, WrittenZip, DEFAULT_FOLDER_REF,
};
use super::zip_io::{open_backup, read_small_zip_entry, BackupRead, OpenedBackup};
use crate::device::{this_device, DeviceSystem};
use crate::error::{Result, UprivError};
use crate::failure::classify_write_failure;
use crate::folder_list::backup::{upriv_folder_of, BackupPlace};
use crate::folder_list::backup_dirs::{
    backups_of, make_zips_dir, remove_empty_backup_folder, remove_empty_zips_dirs, zips_dir,
    zips_dir_name, zips_dirs,
};
use crate::folder_list::folder_file::{remove_if_only_file, FolderFile, NewerFile};
use crate::folder_list::{first_that_works, ListKind, ListedRow, Skipped, Switch, Try, Walk};
use crate::folder_probe::{
    flush_is_unsupported, FolderState, FOLDER_STATUS_CHECK_LIMIT, FOLDER_SWITCH_CHECK_LIMIT,
};
use crate::logging::{log_event, LogLevel};
use crate::paths::{
    default_backup_folder, is_vault_id_part, text_for_file_name, vault_id_is_valid, DataFolder,
    STORE_DIR_NAME,
};
use crate::renames::{refused, rename_durable, RenameError, Renames};
use crate::runtime_state::{hold_vault, UnfinishedWork};
use crate::session::{
    are_vault_backups_in_use_at, ensure_backups_free, ensure_data_folder_idle, is_backup_read,
    try_with_vault_dir_lock, with_vault_dir_lock, BackupReadGuard, Job, JobKind,
};
use crate::settings::list_saves::keep_folder_file;
use crate::settings::{load_vault_settings, VaultBackupRetention, VaultSettings};
use crate::store::{load_header, portable_name, KdfCost, KeyId, StoreAnchor, VaultHeader};
use crate::time::{filename_stamp_at, filename_stamp_to_time, utc_filename_stamp};

/// Ends the name of a zip set aside for its delete: `<name>.deleting`.
/// Nothing reads it as a backup.
pub(crate) const SET_ASIDE_SUFFIX: &str = ".deleting";
/// Names a finished zip tries when another computer took each one first.
const INSTALL_NAME_TRIES: usize = 8;
/// Names a renamed backup tries, its own first, then `_2` and on.
const RENAME_NAME_TRIES: usize = 999;
/// Longest name of a backup, in characters.
pub const BACKUP_NAME_MAX_CHARS: usize = 80;

/// One zip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupEntry {
    /// Selects this zip: `<folder>/rotating/<file>` or `<folder>/saves/<file>`.
    pub key: String,
    /// When it was written, UTC `YYYYMMDDHHmmss`, from its
    /// `upriv-backup.json`.
    pub stamp: String,
    /// On-disk name: `<stamp>-<id>.zip`, the id cut to fit
    /// ([`backup_zip_filename`]), or `<name>.zip` once named.
    pub file_name: String,
    /// The file's name without `.zip`; empty while it has the form a backup
    /// is written with ([`backup_name_of`]).
    pub name: String,
    /// The folder the zip's store sits in: the id of its vault when it was
    /// written.
    pub vault_id: String,
    /// [`Self::stamp`] as an ISO 8601 time.
    pub created_at: String,
    pub size_bytes: u64,
    pub saved: bool,
    #[serde(serialize_with = "crate::host_fs::serialize_path")]
    pub path: PathBuf,
    /// Its header opens with less effort than the vault's: less memory or
    /// fewer passes. Someone who has this zip guesses the password at that
    /// lower cost.
    pub weaker_unlock: bool,
    /// Its header asks more memory or more passes than the vault's, and less
    /// of neither.
    pub stronger_unlock: bool,
    /// Its header carries a different password generation (`since`) than the
    /// vault's current header (for example, from before a password change).
    pub different_password: bool,
    /// The vault's record names it, or it is in the default folder. One that is
    /// not was written by another data folder, or put there by hand: Upriv
    /// never rotates it, and a rename leaves it unless the person takes it.
    pub on_record: bool,
    /// How long a name of this backup can be where naming it puts it.
    pub name_room: BackupNameRoom,
}

/// How long a name the person gives a backup can be, as its file name
/// `<name>.zip` in `saves/` of its folder: in UTF-16 units and in bytes of
/// UTF-8. A name within both, and within [`BACKUP_NAME_MAX_CHARS`], fits, so
/// the window stops taking characters there.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct BackupNameRoom {
    pub units: usize,
    pub bytes: usize,
}

/// Which folder a section of the listing shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SectionKind {
    Default,
    /// The folder this device writes to now, when it is not the default folder.
    InUse,
    /// A folder that is not in use: Upriv writes nothing there, and deletes
    /// nothing there on its own.
    Other,
}

/// One folder's backups, and what it can do now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSection {
    /// `data`, a folder reference, or the row of a folder no zip of this
    /// vault is recorded in ([`BackupPlace::key`]).
    pub folder: String,
    pub kind: SectionKind,
    #[serde(serialize_with = "crate::host_fs::serialize_path")]
    pub path: PathBuf,
    /// The device that wrote there; none for the default folder.
    pub device: Option<SectionDevice>,
    pub status: FolderState,
    /// The backups it holds. A zip whose delete started is never one.
    pub entries: Vec<BackupEntry>,
    /// The zips whose delete started there and did not finish.
    pub deleting: Vec<BackupDeletingEntry>,
    /// The zips there a newer Upriv wrote: never listed, never rotated.
    pub too_new_count: usize,
    /// The zips there whose read failed (an I/O or permission error): never
    /// listed, and an export of this folder waits until they read.
    pub unreadable_count: usize,
}

/// A zip whose delete started and did not finish: set aside as
/// `<name>.deleting`, or still under its name. Continue or Delete now
/// finishes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupDeletingEntry {
    /// Selects it, with the zip's name: `<folder>/rotating/<name>` or
    /// `<folder>/saves/<name>`.
    pub key: String,
    /// The zip's file name.
    pub file_name: String,
    /// Its name, as [`BackupEntry::name`] reads it.
    pub name: String,
    pub saved: bool,
    /// Of the file found; 0 when its folder could not be read.
    pub size_bytes: u64,
    pub mode: DeleteMode,
}

/// The device that wrote a folder's zips: its ID
/// ([`crate::device::ThisDevice::record_key`]) and its system, from which
/// the UI names it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SectionDevice {
    pub id: String,
    pub system: DeviceSystem,
}

/// Every backup Upriv can see, one section per folder: the default folder, the
/// folder in use, then the others. Each folder is checked with its own
/// limit, and a folder that fails lists what it can.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupListing {
    pub sections: Vec<BackupSection>,
}

impl BackupListing {
    pub fn entries(&self) -> impl Iterator<Item = &BackupEntry> {
        self.sections
            .iter()
            .flat_map(|section| section.entries.iter())
    }
}

/// A backup that was just written.
#[derive(Debug, Clone)]
pub(crate) struct WrittenBackup {
    /// When it was written: the stamp of the second its `upriv-backup.json`
    /// holds. Its
    /// file name starts with a later one when another zip took that name
    /// first ([`install_zip`]).
    pub stamp: String,
    pub path: PathBuf,
    /// The reference of the folder it is in.
    pub folder: String,
    /// The folder is not the one the last backup went to ([`Switch`]).
    pub switched: Option<Switch>,
    /// Older zips rotation kept in `saves/` because they hold data the vault
    /// lost on the disk outside Upriv ([`super::lost_data`]).
    pub kept: usize,
    /// The choice that folder is, and what the file of a row's says.
    place: BackupPlace,
    folder_file: Option<FolderFile>,
}

impl WrittenBackup {
    /// Its file name.
    pub(crate) fn file_name(&self) -> Option<String> {
        self.path
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_string)
    }

    /// Keep the ID and the name of its folder with the row. The caller holds
    /// the vault's directory lock.
    fn keep_folder(&self, root: &DataFolder, vault_dir: &Path) {
        if let (Some(file), Some(row)) = (&self.folder_file, self.place.listed()) {
            keep_folder_file(root, vault_dir, ListKind::BackupFolder, row, file);
        }
    }
}

/// A save made by Back up now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedBackup {
    pub entry: BackupEntry,
    pub switched: Option<Switch>,
    /// Zips of this vault are recorded in other folders
    /// once this one is ([`VaultPersistence::has_outside_backups`]), as the
    /// vault list reads it.
    pub outside_backups: bool,
}

/// The stamp of `file` when it has the form a backup is written with:
/// `<stamp>-<id>.zip`, the id cut at its end as [`with_id_part`] does, or
/// `<stamp>.zip`. A file in that form has no name ([`backup_name_of`]); a
/// name the person gives never takes it ([`named_zip_filename`]). This
/// stamp keeps file names apart ([`unused_backup_stamp`]); when a backup was
/// written comes from its `upriv-backup.json`.
fn unnamed_stamp(file: &str) -> Option<String> {
    let stem = file.strip_suffix(".zip")?;
    let stamp = stem
        .get(..BACKUP_STAMP_LEN)
        .filter(|stamp| is_backup_stamp(stamp))?;
    let id = &stem[BACKUP_STAMP_LEN..];
    let id_fits = id.is_empty() || id.strip_prefix('-').is_some_and(is_vault_id_part);
    id_fits.then(|| stamp.to_string())
}

/// The name of the backup whose file is `file`: its file name without
/// `.zip`, or nothing while it has the form a backup is written with
/// ([`unnamed_stamp`]).
pub(super) fn backup_name_of(file: &str) -> String {
    if unnamed_stamp(file).is_some() {
        return String::new();
    }
    file.strip_suffix(".zip").unwrap_or(file).to_string()
}

/// One file name of a zip, which joined to a folder names one file of that
/// folder on every system: longer than `.zip`, ending in it, and as
/// [`portable_name`] leaves it, so it holds no separator, no character a
/// system refuses, no Windows device name, and no end a system drops, in at
/// most 255 bytes. On Windows `C:x.zip` would leave the folder it is joined
/// to, `a.zip:b.zip` names a stream of `a.zip`, and `CON.zip` a device.
pub(super) fn is_zip_file_name(file: &str) -> bool {
    file.len() > ".zip".len() && file.ends_with(".zip") && portable_name(file) == file
}

fn stamp_from_partial_name(name: &str) -> Option<String> {
    unnamed_stamp(name.strip_suffix(".partial")?)
}

/// The stamp of a zip set aside for its delete. Its name stays taken until
/// the zip is gone: the delete erases what bears that name.
fn stamp_from_set_aside_name(name: &str) -> Option<String> {
    unnamed_stamp(name.strip_suffix(SET_ASIDE_SUFFIX)?)
}

/// Digits of a backup's stamp.
const BACKUP_STAMP_LEN: usize = 14;

/// A backup's stamp: UTC `YYYYMMDDHHmmss`.
fn is_backup_stamp(stamp: &str) -> bool {
    stamp.len() == BACKUP_STAMP_LEN && stamp.bytes().all(|b| b.is_ascii_digit())
}

/// Longest path, in UTF-16 units, that Windows and the tools that open or
/// unpack a zip there take with no long-path prefix: `MAX_PATH` less its end.
const WINDOWS_PATH_MAX: usize = 259;
/// Longest file name, in bytes, that Linux and Android file systems hold.
const FILE_NAME_MAX_BYTES: usize = 255;
/// What follows a backup's name in the file its export writes
/// ([`single_backup_export_stem`], [`ExportFile`](super::export_folder::ExportFile)),
/// with a number of two digits: the longest that follows it anywhere.
const EXPORT_NAME_TAIL: &str = "-backup_99.zip.upriv-part";

/// The room a backup's file name has in a backup folder. Its path stays within
/// [`WINDOWS_PATH_MAX`] with the `.deleting` its delete adds, and the file its
/// export writes within [`FILE_NAME_MAX_BYTES`], on every system, since a
/// folder moves between them. Measured in the longer of `rotating/` and
/// `saves/`, so a zip that fits one fits the other.
struct NameRoom {
    units: usize,
    bytes: usize,
}

impl NameRoom {
    fn of(backups: &Path) -> Self {
        let units_of = |dir: &Path| crate::host_fs::path_text(dir).encode_utf16().count();
        let folder = zips_dirs(backups).map(|(dir, _)| units_of(&dir));
        let folder = folder.into_iter().max().unwrap_or_default();
        // The separator before the file name.
        let units = WINDOWS_PATH_MAX.saturating_sub(folder + 1 + SET_ASIDE_SUFFIX.len());
        Self {
            units,
            bytes: FILE_NAME_MAX_BYTES - (EXPORT_NAME_TAIL.len() - ".zip".len()),
        }
    }

    fn takes(&self, file: &str) -> bool {
        file.encode_utf16().count() <= self.units && file.len() <= self.bytes
    }

    /// What `<name>.zip` leaves for the name.
    fn for_name(&self) -> BackupNameRoom {
        // ASCII: each character is one UTF-16 unit and one byte.
        let fixed = ".zip".len();
        BackupNameRoom {
            units: self.units.saturating_sub(fixed),
            bytes: self.bytes.saturating_sub(fixed),
        }
    }
}

/// The room a name of the zip at `path` has.
fn name_room_of(path: &Path) -> BackupNameRoom {
    backups_of(path)
        .map(|backups| NameRoom::of(backups).for_name())
        .unwrap_or_default()
}

/// The checks a backup's file name starts from: a stamp, and the id of the
/// vault it holds.
fn check_stamp_and_id(stamp: &str, vault_id: &str) -> Result<()> {
    if is_backup_stamp(stamp) && vault_id_is_valid(vault_id) {
        Ok(())
    } else {
        Err(UprivError::VaultPathNotFound(format!("{stamp}-{vault_id}")))
    }
}

/// `<stamp>-<id><tail>` with as much of `vault_id` as `room` takes, cut at
/// its end between characters; `None` when none of it fits.
fn with_id_part(room: &NameRoom, stamp: &str, vault_id: &str, tail: &str) -> Option<String> {
    let named = |id: &str| format!("{stamp}-{id}{tail}");
    let ends = vault_id.char_indices().map(|(at, c)| at + c.len_utf8());
    let kept = ends
        .map(|end| &vault_id[..end])
        .take_while(|id| room.takes(&named(id)))
        .last()?;
    Some(named(kept))
}

/// The file name of the backup `stamp` of `vault_id` in a folder with
/// `room`: `<stamp>-<id>.zip`, the id cut as [`with_id_part`] does, or
/// `<stamp>.zip` when none of it fits. A backup is always written, so a name
/// that does not fit even then is still the name it takes.
fn backup_zip_filename(room: &NameRoom, stamp: &str, vault_id: &str) -> Result<String> {
    check_stamp_and_id(stamp, vault_id)?;
    Ok(with_id_part(room, stamp, vault_id, ".zip").unwrap_or_else(|| format!("{stamp}.zip")))
}

/// The name the person typed as a backup keeps it, which is its file name:
/// each emoji made `_`, its runs of spaces made one, the dots and spaces at
/// its end dropped. Refused (`backup_name_invalid`) when more than
/// [`BACKUP_NAME_MAX_CHARS`] characters, or when nothing is left.
fn stored_backup_name(typed: &str) -> Result<String> {
    let name = crate::paths::normalize_stored_name(&text_for_file_name(typed));
    if name.chars().count() > BACKUP_NAME_MAX_CHARS {
        return Err(UprivError::BackupNameInvalid);
    }
    let name = name.trim_end_matches(['.', ' ']);
    if name.is_empty() {
        return Err(UprivError::BackupNameInvalid);
    }
    Ok(name.to_string())
}

/// The file name of a backup named `name` ([`stored_backup_name`]) in
/// `saves/` of a folder with `room`: `<name>.zip` as [`portable_name`] makes
/// it, so a character a system refuses is `_` and a Windows device name
/// takes `_` (`CON` gives `CON_.zip`). Refused (`backup_name_invalid`) when
/// it would have the form a backup is written with ([`unnamed_stamp`]): it
/// would read back as no name. Refused (`backup_name_too_long`) when it does
/// not fit `room`.
fn named_zip_filename(room: &NameRoom, name: &str) -> Result<String> {
    let file = portable_name(&format!("{name}.zip"));
    if unnamed_stamp(&file).is_some() || !is_zip_file_name(&file) {
        return Err(UprivError::BackupNameInvalid);
    }
    if !room.takes(&file) {
        return Err(UprivError::BackupNameTooLong);
    }
    Ok(file)
}

/// The file name of a backup named `name` ([`stored_backup_name`]) whose
/// `<name>.zip` is taken: `<name>_<number>.zip` as [`portable_name`] makes
/// it, with the end of the name cut between characters until it fits
/// `room`. `None` when nothing of the name is left.
fn numbered_zip_filename(room: &NameRoom, name: &str, number: usize) -> Option<String> {
    let suffix = format!("_{number}.zip");
    let ends = name.char_indices().map(|(at, c)| at + c.len_utf8()).rev();
    ends.map(|end| portable_name(&format!("{}{suffix}", &name[..end])))
        .find(|file| room.takes(file))
}

/// A parsed key: the folder, `saves/` or `rotating/`, and the file.
pub(super) struct BackupKey<'a> {
    pub(super) folder: &'a str,
    pub(super) saved: bool,
    pub(super) file: &'a str,
}

fn is_folder_key(folder: &str) -> bool {
    folder == DEFAULT_FOLDER_REF
        || ListedRow::is_key(folder)
        || folder
            .strip_prefix('f')
            .is_some_and(|number| !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit()))
}

pub(super) fn parse_backup_key(key: &str) -> Result<BackupKey<'_>> {
    let refused = || UprivError::VaultPathNotFound(key.into());
    let (folder, rest) = key.split_once('/').ok_or_else(refused)?;
    let (dir, file) = rest.split_once('/').ok_or_else(refused)?;
    let saved = [false, true]
        .into_iter()
        .find(|saved| zips_dir_name(*saved) == dir)
        .ok_or_else(refused)?;
    if !is_folder_key(folder) || !is_zip_file_name(file) {
        return Err(refused());
    }
    Ok(BackupKey {
        folder,
        saved,
        file,
    })
}

/// The key part of a backup's locator (`super::import::parse_backup_import_path`):
/// what [`parse_backup_key`] reads.
pub(crate) fn split_backup_locator(rest: &str) -> Option<String> {
    parse_backup_key(rest).ok().map(|_| rest.to_string())
}

pub(super) fn entry_key(folder: &str, saved: bool, file: &str) -> String {
    format!("{folder}/{}/{file}", zips_dir_name(saved))
}

/// The folder a key's folder names for this vault.
pub(super) fn key_dir(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
    saved: Option<&VaultPersistence>,
    folder: &str,
) -> Result<PathBuf> {
    match folder {
        DEFAULT_FOLDER_REF => Ok(default_backup_folder(vault_dir)),
        row if ListedRow::is_key(row) => reachable_targets(root, vault_id, vault_dir)
            .into_iter()
            .find(|(target, _)| target.place.key() == row)
            .map(|(target, _)| target.dir)
            .ok_or_else(|| UprivError::VaultPathNotFound(row.into())),
        reference => saved
            .and_then(|saved| saved.folder(reference))
            .and_then(|folder| folder.candidate())
            .ok_or_else(|| UprivError::VaultPathNotFound(reference.into())),
    }
}

/// The zip a key names: a backup (a regular file that holds a store envelope
/// and a `upriv-backup.json` that reads), whose delete has not started (no
/// record of it, set aside or not yet).
pub(super) fn locate_backup_zip(root: &DataFolder, vault_id: &str, key: &str) -> Result<PathBuf> {
    locate_backup(root, vault_id, key).map(|(path, _)| path)
}

/// [`locate_backup_zip`], with what the zip says of itself, from the one
/// open that tells it is a backup.
fn locate_backup(root: &DataFolder, vault_id: &str, key: &str) -> Result<(PathBuf, ZipMeta)> {
    let parsed = parse_backup_key(key)?;
    let vault_dir = root.vault_dir(vault_id)?;
    let saved = load_vault_persistence(&vault_dir)?;
    if saved.as_ref().is_some_and(|saved| {
        saved
            .deleting_in(parsed.folder)
            .any(|deleting| deleting.name == parsed.file && deleting.saved == parsed.saved)
    }) {
        return Err(UprivError::VaultPathNotFound(key.into()));
    }
    let dir = key_dir(root, vault_id, &vault_dir, saved.as_ref(), parsed.folder)?;
    if !check_backup_path(&dir, parsed.saved)? {
        return Err(UprivError::VaultPathNotFound(key.into()));
    }
    let path = zips_dir(&dir, parsed.saved).join(parsed.file);
    let is_file =
        crate::host_fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().host_is_file());
    let meta = if is_file {
        backup_zip_meta(&path)?
    } else {
        None
    };
    match meta {
        Some(meta) => Ok((path, meta)),
        None => Err(UprivError::VaultPathNotFound(key.into())),
    }
}

/// The zip a key names, held for a read until the guard is dropped: a backup
/// delete of it and a delete or rename of its vault refuse meanwhile, and
/// retention leaves it, so it stays the file the read began on. It is found
/// and held under the vault's lock, where a delete sets zips aside, so no
/// delete takes it between the two. A read of a backup needs no other hold:
/// the vault may be open, closing, or held by another process.
pub(super) fn hold_backup_zip(
    root: &DataFolder,
    vault_id: &str,
    key: &str,
) -> Result<(BackupReadGuard, PathBuf)> {
    let vault_dir = root.vault_dir(vault_id)?;
    with_vault_dir_lock(&vault_dir, || {
        let zip = locate_backup_zip(root, vault_id, key)?;
        Ok((BackupReadGuard::enter(&vault_dir, vec![zip.clone()])?, zip))
    })
}

/// The folder in use, as a key names it: the default folder, a reference this
/// device or another wrote there under, or its row.
fn in_use_ref(saved: Option<&VaultPersistence>, target: &BackupTarget) -> String {
    if target.is_default() {
        return DEFAULT_FOLDER_REF.to_string();
    }
    let key = this_device().record_key();
    let refs = saved
        .map(|saved| saved.backup_folders.as_slice())
        .unwrap_or(&[]);
    let there = |folder: &&BackupFolderRef| folder.is_at(&target.dir, target.id());
    refs.iter()
        .filter(|folder| folder.device == key)
        .find(there)
        .or_else(|| refs.iter().find(there))
        .map_or_else(|| target.place.key(), |folder| folder.reference.clone())
}

pub fn backup_listing(root: &DataFolder, vault_id: &str) -> Result<BackupListing> {
    scoped_listing(root, vault_id, super::BackupScope::All, true)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum ExportAvailability {
    Ready,
    Skippable,
    Refused,
    TooNew,
}

impl BackupSection {
    fn export_availability(&self) -> ExportAvailability {
        if self.too_new_count > 0 {
            ExportAvailability::TooNew
        } else if self.status == FolderState::Refused || self.unreadable_count > 0 {
            ExportAvailability::Refused
        } else if self.status.is_ok() || !self.entries.is_empty() {
            ExportAvailability::Ready
        } else {
            ExportAvailability::Skippable
        }
    }

    /// Say which of the backups `saved`, the vault's record, names.
    fn mark_record(&mut self, vault_dir: &Path, saved: Option<&VaultPersistence>) {
        if self.kind == SectionKind::Default {
            return;
        }
        let refs = folder_refs(vault_dir, saved, &self.folder, &self.path);
        for entry in &mut self.entries {
            let written_at = crate::time::filename_stamp_to_iso_millis(&entry.stamp);
            entry.on_record = saved.is_some_and(|saved| {
                saved.backups_written.iter().any(|zip| {
                    zip.name == entry.file_name
                        && Some(&zip.written_at) == written_at.as_ref()
                        && refs.contains(&zip.folder)
                })
            });
        }
    }
}

#[derive(Serialize)]
pub struct BackupPreview {
    vault: String,
    #[serde(serialize_with = "crate::host_fs::serialize_path")]
    path: PathBuf,
    active: bool,
    availability: ExportAvailability,
    count: usize,
    bytes: u64,
}

pub fn backup_preview(root: &DataFolder, id: &str) -> Result<Vec<BackupPreview>> {
    let listing = scoped_listing(root, id, super::BackupScope::All, false)?;
    let default_active = !listing
        .sections
        .iter()
        .any(|s| s.kind == SectionKind::InUse);
    Ok(listing
        .sections
        .into_iter()
        .map(|s| BackupPreview {
            vault: id.to_owned(),
            availability: s.export_availability(),
            path: s.path,
            active: s.kind == SectionKind::InUse
                || (default_active && s.kind == SectionKind::Default),
            count: s.entries.len(),
            bytes: s.entries.iter().map(|e| e.size_bytes).sum(),
        })
        .collect())
}

fn scoped_listing(
    root: &DataFolder,
    vault_id: &str,
    scope: super::BackupScope,
    maintain: bool,
) -> Result<BackupListing> {
    if scope == super::BackupScope::None {
        return Ok(BackupListing {
            sections: Vec::new(),
        });
    }
    let vault_dir = root.vault_dir(vault_id)?;
    if !vault_dir.host_is_dir() {
        return Err(UprivError::VaultNotFound(vault_dir));
    }
    let saved = if maintain {
        load_persistence_following(&vault_dir)?
    } else {
        let mut saved = load_vault_persistence(&vault_dir)?;
        saved.iter_mut().for_each(|saved| {
            follow_moved_folders(saved, &vault_dir);
        });
        saved
    };
    let vault = ZipsOf::of(&vault_dir.join(STORE_DIR_NAME));
    let mut gone = Vec::new();
    let mut listed = |folder: String,
                      kind: SectionKind,
                      dir: &Path,
                      device: Option<SectionDevice>,
                      status: FolderState| {
        let records = saved
            .iter()
            .flat_map(|saved| saved.deleting_in(&folder))
            .cloned()
            .collect();
        let mut section = section(folder, kind, dir, device, status, vault, records, &mut gone);
        section.mark_record(&vault_dir, saved.as_ref());
        section
    };
    let InUse {
        target: in_use,
        state: status,
        ..
    } = folder_in_use(
        root,
        vault_id,
        &vault_dir,
        FOLDER_STATUS_CHECK_LIMIT,
        &|| false,
    );
    let mut sections = Vec::new();
    if scope == super::BackupScope::All || in_use.is_default() {
        sections.push(listed(
            DEFAULT_FOLDER_REF.to_string(),
            SectionKind::Default,
            &default_backup_folder(&vault_dir),
            None,
            FolderState::Ok,
        ));
    }
    let mut shown: HashSet<PathBuf> = HashSet::new();
    shown.insert(default_backup_folder(&vault_dir));
    if !in_use.is_default() {
        let reference = in_use_ref(saved.as_ref(), &in_use);
        let device = saved
            .as_ref()
            .and_then(|saved| saved.folder(&reference))
            .map_or_else(
                || SectionDevice {
                    id: this_device().record_key(),
                    system: this_device().system,
                },
                |folder| SectionDevice {
                    id: folder.device.clone(),
                    system: folder.system,
                },
            );
        let current = listed(
            reference,
            SectionKind::InUse,
            &in_use.dir,
            Some(device),
            status,
        );
        sections.push(current);
        shown.insert(in_use.dir.clone());
    }
    if scope == super::BackupScope::InUse {
        return Ok(BackupListing { sections });
    }
    for folder in saved.iter().flat_map(|saved| saved.backup_folders.iter()) {
        let Some(dir) = folder.candidate() else {
            sections.push(listed(
                folder.reference.clone(),
                SectionKind::Other,
                Path::new(&folder.path),
                Some(SectionDevice {
                    id: folder.device.clone(),
                    system: folder.system,
                }),
                FolderState::Missing,
            ));
            continue;
        };
        if !shown.insert(dir.clone()) {
            continue;
        }
        let status = check_readable(&dir, FOLDER_STATUS_CHECK_LIMIT);
        sections.push(listed(
            folder.reference.clone(),
            SectionKind::Other,
            &dir,
            Some(SectionDevice {
                id: folder.device.clone(),
                system: folder.system,
            }),
            status,
        ));
    }
    if maintain {
        forget_zips_gone(&vault_dir, vault_id, saved.as_ref(), &sections);
        forget_deletes_gone(&vault_dir, vault_id, gone);
    }
    Ok(BackupListing { sections })
}

/// Records go when their zip is gone, set aside or not: the folder answered
/// and holds neither. Each is looked for again under the vault folder's
/// lock, which a backup delete holds while it renames, so a record is never
/// dropped while its zip moves. Best effort: a busy vault keeps them for a
/// later listing.
fn forget_deletes_gone(vault_dir: &Path, vault_id: &str, gone: Vec<(PathBuf, DeletingZip)>) {
    if gone.is_empty() {
        return;
    }
    let _ = try_with_vault_dir_lock(vault_dir, || {
        let saved = load_vault_persistence(vault_dir)?;
        let gone: Vec<DeletingZip> = gone
            .into_iter()
            .filter(|(base, record)| {
                let original = || {
                    record.folder == DEFAULT_FOLDER_REF
                        || saved
                            .as_ref()
                            .and_then(|s| s.folder(&record.folder))
                            .and_then(|folder| folder.candidate())
                            .as_ref()
                            == Some(base)
                };
                original()
                    && (record_gone(base, record) || replaced_before_delete(base, record))
                    && original()
            })
            .map(|(_, record)| record)
            .collect();
        if gone.is_empty() {
            return Ok(());
        }
        update_vault_persistence(vault_dir, vault_id, |persistence| {
            persistence
                .backups_deleting
                .retain(|deleting| !gone.contains(deleting));
            persistence.drop_empty_folders();
        })
    });
}

/// Where a zip whose delete started can be, in the backup folder `base`:
/// set aside as `<name>.deleting`, or still under its name; in `saves/` for
/// one recorded there, else in `rotating/`.
pub(super) fn record_places(base: &Path, record: &DeletingZip) -> [PathBuf; 2] {
    let dir = zips_dir(base, record.saved);
    [
        dir.join(set_aside_name(&record.name)),
        dir.join(&record.name),
    ]
}

/// A newly supplied ZIP at a recorded path is independent of an
/// interrupted deletion. Never discard a record with a set-aside file.
fn replaced_before_delete(base: &Path, record: &DeletingZip) -> bool {
    let Some(written_at) = record.written_at.as_deref() else {
        return false;
    };
    let [aside, zip] = record_places(base, record);
    crate::host_fs::symlink_metadata(aside).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        && holds_another(&zip, written_at)
}

/// Metadata errors, links and an absent drive do not prove completion.
pub(super) fn record_gone(base: &Path, record: &DeletingZip) -> bool {
    crate::host_fs::symlink_metadata(base).is_ok_and(|meta| meta.host_is_dir())
        && record_places(base, record).iter().all(|path| {
            crate::host_fs::symlink_metadata(path)
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        })
}

/// The size when a regular file can be inspected.
fn record_file_len(base: &Path, record: &DeletingZip) -> Option<u64> {
    record_places(base, record).into_iter().find_map(|path| {
        let meta = crate::host_fs::symlink_metadata(&path).ok()?;
        meta.host_is_file().then_some(meta.len())
    })
}

/// The rows of a section's zips whose delete did not finish: its records,
/// and, in the data folder alone, a set-aside zip with none, read as `keys`
/// (a folder elsewhere can hold another vault's files). A record whose
/// folder answers and holds neither its zip nor its set-aside file goes to
/// `gone`, with its folder.
fn deleting_rows(
    folder: &str,
    kind: SectionKind,
    dir: &Path,
    readable: bool,
    records: &[DeletingZip],
    gone: &mut Vec<(PathBuf, DeletingZip)>,
) -> Vec<BackupDeletingEntry> {
    let row =
        |file_name: &str, saved: bool, size_bytes: u64, mode: DeleteMode| BackupDeletingEntry {
            key: entry_key(folder, saved, file_name),
            file_name: file_name.to_string(),
            name: backup_name_of(file_name),
            saved,
            size_bytes,
            mode,
        };
    let mut rows = Vec::new();
    for record in records {
        match readable.then(|| record_file_len(dir, record)).flatten() {
            Some(size) => rows.push(row(&record.name, record.saved, size, record.overwrite)),
            None if readable && record_gone(dir, record) => {
                gone.push((dir.to_path_buf(), record.clone()))
            }
            None => rows.push(row(&record.name, record.saved, 0, record.overwrite)),
        }
    }
    if kind == SectionKind::Default && readable {
        for (at, saved) in zips_dirs(dir) {
            let Ok(entries) = crate::host_fs::read_dir(&at) else {
                continue;
            };
            for entry in entries.flatten() {
                let file_name = entry.file_name();
                let Some(zip) = file_name
                    .to_str()
                    .and_then(|name| name.strip_suffix(SET_ASIDE_SUFFIX))
                    .filter(|zip| is_zip_file_name(zip))
                else {
                    continue;
                };
                if !entry.file_type().is_ok_and(|kind| kind.host_is_file())
                    || records
                        .iter()
                        .any(|record| record.name == zip && record.saved == saved)
                {
                    continue;
                }
                let size = entry
                    .known_len()
                    .or_else(|| entry.metadata().ok().map(|meta| meta.len()))
                    .unwrap_or_default();
                rows.push(row(zip, saved, size, DeleteMode::Keys));
            }
        }
    }
    rows.sort_by(
        |a, b| match (unnamed_stamp(&a.file_name), unnamed_stamp(&b.file_name)) {
            (Some(sa), Some(sb)) => sb
                .cmp(&sa)
                .then_with(|| a.file_name.cmp(&b.file_name))
                .then_with(|| a.key.cmp(&b.key)),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => a
                .name
                .cmp(&b.name)
                .then_with(|| a.file_name.cmp(&b.file_name))
                .then_with(|| a.key.cmp(&b.key)),
        },
    );
    rows
}

/// What a listing compares each zip's header with: the vault's content
/// identity, and from its own header, when that reads, its unlock effort
/// and password generation.
#[derive(Debug, Clone, Copy)]
struct ZipsOf {
    /// Only zips of this vault are its backups: every folder can hold
    /// another vault's under the same name ([`ZipsOf::holds`]). `None`
    /// (nothing of the store names one) takes every backup.
    identity: Option<uuid::Uuid>,
    /// The effort the vault's password opens it with now.
    kdf: Option<KdfCost>,
    /// The password generation (`since`) of the vault's top header block.
    password_since: Option<KeyId>,
}

impl ZipsOf {
    /// The vault whose store is `store_dir`. With no header that reads, the
    /// identity comes from a blob's key copy ([`crate::store::vault_identity`]).
    fn of(store_dir: &Path) -> Self {
        let header = load_header(store_dir).ok();
        let mut vault = Self::from_header(header.as_ref());
        if vault.identity.is_none() {
            vault.identity = crate::store::vault_identity(store_dir);
        }
        vault
    }

    fn from_header(header: Option<&VaultHeader>) -> Self {
        Self {
            identity: header.map(|header| header.content_identity),
            kdf: header.and_then(VaultHeader::kdf_cost),
            password_since: header.map(|header| header.top.since),
        }
    }

    /// Whether a zip whose header is `header` holds this vault's backup: one
    /// whose header names this vault, or names none (it does not read: a
    /// delete overwrote it, or it is damaged), since it sits in this vault's
    /// folder. A zip that names another vault is that vault's.
    fn holds(self, header: Option<&VaultHeader>) -> bool {
        self.identity
            .is_none_or(|identity| header.is_none_or(|header| header.content_identity == identity))
    }
}

/// One folder's section. `records` are the zips whose delete started there;
/// they are listed in `deleting`, never in `entries`.
#[allow(clippy::too_many_arguments)]
fn section(
    folder: String,
    kind: SectionKind,
    dir: &Path,
    device: Option<SectionDevice>,
    status: FolderState,
    vault: ZipsOf,
    mut records: Vec<DeletingZip>,
    gone: &mut Vec<(PathBuf, DeletingZip)>,
) -> BackupSection {
    let mut entries = Vec::new();
    let mut too_new_count = 0;
    let mut unreadable_count = 0;
    let mut status = status;
    let readable = matches!(
        status,
        FolderState::Ok
            | FolderState::NoRoom
            | FolderState::FileTooLarge
            | FolderState::NoPermission
    );
    if readable {
        for saved in [true, false] {
            let listed = collect_backup_dir(
                dir,
                &folder,
                saved,
                vault,
                &mut entries,
                &mut too_new_count,
                &mut unreadable_count,
            );
            if listed.is_err() {
                status = FolderState::Refused;
                log_event(LogLevel::Warn, "backup_folder_list_failed", &[]);
            }
        }
    }
    // An incomplete listing is not evidence that a recorded file is gone.
    let readable = readable && status != FolderState::Refused;
    if readable {
        records.retain(|record| {
            if replaced_before_delete(dir, record) {
                gone.push((dir.to_owned(), record.clone()));
                return false;
            }
            true
        });
    }
    entries.retain(|entry| {
        !records
            .iter()
            .any(|record| record.name == entry.file_name && record.saved == entry.saved)
    });
    entries.sort_by(|a, b| {
        b.stamp
            .cmp(&a.stamp)
            .then_with(|| a.file_name.cmp(&b.file_name))
    });
    let deleting = deleting_rows(&folder, kind, dir, readable, &records, gone);
    BackupSection {
        folder,
        kind,
        path: dir.to_path_buf(),
        device,
        status,
        entries,
        deleting,
        too_new_count,
        unreadable_count,
    }
}

/// The backups of `vault` in `dir` ([`ZipsOf::holds`]). Each zip is opened
/// once, for its `upriv-backup.json` and its header, which also checks its unlock
/// effort and password generation against the vault. A zip whose
/// `upriv-backup.json` a newer Upriv wrote is counted in `too_new`, whatever vault
/// it holds: this Upriv reads no further. A zip whose read fails is counted
/// in `unreadable`, and its siblings are still listed. `Err` only when the
/// folder itself does not read, or a folder above it is a link.
fn collect_backup_dir(
    dir: &Path,
    folder: &str,
    saved: bool,
    vault: ZipsOf,
    out: &mut Vec<BackupEntry>,
    too_new: &mut usize,
    unreadable: &mut usize,
) -> Result<()> {
    if !check_backup_path(dir, saved)? {
        return Ok(());
    }
    let at = zips_dir(dir, saved);
    // A zip removed since the folder was read holds no backup.
    let failed = |error: &std::io::Error| usize::from(error.kind() != std::io::ErrorKind::NotFound);
    for entry in crate::host_fs::read_dir(at)? {
        let entry = entry?;
        let Some(file_name) = entry
            .file_name()
            .to_str()
            .filter(|name| is_zip_file_name(name))
            .map(str::to_string)
        else {
            continue;
        };
        match entry.file_type() {
            Ok(kind) if kind.host_is_file() => {}
            Ok(_) => continue,
            Err(error) => {
                *unreadable += failed(&error);
                continue;
            }
        }
        let path = entry.path();
        let meta = match backup_zip_meta(&path) {
            Ok(Some(meta)) => meta,
            Ok(None) => continue,
            Err(UprivError::FileTooNew { .. }) => {
                *too_new += 1;
                continue;
            }
            Err(_) => {
                *unreadable += 1;
                continue;
            }
        };
        if !vault.holds(meta.header.as_ref()) {
            continue;
        }
        let size = match entry.known_len() {
            Some(len) => Ok(len),
            None => entry.metadata().map(|meta| meta.len()),
        };
        let size = match size {
            Ok(len) => len,
            Err(error) => {
                *unreadable += failed(&error);
                continue;
            }
        };
        out.push(backup_entry(
            folder, saved, file_name, meta, size, path, vault,
        ));
    }
    Ok(())
}

/// The row of the backup `file_name` at `path`, in `saves/` of `folder` when
/// `saved`, else in its `rotating/`.
fn backup_entry(
    folder: &str,
    saved: bool,
    file_name: String,
    meta: ZipMeta,
    size_bytes: u64,
    path: PathBuf,
    vault: ZipsOf,
) -> BackupEntry {
    let header = meta.header.as_ref();
    BackupEntry {
        name_room: name_room_of(&path),
        key: entry_key(folder, saved, &file_name),
        created_at: crate::time::filename_stamp_to_iso(&meta.stamp).unwrap_or_default(),
        stamp: meta.stamp,
        name: backup_name_of(&file_name),
        vault_id: meta.vault_id,
        file_name,
        size_bytes,
        saved,
        path,
        weaker_unlock: weaker_unlock(header, vault.kdf),
        stronger_unlock: stronger_unlock(header, vault.kdf),
        different_password: different_password(header, vault),
        on_record: true,
    }
}

/// What a backup zip says of itself, from one open.
struct ZipMeta {
    /// When it was written, from its `upriv-backup.json`.
    stamp: String,
    /// Its header, when it reads.
    header: Option<VaultHeader>,
    /// The folder its store sits in: the id of its vault when it was written.
    vault_id: String,
}

impl ZipMeta {
    /// The id the zip's folder holds, or `vault_id`'s, the vault it is listed
    /// under, when that is no id.
    fn id_or<'a>(&'a self, vault_id: &'a str) -> &'a str {
        if vault_id_is_valid(&self.vault_id) {
            &self.vault_id
        } else {
            vault_id
        }
    }
}

/// When the zip at `path` was written, its header, and its vault folder;
/// `None` when it is no backup: it holds no store, or its
/// `upriv-backup.json` does not read. A zip that does not read is the error
/// of its read, and one a newer Upriv wrote is `FileTooNew`. A header that
/// does not read (a delete overwrote it, or it is damaged) is no header: the
/// zip is still a backup ([`ZipsOf::holds`]).
fn backup_zip_meta(path: &Path) -> BackupRead<ZipMeta> {
    let Some(OpenedBackup {
        mut archive,
        envelope,
        written: stamp,
    }) = open_backup(path)?
    else {
        return Ok(None);
    };
    let header_name = envelope.member(&format!(
        "{STORE_DIR_NAME}/{}/{}",
        crate::store::HEADER_DIR_NAME,
        crate::store::HEADER_FILE_NAME
    ));
    let header = read_small_zip_entry(&mut archive, &header_name, 64 * 1024)
        .and_then(|raw| crate::store::parse_header_bytes(&raw).ok());
    Ok(Some(ZipMeta {
        stamp,
        header,
        vault_id: envelope.package().vault.clone(),
    }))
}

/// True when the zip's header opens with less effort than the vault's
/// ([`KdfCost::weaker_than`]). A zip or a vault whose effort does not read
/// says nothing.
fn weaker_unlock(header: Option<&VaultHeader>, vault: Option<KdfCost>) -> bool {
    match (header.and_then(VaultHeader::kdf_cost), vault) {
        (Some(zip), Some(vault)) => zip.weaker_than(vault),
        _ => false,
    }
}

/// True when the zip's header asks more effort than the vault's
/// ([`KdfCost::stronger_than`]). A zip or a vault whose effort does not read
/// says nothing.
fn stronger_unlock(header: Option<&VaultHeader>, vault: Option<KdfCost>) -> bool {
    match (header.and_then(VaultHeader::kdf_cost), vault) {
        (Some(zip), Some(vault)) => zip.stronger_than(vault),
        _ => false,
    }
}

/// True when the zip belongs to the same vault (`content_identity`) and its
/// header's password generation (`since`) differs from the vault's. A zip or
/// a vault whose header does not read says nothing.
fn different_password(header: Option<&VaultHeader>, vault: ZipsOf) -> bool {
    match (header, vault.identity, vault.password_since) {
        (Some(header), Some(identity), Some(since)) => {
            header.content_identity == identity && header.top.since != since
        }
        _ => false,
    }
}

/// References go when their zips are gone: a folder that answers, holds the
/// vault's folder, and no longer has a zip on the list is not asked again.
/// Best effort: a busy vault keeps them for a later listing.
fn forget_zips_gone(
    vault_dir: &Path,
    vault_id: &str,
    saved: Option<&VaultPersistence>,
    sections: &[BackupSection],
) {
    let Some(saved) = saved else {
        return;
    };
    let gone: Vec<(&WrittenZip, &Path)> = saved
        .backups_written
        .iter()
        .filter(|written| written.pending.is_none() && !another_folder(saved, &written.folder))
        .filter_map(|written| {
            let section = sections.iter().find(|section| {
                section.folder == written.folder
                    && section.status == FolderState::Ok
                    // A zip whose read failed may be the one recorded.
                    && section.unreadable_count == 0
                    && section.path.host_is_dir()
                    && !section
                        .entries
                        .iter()
                        .any(|entry| entry.file_name == written.name)
            });
            section.map(|section| (written, section.path.as_path()))
        })
        .collect();
    if gone.is_empty() {
        return;
    }
    let _ = try_with_vault_dir_lock(vault_dir, || {
        update_vault_persistence(vault_dir, vault_id, |persistence| {
            let folders = &persistence.backup_folders;
            let is_at = |reference: &str, dir: &Path| {
                reference == DEFAULT_FOLDER_REF
                    || folders.iter().any(|folder| {
                        folder.reference == reference && folder.candidate().as_deref() == Some(dir)
                    })
            };
            let gone: Vec<&WrittenZip> = gone
                .into_iter()
                .filter(|(zip, dir)| {
                    // A move cut off before its record leaves zips in the
                    // folder of the vault's new name.
                    let renamed = upriv_folder_of(dir).join(vault_id);
                    is_at(&zip.folder, dir) && is_gone(dir, zip) && is_gone(&renamed, zip)
                })
                .map(|(zip, _)| zip)
                .collect();
            // Asked last: backups that went to the folder of the vault's new
            // name are held until the record says so.
            if are_vault_backups_in_use_at(vault_dir) {
                return;
            }
            persistence
                .backups_written
                .retain(|written| !gone.contains(&written));
            persistence.drop_empty_folders();
        })
    });
}

/// Neither place of `dir` for the zip `written` holds it.
fn is_gone(dir: &Path, written: &WrittenZip) -> bool {
    zip_places(dir, &written.name).iter().all(|path| {
        crate::host_fs::symlink_metadata(path)
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
            || holds_another(path, &written.written_at)
    })
}

/// Another folder is at the path of the one `reference` names: its drive is
/// away, so what is missing there is not gone.
fn another_folder(saved: &VaultPersistence, reference: &str) -> bool {
    saved.folder(reference).is_some_and(|folder| {
        let (dir, id) = (folder.candidate(), folder.id.as_deref());
        dir.zip(id)
            .is_some_and(|(dir, id)| away_or_another(upriv_folder_of(&dir), id))
    })
}

pub fn list_backups(root: &DataFolder, vault_id: &str) -> Result<Vec<BackupEntry>> {
    backup_listing(root, vault_id).map(|listing| listing.entries().cloned().collect())
}

/// Every `.zip` file of the backup folder `place`. A folder that does not read
/// holds none.
fn zip_files_in(place: &Path) -> Vec<PathBuf> {
    let mut zips = Vec::new();
    for (dir, _) in zips_dirs(place) {
        let Ok(entries) = crate::host_fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let is_zip = entry.file_name().to_str().is_some_and(is_zip_file_name)
                && entry.file_type().is_ok_and(|kind| kind.host_is_file());
            if is_zip {
                zips.push(entry.path());
            }
        }
    }
    zips
}

/// Each backup of the backup folder `place`, with when it was written: each
/// zip is opened for its `upriv-backup.json`.
fn backups_in(place: &Path, zips: &mut Vec<(String, PathBuf)>) {
    for path in zip_files_in(place) {
        if let Some(written) = super::zip_io::backup_written(&path).ok().flatten() {
            zips.push((written, path));
        }
    }
}

/// `FileTooNew` while a zip among the data folder's backups of `vault_dir`,
/// pins included, was written by a newer Upriv: Delete vault would delete
/// it. A zip that does not read says nothing.
pub(crate) fn refuse_newer_data_folder_backups(vault_dir: &Path) -> Result<()> {
    let dir = default_backup_folder(vault_dir);
    check_backup_dirs(&dir)?;
    for path in zip_files_in(&dir) {
        if let Err(error @ UprivError::FileTooNew { .. }) = super::zip_io::backup_written(&path) {
            return Err(error);
        }
    }
    Ok(())
}

/// Newest first, by when each was written; by path where two share a time,
/// so the order is the same each time.
fn newest_first(mut zips: Vec<(String, PathBuf)>) -> Vec<PathBuf> {
    zips.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    zips.into_iter().map(|(_, path)| path).collect()
}

/// The backups in the data folder, pins included, newest first by the time
/// each `upriv-backup.json` holds. An open asks for them only when a blob it
/// set aside needs naming, and the data folder never waits on a drive.
pub(crate) fn backup_zips_newest_first(vault_dir: &Path) -> Vec<PathBuf> {
    let mut zips = Vec::new();
    backups_in(&default_backup_folder(vault_dir), &mut zips);
    newest_first(zips)
}

/// [`backup_zips_newest_first`] with the zips of every folder that holds this
/// vault's backups and answers: a rebuild has no time limit, and may need
/// every backup there is.
pub(crate) fn every_backup_zip_newest_first(vault_dir: &Path) -> Vec<PathBuf> {
    let mut zips = Vec::new();
    backups_in(&default_backup_folder(vault_dir), &mut zips);
    let saved = load_persistence_following(vault_dir).ok().flatten();
    for folder in saved.iter().flat_map(|saved| saved.backup_folders.iter()) {
        let Some(dir) = folder.candidate() else {
            continue;
        };
        if check_readable(&dir, FOLDER_STATUS_CHECK_LIMIT).is_ok() {
            backups_in(&dir, &mut zips);
        }
    }
    newest_first(zips)
}

/// The state of the vault a close sealed, for telling whether a zip holds it.
pub(super) struct SealedVault<'a> {
    /// The contents id of its tree.
    pub(super) tree: &'a str,
    /// The blobs of that tree it does not hold whole itself, by file id.
    pub(super) damaged: &'a HashSet<&'a str>,
}

impl SealedVault<'_> {
    fn tree_is_in(&self, written: &WrittenZip) -> bool {
        written.index_hash.as_deref() == Some(self.tree)
    }

    /// `written` holds the same tree, and whole every blob the vault does.
    fn is_in(&self, written: &WrittenZip) -> bool {
        self.tree_is_in(written)
            && written
                .damaged
                .iter()
                .all(|file_id| self.damaged.contains(file_id.as_str()))
    }
}

/// This vault's finished zips that hold the tree a close sealed, as their own
/// records say, against its folder in use. A close opens no zip Upriv did not
/// record: a person's own files are none of them.
pub(super) struct ZipsOfTree<'a> {
    in_use: InUse,
    /// Those of the folder in use.
    here: Vec<&'a WrittenZip>,
    /// The last zip written to the folder in use is one of them.
    pub(super) newest: bool,
    /// Another folder has one.
    pub(super) elsewhere: bool,
    /// A folder above the one in use has a record of one, and its drive is
    /// away: it holds the vault as it is once that drive is back.
    pub(super) away: bool,
    /// The folder in use has a zip of that tree that holds a part of it
    /// damaged the vault holds whole.
    pub(super) incomplete: bool,
}

impl<'a> ZipsOfTree<'a> {
    /// Asks which folder is in use, until `stopped` ends the wait, and opens
    /// no zip.
    pub(super) fn of(
        root: &DataFolder,
        vault_id: &str,
        vault_dir: &Path,
        saved: &'a VaultPersistence,
        sealed: &SealedVault<'_>,
        stopped: &dyn Fn() -> bool,
    ) -> Self {
        let limit = FOLDER_SWITCH_CHECK_LIMIT;
        let in_use = folder_in_use(root, vault_id, vault_dir, limit, stopped);
        let is_in =
            |written: &WrittenZip, target: &BackupTarget| match saved.folder(&written.folder) {
                Some(folder) => folder.is_at(&target.dir, target.id()),
                None => target.is_default(),
            };
        let (mut here, others): (Vec<_>, Vec<_>) = saved
            .backups_written
            .iter()
            .filter(|written| written.pending.is_none())
            .partition(|written| is_in(written, &in_use.target));
        let holds = |written: &&WrittenZip| sealed.is_in(written);
        // By time, not by the list: a move records an older zip last.
        let newest = here
            .iter()
            .max_by_key(|written| written.written_at.as_str())
            .is_some_and(holds);
        let incomplete = here
            .iter()
            .any(|written| sealed.tree_is_in(written) && !sealed.is_in(written));
        here.retain(holds);
        let away = in_use.away.iter().any(|target| {
            others
                .iter()
                .any(|written| holds(written) && is_in(written, target))
        });
        Self {
            newest,
            incomplete,
            elsewhere: others.iter().any(holds),
            away,
            here,
            in_use,
        }
    }

    /// The folder in use has a record of one, whether or not its file is
    /// still there.
    pub(super) fn recorded_in_use(&self) -> bool {
        !self.here.is_empty()
    }

    /// One is in the folder in use, or no folder of the list works, so there
    /// is none to tell of.
    pub(super) fn kept_in_use(&self) -> bool {
        if self.here.is_empty() {
            return false;
        }
        !self.in_use.state.is_ok()
            || self.here.iter().any(|written| {
                zip_places(&self.in_use.target.dir, &written.name)
                    .iter()
                    .any(|path| path.host_is_file() && !holds_another(path, &written.written_at))
            })
    }
}

/// `written` is this device's last backup from here on: its record takes the
/// tree that zip holds, and whatever rewrote the store came before it.
/// Returns whether zips are then recorded outside the data folder
/// ([`VaultPersistence::has_outside_backups`]), or `None` when the vault's
/// record did not read. A record that cannot be written costs a later close
/// one more zip, and is logged.
pub(super) fn note_last_backup(
    vault_dir: &Path,
    vault_id: &str,
    written: &WrittenBackup,
) -> Option<bool> {
    let file_name = written.file_name();
    let mut outside_backups = None;
    let noted = update_vault_persistence(vault_dir, vault_id, |persistence| {
        let tree = persistence
            .written_in(&written.folder)
            .find(|zip| Some(&zip.name) == file_name.as_ref())
            .and_then(|zip| zip.index_hash.clone());
        if let Some(record) = persistence.this_device_record_mut() {
            *record = BackupDeviceRecord {
                index_hash: tree,
                backed_up: true,
                rewritten: false,
            };
        }
        outside_backups = Some(persistence.has_outside_backups());
    });
    if noted.is_err() {
        log_event(LogLevel::Warn, "backup_unrecorded", &[("id", vault_id)]);
    }
    outside_backups
}

/// What the caller knows of the store a zip copies.
#[derive(Default)]
pub(crate) struct CopiedStore {
    /// Files of it the zip leaves out, as paths below `store/`: the blobs the
    /// vault let go of that are still in `data/`.
    pub(crate) leave_out: HashSet<PathBuf>,
    /// The blobs of its tree the vault marks as missing or damaged, by file
    /// id. A copy made with no key open knows of none.
    pub(crate) damaged: Vec<String>,
    /// The store a close sealed. A zip of another one that took its path is
    /// no backup of this vault, and it rotates none away.
    pub(crate) anchor: Option<Arc<StoreAnchor>>,
}

impl CopiedStore {
    /// Fails with [`UprivError::VaultDriveLost`] once the path leads to
    /// another store than the one to copy, or to none.
    pub(crate) fn ensure_there(&self) -> Result<()> {
        match &self.anchor {
            Some(anchor) => anchor.ensure(false),
            None => Ok(()),
        }
    }
}

/// Write this vault's close backup where its backups go, then rotate that
/// folder ([`apply_retention`]), by `settings`, the vault settings the close read,
/// as `job`, which the close's Close now stops. While `settings` keeps every
/// backup the zip goes to `saves/`, which no rotation touches.
/// The close decides whether a zip is due (its `[backup]` settings, or a
/// session that always backs up); this writes it from `store`.
pub(crate) fn backup_on_close(
    root: &DataFolder,
    vault_id: &str,
    settings: &VaultSettings,
    store: &CopiedStore,
    job: &Job,
    rotate: impl FnOnce(),
) -> Result<WrittenBackup> {
    let vault_dir = root.vault_dir(vault_id)?;
    let into = if settings.backup.retention == VaultBackupRetention::KeepAll {
        BackupDir::CloseSave
    } else {
        BackupDir::Rotating
    };
    let (written, skipped) =
        job.backup_step(|| write_backup(root, vault_id, &vault_dir, into, store, job));
    // Installation wins a late Stop. Retention follows only a full Close now.
    let mut written = match written {
        Err(_) if skipped => return Err(UprivError::JobStopped),
        other => job.settle(other)?,
    };
    store.ensure_there()?;
    let _ = with_vault_dir_lock(&vault_dir, || {
        written.keep_folder(root, &vault_dir);
        Ok(())
    });
    let (kept, rotated) = apply_retention(
        &vault_dir,
        vault_id,
        &written.folder,
        &written.path,
        settings,
        job,
        rotate,
    );
    written.kept = kept;
    match rotated {
        // Close now ended it; the next close's rotation finishes it.
        Ok(()) | Err(UprivError::JobStopped) => {}
        Err(error) => log_rotation_failed(vault_id, &error),
    }
    Ok(written)
}

/// Rotation failed: what it set aside stays for the next close's rotation.
fn log_rotation_failed(vault_id: &str, error: &UprivError) {
    let class = classify_write_failure(error);
    log_event(
        LogLevel::Warn,
        "backups_rotation_failed",
        &[
            ("id", vault_id),
            ("reason", class.reason),
            ("kind", class.kind),
        ],
    );
}

/// [`backup_on_close`] with the vault settings as they are now, leaving
/// nothing out: the backup of a close whose take-out left no blob in `data/`.
#[cfg(test)]
pub(crate) fn close_backup_zip(
    root: &DataFolder,
    vault_id: &str,
    job: &Job,
) -> Result<WrittenBackup> {
    let settings = load_vault_settings(root.vault_dir(vault_id)?)?;
    backup_on_close(
        root,
        vault_id,
        &settings,
        &CopiedStore::default(),
        job,
        || {},
    )
}

/// Zip this closed vault's `store/` straight into `saves/` where its backups
/// go, as the job `job_id`. A save is never pruned and is written even when
/// close backups are off. Open, delete, and rename of this vault wait until the
/// zip is written. A save stopped before its zip is in place leaves no file.
pub fn save_backup_now(root: &DataFolder, vault_id: &str, job_id: &str) -> Result<SavedBackup> {
    Job::run(job_id, JobKind::BackupWrite, Some(vault_id), |job| {
        let hold =
            super::export::hold_closed_vault(root, vault_id, super::export::ClosedVaultUse::Store)?;
        super::export::with_held_vault(&hold, || {
            follow_before_backup(&hold.vault_dir, vault_id, &|| job.is_stopped());
            let written = job.settle(write_backup(
                root,
                vault_id,
                &hold.vault_dir,
                BackupDir::Saves,
                &CopiedStore::default(),
                job,
            ))?;
            written.keep_folder(root, &hold.vault_dir);
            let file_name = written
                .file_name()
                .ok_or_else(|| UprivError::VaultPathNotFound(vault_id.into()))?;
            let outside_backups =
                note_last_backup(&hold.vault_dir, vault_id, &written).unwrap_or(false);
            Ok(SavedBackup {
                entry: BackupEntry {
                    key: entry_key(&written.folder, true, &file_name),
                    created_at: crate::time::filename_stamp_to_iso(&written.stamp)
                        .unwrap_or_default(),
                    size_bytes: crate::host_fs::metadata(&written.path)?.len(),
                    file_name,
                    name: String::new(),
                    vault_id: vault_id.to_string(),
                    stamp: written.stamp,
                    saved: true,
                    name_room: name_room_of(&written.path),
                    path: written.path,
                    // A copy of the vault as it is opens as it does.
                    weaker_unlock: false,
                    stronger_unlock: false,
                    different_password: false,
                    on_record: true,
                },
                switched: written.switched,
                outside_backups,
            })
        })
    })
}

/// `id` for a log line, only when it is a vault folder id: a request may carry
/// anything there.
pub(crate) fn vault_id_log_field(vault_id: &str) -> Option<(&'static str, &str)> {
    vault_id_is_valid(vault_id).then_some(("id", vault_id))
}

/// Write a zip where this vault's backups go: the first folder of its list
/// that works. A write that fails in a row's folder moves on as well; one
/// that fails in the data folder is the backup's failure.
fn write_backup(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
    into: BackupDir,
    store: &CopiedStore,
    job: &Job,
) -> Result<WrittenBackup> {
    store.ensure_there()?;
    let chain = targets(root, vault_id, vault_dir);
    let needed = zip_bytes_of(vault_dir, vault_id);
    let before = load_vault_persistence(vault_dir)?;
    let places: Vec<usize> = (0..chain.len()).collect();
    let walk = first_that_works(&places, |&at| {
        if job.halted() {
            return Try::Stop(UprivError::JobStopped);
        }
        let limit = FOLDER_SWITCH_CHECK_LIMIT;
        let (target, state) = reach(&chain, at, needed, limit, &|| job.halted());
        if !state.is_ok() {
            return Try::Fails(state);
        }
        write_to(vault_dir, vault_id, target, &chain, into, store, job)
    });
    let (written, skipped) = match walk {
        Walk::Works { value, skipped, .. } => (value, skipped),
        Walk::Stopped(error) => return Err(error),
        Walk::Unavailable(reason) => {
            let reason = reason.unwrap_or(FolderState::Missing);
            return Err(UprivError::BackupUnavailable(reason));
        }
    };
    let ZipWritten {
        target,
        folder_file,
        stamp,
        path,
    } = written;
    let folder = load_vault_persistence(vault_dir)?
        .and_then(|saved| {
            saved
                .backups_written
                .into_iter()
                .find(|w| Some(w.name.as_ref()) == path.file_name())
        })
        .map(|w| w.folder)
        .ok_or(UprivError::VaultBusy)?;
    let first = &chain[0].place;
    let used = target.place.key();
    let list = VaultList::BackupFolder;
    let news = note_folder_in_use(vault_dir, vault_id, list, &first.key(), &used);
    // The last backup in this folder went to it at another path.
    let moved = target.moved
        && before
            .iter()
            .filter_map(|saved| saved.folder(&folder))
            .any(|known| known.candidate().as_ref() != Some(&target.dir));
    let switched = (news || moved).then(|| Switch {
        list: ListKind::BackupFolder,
        vault: Some(vault_id.to_string()),
        to: target.place.choice_name(),
        skipped: skipped.map(|reason| Skipped {
            choice: first.choice_name(),
            reason,
        }),
        found_at: moved.then(|| crate::host_fs::path_text(&target.base)),
    });
    if let Some(switched) = &switched {
        switched.log();
    }
    Ok(WrittenBackup {
        stamp,
        path,
        folder,
        switched,
        kept: 0,
        place: target.place,
        folder_file,
    })
}

/// A zip in its folder.
struct ZipWritten {
    target: BackupTarget,
    folder_file: Option<FolderFile>,
    stamp: String,
    path: PathBuf,
}

/// Write the zip into `target`, a folder of `chain` that can take it.
fn write_to(
    vault_dir: &Path,
    vault_id: &str,
    target: BackupTarget,
    chain: &[BackupTarget],
    into: BackupDir,
    store: &CopiedStore,
    job: &Job,
) -> Try<ZipWritten, UprivError> {
    discard_listed_partials(vault_dir, &target.dir, target.id());
    let folder_file = ready_upriv_folder(&target, chain);
    let place = ZipPlace {
        base: &target.base,
        backups: &target.dir,
        folder_id: folder_file.as_ref().map(|file| file.id.as_str()),
    };
    match write_backup_zip(vault_dir, vault_id, &place, into, store, job) {
        Ok((stamp, path)) => Try::Works(ZipWritten {
            target,
            folder_file,
            stamp,
            path,
        }),
        Err(_) if job.halted() => Try::Stop(UprivError::JobStopped),
        Err(UprivError::JobStopped) => Try::Stop(UprivError::JobStopped),
        Err(error) if target.is_default() => Try::Stop(error),
        // No other folder can take a zip of a store that is gone.
        Err(_) if store.ensure_there().is_err() => Try::Stop(UprivError::VaultDriveLost),
        Err(error) => {
            let reason = FolderState::of_failure(&error);
            log_event(
                LogLevel::Warn,
                "backup_folder_failed",
                &[("id", vault_id), ("reason", reason.as_str())],
            );
            job.start_over();
            Try::Fails(reason)
        }
    }
}

/// Where a zip written before a flow changes `store/` goes: the data folder,
/// so the work never waits on another drive, while it holds the zip and the
/// `reserve` the flow itself needs there; else the folder in use, when it
/// holds the zip. `None` when neither has the room.
fn start_backup_place(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
    needed: u64,
    reserve: u64,
    job: &Job,
) -> Option<BackupTarget> {
    let data = BackupTarget::of(
        crate::folder_list::backup::BackupPlace::Default,
        vault_dir,
        vault_id,
    );
    let Some(available) = crate::host_fs::free_bytes(&data.dir) else {
        return Some(data);
    };
    if available >= needed.saturating_add(reserve) {
        return Some(data);
    }
    let limit = FOLDER_SWITCH_CHECK_LIMIT;
    let in_use = folder_in_use(root, vault_id, vault_dir, limit, &|| job.halted());
    (!in_use.target.is_default() && in_use.state.is_ok()).then_some(in_use.target)
}

/// Why a zip a flow writes before it changes `store/` was not written. The
/// flow goes on without it: no process depends on a backup.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BackupSkip {
    /// The person turned the switch off.
    Off,
    /// Neither the data folder nor the folder in use has room for it.
    NoRoom,
    /// It could not be written.
    Failed,
    /// The person stopped it alone ([`crate::skip_job_backup`]); the flow
    /// went on.
    Stopped,
}

impl BackupSkip {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::NoRoom => "no_room",
            Self::Failed => "failed",
            Self::Stopped => "stopped",
        }
    }
}

/// What became of the zip a flow writes before it changes `store/`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CopyBefore {
    /// The zip, a save in `saves/`, kept until the person deletes it.
    Written(PathBuf),
    Skipped(BackupSkip),
}

/// What a zip written before a change came to. A stop of the job fails with
/// the stop. A stop of this zip alone (`stopped_alone`), no room, or any other
/// failure skips it, logged as `backup_skipped` with the reason, and the flow
/// goes on.
fn settle_copy_before(
    vault_id: &str,
    saved: std::result::Result<PathBuf, BackupSkip>,
    stopped_alone: bool,
    job: &Job,
) -> Result<CopyBefore> {
    let reason = match saved {
        Ok(zip) => return Ok(CopyBefore::Written(zip)),
        Err(_) if job.is_stopped() => return Err(UprivError::JobStopped),
        Err(_) if stopped_alone => BackupSkip::Stopped,
        Err(reason) => reason,
    };
    log_event(
        LogLevel::Warn,
        "backup_skipped",
        &[("id", vault_id), ("reason", reason.as_str())],
    );
    Ok(CopyBefore::Skipped(reason))
}

/// A save of `store/` as it is, as part of `job`, before a flow changes it:
/// in the data folder while it holds the zip and `reserve`, else in the
/// folder in use; or why there is none. A write that fails or is stopped
/// removes its partial file.
fn save_zip_before_change(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
    reserve: u64,
    into: BackupDir,
    job: &Job,
) -> std::result::Result<PathBuf, BackupSkip> {
    load_vault_settings(vault_dir).map_err(|_| BackupSkip::Failed)?;
    follow_before_backup(vault_dir, vault_id, &|| job.halted());
    let needed = zip_bytes_of(vault_dir, vault_id).unwrap_or(0);
    let target = start_backup_place(root, vault_id, vault_dir, needed, reserve, job)
        .ok_or(BackupSkip::NoRoom)?;
    let folder_file = ready_upriv_folder(&target, &targets(root, vault_id, vault_dir));
    let place = ZipPlace {
        base: &target.base,
        backups: &target.dir,
        folder_id: folder_file.as_ref().map(|file| file.id.as_str()),
    };
    let copied = CopiedStore::default();
    let (_, zip) = write_backup_zip(vault_dir, vault_id, &place, into, &copied, job)
        .map_err(|_| BackupSkip::Failed)?;
    Ok(zip)
}

/// The save a password change writes at its start when its switch is on: the
/// store as it is, under the password from before the change. `reserve` is
/// what the change itself needs in the data folder. The person may stop this
/// zip alone ([`crate::skip_job_backup`]); the change goes on without it.
pub(crate) fn backup_before_password_change(
    root: &DataFolder,
    vault_id: &str,
    reserve: u64,
    job: &Job,
) -> Result<CopyBefore> {
    let vault_dir = root.vault_dir(vault_id)?;
    let (saved, stopped_alone) = job.backup_step(|| {
        save_zip_before_change(
            root,
            vault_id,
            &vault_dir,
            reserve,
            BackupDir::ChangeSave,
            job,
        )
    });
    settle_copy_before(vault_id, saved, stopped_alone, job)
}

/// Remove the zips a killed process never finished. The caller holds this
/// vault's lock, so nothing is writing them.
pub(crate) fn discard_unfinished_backups(vault_dir: &Path) {
    discard_listed_partials(vault_dir, &default_backup_folder(vault_dir), None);
}

/// The copy of `store/` a rebuild writes before its tree step
/// ([`super::rebuild`]): a save, which retention never rotates, kept until
/// the person deletes it, because a rebuild is a best guess and this copy is
/// the way back. A rebuild goes on without it only when it does not fit or
/// fails: nothing stops this copy alone.
pub(crate) fn copy_before_rebuild(
    root: &DataFolder,
    vault_id: &str,
    job: &Job,
) -> Result<CopyBefore> {
    let vault_dir = root.vault_dir(vault_id)?;
    let saved = save_zip_before_change(root, vault_id, &vault_dir, 0, BackupDir::RebuildCopy, job);
    settle_copy_before(vault_id, saved, false, job)
}

/// Where a new zip goes in its folder, what its check asks of its index
/// files, and whether it is the whole of its job.
#[derive(Clone, Copy, PartialEq, Eq)]
enum BackupDir {
    /// `rotating/`, whose oldest zips retention deletes.
    Rotating,
    /// `saves/`, a close's zip while the vault keeps every backup: kept like
    /// a save, so a later Keep last never deletes it; one step of the close.
    CloseSave,
    /// `saves/`, kept until the person deletes it: Back up now, whose zip is
    /// the whole of its job.
    Saves,
    /// `saves/`, the start of a password change: one step of longer work, so
    /// a stop is still taken after it.
    ChangeSave,
    /// `saves/`, before a rebuild's tree step: its index files do not open,
    /// so the check that they hold one tree is left out. A vault made from it
    /// is rebuilt the same way.
    RebuildCopy,
}

impl BackupDir {
    fn in_saves(self) -> bool {
        self != Self::Rotating
    }

    /// The zip is the whole of its job: its rename is the last step.
    fn whole_job(self) -> bool {
        self == Self::Saves
    }

    /// Its check opens the index files to see that they hold one tree.
    fn checks_tree(self) -> bool {
        self != Self::RebuildCopy
    }
}

/// Remove this vault's unfinished zips from a folder. Only names on its own
/// list: a `.partial` of a copy of this data folder may still be in use. One
/// a move of this process still writes stays too. `id` is the ID of the
/// folder, where it is known.
fn discard_listed_partials(vault_dir: &Path, place: &Path, id: Option<&str>) {
    let Ok(Some(saved)) = load_vault_persistence(vault_dir) else {
        return;
    };
    let mut finished = Vec::new();
    let mut removed = Vec::new();
    for written in &saved.backups_written {
        let Some(proof) = &written.pending else {
            continue;
        };
        let matches = if written.folder == DEFAULT_FOLDER_REF {
            place == default_backup_folder(vault_dir)
        } else {
            saved
                .folder(&written.folder)
                .is_some_and(|folder| folder.is_at(place, id))
        };
        if !matches || !crate::host_fs::symlink_metadata(place).is_ok_and(|m| m.host_is_dir()) {
            continue;
        }
        let dirs = zips_dirs(place).map(|(dir, saved)| (dir, partial_work(saved)));
        // A crash after the rename: the zip is whole under its name.
        if dirs.iter().any(|(dir, _)| {
            backup_written_at(&dir.join(&written.name))
                .is_ok_and(|found| found.as_ref() == Some(&written.written_at))
        }) {
            finished.push(written);
            continue;
        }
        let gone = dirs.into_iter().all(|(dir, work)| {
            let partial = dir.join(format!("{}.partial", written.name));
            match crate::host_fs::symlink_metadata(&partial) {
                Err(error) => error.kind() == std::io::ErrorKind::NotFound,
                Ok(_) => {
                    !is_backup_read(vault_dir, &partial)
                        && !super::partial::is_leaving(&partial)
                        && proof.matches(&partial)
                        && discard_partial(&partial, work)
                }
            }
        });
        if gone {
            removed.push(written);
        }
    }
    if !finished.is_empty() || !removed.is_empty() {
        if let Some(id) = vault_dir.file_name().and_then(|id| id.to_str()) {
            let _ = update_vault_persistence(vault_dir, id, |current| {
                current.backups_written.retain_mut(|zip| {
                    if finished.contains(&&*zip) {
                        zip.pending = None;
                        true
                    } else {
                        !removed.contains(&&*zip)
                    }
                });
                if !removed.is_empty() {
                    current.drop_empty_folders();
                }
            });
        }
    }
}

/// What a zip holds, as far as Upriv knows ([`WrittenZip`]).
#[derive(Default)]
struct ZipHolds {
    tree: Option<String>,
    damaged: Vec<String>,
}

/// What a zip of the closed vault's `store/` holds, by the vault's own
/// records: its tree, and as damaged the blobs of `marked` and those still to
/// be read through.
fn held_by_a_copy(vault_dir: &Path, marked: &[String]) -> Result<ZipHolds> {
    let mut damaged = marked.to_vec();
    if let Some(saved) = load_vault_persistence(vault_dir)? {
        damaged.extend(saved.changed_blobs);
    }
    damaged.sort_unstable();
    damaged.dedup();
    Ok(ZipHolds {
        tree: recorded_tree(vault_dir),
        damaged,
    })
}

/// The folder a zip is written to.
struct ZipPlace<'a> {
    /// The row's folder or the data folder, which was there already.
    base: &'a Path,
    /// The vault's backup folder, which holds `rotating/` and `saves/`.
    backups: &'a Path,
    /// The ID of the folder Upriv made in the row, where it is known.
    folder_id: Option<&'a str>,
}

impl ZipPlace<'_> {
    /// How the records of the vault name this folder, a reference made when
    /// there is none yet.
    fn reference(&self, persistence: &mut VaultPersistence, vault_dir: &Path) -> String {
        if self.backups == default_backup_folder(vault_dir) {
            return DEFAULT_FOLDER_REF.into();
        }
        persistence.folder_ref_for(self.backups, self.folder_id)
    }
}

/// Record the actual destination `place` of the backup `name`, written at
/// `written_at`, before its first byte.
fn list_written_zip(
    vault_dir: &Path,
    vault_id: &str,
    place: &ZipPlace<'_>,
    name: &str,
    written_at: String,
    holds: ZipHolds,
    proof: &crate::runtime_state::PartialIdentity,
) -> Result<()> {
    update_vault_persistence(vault_dir, vault_id, |persistence| {
        let folder = place.reference(persistence, vault_dir);
        persistence.backups_written.push(WrittenZip {
            written_at,
            pending: Some(proof.clone()),
            name: name.into(),
            folder,
            index_hash: holds.tree,
            damaged: holds.damaged,
        });
    })
}

/// What the log calls the write of a zip into `saves/` or `rotating/`.
fn partial_work(saved: bool) -> PartialWork {
    if saved {
        PartialWork::BackupWrite
    } else {
        PartialWork::Backup
    }
}

fn clear_backup_partial(
    vault_dir: &Path,
    partial: &Path,
    work: PartialWork,
    proof: &crate::runtime_state::PartialIdentity,
    recorded: bool,
) {
    {
        let dir = vault_dir.to_owned();
        let identity = proof.clone();
        let pending = proof.clone();
        if super::partial::remove_partial_behind(
            partial,
            work,
            move |p| identity.matches(p),
            move || {
                if recorded {
                    let _ = with_vault_dir_lock(&dir, || {
                        // A close owns its persistence snapshot through rotation.
                        // A later sweep reconciles absent files in a busy vault.
                        if !crate::session::is_vault_closing_at(&dir)
                            && !crate::session::is_vault_open_at(&dir)
                        {
                            unrecord_pending_zip(&dir, &pending);
                        }
                        Ok(())
                    });
                }
            },
        ) {
            return;
        }
    }
    if proof.matches(partial) && discard_partial(partial, work) && recorded {
        unrecord_pending_zip(vault_dir, proof);
    }
}

/// A renamed or replaced vault may no longer own this reservation.
fn unrecord_pending_zip(vault_dir: &Path, proof: &crate::runtime_state::PartialIdentity) {
    let Ok(Some(saved)) = super::persistence::load_vault_persistence_readonly(vault_dir) else {
        return;
    };
    let is_it = |zip: &WrittenZip| zip.pending.as_ref() == Some(proof);
    if !saved.backups_written.iter().any(is_it) {
        return;
    }
    let _ = update_vault_persistence(vault_dir, &saved.vault_id, |saved| {
        saved.backups_written.retain(|zip| !is_it(zip));
        saved.drop_empty_folders();
    });
}

/// Write the zip of `store` as `<name>.partial`, check it, then rename it into
/// the folder of `place` it belongs in. A stop from `job`
/// is honored until that rename. A save is the whole of its job, so from
/// there on its stop is refused rather than taken and then ignored; every
/// other zip is one step of longer work, which a stop still ends after it.
/// Returns its stamp and where it landed.
fn write_backup_zip(
    vault_dir: &Path,
    vault_id: &str,
    place: &ZipPlace<'_>,
    into: BackupDir,
    copied: &CopiedStore,
    job: &Job,
) -> Result<(String, PathBuf)> {
    let backups = place.backups;
    check_backup_dirs(backups)?;
    let dir = make_zips_dir(backups, into.in_saves())?;
    check_backup_dirs(backups)?;
    // One stamp across both folders, so a save never shares a name with a backup.
    let listed = listed_stamps(vault_dir);
    let stamp = unused_backup_stamp(backups, &listed, utc_filename_stamp())?;
    let room = NameRoom::of(backups);
    let name = backup_zip_filename(&room, &stamp, vault_id)?;
    let partial = dir.join(format!("{name}.partial"));
    let store = vault_dir.join(STORE_DIR_NAME);
    crate::store::ensure_danger_notice(&store)?;
    let settings = snapshot_settings_bytes(vault_dir)?;
    let file = crate::paths::open_nofollow(&partial, crate::paths::NofollowMode::CreateNew)?;
    let proof = crate::runtime_state::PartialIdentity::capture(&partial, &file)?;
    let mut recorded_pending = false;
    let mut unread = Vec::new();
    let checked = (|| {
        let written_at = crate::time::filename_stamp_to_iso_millis(&stamp)
            .ok_or_else(|| std::io::Error::other("the stamp of a new backup names no time"))?;
        let holds = held_by_a_copy(vault_dir, &copied.damaged)?;
        list_written_zip(vault_dir, vault_id, place, &name, written_at, holds, &proof)?;
        recorded_pending = true;
        let zip = super::zip_io::zip_store_with_settings_to_path(
            &store,
            &super::zip_io::StoreEnvelope::backup(vault_id),
            &settings,
            &stamp,
            true,
            &[],
            &partial,
            file,
            &copied.leave_out,
            job,
        )?;
        unread = zip.unread;
        sync_closed_file(&partial)?;
        if into.checks_tree() {
            super::zip_io::verify_store_zip_copies(&partial, job)?;
        } else {
            super::zip_io::verify_store_zip_entries(&partial, job)?;
        }
        copied.ensure_there()?;
        if into.whole_job() {
            job.final_step()
        } else {
            job.ensure_running()
        }
    })();
    let work = partial_work(into.in_saves());
    if let Err(error) = checked {
        clear_backup_partial(vault_dir, &partial, work, &proof, recorded_pending);
        return Err(error);
    }
    let target = InstallTarget {
        proof: &proof,
        vault_dir,
        vault_id,
        place,
        dir: &dir,
        room: &room,
        listed: &listed,
        unread: &unread,
    };
    let dest = match install_zip(&target, &partial, &stamp) {
        Ok(dest) => dest,
        Err(error) => {
            clear_backup_partial(vault_dir, &partial, work, &proof, true);
            return Err(error);
        }
    };
    log_event(
        LogLevel::Info,
        "backup_written",
        &[
            ("id", vault_id),
            ("in", zips_dir_name(into.in_saves())),
            ("stamp", stamp.as_str()),
        ],
    );
    super::unread::note_unread_blobs(vault_dir, vault_id, unread);
    Ok((stamp, dest))
}

/// Where a finished zip is going.
struct InstallTarget<'a> {
    proof: &'a crate::runtime_state::PartialIdentity,
    vault_dir: &'a Path,
    vault_id: &'a str,
    place: &'a ZipPlace<'a>,
    /// The folder of `place` it goes to.
    dir: &'a Path,
    room: &'a NameRoom,
    listed: &'a HashSet<String>,
    /// The blobs the zip holds zeros in, where the disk did not read.
    unread: &'a [String],
}

/// Rename the finished zip, written at `stamp`, into place without replacing
/// anything: two computers can write to one chosen folder in the same
/// second. A name taken meanwhile moves the zip to the name of the next free
/// stamp; the zip still says it was written at `stamp`. A name that may not be
/// on the disk is an error too, so rotation removes no earlier zip for it; the
/// zip is there, and its record names it.
fn install_zip(target: &InstallTarget<'_>, partial: &Path, stamp: &str) -> Result<PathBuf> {
    let mut stamp = stamp.to_string();
    let mut renames = Renames::default();
    for _ in 0..INSTALL_NAME_TRIES {
        let name = backup_zip_filename(target.room, &stamp, target.vault_id)?;
        let dest = target.dir.join(&name);
        if !target.proof.matches(partial) {
            return Err(std::io::Error::from(std::io::ErrorKind::InvalidData).into());
        }
        let flushed = match renames.rename(partial, &dest) {
            Ok(()) => {
                renames.names_changed_below(target.place.base, &dest);
                renames.flush()
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let backups = target.place.backups;
                stamp = unused_backup_stamp(backups, target.listed, next_stamp(&stamp))?;
                let next = backup_zip_filename(target.room, &stamp, target.vault_id)?;
                update_vault_persistence(target.vault_dir, target.vault_id, |saved| {
                    if let Some(written) = saved
                        .backups_written
                        .iter_mut()
                        .find(|w| w.pending.as_ref() == Some(target.proof))
                    {
                        written.name = next;
                    }
                })?;
                continue;
            }
            Err(error) => return Err(refused(error)),
        };
        update_vault_persistence(target.vault_dir, target.vault_id, |saved| {
            if let Some(written) = saved
                .backups_written
                .iter_mut()
                .find(|w| w.pending.as_ref() == Some(target.proof))
            {
                written.pending = None;
                written.note_damaged(target.unread.iter().cloned());
            }
        })?;
        return flushed.map(|()| dest);
    }
    Err(UprivError::VaultStoreInvalid {
        path: target.place.backups.to_path_buf(),
        detail: "could not find a free backup name".into(),
    })
}

/// Rotation: keep the newest zips this vault wrote in `folder`, the folder in
/// use, as `settings` (the vault settings the close read) says, and erase the
/// rest by its Overwriting mode, with the steps of the Backups window's
/// delete (`super::backup_delete`). The zips go in the order they were
/// written, so a clock that runs behind never makes a new zip look old. A
/// zip counts there when its reference names the same folder, whichever
/// device wrote it; zips elsewhere are never touched, and a zip gone from the
/// folder leaves the list. Call only after the newest zip is durable.
///
/// Under the vault folder's lock, each delete of a zip in that folder that
/// did not finish is taken up, in its own mode, and each zip to rotate away
/// that no copy reads is recorded with the vault's mode, taken off the list
/// of zips Upriv wrote, and set aside as `<name>.deleting`. The erase runs
/// outside that lock, so the Backups window stays free, and stops on the
/// close's Close now (`job`'s stop): every zip it did not finish stays set
/// aside for the next close's rotation. A zip a copy reads stays for a later
/// close. Nothing runs once `job` is stopped.
fn apply_retention(
    vault_dir: &Path,
    vault_id: &str,
    folder: &str,
    newest: &Path,
    settings: &VaultSettings,
    job: &Job,
    rotate: impl FnOnce(),
) -> (usize, Result<()>) {
    if job.is_stopped() {
        return (0, Ok(()));
    }
    let picked = with_vault_dir_lock(vault_dir, || {
        let rotation = rotation_targets(vault_dir, vault_id, folder, newest, settings)?;
        let kept = keep_lost_data(vault_dir, vault_id, folder, &rotation.keep);
        if !rotation.targets.is_empty() {
            rotate();
        }
        set_targets_aside(&rotation.targets)?;
        Ok((rotation.targets, kept))
    });
    let (targets, kept) = match picked {
        Ok(picked) => picked,
        Err(error) => return (0, Err(error)),
    };
    if targets.is_empty() {
        return (kept, Ok(()));
    }
    // A job of its own, so the close's backup bar stays as it is.
    let erase = Job::stopped_by(job.stop_flag());
    let erased = erase.settle(erase_targets(&targets, &erase));
    let removed =
        match with_vault_dir_lock(vault_dir, || drop_records(vault_dir, vault_id, &targets)) {
            Ok(removed) => removed,
            Err(error) => return (kept, Err(error)),
        };
    if removed > 0 {
        log_event(
            LogLevel::Info,
            "backups_rotated",
            &[
                ("id", vault_id),
                ("count", &removed.to_string()),
                ("modes", &mode_counts(&targets)),
            ],
        );
    }
    (kept, erased)
}

/// An older zip rotation keeps because it holds data the vault lost.
struct KeepLost {
    zip: PathBuf,
    name: String,
    lost: LostData,
}

/// What rotation does in the folder in use: the zips it erases, and the
/// ones it keeps instead.
struct Rotation {
    targets: Vec<Target>,
    keep: Vec<KeepLost>,
}

/// Move each zip of `keep` into `saves/` of its folder, where rotation never
/// reaches it, and record the blobs whose bytes changed for the pass after
/// the next open to read through. Returns how many moved. One that does not
/// move stays in `rotating/`, listed, for the next close to weigh again.
fn keep_lost_data(vault_dir: &Path, vault_id: &str, folder: &str, keep: &[KeepLost]) -> usize {
    let mut kept = 0;
    let mut changed: Vec<String> = Vec::new();
    for one in keep {
        let moved = backup_zip_meta(&one.zip)
            .ok()
            .flatten()
            .ok_or_else(|| UprivError::VaultPathNotFound(one.name.clone()))
            .and_then(|meta| pin_into_saves(vault_dir, vault_id, folder, &one.zip, &meta));
        // Also for one that did not move, or may not have: the bytes changed.
        changed.extend(one.lost.changed.iter().cloned());
        let event = if moved.is_ok() {
            kept += 1;
            "backup_kept_lost_data"
        } else {
            "backup_keep_failed"
        };
        log_event(
            LogLevel::Warn,
            event,
            &[
                ("id", vault_id),
                ("changed", &one.lost.changed.len().to_string()),
                ("gone", &one.lost.gone.len().to_string()),
            ],
        );
    }
    if !changed.is_empty() {
        let noted = update_vault_persistence(vault_dir, vault_id, |persistence| {
            persistence.note_changed_blobs(changed);
        });
        if noted.is_err() {
            log_event(
                LogLevel::Warn,
                "vault_changed_blobs_unrecorded",
                &[("id", vault_id)],
            );
        }
    }
    kept
}

/// What rotation erases in `folder`, the folder in use, recorded on the disk
/// before any is set aside: every delete of a zip there that did not finish,
/// with its own mode, then each zip beyond what `settings` keeps that no copy
/// reads, with the Overwriting mode of `settings`. In Count mode, each
/// recorded file within `keep_last`
/// other than `newest` is checked with [`super::zip_io::backup_written`]: real
/// backups count, files that read and hold no backup stay and drop their
/// record, and files whose read failed keep their record without counting. A
/// zip beyond them that holds data `newest`, the zip this close wrote, does
/// not (known damage, or what the vault lost outside Upriv since) is kept
/// instead ([`super::lost_data`]); one that reads and holds no backup stays and drops
/// its record; one whose read failed keeps its record and stays untouched. One
/// write of `persistence.json` records the new targets and drops the zips gone
/// from the folder and the files that are no backup. Call under the vault
/// folder's lock, where a copy takes the zips it reads.
fn rotation_targets(
    vault_dir: &Path,
    vault_id: &str,
    folder: &str,
    newest: &Path,
    settings: &VaultSettings,
) -> Result<Rotation> {
    let mode = settings.security.overwrite;
    let mut rotation = Rotation {
        targets: Vec::new(),
        keep: Vec::new(),
    };
    let Some(saved) = load_vault_persistence(vault_dir)? else {
        return Ok(rotation);
    };
    let own = saved.folder(folder);
    let dir = if folder == DEFAULT_FOLDER_REF {
        default_backup_folder(vault_dir)
    } else {
        match own.and_then(|own| own.candidate()) {
            Some(path) => path,
            None => return Ok(rotation),
        }
    };
    let folder_id = own.and_then(|own| own.id.as_deref());
    let store = vault_dir.join(STORE_DIR_NAME);
    let (rotating, saves) = (zips_dir(&dir, false), zips_dir(&dir, true));
    let newest_damaged: &[String] = saved
        .backups_written
        .iter()
        .find(|written| {
            newest.parent() == Some(rotating.as_path())
                && newest.file_name() == Some(written.name.as_ref())
        })
        .map_or(&[], |written| written.damaged.as_slice());
    let in_folder = |reference: &str| {
        reference == folder
            || saved
                .folder(reference)
                .is_some_and(|found| found.is_at(&dir, folder_id))
    };
    let mut targets: Vec<Target> = saved
        .backups_deleting
        .iter()
        .filter(|deleting| in_folder(&deleting.folder) && !replaced_before_delete(&dir, deleting))
        .map(|deleting| Target {
            base: dir.clone(),
            record: deleting.clone(),
            new: false,
        })
        .collect();
    let keep = settings.backup.keep_last.max(1) as usize;
    let mut kept = 0usize;
    let mut not_backups = 0usize;
    let mut remaining = Vec::with_capacity(saved.backups_written.len());
    for written in saved.backups_written.iter().rev() {
        if !in_folder(&written.folder) {
            remaining.push(written.clone());
            continue;
        }
        let zip = rotating.join(&written.name);
        if !zip.host_is_file() {
            // A crash can leave a reservation whose zip never got its name.
            if written.pending.is_some() || saves.join(&written.name).host_is_file() {
                remaining.push(written.clone());
            }
            continue;
        }
        if settings.backup.retention == VaultBackupRetention::KeepAll {
            remaining.push(written.clone());
            continue;
        }
        if zip == newest {
            kept += 1;
            remaining.push(written.clone());
            continue;
        }
        match backup_written_at(&zip) {
            Ok(found) if found.as_ref() == Some(&written.written_at) => {}
            // Another file took the name of the zip. It stays, listed when it
            // is a backup, and never inherits the record.
            Ok(found) => {
                if written.pending.is_some() {
                    remaining.push(written.clone());
                } else if found.is_none() {
                    not_backups += 1;
                }
                continue;
            }
            Err(_) => {
                remaining.push(written.clone());
                continue;
            }
        }
        if kept < keep {
            kept += 1;
            remaining.push(written.clone());
            continue;
        }
        if ensure_backups_free(vault_dir, std::slice::from_ref(&zip)).is_err() {
            remaining.push(written.clone());
            continue;
        }
        let damaged_since: HashSet<&str> = newest_damaged
            .iter()
            .filter(|file_id| !written.damaged.contains(file_id))
            .map(String::as_str)
            .collect();
        match lost_since(&zip, newest, &store, &damaged_since) {
            // No backup under that name now: the file stays, and its record goes.
            Ok(None) => not_backups += 1,
            // The read failed: say nothing about the file, keep its record, and leave it alone.
            Err(_) => remaining.push(written.clone()),
            Ok(Some(lost)) if !lost.is_empty() => {
                remaining.push(written.clone());
                rotation.keep.push(KeepLost {
                    zip,
                    name: written.name.clone(),
                    lost,
                });
            }
            Ok(Some(_)) => targets.push(Target {
                base: dir.clone(),
                record: DeletingZip {
                    written_at: Some(written.written_at.clone()),
                    name: written.name.clone(),
                    folder: written.folder.clone(),
                    saved: false,
                    overwrite: mode,
                },
                new: true,
            }),
        }
    }
    if not_backups > 0 {
        log_event(
            LogLevel::Warn,
            "backups_rotation_not_backup",
            &[("id", vault_id), ("count", &not_backups.to_string())],
        );
    }
    remaining.reverse();
    if remaining != saved.backups_written {
        update_vault_persistence(vault_dir, vault_id, |persistence| {
            persistence.backups_written = remaining;
            record_targets(persistence, &mut targets);
            persistence.drop_empty_folders();
        })?;
    }
    rotation.targets = targets;
    Ok(rotation)
}

/// Delete, pin, rename, and forget run under the vault's directory lock and
/// refuse while the data folder is being exported. The export copies each
/// vault under the same lock, so its zip holds every backup once, before or
/// after the change. A backup export takes its zips under that lock too, and
/// each refuses a zip it holds. They also hold the vault against another
/// Upriv, whose close writes and prunes these zips: the core of an app that
/// went away refuses them until it lets go. That lock is taken under the
/// directory lock, which an open of this process holds until its session, with
/// the lock, is in.
pub(super) fn with_backups_settled<T>(
    root: &DataFolder,
    vault_id: &str,
    f: impl FnOnce(&Path) -> Result<T>,
) -> Result<T> {
    let vault_dir = root.vault_dir(vault_id)?;
    ensure_data_folder_idle(root.root())?;
    with_vault_dir_lock(&vault_dir, || {
        ensure_data_folder_idle(root.root())?;
        let _held = hold_vault(root, vault_id)?;
        f(&vault_dir)
    })
}

mod follow;
mod movement;
pub(super) use follow::{folders_waiting, follow_before_backup, follow_now, MovedBackups};
pub use follow::{follow_vault_rename, FollowedRename};
#[cfg(test)]
pub(super) use movement::with_other_drives;
pub use movement::{backup_destinations, move_backups, BackupDestination};

/// Pin a backup: it moves into `saves/` of its folder, where retention never
/// rotates it. A name already taken there takes the next number (when named)
/// or the next free stamp (when unnamed), and no file is removed or replaced.
pub fn save_backup(root: &DataFolder, vault_id: &str, key: &str) -> Result<()> {
    with_backups_settled(root, vault_id, |vault_dir| {
        let parsed = parse_backup_key(key)?;
        if parsed.saved {
            return Err(UprivError::VaultPathNotFound(key.into()));
        }
        let (src, meta) = locate_backup(root, vault_id, key)?;
        pin_into_saves(vault_dir, vault_id, parsed.folder, &src, &meta).map(|_| ())
    })
}

/// Pin the backup at `src` (in `folder`, with `meta`) into the `saves/` of its
/// folder through [`RenameMoves`]. One already in `saves/` stays as it is.
/// When its name is taken in `saves/` (including case-only collisions,
/// `.deleting` files, and vault records), a named zip takes the next number
/// and an unnamed one the next free stamp; no file is removed or replaced, and
/// the vault's records follow the new name.
fn pin_into_saves(
    vault_dir: &Path,
    vault_id: &str,
    folder: &str,
    src: &Path,
    meta: &ZipMeta,
) -> Result<PathBuf> {
    let file = src
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| UprivError::VaultPathNotFound(crate::host_fs::path_text(src)))?;
    let refused = || UprivError::VaultPathNotFound(file.into());
    let backups = backups_of(src).ok_or_else(refused)?;
    let saves = zips_dir(backups, true);
    if src.parent() == Some(saves.as_path()) {
        return Ok(src.to_path_buf());
    }
    let room = NameRoom::of(backups);
    let saved = load_vault_persistence(vault_dir)?;
    let refs = folder_refs(vault_dir, saved.as_ref(), folder, backups);
    let moves = RenameMoves {
        vault_dir,
        vault_id,
        saves: &saves,
        taken: TakenNames::of(saved.as_ref(), &refs, &saves, file, false),
        refs: &refs,
    };
    let name = backup_name_of(file);
    if name.is_empty() {
        let unnamed = UnnamedNames {
            room: &room,
            backups,
            listed: listed_stamps(vault_dir),
            stamp: &meta.stamp,
            vault_id: meta.id_or(vault_id),
            own: Some(file),
        };
        moves.rename(src, unnamed.candidates())
    } else {
        moves.rename(src, named_candidates(&room, &name, file))
    }
}

/// `backup_rename`: name a backup, or take its name away with an empty one.
/// The name is the zip's file name, `<name>.zip` ([`named_zip_filename`]);
/// one that is taken ([`TakenNames`]) takes the next free number,
/// `<name>_2.zip` ([`numbered_zip_filename`]). Taking the name away gives the
/// zip back the form a backup is written with, `<stamp>-<id>.zip`, at the
/// first free stamp from the time its `upriv-backup.json` holds. Nothing
/// inside the zip changes. Naming a backup pins it: it moves into `saves/`,
/// and no rename replaces or removes a file. A name that differs from the
/// zip's own only in case goes in two renames, through the form it is
/// written with, since a system that folds case reads the two as one file.
/// The records that name the zip follow each rename; a rename cut short only
/// stops that zip from being deleted automatically. Refused while the backup
/// is being exported.
pub fn rename_backup(
    root: &DataFolder,
    vault_id: &str,
    key: &str,
    name: &str,
) -> Result<BackupEntry> {
    with_backups_settled(root, vault_id, |vault_dir| {
        let refused = || UprivError::VaultPathNotFound(key.into());
        let parsed = parse_backup_key(key)?;
        let (src, meta) = locate_backup(root, vault_id, key)?;
        let backups = backups_of(&src).ok_or_else(refused)?;
        let saves = zips_dir(backups, true);
        let room = NameRoom::of(backups);
        let named = if name.trim().is_empty() {
            None
        } else {
            let name = stored_backup_name(name)?;
            let file = named_zip_filename(&room, &name)?;
            Some((name, file))
        };
        let unchanged = match &named {
            Some((_, file)) => file == parsed.file,
            None => backup_name_of(parsed.file).is_empty(),
        };
        let mut dest = src.clone();
        if !(unchanged && parsed.saved) {
            let saved = load_vault_persistence(vault_dir)?;
            let refs = folder_refs(vault_dir, saved.as_ref(), parsed.folder, backups);
            let moves = RenameMoves {
                vault_dir,
                vault_id,
                saves: &saves,
                taken: TakenNames::of(saved.as_ref(), &refs, &saves, parsed.file, parsed.saved),
                refs: &refs,
            };
            let unnamed = UnnamedNames {
                room: &room,
                backups,
                listed: listed_stamps(vault_dir),
                stamp: &meta.stamp,
                vault_id: meta.id_or(vault_id),
                own: (!parsed.saved && unchanged).then_some(parsed.file),
            };
            dest = match &named {
                Some((name, file)) => {
                    let case_only = parsed.saved
                        && file != parsed.file
                        && file.to_lowercase() == parsed.file.to_lowercase();
                    let from = if case_only {
                        moves.rename(&src, unnamed.candidates())?
                    } else {
                        src.clone()
                    };
                    moves.rename(&from, named_candidates(&room, name, file))?
                }
                None => moves.rename(&src, unnamed.candidates())?,
            };
        }
        let file = dest
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_string)
            .ok_or_else(refused)?;
        let size_bytes = crate::host_fs::metadata(&dest)?.len();
        let vault = ZipsOf::of(&vault_dir.join(STORE_DIR_NAME));
        Ok(backup_entry(
            parsed.folder,
            true,
            file,
            meta,
            size_bytes,
            dest,
            vault,
        ))
    })
}

/// The references of this vault's records that name `folder_dir`: the key's
/// own `folder`, the data folder's when it is that folder, and each recorded
/// folder of that path.
fn folder_refs(
    vault_dir: &Path,
    saved: Option<&VaultPersistence>,
    folder: &str,
    folder_dir: &Path,
) -> HashSet<String> {
    let mut refs = HashSet::from([folder.to_string()]);
    let id = saved
        .and_then(|saved| saved.folder(folder))
        .and_then(|own| own.id.as_deref());
    if folder_dir == default_backup_folder(vault_dir) {
        refs.insert(DEFAULT_FOLDER_REF.to_string());
    }
    refs.extend(
        saved
            .iter()
            .flat_map(|saved| saved.backup_folders.iter())
            .filter(|recorded| recorded.is_at(folder_dir, id))
            .map(|recorded| recorded.reference.clone()),
    );
    refs
}

/// Names a backup moved into `saves/` of a folder must not take, besides
/// one a file there holds, which the rename itself also guards against
/// ([`Renames::rename`]): ignoring case, every entry already
/// in `saves/` (other than the zip itself when renaming inside `saves/`), the
/// name of any zip set aside there as `<name>.deleting`, and every name a
/// record of this vault in that folder holds (a zip it wrote, a delete not
/// finished). The written record of the zip being moved holds its own name,
/// which stays free to it.
struct TakenNames {
    saves: PathBuf,
    /// Lowercase names taken in `saves/` or in records.
    recorded: HashSet<String>,
    /// True when `saves/` was listed (or did not exist), so `.deleting` files
    /// are already in `recorded`.
    dir_listed: bool,
}

impl TakenNames {
    fn of(
        saved: Option<&VaultPersistence>,
        refs: &HashSet<String>,
        saves: &Path,
        own: &str,
        from_saved: bool,
    ) -> Self {
        let mut recorded = HashSet::new();
        if let Some(saved) = saved {
            let written = saved
                .backups_written
                .iter()
                .filter(|written| refs.contains(&written.folder))
                .map(|written| written.name.as_str())
                .filter(|name| *name != own);
            let deleting = saved
                .backups_deleting
                .iter()
                .filter(|deleting| refs.contains(&deleting.folder))
                .map(|deleting| deleting.name.as_str());
            recorded.extend(written.chain(deleting).map(str::to_lowercase));
        }
        let dir_listed = match crate::host_fs::read_dir(saves) {
            Ok(entries) => {
                for entry in entries.flatten() {
                    let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                        continue;
                    };
                    if let Some(zip) = name.strip_suffix(SET_ASIDE_SUFFIX) {
                        recorded.insert(zip.to_lowercase());
                    } else if !(from_saved && name == own) {
                        recorded.insert(name.to_lowercase());
                    }
                }
                true
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
            Err(_) => false,
        };
        Self {
            saves: saves.to_path_buf(),
            recorded,
            dir_listed,
        }
    }

    fn holds(&self, file: &str) -> bool {
        self.recorded.contains(&file.to_lowercase())
            || (!self.dir_listed
                && crate::host_fs::symlink_metadata(self.saves.join(set_aside_name(file))).is_ok())
    }
}

/// The names a backup named `name` tries: `file`, its own, then
/// `<name>_2.zip` and on. `backup_name_too_long` once no number fits.
fn named_candidates<'a>(
    room: &'a NameRoom,
    name: &'a str,
    file: &'a str,
) -> impl FnMut(usize) -> Result<String> + 'a {
    move |attempt| match attempt {
        0 => Ok(file.to_string()),
        _ => numbered_zip_filename(room, name, attempt + 1).ok_or(UprivError::BackupNameTooLong),
    }
}

/// The names a backup taken out of its name tries: `own` first, when it has
/// the form a backup is written with already, then that form at the first
/// free stamp from `stamp`, when it was written, and each free stamp after.
struct UnnamedNames<'a> {
    room: &'a NameRoom,
    backups: &'a Path,
    listed: HashSet<String>,
    stamp: &'a str,
    vault_id: &'a str,
    own: Option<&'a str>,
}

impl UnnamedNames<'_> {
    fn candidates(&self) -> impl FnMut(usize) -> Result<String> + '_ {
        let mut last: Option<String> = None;
        move |attempt| {
            if let (0, Some(own)) = (attempt, self.own) {
                return Ok(own.to_string());
            }
            let from = last
                .as_deref()
                .map_or_else(|| self.stamp.to_string(), next_stamp);
            let stamp = unused_backup_stamp(self.backups, &self.listed, from)?;
            let file = backup_zip_filename(self.room, &stamp, self.vault_id)?;
            last = Some(stamp);
            Ok(file)
        }
    }
}

/// The renames of a backup pin or rename, and the records that follow them.
struct RenameMoves<'a> {
    vault_dir: &'a Path,
    vault_id: &'a str,
    saves: &'a Path,
    taken: TakenNames,
    /// The references of the zip's folder ([`folder_refs`]).
    refs: &'a HashSet<String>,
}

impl RenameMoves<'_> {
    /// Move the zip at `from` into `saves/` under the first name of
    /// `candidates` that is free, and have the records that named it under
    /// its name at `from` name it under that one. They do too when the new
    /// name may not be on the disk, which is an error.
    fn rename(
        &self,
        from: &Path,
        mut candidates: impl FnMut(usize) -> Result<String>,
    ) -> Result<PathBuf> {
        let previous = from
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| UprivError::VaultPathNotFound(crate::host_fs::path_text(from)))?;
        ensure_backups_free(self.vault_dir, &[from.to_path_buf()])?;
        crate::host_fs::create_dir_all_private(self.saves)?;
        let mut renames = Renames::default();
        renames.name_changed(self.saves);
        for attempt in 0..RENAME_NAME_TRIES {
            let file = candidates(attempt)?;
            if self.taken.holds(&file) {
                continue;
            }
            let dest = self.saves.join(&file);
            match renames.rename(from, &dest) {
                Ok(()) => {
                    let flushed = renames.flush();
                    self.follow(previous, &file)?;
                    return flushed.map(|()| dest);
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(refused(error)),
            }
        }
        Err(UprivError::VaultStoreInvalid {
            path: self.saves.to_path_buf(),
            detail: "could not find a free backup name".into(),
        })
    }

    /// The record of the zip renamed from `previous` names `file`.
    fn follow(&self, previous: &str, file: &str) -> Result<()> {
        if previous == file {
            return Ok(());
        }
        update_vault_persistence(self.vault_dir, self.vault_id, |persistence| {
            for written in persistence.backups_written.iter_mut() {
                if written.name == previous && self.refs.contains(&written.folder) {
                    written.name = file.to_string();
                }
            }
        })
    }
}

/// `backup_folder_forget`: Upriv stops listing a folder that holds zips of
/// this vault, and forgets the zips it wrote there and those whose delete
/// did not finish there. The files stay, and nothing reads them again.
pub fn forget_backup_folder(root: &DataFolder, vault_id: &str, folder: &str) -> Result<()> {
    if folder == DEFAULT_FOLDER_REF || !is_folder_key(folder) {
        return Err(UprivError::VaultPathNotFound(folder.into()));
    }
    with_backups_settled(root, vault_id, |vault_dir| {
        update_vault_persistence(vault_dir, vault_id, |persistence| {
            persistence
                .backups_written
                .retain(|written| written.folder != folder);
            persistence
                .backups_deleting
                .retain(|deleting| deleting.folder != folder);
            persistence.drop_empty_folders();
        })?;
        log_event(
            LogLevel::Info,
            "backup_folder_forgotten",
            &[("id", vault_id)],
        );
        Ok(())
    })
}

/// What `keys` mode overwrites in a file of a backup folder: what opens a
/// zip ([`Reach::ZipPieces`]), of one a backup left unfinished (`.partial`),
/// and of one set aside for its delete ([`SET_ASIDE_SUFFIX`]); nothing in any
/// other file.
pub(super) fn backup_file_reach(path: &Path) -> Reach<'static> {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    let zip = name
        .strip_suffix(".partial")
        .or_else(|| name.strip_suffix(SET_ASIDE_SUFFIX))
        .unwrap_or(name);
    if zip.ends_with(".zip") {
        Reach::ZipPieces
    } else {
        Reach::NoKeys
    }
}

/// A vault's backups outside the default folder, read before a delete takes the
/// record of them away: per folder, the zips it wrote there and the zips
/// whose delete did not finish there.
pub(crate) struct OutsideZips {
    folders: Vec<OutsideFolder>,
    /// The folders that stay when they are empty.
    named: NamedFolders,
}

struct OutsideFolder {
    dir: PathBuf,
    /// The zips this vault wrote there.
    written: Vec<String>,
    /// What the delete erases there: the zips whose delete did not finish,
    /// set aside or not yet, and, when asked, the zips it wrote; once the
    /// folder answers, without a file under a recorded name that is no
    /// backup.
    targets: Vec<PathBuf>,
    /// The folder answered within [`FOLDER_STATUS_CHECK_LIMIT`]; only one
    /// with targets is asked.
    answers: bool,
}

/// True when `vault_dir`'s `persistence.json` records any written backup zip
/// outside the default folder. Strictly read-only inside `.upriv`, with zero I/O
/// on external drives.
pub(crate) fn has_written_outside_backups(vault_dir: &Path) -> bool {
    let Ok(Some(saved)) = super::persistence::load_vault_persistence_readonly(vault_dir) else {
        return false;
    };
    saved
        .backup_folders
        .iter()
        .any(|folder| saved.written_in(&folder.reference).next().is_some())
}

/// Another file took the name of the zip the records of `folder` hold for
/// `path` ([`holds_another`]). A zip set aside for its delete may be half
/// overwritten already, and only Upriv gives that name, so it is never asked.
fn replaced_zip(saved: &VaultPersistence, folder: &str, path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|f| f.to_str()) else {
        return true;
    };
    if name.ends_with(SET_ASIDE_SUFFIX) {
        return false;
    }
    let written_at = saved
        .deleting_in(folder)
        .find(|d| d.name == name)
        .and_then(|d| d.written_at.as_deref())
        .or_else(|| {
            saved
                .written_in(folder)
                .find(|w| w.name == name)
                .map(|w| w.written_at.as_str())
        });
    written_at.is_some_and(|written_at| holds_another(path, written_at))
}

/// Outside zips for Delete data folder: strictly read-only on `persistence.json`
/// and tolerant of `FileTooNew` (a newer `persistence.json` yields no outside
/// targets; a newer individual outside zip is skipped and counted in the
/// returned `skipped_too_new` flag so it is reported as `outsideKept` without
/// blocking the data folder delete).
pub(crate) fn outside_zips_for_data_folder_delete(
    vault_dir: &Path,
    with_written: bool,
) -> (OutsideZips, bool) {
    let saved = match super::persistence::load_vault_persistence_readonly(vault_dir) {
        Ok(Some(mut saved)) => {
            follow_moved_folders(&mut saved, vault_dir);
            saved
        }
        Err(UprivError::FileTooNew { .. }) => {
            return (OutsideZips::none(), with_written);
        }
        Ok(None) | Err(_) => return (OutsideZips::none(), false),
    };
    let mut skipped_too_new = false;
    let mut folders = Vec::new();
    for folder in &saved.backup_folders {
        let resolved = folder.candidate();
        let dir = resolved
            .clone()
            .unwrap_or_else(|| PathBuf::from(&folder.path));
        let written: Vec<String> = saved
            .written_in(&folder.reference)
            .map(|written| written.name.clone())
            .collect();
        let mut targets: Vec<PathBuf> = saved
            .deleting_in(&folder.reference)
            .flat_map(|deleting| record_places(&dir, deleting))
            .collect();
        if with_written {
            targets.extend(written.iter().flat_map(|name| delete_places(&dir, name)));
        }
        if written.is_empty() && targets.is_empty() {
            continue;
        }
        let answers = resolved.is_some()
            && !targets.is_empty()
            && check_readable(&dir, FOLDER_STATUS_CHECK_LIMIT) == FolderState::Ok;
        if answers {
            let mut kept = Vec::with_capacity(targets.len());
            for target in targets {
                if replaced_zip(&saved, &folder.reference, &target) {
                    continue;
                }
                match is_other_file(&target) {
                    Ok(true) => {}
                    Ok(false) => kept.push(target),
                    Err(UprivError::FileTooNew { .. }) => {
                        skipped_too_new = true;
                    }
                    Err(_) => kept.push(target),
                }
            }
            targets = kept;
        }
        folders.push(OutsideFolder {
            dir,
            written,
            targets,
            answers,
        });
    }
    let zips = OutsideZips {
        folders,
        // The lists go with the data folder.
        named: NamedFolders::no_backups(),
    };
    (zips, skipped_too_new)
}

/// Read the backups `vault_dir`'s vault keeps outside the default folder, and
/// ask each folder that holds something to erase whether it answers.
/// `with_written` takes the zips it wrote too. A drive with another letter
/// or mount point is found first. Nothing is read from a folder
/// before it answers, so a drive that stopped answering holds nothing up;
/// in one that answers, each file under a recorded zip's name is opened to
/// see that it is still a backup ([`is_other_file`]). `FileTooNew` when
/// `persistence.json` or one of those zips was written by a newer Upriv; a
/// `persistence.json` that does not read holds no zips.
pub(crate) fn outside_zips(
    root: &DataFolder,
    vault_dir: &Path,
    with_written: bool,
) -> Result<OutsideZips> {
    let saved = match load_persistence_following(vault_dir) {
        Ok(Some(saved)) => saved,
        Err(error @ UprivError::FileTooNew { .. }) => return Err(error),
        Ok(None) | Err(_) => return Ok(OutsideZips::none()),
    };
    let mut not_backups = 0usize;
    let mut folders = Vec::new();
    for folder in &saved.backup_folders {
        let resolved = folder.candidate();
        let dir = resolved
            .clone()
            .unwrap_or_else(|| PathBuf::from(&folder.path));
        let written: Vec<String> = saved
            .written_in(&folder.reference)
            .map(|written| written.name.clone())
            .collect();
        let mut targets: Vec<PathBuf> = saved
            .deleting_in(&folder.reference)
            .flat_map(|deleting| record_places(&dir, deleting))
            .collect();
        if with_written {
            targets.extend(written.iter().flat_map(|name| delete_places(&dir, name)));
        }
        if written.is_empty() && targets.is_empty() {
            continue;
        }
        let answers = resolved.is_some()
            && !targets.is_empty()
            && check_readable(&dir, FOLDER_STATUS_CHECK_LIMIT) == FolderState::Ok;
        if answers {
            not_backups += leave_other_files(&saved, &folder.reference, &mut targets)?;
        }
        folders.push(OutsideFolder {
            dir,
            written,
            targets,
            answers,
        });
    }
    if not_backups > 0 {
        log_event(
            LogLevel::Warn,
            "vault_delete_outside_not_backup",
            &[("count", &not_backups.to_string())],
        );
    }
    let named = NamedFolders::backups(root, &saved.vault_id);
    Ok(OutsideZips { folders, named })
}

/// Keep in `targets`, the places of the zips recorded in `folder`, only what
/// a delete erases, and return how many files it leaves: another file took
/// the name ([`replaced_zip`]), or the file is no backup ([`is_other_file`]).
/// A place that holds nothing leaves no file.
fn leave_other_files(
    saved: &VaultPersistence,
    folder: &str,
    targets: &mut Vec<PathBuf>,
) -> Result<usize> {
    let mut left = 0;
    for target in std::mem::take(targets) {
        if !replaced_zip(saved, folder, &target) && !is_other_file(&target)? {
            targets.push(target);
        } else if target.host_is_file() {
            left += 1;
        }
    }
    Ok(left)
}

/// True when a file under a recorded zip's own name reads and holds no
/// backup, so a delete leaves it: the record outlived its zip, and the name
/// now holds another file. A zip set aside for its delete may be half
/// overwritten already, and is never asked. A read that failed says nothing
/// of what the file holds, so the zip stays a target. `FileTooNew` when a
/// newer Upriv wrote it: the delete refuses.
fn is_other_file(path: &Path) -> Result<bool> {
    let set_aside = path
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.ends_with(SET_ASIDE_SUFFIX));
    if set_aside || !path.host_is_file() {
        return Ok(false);
    }
    match super::zip_io::backup_written(path) {
        Ok(None) => Ok(true),
        Err(error @ UprivError::FileTooNew { .. }) => Err(error),
        Ok(Some(_)) | Err(_) => Ok(false),
    }
}

impl OutsideZips {
    fn none() -> Self {
        Self {
            folders: Vec::new(),
            named: NamedFolders::no_backups(),
        }
    }

    /// The folders that hold zips this vault wrote.
    pub(crate) fn written_folders(&self) -> Vec<PathBuf> {
        self.folders
            .iter()
            .filter(|folder| !folder.written.is_empty())
            .map(|folder| folder.dir.clone())
            .collect()
    }

    /// True when the delete erases something outside the default folder.
    pub(crate) fn has_targets(&self) -> bool {
        self.folders.iter().any(|folder| !folder.targets.is_empty())
    }

    /// Set the targets aside ([`set_zips_aside`]) in the folders that
    /// answered, before anything of them is measured. A folder that does not
    /// take the new names keeps its zips, which the log names by its reason.
    pub(crate) fn set_aside(&mut self) {
        for folder in self.folders.iter_mut().filter(|folder| folder.answers) {
            if let Err(error) = set_zips_aside(&mut folder.targets) {
                log_outside_kept(&error);
                folder.answers = false;
            }
        }
    }

    /// Count what [`OutsideZips::erase`] overwrites, in the folders that
    /// answered.
    pub(crate) fn measure(&self, eraser: &mut Eraser<'_>, mode: DeleteMode) {
        for folder in self.folders.iter().filter(|folder| folder.answers) {
            for target in &folder.targets {
                eraser.measure(target, Reach::ZipPieces, mode);
            }
        }
    }

    /// Erase the targets of each folder that answered with `mode`, in the
    /// pass the eraser runs ([`Eraser::passes`]), then remove each folder of
    /// Upriv's that is left empty and that no row names. Returns the folders
    /// that kept a target: they did not answer, or a zip could not be erased,
    /// which the log names by its reason. A stop ends it.
    pub(crate) fn erase(&self, eraser: &mut Eraser<'_>, mode: DeleteMode) -> Result<Vec<PathBuf>> {
        let mut kept = Vec::new();
        for folder in self
            .folders
            .iter()
            .filter(|folder| !folder.targets.is_empty())
        {
            if !folder.answers {
                kept.push(folder.dir.clone());
                continue;
            }
            let erased = folder
                .targets
                .iter()
                .try_for_each(|target| eraser.file(target, Reach::ZipPieces, mode))
                .and_then(|()| eraser.settle());
            match erased {
                Ok(()) => {}
                Err(UprivError::JobStopped) => return Err(UprivError::JobStopped),
                Err(error) => {
                    log_outside_kept(&error);
                    kept.push(folder.dir.clone());
                    continue;
                }
            }
            remove_if_empty(&folder.dir, &self.named);
        }
        Ok(kept)
    }
}

/// A folder outside the default folder keeps the zips a delete was to erase
/// there, because of `error`.
fn log_outside_kept(error: &UprivError) {
    let class = classify_write_failure(error);
    log_event(
        LogLevel::Warn,
        "vault_delete_outside_kept",
        &[("reason", class.reason), ("kind", class.kind)],
    );
}

/// A no-follow open of a zip protects only its last component. Check each
/// managed directory before probing, writing or erasing backups.
pub(super) fn check_backup_dirs(dir: &Path) -> Result<()> {
    check_backup_path(dir, false)?;
    check_backup_path(dir, true)?;
    Ok(())
}

/// Check the managed components of `saves/` or `rotating/` of `dir` in order.
/// A missing one is empty on read and may be created on write: `false`. A
/// link or an I/O error stops the operation.
fn check_backup_path(dir: &Path, saved: bool) -> Result<bool> {
    let zips = zips_dir(dir, saved);
    // For a row asked about for every vault, `dir` is `upriv-backups` itself.
    let upriv_folder = dir.parent().filter(|parent| {
        crate::folder_list::names_folder(parent, crate::folder_list::BACKUPS_FOLDER_NAME)
    });
    for path in upriv_folder.into_iter().chain([dir, zips.as_path()]) {
        let invalid = || UprivError::VaultStoreInvalid {
            path: path.to_owned(),
            detail: "expected a real backup directory".into(),
        };
        #[cfg(windows)]
        let kind = crate::host_fs::symlink_metadata(path).map(|meta| {
            use std::os::windows::fs::MetadataExt;
            meta.is_dir()
                && meta.file_attributes() & crate::host_fs::WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT
                    == 0
        });
        #[cfg(not(windows))]
        let kind = crate::host_fs::entry_kind(path)
            .map(|kind| matches!(kind, crate::host_fs::EntryKind::Dir));
        match kind {
            Ok(true) => {}
            Ok(false) => return Err(invalid()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e.into()),
        }
    }
    Ok(true)
}

/// A vault's backups in the data folder's `upriv-backups/<id>/`, read before
/// a delete erases anything. The folder can hold another vault's zips under
/// the same id (one deleted and made again, a copy put there), and those stay.
pub(crate) struct DataFolderZips {
    dir: PathBuf,
    /// What the delete erases there: every zip that holds a backup of the
    /// vault's identity (any backup when the vault has none anywhere), every
    /// zip of its records whose read fails, a zip a newer Upriv wrote, and
    /// unfinished writes and set-aside zips belonging to this vault. For a
    /// Continue, every set-aside zip that no longer reads is one of them.
    targets: Vec<PathBuf>,
    /// Its `rotating/` or `saves/` could not be listed: what it holds is
    /// left, as a file that cannot be erased is.
    unlisted: Option<std::io::ErrorKind>,
    /// The folder holds a backup of another vault too.
    shared: bool,
}

/// The [`DataFolderZips`] of the vault at `vault_dir` whose content identity
/// is `identity`, for a delete that begins, or one that goes on when
/// `continued`. Reads only: each zip is opened once, as the listing opens it.
pub(crate) fn data_folder_zips(
    vault_dir: &Path,
    identity: Option<uuid::Uuid>,
    continued: bool,
) -> Result<DataFolderZips> {
    data_folder_zips_in(
        default_backup_folder(vault_dir),
        vault_dir,
        identity,
        continued,
    )
}

/// [`data_folder_zips`] in `dir`, the folder of the vault's id or, during its
/// rename, of the earlier one.
fn data_folder_zips_in(
    dir: PathBuf,
    vault_dir: &Path,
    identity: Option<uuid::Uuid>,
    continued: bool,
) -> Result<DataFolderZips> {
    check_backup_dirs(&dir)?;
    let saved = super::persistence::load_vault_persistence_readonly(vault_dir)
        .ok()
        .flatten();
    let recorded = |saves: bool, name: &str| {
        saved.as_ref().is_some_and(|saved| {
            saved
                .written_in(DEFAULT_FOLDER_REF)
                .any(|written| written.name == name)
                || saved
                    .deleting_in(DEFAULT_FOLDER_REF)
                    .any(|deleting| deleting.saved == saves && deleting.name == name)
        })
    };
    let vault = ZipsOf {
        identity,
        kdf: None,
        password_since: None,
    };
    let mut zips = DataFolderZips {
        targets: Vec::new(),
        unlisted: None,
        shared: false,
        dir,
    };
    for (at, saves) in zips_dirs(&zips.dir) {
        let entries = match crate::host_fs::read_dir(&at) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                zips.unlisted = Some(error.kind());
                continue;
            }
        };
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    zips.unlisted = Some(error.kind());
                    continue;
                }
            };
            if !entry.file_type().is_ok_and(|kind| kind.host_is_file()) {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            let path = entry.path();
            let target = if let Some(zip) = name.strip_suffix(".partial") {
                // The writer reserves a file before writing its first byte.
                // A replacement must not inherit a recoverable reservation.
                let proof = saved.as_ref().and_then(|state| {
                    state
                        .backups_written
                        .iter()
                        .find(|w| {
                            w.folder == DEFAULT_FOLDER_REF && w.name == zip && w.pending.is_some()
                        })
                        .and_then(|w| w.pending.as_ref())
                });
                // A storage-access folder may answer with other numbers after
                // a restart: there the name below decides.
                if let Some(proof) = proof.filter(|_| !crate::host_fs::is_bridge_path(&path)) {
                    proof.matches(&path)
                } else if recorded(saves, zip) {
                    // Finishing a write consumes its partial. A file left
                    // under that name afterwards is not the reserved file.
                    false
                } else {
                    // A crash can precede the reservation. Reconstruct the exact
                    // name the writer allocates, including its path length limit.
                    stamp_from_partial_name(&name).is_some_and(|stamp| {
                        let room = NameRoom::of(&zips.dir);
                        let id = zips
                            .dir
                            .file_name()
                            .and_then(|id| id.to_str())
                            .unwrap_or_default();
                        filename_stamp_to_time(&stamp).is_some()
                            && backup_zip_filename(&room, &stamp, id)
                                .is_ok_and(|expected| expected == zip)
                    }) && match backup_zip_meta(&path) {
                        Ok(Some(meta)) => vault.holds(meta.header.as_ref()),
                        // A truncated write usually has no ZIP directory yet.
                        _ => true,
                    }
                }
            } else {
                let zip = name.strip_suffix(SET_ASIDE_SUFFIX).unwrap_or(&name);
                is_zip_file_name(zip)
                    && match backup_zip_meta(&path) {
                        Ok(Some(meta)) => {
                            let own = vault.holds(meta.header.as_ref());
                            zips.shared |= !own;
                            own
                        }
                        Err(UprivError::FileTooNew { .. }) => true,
                        // Half overwritten, by the delete of that backup or
                        // by the delete of the vault this one goes on with.
                        Ok(None) | Err(_) if zip != name => {
                            continued
                                || saved.as_ref().is_some_and(|state| {
                                    state
                                        .deleting_in(DEFAULT_FOLDER_REF)
                                        .any(|d| d.saved == saves && d.name == zip)
                                })
                        }
                        Ok(None) => false,
                        Err(_) => recorded(saves, zip),
                    }
            };
            if target {
                zips.targets.push(path);
            }
        }
    }
    Ok(zips)
}

impl DataFolderZips {
    /// Set the targets aside ([`set_zips_aside`]) before anything of them is
    /// measured. A folder that does not take the new names ends the erase, or
    /// with [`Eraser::going_on`] is left with its zips.
    pub(crate) fn set_aside(&mut self, eraser: &mut Eraser<'_>) -> Result<()> {
        let renamed = check_backup_dirs(&self.dir).and_then(|()| set_zips_aside(&mut self.targets));
        if let Err(error) = renamed {
            eraser.leave_folder(&self.dir, error)?;
            self.targets.clear();
        }
        Ok(())
    }

    /// Count what [`DataFolderZips::erase`] overwrites.
    pub(crate) fn measure<'a>(
        &self,
        eraser: &mut Eraser<'_>,
        reach: &impl Fn(&Path) -> Reach<'a>,
        mode: DeleteMode,
    ) {
        for target in &self.targets {
            eraser.measure(target, reach(target), mode);
        }
    }

    /// Erase every target with `mode`, each as `reach` says, in the pass the
    /// eraser runs. A target that cannot be erased, or a folder that could
    /// not be listed, ends the erase, or with [`Eraser::going_on`] is left.
    pub(crate) fn erase<'a>(
        &self,
        eraser: &mut Eraser<'_>,
        reach: &impl Fn(&Path) -> Reach<'a>,
        mode: DeleteMode,
    ) -> Result<()> {
        check_backup_dirs(&self.dir)?;
        if let Some(kind) = self.unlisted {
            eraser.leave_folder(&self.dir, std::io::Error::from(kind).into())?;
        }
        for target in &self.targets {
            eraser.file(target, reach(target), mode)?;
        }
        Ok(())
    }

    /// True while something of the folder is left in `eraser`.
    pub(crate) fn left_in(&self, eraser: &Eraser<'_>) -> bool {
        eraser.holds_left(&self.dir)
    }

    /// Remove `rotating/`, `saves/`, the vault's folder, and `upriv-backups/`
    /// with its file, each once empty: a folder that holds anything else
    /// (another vault's zips, a file that is no backup) stays.
    pub(crate) fn remove_folders(&self) {
        if check_backup_dirs(&self.dir).is_err() {
            return;
        }
        remove_empty_zips_dirs(&self.dir);
        let _ = crate::host_fs::remove_dir(&self.dir);
        remove_if_only_file(upriv_folder_of(&self.dir), NewerFile::Keep);
    }
}

/// Where a zip this vault wrote can be in a backup folder: in `rotating/`, or
/// in `saves/` once pinned, as retention finds it.
fn zip_places(dir: &Path, name: &str) -> [PathBuf; 2] {
    zips_dirs(dir).map(|(at, _)| at.join(name))
}

/// Where a delete of the vault finds a zip it wrote ([`zip_places`]): in each
/// place set aside, by one cut short, then under its name.
fn delete_places(dir: &Path, name: &str) -> [PathBuf; 4] {
    let aside = set_aside_name(name);
    let [[rotating, rotating_zip], [saves, saves_zip]] =
        zips_dirs(dir).map(|(at, _)| [at.join(&aside), at.join(name)]);
    [rotating, rotating_zip, saves, saves_zip]
}

/// The name a zip takes while its delete runs: `<name>.deleting`.
pub(super) fn set_aside_name(name: &str) -> String {
    format!("{name}{SET_ASIDE_SUFFIX}")
}

/// Rename the zips of `targets` a delete of their vault is about to overwrite
/// as the delete of backups does ([`set_aside_name`]), a write left unfinished
/// (`.partial`) too, and put the new names on the drive. A zip half
/// overwritten reads as no backup, and under that name the Continue of a
/// delete cut short still takes it. One that cannot be renamed, since that
/// name is taken or too long, keeps its own. When the drive does not take the
/// new names, each zip gets its own back.
fn set_zips_aside(targets: &mut Vec<PathBuf>) -> Result<()> {
    let mut renames = Renames::default();
    let mut own_names = Vec::new();
    for (at, target) in targets.iter_mut().enumerate() {
        let Some(name) = target.file_name().and_then(OsStr::to_str) else {
            continue;
        };
        if name.ends_with(SET_ASIDE_SUFFIX) || !target.host_is_file() {
            continue;
        }
        let zip = name.strip_suffix(".partial").unwrap_or(name);
        let aside = target.with_file_name(set_aside_name(zip));
        if renames.rename(target, &aside).is_ok() {
            own_names.push((at, std::mem::replace(target, aside)));
        }
    }
    if let Err(error) = renames.flush() {
        for (at, own) in own_names {
            if renames.rename(&targets[at], &own).is_ok() {
                targets[at] = own;
            }
        }
        let _ = renames.flush();
        return Err(error);
    }
    // A place that waited for a zip set aside now names it twice.
    targets.dedup();
    Ok(())
}

/// Export backups of this vault into `dest_dir` as the job `job_id`. Each
/// exported backup is a Stored `.zip` holding its vault in
/// `<stem>/<backup_vault_id>/` (the same two-folder package a vault export
/// writes). One backup is written as `<name>-backup.zip` when named or
/// `<stamp>-<id>-backup.zip` when unnamed; several go into one Stored zip,
/// `<id>-backups.zip`, holding each backup as its own packaged
/// `-backup.zip` inside `<id>-backups/`. A name already in the folder
/// is never replaced: the file takes the next free number after an underscore
/// (`<stem>_2.zip`, `<id>-backups_2.zip`, with its outer folder named
/// the same) and the export logs `backup_export_numbered`. A stopped or failed
/// export leaves no file.
///
/// Backups are frozen files, so this vault may be open and every other export
/// stays free. Until the export ends, delete and rename of this vault refuse,
/// delete, pin, and rename of these backups refuse (`backup_in_use`), and
/// retention leaves them for a later close.
pub fn export_backups(
    root: &DataFolder,
    vault_id: &str,
    keys: &[String],
    dest_dir: &Path,
    job_id: &str,
) -> Result<ExportedFile> {
    let written = Job::run(job_id, JobKind::BackupExport, Some(vault_id), |job| {
        write_backup_export(root, vault_id, keys, dest_dir, job)
    });
    log_backup_export(vault_id, &written);
    written
}

fn write_backup_export(
    root: &DataFolder,
    vault_id: &str,
    keys: &[String],
    dest_dir: &Path,
    job: &Job,
) -> Result<ExportedFile> {
    let vault_dir = root.vault_dir(vault_id)?;
    check_export_folder(root, dest_dir)?;
    // Under the lock delete, pin, and rename hold, so none is halfway through,
    // and an open of this process has its session in.
    let (_reading, sources) = with_vault_dir_lock(&vault_dir, || {
        if !vault_dir.host_is_dir() {
            return Err(UprivError::VaultNotFound(vault_dir.clone()));
        }
        // The close of the core of an app that went away writes and prunes these zips.
        let _held = hold_vault(root, vault_id)?;
        let sources = backup_export_sources(root, vault_id, keys)?;
        let zips = sources.iter().map(|source| source.path.clone()).collect();
        Ok((BackupReadGuard::enter(&vault_dir, zips)?, sources))
    })?;
    let stem = match sources.as_slice() {
        [single] => single.stem.clone(),
        _ => format!("{vault_id}-backups"),
    };
    let target = NumberedExportTarget::new(dest_dir, NumberedExportName::new(&stem, "zip"))?;
    let outer_stem = target.stem();
    let mut parts_damaged = 0;
    let written = target.write(root, job, UnfinishedWork::BackupExport, |partial, file| {
        let (size, damaged) = match sources.as_slice() {
            [single] => super::zip_io::repackage_store_zip_to_path(
                &single.path,
                &super::package::Package::new(&outer_stem, &single.vault_id),
                partial,
                file,
                job,
            )?,
            bundle => {
                let entries: Vec<(String, PathBuf, String)> = bundle
                    .iter()
                    .map(|item| {
                        (
                            item.bundle_name.clone(),
                            item.path.clone(),
                            item.vault_id.clone(),
                        )
                    })
                    .collect();
                super::zip_io::zip_packaged_backups_to_path(
                    &outer_stem,
                    &entries,
                    partial,
                    file,
                    job,
                )?
            }
        };
        parts_damaged = damaged;
        Ok(size)
    })?;
    Ok(ExportedFile {
        parts_damaged,
        ..written
    })
}

/// Export file stem of one backup: `<name>-backup` for the backup named
/// `name` ([`backup_name_of`]), or `<stamp>-<id>-backup` with the time it
/// was written and the whole id of the vault it holds while it has none.
fn single_backup_export_stem(name: &str, stamp: &str, backup_vault_id: &str) -> String {
    if name.is_empty() {
        format!("{stamp}-{backup_vault_id}-backup")
    } else {
        format!("{name}-backup")
    }
}

/// `backup_export_numbered` when the name was taken and the file got a number,
/// and `backup_export_parts_damaged` when parts of the backups were damaged.
/// How the export ended is the job's own log. No path or name goes to the log.
fn log_backup_export(vault_id: &str, written: &Result<ExportedFile>) {
    let Ok(file) = written else {
        return;
    };
    let log = |level: LogLevel, event: &str, field: &str, value: String| {
        let mut fields = vec![(field, value.as_str())];
        fields.extend(vault_id_log_field(vault_id));
        log_event(level, event, &fields);
    };
    if file.number > 1 {
        let number = file.number.to_string();
        log(LogLevel::Info, "backup_export_numbered", "number", number);
    }
    if file.parts_damaged > 0 {
        let count = file.parts_damaged.to_string();
        log(
            LogLevel::Warn,
            "backup_export_parts_damaged",
            "count",
            count,
        );
    }
}

struct BackupExportSource {
    /// Its export file stem ([`single_backup_export_stem`]).
    stem: String,
    bundle_name: String,
    path: PathBuf,
    vault_id: String,
}

/// Listed backups of the folders `scope` names, held so no delete, pin,
/// rename, or rotation takes one while a vault export copies it, with
/// the name each takes there ([`CarriedNames`]).
pub(super) fn carry_backups(
    root: &DataFolder,
    vault_id: &str,
    scope: super::BackupScope,
) -> Result<(BackupReadGuard, Vec<CarriedBackup>)> {
    use super::BackupScope;
    let (scope, partial) = match scope {
        BackupScope::AvailableAll => (BackupScope::All, true),
        BackupScope::AvailableInUse => (BackupScope::InUse, true),
        other => (other, false),
    };
    let listed = scoped_listing(root, vault_id, scope, false)?;
    for section in &listed.sections {
        match section.export_availability() {
            ExportAvailability::Ready => {}
            ExportAvailability::Skippable if partial => {}
            ExportAvailability::Skippable => {
                return Err(UprivError::BackupUnavailable(section.status))
            }
            ExportAvailability::Refused | ExportAvailability::TooNew => {
                return Err(UprivError::BackupUnavailable(FolderState::Refused));
            }
        }
    }
    let vault_dir = root.vault_dir(vault_id)?;
    // Under the lock delete, pin, and rename hold, so none is halfway through.
    with_vault_dir_lock(&vault_dir, || {
        let _held = hold_vault(root, vault_id)?;
        let mut names = CarriedNames::new();
        let mut seen = HashSet::new();
        let mut carried = Vec::new();
        for entry in listed.entries() {
            let path = locate_backup_zip(root, vault_id, &entry.key)?;
            if !seen.insert(path.clone()) {
                continue;
            }
            carried.push(CarriedBackup {
                member: names.member(&entry.file_name),
                path,
            });
        }
        let zips = carried.iter().map(|item| item.path.clone()).collect();
        Ok((BackupReadGuard::enter(&vault_dir, zips)?, carried))
    })
}

/// Whether the zip at `path` holds a backup of the vault whose store is
/// `store_dir`: a backup (`zip_io::backup_written`) whose header reads and names
/// that store's identity. Stricter than [`ZipsOf::holds`], which keeps a zip
/// whose header no longer reads: a file brought in from outside proves it.
pub(super) fn holds_backup_of(path: &Path, store_dir: &Path) -> bool {
    let Some(identity) = ZipsOf::of(store_dir).identity else {
        return false;
    };
    matches!(
        backup_zip_meta(path),
        Ok(Some(ZipMeta { header: Some(header), .. })) if header.content_identity == identity
    )
}

/// Each backup to export once, with the `-backup.zip` name it takes in a
/// bundle and its internal vault id. Zips that share a name are told apart by
/// their folder (`saves-<stem>.zip` when the same file sits in `rotating/` and
/// `saves/`, `<folder>-<stem>.zip` outside the default folder), or numbered
/// (`<stem>_2.zip`, …) when two distinct backups share a display name.
fn backup_export_sources(
    root: &DataFolder,
    vault_id: &str,
    keys: &[String],
) -> Result<Vec<BackupExportSource>> {
    if keys.is_empty() {
        return Err(UprivError::VaultPathNotFound(vault_id.into()));
    }
    // The id the export names a backup's vault by: a valid one always.
    let own_id = crate::paths::vault_id_component(vault_id)?;
    let mut seen = std::collections::BTreeSet::new();
    let mut rows: Vec<(String, String, bool, PathBuf, ZipMeta)> = Vec::new();
    for key in keys {
        let parsed = parse_backup_key(key)?;
        let (path, meta) = locate_backup(root, vault_id, key)?;
        if !seen.insert(path.clone()) {
            continue;
        }
        rows.push((
            parsed.file.to_string(),
            parsed.folder.to_string(),
            parsed.saved,
            path,
            meta,
        ));
    }
    // The zips that keep their plain name come first: the data folder's, the
    // ones in `rotating/`.
    rows.sort_by_key(|(_, folder, saved, _, _)| (folder != DEFAULT_FOLDER_REF, *saved));
    let non_saved_files: std::collections::BTreeSet<String> = rows
        .iter()
        .filter(|(_, _, saved, _, _)| !*saved)
        .map(|(file, _, _, _, _)| file.clone())
        .collect();
    let mut used = std::collections::BTreeSet::new();
    let mut entries: Vec<BackupExportSource> = Vec::new();
    for (file, folder, saved, path, meta) in rows {
        let entry_vault_id = meta.id_or(own_id).to_string();
        let stem = single_backup_export_stem(&backup_name_of(&file), &meta.stamp, &entry_vault_id);
        let mut candidates = vec![format!("{stem}.zip")];
        if saved && non_saved_files.contains(&file) {
            candidates.push(format!("saves-{stem}.zip"));
        }
        if folder != DEFAULT_FOLDER_REF {
            candidates.push(format!("{folder}-{stem}.zip"));
            if saved {
                candidates.push(format!("{folder}-saves-{stem}.zip"));
            }
        }
        let bundle_name = match candidates
            .into_iter()
            .find(|candidate| !used.contains(candidate))
        {
            Some(name) => name,
            None => (2u32..)
                .map(|n| format!("{stem}_{n}.zip"))
                .find(|candidate| !used.contains(candidate))
                .ok_or_else(|| UprivError::VaultStoreInvalid {
                    path: path.clone(),
                    detail: "two backups share an export name".into(),
                })?,
        };
        used.insert(bundle_name.clone());
        entries.push(BackupExportSource {
            stem,
            bundle_name,
            path,
            vault_id: entry_vault_id,
        });
    }
    Ok(entries)
}

/// One listing per directory. A stamp is taken by a file whose name has the
/// form a backup is written with ([`unnamed_stamp`]), a `.partial`, or a zip
/// set aside for its delete. It keeps file names apart: a named backup
/// written at that time takes none.
fn dir_has_stamp(dir: &Path, stamp: &str) -> bool {
    let Ok(entries) = crate::host_fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if stamp_from_partial_name(name).as_deref() == Some(stamp)
            || stamp_from_set_aside_name(name).as_deref() == Some(stamp)
        {
            return true;
        }
        if unnamed_stamp(name).as_deref() == Some(stamp)
            && entry.file_type().is_ok_and(|kind| kind.host_is_file())
        {
            return true;
        }
    }
    false
}

fn stamp_is_used(backups: &Path, stamp: &str) -> bool {
    zips_dirs(backups)
        .iter()
        .any(|(dir, _)| dir_has_stamp(dir, stamp))
}

/// The stamp of the second after `stamp`, or of the time now when `stamp`
/// names no instant: a `upriv-backup.json` reads only a time that names
/// one ([`super::backup_meta::parse_backup_meta`]).
fn next_stamp(stamp: &str) -> String {
    filename_stamp_to_time(stamp)
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or_else(utc_filename_stamp, |since| {
            filename_stamp_at(since.as_secs() + 1)
        })
}

/// The stamps the file names of this vault's records hold: the zips it wrote
/// and the deletes not finished. A zip in another folder holds one too, so a
/// name is never on a record for two zips.
fn listed_stamps(vault_dir: &Path) -> HashSet<String> {
    let Some(saved) = load_vault_persistence(vault_dir).ok().flatten() else {
        return HashSet::new();
    };
    let written = saved
        .backups_written
        .iter()
        .map(|written| written.name.as_str());
    let deleting = saved
        .backups_deleting
        .iter()
        .map(|deleting| deleting.name.as_str());
    written.chain(deleting).filter_map(unnamed_stamp).collect()
}

/// The first stamp from `stamp` on that names an instant and that neither
/// `listed` nor a zip of the backup folder `backups` holds.
fn unused_backup_stamp(
    backups: &Path,
    listed: &HashSet<String>,
    mut stamp: String,
) -> Result<String> {
    for _ in 0..64 {
        let free = !listed.contains(&stamp) && !stamp_is_used(backups, &stamp);
        if filename_stamp_to_time(&stamp).is_some() && free {
            return Ok(stamp);
        }
        stamp = next_stamp(&stamp);
    }
    Err(UprivError::VaultStoreInvalid {
        path: backups.to_path_buf(),
        detail: "could not allocate a unique backup stamp".into(),
    })
}

/// `FlushFileBuffers` needs write access. A read-only open syncs on Unix and
/// fails on Windows, which would discard the close backup.
fn sync_closed_file(path: &Path) -> Result<()> {
    #[cfg(windows)]
    let file = crate::host_fs::OpenOptions::new().write(true).open(path)?;
    #[cfg(not(windows))]
    let file = crate::host_fs::File::open(path)?;
    match file.sync_all() {
        Err(error) if !flush_is_unsupported(&error) => Err(error.into()),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::{path_text, HostFsQuery};
    use crate::test_support::{
        backup_rows, data_folder_with, exact_tempdir, test_job_id, FAST_KDF, OTHER_KDF,
    };
    use crate::vault::create_vault;
    use crate::vault::import_probe::probe_import_zip_bytes;

    /// Delete the vault `notes` in `keys` mode, with the zips it wrote outside
    /// the data folder when `outside`.
    fn delete_notes(root: &DataFolder, outside: bool) -> Result<crate::vault::VaultDeleteOutcome> {
        delete_notes_in(root, outside, DeleteMode::Keys)
    }

    /// Delete the backups `keys` of the vault `notes` by its setting.
    fn delete_keys(
        root: &DataFolder,
        keys: &[String],
    ) -> Result<super::super::backup_delete::BackupDeleteOutcome> {
        super::super::backup_delete::delete_backups(root, "notes", keys, false, &test_job_id())
    }

    fn delete_notes_in(
        root: &DataFolder,
        outside: bool,
        mode: DeleteMode,
    ) -> Result<crate::vault::VaultDeleteOutcome> {
        let choice = crate::settings::vault_settings::VaultDeletingSection {
            outside_backups: outside,
            overwrite: mode,
            identity: None,
        };
        crate::vault::delete_vault(root, "notes", choice, false, &test_job_id())
    }

    /// Leave the zip `written` as a backup delete cut short leaves it:
    /// recorded with `mode`, off the list of written zips, and set aside as
    /// `<name>.deleting` when `set_aside`. Returns where it is now.
    fn cut_off_backup_delete(
        root: &DataFolder,
        written: &WrittenBackup,
        mode: DeleteMode,
        set_aside: bool,
    ) -> PathBuf {
        let name = written.path.file_name().unwrap().to_str().unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        update_vault_persistence(&vault_dir, "notes", |persistence| {
            persistence.backups_written.retain(|zip| zip.name != name);
            persistence
                .backups_deleting
                .push(super::super::persistence::DeletingZip {
                    written_at: None,
                    name: name.to_string(),
                    folder: written.folder.clone(),
                    saved: false,
                    overwrite: mode,
                });
        })
        .unwrap();
        if !set_aside {
            return written.path.clone();
        }
        let aside = written
            .path
            .with_file_name(format!("{name}{SET_ASIDE_SUFFIX}"));
        crate::host_fs::replace_unflushed(&written.path, &aside).unwrap();
        aside
    }

    fn sample_settings(id: &str, name: &str) -> crate::settings::VaultSettings {
        toml::from_str(&format!(
            r#"
[vault]
id = "{id}"
display_name = "{name}"
order = 1
[storage]
mode = "encrypted"
"#
        ))
        .expect("settings")
    }

    #[test]
    fn a_change_whose_backup_is_stopped_alone_goes_on_with_no_zip_left() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let job = Job::start(&test_job_id()).unwrap();
        job.stop_backup_alone();
        let copied = backup_before_password_change(&root, "notes", 0, &job).unwrap();
        assert_eq!(copied, CopyBefore::Skipped(BackupSkip::Stopped));
        job.ensure_running().expect("the change goes on");
        crate::vault::wait_for_partials();
        let saves = root.backups_dir("notes").unwrap().join("saves");
        let left: Vec<_> = crate::host_fs::read_dir(&saves)
            .map(|entries| entries.flatten().map(|entry| entry.file_name()).collect())
            .unwrap_or_default();
        assert!(left.is_empty(), "{left:?}");

        // The next backup of the same job is not stopped.
        let next = backup_before_password_change(&root, "notes", 0, &job).unwrap();
        assert!(matches!(next, CopyBefore::Written(_)));
    }

    #[test]
    fn nothing_stops_the_copy_before_a_rebuild_alone() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let job = Job::start(&test_job_id()).unwrap();
        job.stop_backup_alone();
        let copied = copy_before_rebuild(&root, "notes", &job).unwrap();
        assert!(matches!(copied, CopyBefore::Written(_)), "{copied:?}");
    }

    #[test]
    fn stamp_allowlist_rejects_path_escape() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let store = vault_dir.join(crate::paths::STORE_DIR_NAME);
        assert!(store.host_is_dir());
        for bad in [
            "../store",
            "/etc",
            "data/../store",
            "data/2026/01",
            "data/20260101000000-notes.zip",
            "data/rotating/../x.zip",
            "data/rotating/saves/x.zip",
            "data/saves/../x.zip",
            "f/rotating/20260101000000-notes.zip",
            "elsewhere/rotating/20260101000000-notes.zip",
            "20260101000000-notes.zip",
        ] {
            assert!(
                save_backup(&root, "notes", bad).is_err(),
                "save must reject {bad}"
            );
            assert!(
                locate_backup_zip(&root, "notes", bad).is_err(),
                "get must reject {bad}"
            );
        }
        assert!(store.host_is_dir());
    }

    #[test]
    fn discards_only_unfinished_backup_zips() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join(".upriv/vaults/notes");
        crate::host_fs::create_dir_all(&vault_dir).unwrap();
        let backups = default_backup_folder(&vault_dir);
        let [rotating, saves] = zips_dirs(&backups).map(|(dir, _)| dir);
        for dir in [&rotating, &saves] {
            crate::host_fs::create_dir_all(dir).unwrap();
        }
        let finished = rotating.join("20260101000000-notes.zip");
        let saved = saves.join("20260101000001-notes.zip");
        let other = rotating.join("notes.partial");
        for keep in [&finished, &saved, &other] {
            crate::host_fs::write(keep, b"keep").unwrap();
        }
        let unfinished = [
            rotating.join("20260101000002-notes.zip.partial"),
            saves.join("20260101000003-notes.zip.partial"),
        ];
        for path in &unfinished {
            crate::host_fs::write(path, b"half").unwrap();
            let file = crate::host_fs::File::open(path).unwrap();
            let proof = crate::runtime_state::PartialIdentity::capture(path, &file).unwrap();
            let name = path
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .strip_suffix(".partial")
                .unwrap();
            let written_at = "2026-01-01T00:00:02.000Z".to_string();
            let holds = ZipHolds::default();
            list_written_zip(
                &vault_dir,
                "notes",
                &in_folder(&backups),
                name,
                written_at,
                holds,
                &proof,
            )
            .unwrap();
        }
        let unrelated = rotating.join("20260101000004-notes.zip.partial");
        crate::host_fs::write(&unrelated, b"other").unwrap();
        discard_unfinished_backups(&vault_dir);
        assert!(unrelated.host_exists());

        assert!(!unfinished[0].host_exists());
        assert!(!unfinished[1].host_exists());
        let left = load_vault_persistence(&vault_dir).unwrap().unwrap();
        assert!(left.backups_written.is_empty());
        assert!(finished.host_exists());
        assert!(saved.host_exists());
        assert!(other.host_exists());
    }

    /// A crash between a zip's rename and its record: the next look counts it
    /// as written, on whichever drive it is, and rotation reaches it.
    #[test]
    fn a_zip_whose_name_came_before_a_crash_counts_as_written() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        let written = close_backup(&root);
        let vault_dir = root.vault_dir("notes").unwrap();
        let other = drive.path().join("another file");
        crate::host_fs::write(&other, b"other").unwrap();
        let file = crate::host_fs::File::open(&other).unwrap();
        let proof = crate::runtime_state::PartialIdentity::capture(&other, &file).unwrap();
        update_vault_persistence(&vault_dir, "notes", |saved| {
            saved.backups_written[0].pending = Some(proof);
        })
        .unwrap();

        let folder = backups_of(&written.path).unwrap();
        discard_listed_partials(
            &vault_dir,
            folder,
            written.folder_file.as_ref().map(|file| file.id.as_str()),
        );
        let saved = load_vault_persistence(&vault_dir).unwrap().unwrap();
        assert_eq!(saved.backups_written.len(), 1);
        assert!(saved.backups_written[0].pending.is_none());
        assert!(written.path.host_is_file());
    }

    #[test]
    fn discarding_unfinished_backups_needs_no_backups_folder() {
        let tmp = tempfile::tempdir().unwrap();
        discard_unfinished_backups(tmp.path());
    }

    #[test]
    fn close_backup_is_one_stored_zip() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let notice = root
            .vault_dir("notes")
            .unwrap()
            .join(crate::paths::STORE_DIR_NAME)
            .join(crate::store::STORE_DANGER_FILE_NAME);
        let notice_bytes = crate::host_fs::read(&notice).unwrap();
        crate::host_fs::remove_file(&notice).unwrap();
        let stamp = close_backup_zip(&root, "notes", &Job::untracked())
            .unwrap()
            .stamp;
        assert_eq!(crate::host_fs::read(&notice).unwrap(), notice_bytes);
        let backups = root.backups_dir("notes").unwrap();
        let zip = backups.join("rotating").join(format!("{stamp}-notes.zip"));
        assert!(zip.host_is_file());
        let listed = list_backups(&root, "notes").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].stamp, stamp);
        assert_eq!(listed[0].file_name, format!("{stamp}-notes.zip"));
        assert!(!listed[0].saved);
        assert_eq!(listed[0].key, format!("data/rotating/{stamp}-notes.zip"));
        let rotating = zip.parent().unwrap();
        crate::host_fs::write(rotating.join(format!("{stamp}.zip")), b"not-a-backup").unwrap();
        crate::host_fs::write(rotating.join(format!("{stamp}-nope.zip")), b"bad-id").unwrap();
        let listed = list_backups(&root, "notes").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].file_name, format!("{stamp}-notes.zip"));
        let entry = |path: &str| {
            let zip = crate::host_fs::File::open(&zip).unwrap();
            let entry = super::super::zip_io::read_store_zip_entry(zip, path);
            entry.unwrap().unwrap_or_else(|| panic!("{path}"))
        };
        assert!(!entry("store/header/vault.header").is_empty());
        let mut archive = zip::ZipArchive::new(crate::host_fs::File::open(&zip).unwrap()).unwrap();
        // Everything sits in one folder named after the vault's id, but when
        // the zip was written, which sits beside it.
        let meta = ".upriv-meta/upriv-backup.json";
        assert!(archive
            .file_names()
            .all(|name| name.starts_with("notes/") || name == meta));
        let written = read_small_zip_entry(&mut archive, meta, 4096).unwrap();
        let written_at = crate::time::filename_stamp_to_iso_millis(&stamp).unwrap();
        assert_eq!(
            written,
            format!(r#"{{"format_version":1,"written_at":"{written_at}"}}"#).into_bytes()
        );
        assert_eq!(
            super::super::zip_io::backup_written(&zip)
                .unwrap()
                .as_deref(),
            Some(stamp.as_str())
        );
        let notice_name = crate::store::STORE_DANGER_FILE_NAME;
        assert_eq!(entry(&format!("store/{notice_name}")), notice_bytes);
        assert_eq!(
            entry("store/index/root.idx.enc"),
            entry("store/index/root.idx.enc.copy")
        );
        let store_bytes = super::super::sum_regular_file_bytes(
            &root
                .vault_dir("notes")
                .unwrap()
                .join(crate::paths::STORE_DIR_NAME),
        )
        .unwrap();
        let expected =
            super::super::carried_settings::store_zip_readme(&stamp, store_bytes).unwrap();
        assert_eq!(entry("README.md"), expected.into_bytes());
        // Its settings name the vault.
        let carried = probe_import_zip_bytes(&crate::host_fs::read(&zip).unwrap()).unwrap();
        assert_eq!(carried.vault_name.as_deref(), Some("Notes"));
        let parsed = carried.settings.read().expect("vault_settings.toml");
        assert_eq!(parsed.settings.vault.display_name, "Notes");
        assert_eq!(parsed.kdf, Some(FAST_KDF));
        save_backup(&root, "notes", &format!("data/rotating/{stamp}-notes.zip")).unwrap();
        let saved = backups.join("saves").join(format!("{stamp}-notes.zip"));
        assert!(saved.host_is_file());
        assert!(!zip.host_is_file());
        let listed = list_backups(&root, "notes").unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].saved);
        assert_eq!(listed[0].file_name, format!("{stamp}-notes.zip"));
        assert_eq!(listed[0].key, format!("data/saves/{stamp}-notes.zip"));
        assert_eq!(
            locate_backup_zip(&root, "notes", &listed[0].key).unwrap(),
            saved
        );
    }

    /// A close writes into `rotating/`, which Upriv makes with a README that
    /// says it deletes the backups there. The README is written once, never
    /// over the person's, and no backup waits on it.
    #[test]
    fn a_close_writes_into_rotating_beside_the_readme_that_explains_it() {
        use crate::paths::{README_NAME, ROTATING_README};
        let (_tmp, root) = vault_with_rows(&[], 1);
        let rotating = zips_dir(&data_folder(&root), false);
        let written = close_backup(&root);
        assert_eq!(written.path.parent(), Some(rotating.as_path()));
        assert!(ROTATING_README.is_in(&rotating));
        assert!(!zips_dir(&data_folder(&root), true).host_exists());

        // Gone or edited, it stays as the person left it.
        let readme = rotating.join(README_NAME);
        crate::host_fs::remove_file(&readme).unwrap();
        close_backup(&root);
        assert!(!readme.host_exists());
        crate::host_fs::write(&readme, b"mine").unwrap();
        close_backup(&root);
        assert_eq!(crate::host_fs::read(&readme).unwrap(), b"mine");
        assert_eq!(zips_in(&rotating).len(), 1);
    }

    /// A new vault keeps its two newest backups: each lock that writes one
    /// more deletes the oldest. The order they were written decides, not their
    /// names: locks within one second take the name of a zip already deleted.
    #[test]
    fn a_new_vault_keeps_its_two_newest_backups_and_deletes_the_oldest() {
        let keep_last = crate::settings::vault_settings::VaultBackupSection::default().keep_last;
        let (_tmp, root) = vault_with_rows(&[], keep_last);
        let rotating = zips_dir(&data_folder(&root), false);
        let mut written: Vec<Vec<u8>> = Vec::new();
        for lock in 0..6u8 {
            lock_with(&root, &[lock]);
            let left: Vec<Vec<u8>> = zips_in(&rotating)
                .iter()
                .map(|name| crate::host_fs::read(rotating.join(name)).unwrap())
                .collect();
            let new = left.iter().find(|zip| !written.contains(zip));
            written.push(new.expect("one zip for each lock").clone());
            let newest = &written[written.len().saturating_sub(2)..];
            assert_eq!(left.len(), newest.len());
            assert!(newest.iter().all(|zip| left.contains(zip)));
        }
    }

    /// Rotation reaches only `rotating/`: a zip the person moved to `saves/`
    /// by hand stays, and one beside the two folders is no backup.
    #[test]
    fn a_zip_moved_to_saves_by_hand_never_rotates() {
        let (_tmp, root) = vault_with_rows(&[], 1);
        let written = close_backup(&root);
        let [rotating, saves] = zips_dirs(&data_folder(&root)).map(|(dir, _)| dir);
        crate::host_fs::create_dir_all(&saves).unwrap();
        let moved = saves.join(written.file_name().unwrap());
        crate::host_fs::replace_unflushed(&written.path, &moved).unwrap();
        let loose = data_folder(&root).join("loose.zip");
        crate::host_fs::copy(&moved, &loose).unwrap();

        close_backup(&root);
        close_backup(&root);
        assert!(moved.host_is_file() && loose.host_is_file());
        assert_eq!(zips_in(&rotating).len(), 1);
        let listed = list_backups(&root, "notes").unwrap();
        let mut saved: Vec<(bool, &Path)> = listed
            .iter()
            .map(|entry| (entry.saved, entry.path.as_path()))
            .collect();
        saved.sort();
        assert_eq!(saved.len(), 2);
        assert_eq!(saved[1], (true, moved.as_path()));
    }

    /// `rows` as every row of this device in a list.
    fn rows_change<F: crate::folder_list::FixedChoice>(
        rows: Vec<crate::folder_list::Row>,
    ) -> crate::folder_list::ListChanges<F> {
        let change = crate::folder_list::GroupChange {
            rows: Some(rows),
            ..Default::default()
        };
        crate::folder_list::ListChanges {
            groups: [(this_device().id.clone().unwrap(), change)].into(),
        }
    }

    /// Taking a row off its list changes the list alone: the folder Upriv made
    /// there stays as it is, with backups in it or with none.
    #[test]
    fn a_row_taken_off_its_list_leaves_its_folder_as_it_is() {
        use crate::settings::{
            load_app_settings_at, save_app_settings_at, save_vault_settings_checked,
            AppListChanges, VaultListChanges,
        };
        use crate::test_support::dir_bytes;
        for (app, emptied) in [(false, false), (false, true), (true, false), (true, true)] {
            let drive = exact_tempdir();
            let own: &[&Path] = if app { &[] } else { &[drive.path()] };
            let (_tmp, root) = vault_with_rows(own, 5);
            if app {
                app_backup_row(&root, drive.path());
            }
            let written = close_backup(&root);
            assert!(written.path.starts_with(drive.path()));
            let rotating = written.path.parent().unwrap();
            if emptied {
                delete_keys(&root, &[written_key(&written)]).unwrap();
            }
            let before = dir_bytes(drive.path());

            if app {
                let settings = load_app_settings_at(root.root()).unwrap().settings;
                let lists = AppListChanges {
                    backup_folders: rows_change(Vec::new()),
                    ..AppListChanges::default()
                };
                save_app_settings_at(root.root(), &settings, &lists).unwrap();
            } else {
                let vault_settings = load_vault_settings(root.vault_dir("notes").unwrap()).unwrap();
                let lists = VaultListChanges {
                    backup: rows_change(Vec::new()),
                    ..VaultListChanges::default()
                };
                save_vault_settings_checked(&root, "notes", &vault_settings, &lists).unwrap();
            }
            assert_eq!(dir_bytes(drive.path()), before, "app: {app}");
            assert!(rotating.host_is_dir());
        }
    }

    /// A link in the place of `rotating/` or `saves/` gets no zip, lists
    /// none, and takes none.
    #[cfg(unix)]
    #[test]
    fn a_link_in_the_place_of_either_folder_is_refused() {
        for saved in [false, true] {
            let drive = tempfile::tempdir().unwrap();
            let elsewhere = tempfile::tempdir().unwrap();
            let (_tmp, root) = vault_with_rows(&[], 5);
            let written = close_backup(&root);
            app_backup_row(&root, drive.path());
            let target = drive.path().join("upriv-backups").join("notes");
            crate::host_fs::create_dir_all(&target).unwrap();
            let copied = elsewhere.path().join("a.zip");
            crate::host_fs::copy(&written.path, &copied).unwrap();
            std::os::unix::fs::symlink(elsewhere.path(), zips_dir(&target, saved)).unwrap();

            let listed = list_backups(&root, "notes").unwrap();
            assert_eq!(listed.len(), 1, "{listed:?}");
            let key = [listed[0].key.clone()];
            assert!(move_backups(&root, "notes", &key, &target, &test_job_id()).is_err());
            assert!(written.path.host_is_file());
            // The next folder of the list takes the backup.
            let next = close_backup(&root);
            assert_eq!(backups_of(&next.path).unwrap(), data_folder(&root));
            let left: Vec<_> = std::fs::read_dir(elsewhere.path()).unwrap().collect();
            assert_eq!(left.len(), 1);
        }
    }

    #[test]
    fn save_now_pins_a_zip_that_close_retention_keeps() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.keep_last = 1;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let saved = save_backup_now(&root, "notes", &test_job_id())
            .unwrap()
            .entry;
        assert!(saved.saved);
        let zip = root
            .backups_dir("notes")
            .unwrap()
            .join("saves")
            .join(&saved.file_name);
        assert_eq!(
            super::super::zip_io::backup_written(&zip)
                .unwrap()
                .as_deref(),
            Some(saved.stamp.as_str())
        );
        let zip_len = crate::host_fs::metadata(&zip).unwrap().len();
        assert_eq!(saved.size_bytes, zip_len);
        assert_eq!(list_backups(&root, "notes").unwrap(), vec![saved.clone()]);

        // `keep_last = 1` rotates only the zips of `rotating/`.
        close_backup_zip(&root, "notes", &Job::untracked()).unwrap();
        close_backup_zip(&root, "notes", &Job::untracked()).unwrap();
        let listed = list_backups(&root, "notes").unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed.contains(&saved));

        // Two saves within one second still get their own stamps.
        let again = save_backup_now(&root, "notes", &test_job_id())
            .unwrap()
            .entry;
        assert_ne!(again.stamp, saved.stamp);
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 3);
    }

    #[test]
    fn save_now_works_with_close_backups_off() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.enabled = false;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let saved = save_backup_now(&root, "notes", &test_job_id())
            .unwrap()
            .entry;
        assert_eq!(list_backups(&root, "notes").unwrap(), vec![saved]);
    }

    #[test]
    fn a_save_holds_the_primary_index_twice_when_a_seal_stopped_between_them() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.enabled = false;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let index = root
            .vault_store_dir("notes")
            .unwrap()
            .join(crate::store::INDEX_DIR_NAME);
        let primary = crate::host_fs::read(index.join(crate::store::INDEX_FILE_NAME)).unwrap();
        // A seal that wrote its copy and stopped before the primary.
        let copy = index.join(crate::store::INDEX_COPY_FILE_NAME);
        crate::host_fs::write(&copy, b"newer copy").unwrap();

        let saved = save_backup_now(&root, "notes", &test_job_id())
            .unwrap()
            .entry;
        let zip = locate_backup_zip(&root, "notes", &saved.key).unwrap();
        let mut archive = zip::ZipArchive::new(crate::host_fs::File::open(zip).unwrap()).unwrap();
        for name in [
            "notes/store/index/root.idx.enc",
            "notes/store/index/root.idx.enc.copy",
        ] {
            let mut body = Vec::new();
            std::io::Read::read_to_end(&mut archive.by_name(name).unwrap(), &mut body).unwrap();
            assert_eq!(body, primary, "{name}");
        }
        // The vault keeps its own copy for its next unlock.
        assert_eq!(crate::host_fs::read(&copy).unwrap(), b"newer copy");
    }

    /// An open of this process holds the vault's lock while it unlocks, under
    /// the directory lock. A backup action asked meanwhile waits for that lock
    /// and then sees no other holder, rather than taking the open's lock for
    /// the previous session's.
    #[test]
    fn a_backup_action_during_an_open_here_waits_for_it_and_is_not_refused() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.enabled = false;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let saved = save_backup_now(&root, "notes", &test_job_id())
            .unwrap()
            .entry;
        let vault_dir = root.vault_dir("notes").unwrap();
        let lock_path = root.runtime_lock_path("notes").unwrap();

        let (unlocking, started) = std::sync::mpsc::channel();
        let open = std::thread::spawn(move || {
            with_vault_dir_lock(&vault_dir, || {
                let _lock = crate::lockfile::acquire_vault_lock(lock_path)?;
                unlocking.send(()).unwrap();
                // Argon2 runs; this unlock then fails and lets go.
                std::thread::sleep(std::time::Duration::from_millis(200));
                Ok(())
            })
        });
        started.recv().unwrap();

        rename_backup(&root, "notes", &saved.key, "kept").unwrap();
        open.join().unwrap().unwrap();
        let listed = list_backups(&root, "notes").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].name, "kept");
    }

    #[test]
    fn a_stopped_save_leaves_no_file() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let job = test_job_id();
        crate::session::stop_job(&job).unwrap();
        assert!(matches!(
            save_backup_now(&root, "notes", &job),
            Err(UprivError::JobStopped)
        ));

        let vault_dir = root.vault_dir("notes").unwrap();
        let saves = default_backup_folder(&vault_dir).join("saves");
        // A drive that takes long to free a file: the stop answers first.
        let hold = crate::vault::partial::held::hold_removals_under(&saves);
        let id = test_job_id();
        let running = Job::start(&id).unwrap();
        crate::session::stop_job(&id).unwrap();
        assert!(matches!(
            running.settle(write_backup_zip(
                &vault_dir,
                "notes",
                &in_folder(&default_backup_folder(&vault_dir)),
                BackupDir::Saves,
                &CopiedStore::default(),
                &running
            )),
            Err(UprivError::JobStopped)
        ));
        assert_eq!(crate::host_fs::read_dir(&saves).unwrap().count(), 1);
        let pending = load_vault_persistence(&vault_dir).unwrap().unwrap();
        assert!(
            pending
                .backups_written
                .iter()
                .all(|zip| zip.pending.is_some()),
            "the record stays until its file is gone"
        );
        assert_eq!(pending.backups_written.len(), 1);
        drop(hold);
        crate::vault::wait_for_partials();
        assert_eq!(crate::host_fs::read_dir(&saves).unwrap().count(), 0);
        let saved = load_vault_persistence(&vault_dir).unwrap().unwrap();
        assert!(saved.backups_written.is_empty());
        assert!(list_backups(&root, "notes").unwrap().is_empty());
        assert!(
            save_backup_now(&root, "notes", &test_job_id())
                .unwrap()
                .entry
                .saved
        );
    }

    #[test]
    fn a_save_refuses_a_stop_once_its_zip_is_in_and_a_change_start_backup_still_takes_one() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let backups = default_backup_folder(&vault_dir);

        // The rename and the flushes of a save finish its job.
        let id = test_job_id();
        let saving = Job::start(&id).unwrap();
        write_backup_zip(
            &vault_dir,
            "notes",
            &in_folder(&backups),
            BackupDir::Saves,
            &CopiedStore::default(),
            &saving,
        )
        .unwrap();
        assert!(matches!(
            crate::session::stop_job(&id),
            Err(UprivError::JobNotStoppable)
        ));

        // The backup at the start of a password change is one step of that change.
        let id = test_job_id();
        let changing = Job::start(&id).unwrap();
        write_backup_zip(
            &vault_dir,
            "notes",
            &in_folder(&backups),
            BackupDir::ChangeSave,
            &CopiedStore::default(),
            &changing,
        )
        .unwrap();
        assert_eq!(
            crate::session::stop_job(&id).unwrap(),
            crate::session::JobStop::Stopping
        );
    }

    #[test]
    fn save_now_refuses_an_open_vault_and_leaves_no_file() {
        use crate::vault::{close_vault, open_vault};

        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.enabled = false;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let err = save_backup_now(&root, "notes", &test_job_id()).unwrap_err();
        assert!(matches!(err, UprivError::VaultMustBeClosed));
        let backups = root.backups_dir("notes").unwrap();
        assert!(!backups.join("saves").host_exists());
        assert!(list_backups(&root, "notes").unwrap().is_empty());

        close_vault(&root, "notes").unwrap();
        assert!(
            save_backup_now(&root, "notes", &test_job_id())
                .unwrap()
                .entry
                .saved
        );
    }

    /// A copy of the zip at `from` at `to`, its `upriv-backup.json` holding
    /// `meta`, or left out with `None`.
    fn copy_with_backup_meta(from: &Path, to: &Path, meta: Option<&[u8]>) {
        use std::io::{Read, Write};
        let meta_path = super::super::backup_meta::backup_meta_path();
        let mut archive = zip::ZipArchive::new(crate::host_fs::File::open(from).unwrap()).unwrap();
        let mut out = zip::ZipWriter::new(std::fs::File::create(to).unwrap());
        let options =
            zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for at in 0..archive.len() {
            let mut entry = archive.by_index(at).unwrap();
            let name = entry.name().to_string();
            if entry.is_dir() {
                out.add_directory(name, options).unwrap();
                continue;
            }
            let mut bytes = Vec::new();
            entry.read_to_end(&mut bytes).unwrap();
            if name == meta_path {
                let Some(meta) = meta else { continue };
                bytes = meta.to_vec();
            }
            out.start_file(name, options).unwrap();
            out.write_all(&bytes).unwrap();
        }
        out.finish().unwrap();
    }

    /// A zip in a backup folder is a backup by what it holds, its store and
    /// its `upriv-backup.json`, whatever its file is named, and is dated
    /// from inside.
    #[test]
    fn a_zip_is_a_backup_by_what_it_holds() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let stamp = close_backup_zip(&root, "notes", &Job::untracked())
            .unwrap()
            .stamp;
        let backups = zips_dir(&data_folder(&root), false);
        let original = backups.join(format!("{stamp}-notes.zip"));
        let other = backups.join("Copy of notes.zip");
        crate::host_fs::copy(&original, &other).unwrap();
        crate::host_fs::write(backups.join(format!("{stamp}-extra.zip")), b"not-a-vault").unwrap();
        copy_with_backup_meta(&original, &backups.join("no-meta.zip"), None);
        copy_with_backup_meta(
            &original,
            &backups.join("bad-meta.zip"),
            Some(br#"{"written_at":"yesterday"}"#),
        );
        let listed = list_backups(&root, "notes").unwrap();
        let mut names: Vec<(String, String, String)> = listed
            .iter()
            .map(|entry| {
                (
                    entry.file_name.clone(),
                    entry.name.clone(),
                    entry.stamp.clone(),
                )
            })
            .collect();
        names.sort();
        assert_eq!(
            names,
            [
                (format!("{stamp}-notes.zip"), String::new(), stamp.clone()),
                (
                    "Copy of notes.zip".to_string(),
                    "Copy of notes".to_string(),
                    stamp.clone()
                ),
            ]
        );
        let key = "data/rotating/Copy of notes.zip".to_string();
        assert_eq!(locate_backup_zip(&root, "notes", &key).unwrap(), other);
        delete_keys(&root, std::slice::from_ref(&key)).unwrap();
        assert!(!other.host_exists());
        assert!(original.host_is_file());
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 1);
    }

    #[test]
    fn same_file_name_in_saves_is_a_separate_backup() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let stamp = close_backup_zip(&root, "notes", &Job::untracked())
            .unwrap()
            .stamp;
        let backups = root.backups_dir("notes").unwrap();
        let name = format!("{stamp}-notes.zip");
        let original = zips_dir(&backups, false).join(&name);
        let saves = backups.join("saves");
        crate::host_fs::create_dir_all(&saves).unwrap();
        let pinned = saves.join(&name);
        crate::host_fs::copy(&original, &pinned).unwrap();
        let listed = list_backups(&root, "notes").unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed.iter().filter(|entry| entry.saved).count(), 1);
        let found = locate_backup_zip(&root, "notes", &format!("data/saves/{name}")).unwrap();
        assert_eq!(found, pinned);
        let bundle_dir = tempfile::tempdir().unwrap();
        let bundle = export_backups(
            &root,
            "notes",
            &[
                format!("data/rotating/{name}"),
                format!("data/saves/{name}"),
            ],
            bundle_dir.path(),
            &test_job_id(),
        )
        .unwrap();
        let expected_name = format!("{}-backup.zip", name.strip_suffix(".zip").unwrap());
        assert_eq!(
            zip_entry_names(&bundle.path),
            vec![
                "notes-backups/".to_string(),
                format!("notes-backups/{expected_name}"),
                format!("notes-backups/saves-{expected_name}"),
            ]
        );
        let key = format!("data/rotating/{name}");
        delete_keys(&root, &[key.clone(), key]).unwrap();
        assert!(!original.host_exists());
        assert!(pinned.host_is_file());
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 1);
        assert!(list_backups(&root, "notes").unwrap()[0].saved);
    }

    /// Pinning a backup whose name is already held in `saves/` keeps
    /// both files: an unnamed zip takes the next free stamp, a named zip takes
    /// `_2` (including on a case-only collision or a `.deleting` file), and
    /// records follow the new name.
    #[test]
    fn pinning_with_a_taken_name_in_saves_keeps_both_and_picks_a_free_name() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.keep_last = 5;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();

        // Unnamed zip colliding with another backup zip in `saves/` takes the next free stamp.
        let first = close_backup_zip(&root, "notes", &Job::untracked()).unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"different").unwrap();
        close_vault(&root, "notes").unwrap();
        let backups = root.backups_dir("notes").unwrap();
        let [rotating, saves] = zips_dirs(&backups).map(|(dir, _)| dir);
        crate::host_fs::create_dir_all(&saves).unwrap();
        let name = format!("{}-notes.zip", first.stamp);
        let std_first = rotating.join(&name);
        let first_bytes = crate::host_fs::read(&std_first).unwrap();
        // Put a different backup zip in `saves/` under the exact same name.
        let other_std = zips_in(&rotating)
            .into_iter()
            .find(|zip| zip != &name)
            .unwrap();
        let other_bytes = crate::host_fs::read(rotating.join(&other_std)).unwrap();
        assert_ne!(first_bytes, other_bytes);
        crate::host_fs::copy(rotating.join(&other_std), saves.join(&name)).unwrap();

        save_backup(&root, "notes", &format!("data/rotating/{name}")).unwrap();
        assert!(!std_first.host_exists());
        assert_eq!(
            crate::host_fs::read(saves.join(&name)).unwrap(),
            other_bytes
        );
        let pinned_name = zips_in(&saves)
            .into_iter()
            .find(|zip| zip != &name)
            .expect("pinned backup kept under a free stamp");
        assert_eq!(
            crate::host_fs::read(saves.join(&pinned_name)).unwrap(),
            first_bytes
        );
        // Records follow the new name.
        let saved_p = load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .unwrap();
        assert!(saved_p
            .backups_written
            .iter()
            .any(|written| written.name == pinned_name));

        // Unnamed zip colliding with a non-backup file in `saves/` keeps the non-backup file too.
        let non_backup_name = other_std.clone();
        crate::host_fs::write(saves.join(&non_backup_name), b"not-a-vault").unwrap();
        save_backup(&root, "notes", &format!("data/rotating/{non_backup_name}")).unwrap();
        assert!(!rotating.join(&non_backup_name).host_exists());
        assert_eq!(
            crate::host_fs::read(saves.join(&non_backup_name)).unwrap(),
            b"not-a-vault"
        );
        let third_saved = zips_in(&saves)
            .into_iter()
            .find(|zip| zip != &name && zip != &pinned_name && zip != &non_backup_name)
            .expect("pinned backup takes the next free stamp");
        assert_eq!(
            crate::host_fs::read(saves.join(&third_saved)).unwrap(),
            other_bytes
        );

        // Named zip colliding with an exact name, a case-only name, and a `.deleting` file.
        let named_exact = rotating.join("Trip.zip");
        crate::host_fs::write(&named_exact, &first_bytes).unwrap();
        crate::host_fs::write(saves.join("Trip.zip"), &other_bytes).unwrap();
        save_backup(&root, "notes", "data/rotating/Trip.zip").unwrap();
        assert!(!named_exact.host_exists());
        assert_eq!(
            crate::host_fs::read(saves.join("Trip.zip")).unwrap(),
            other_bytes
        );
        assert_eq!(
            crate::host_fs::read(saves.join("Trip_2.zip")).unwrap(),
            first_bytes
        );

        // Case-only collision in `saves/` (`notes.zip` already there, pin `Notes.zip`).
        let case_src = rotating.join("Notes.zip");
        crate::host_fs::write(&case_src, &first_bytes).unwrap();
        crate::host_fs::write(saves.join("notes.zip"), &other_bytes).unwrap();
        save_backup(&root, "notes", "data/rotating/Notes.zip").unwrap();
        assert!(!case_src.host_exists());
        assert_eq!(
            crate::host_fs::read(saves.join("notes.zip")).unwrap(),
            other_bytes
        );
        assert_eq!(
            crate::host_fs::read(saves.join("Notes_2.zip")).unwrap(),
            first_bytes
        );

        // `.deleting` file in `saves/` holds its name too.
        let del_src = rotating.join("Keep.zip");
        crate::host_fs::write(&del_src, &first_bytes).unwrap();
        crate::host_fs::write(saves.join(set_aside_name("Keep.zip")), b"deleting").unwrap();
        save_backup(&root, "notes", "data/rotating/Keep.zip").unwrap();
        assert!(!del_src.host_exists());
        assert_eq!(
            crate::host_fs::read(saves.join(set_aside_name("Keep.zip"))).unwrap(),
            b"deleting"
        );
        assert_eq!(
            crate::host_fs::read(saves.join("Keep_2.zip")).unwrap(),
            first_bytes
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlink_is_not_a_backup() {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let stamp = close_backup_zip(&root, "notes", &Job::untracked())
            .unwrap()
            .stamp;
        let name = format!("{stamp}-notes.zip");
        let original = zips_dir(&data_folder(&root), false).join(&name);
        // Outside the folder: a zip there that holds a backup is one.
        let hold = tmp.path().join("hold.zip");
        crate::host_fs::replace_unflushed(&original, &hold).unwrap();
        std::os::unix::fs::symlink(&hold, &original).unwrap();
        assert!(list_backups(&root, "notes").unwrap().is_empty());
        let key = format!("data/rotating/{name}");
        assert!(locate_backup_zip(&root, "notes", &key).is_err());
        let out = tempfile::tempdir().unwrap();
        assert!(export_backups(&root, "notes", &[key], out.path(), &test_job_id()).is_err());
        assert_eq!(crate::host_fs::read_dir(out.path()).unwrap().count(), 0);
    }

    fn zip_entry_names(path: &Path) -> Vec<String> {
        let mut archive = zip::ZipArchive::new(crate::host_fs::File::open(path).unwrap()).unwrap();
        let mut names = Vec::new();
        for index in 0..archive.len() {
            names.push(archive.by_index(index).unwrap().name().to_string());
        }
        names.sort();
        names
    }

    /// A vault `notes` with two backups in `rotating/`, and their keys.
    fn vault_with_two_backups() -> (tempfile::TempDir, DataFolder, String, String) {
        let (tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.keep_last = 50;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let first = close_backup_zip(&root, "notes", &Job::untracked())
            .unwrap()
            .stamp;
        let second = close_backup_zip(&root, "notes", &Job::untracked())
            .unwrap()
            .stamp;
        (
            tmp,
            root,
            format!("data/rotating/{first}-notes.zip"),
            format!("data/rotating/{second}-notes.zip"),
        )
    }

    /// The file a key names.
    fn file_of(key: &str) -> &str {
        key.rsplit('/').next().unwrap()
    }

    /// The stem a one-backup export of the backup `key` of `notes` takes.
    fn backup_export_stem(root: &DataFolder, key: &str) -> String {
        let (_, meta) = locate_backup(root, "notes", key).unwrap();
        single_backup_export_stem(&backup_name_of(file_of(key)), &meta.stamp, "notes")
    }

    fn backup_export_name(root: &DataFolder, key: &str) -> String {
        format!("{}.zip", backup_export_stem(root, key))
    }

    fn zip_payload_bytes(path: &Path) -> u64 {
        let archive = zip::ZipArchive::new(crate::host_fs::File::open(path).unwrap()).unwrap();
        let mut total = 0u64;
        let mut archive = archive;
        for index in 0..archive.len() {
            let entry = archive.by_index_raw(index).unwrap();
            if !entry.is_dir() {
                total += entry.size();
            }
        }
        total
    }

    #[test]
    fn one_backup_exports_packaged_under_its_vault_id() {
        let (_tmp, root, name, _) = vault_with_two_backups();
        let out = tempfile::tempdir().unwrap();
        let stamps = std::slice::from_ref(&name);
        let written = export_backups(&root, "notes", stamps, out.path(), &test_job_id()).unwrap();
        assert_eq!(
            written.path,
            out.path().join(backup_export_name(&root, &name))
        );
        assert_eq!(written.number, 1);
        let bytes = crate::host_fs::read(&written.path).unwrap();
        assert_eq!(written.size, bytes.len() as u64);

        // An unnamed backup's export is named from when it was written.
        let stamp = locate_backup(&root, "notes", &name).unwrap().1.stamp;
        let stem = backup_export_stem(&root, &name);
        assert_eq!(stem, format!("{stamp}-notes-backup"));
        let names = zip_entry_names(&written.path);
        assert!(names.contains(&format!("{stem}/")));
        assert!(names.contains(&format!("{stem}/notes/")));
        assert!(names.contains(&format!("{stem}/notes/README.md")));
        assert!(names.contains(&format!("{stem}/notes/vault_settings.toml")));
        assert!(names.contains(&format!("{stem}/notes/store/header/vault.header")));
        // It keeps when the backup was written, beside the vault folder.
        assert!(names.contains(&format!("{stem}/.upriv-meta/upriv-backup.json")));
        assert_eq!(
            super::super::zip_io::backup_written(&written.path)
                .unwrap()
                .as_deref(),
            Some(stamp.as_str())
        );

        // Imports cleanly and preserves settings and store contents.
        let carried = probe_import_zip_bytes(&bytes).unwrap();
        assert_eq!(carried.vault_name.as_deref(), Some("Notes"));
        let settings = sample_settings("from-export", "From export");
        let source = written.path.to_str().unwrap();
        let imported =
            crate::vault::import_store(&root, settings, source, None, false, &test_job_id())
                .unwrap();
        crate::vault::open_vault(&root, &imported.id, b"pass-word-ok").unwrap();
        crate::vault::close_vault(&root, &imported.id).unwrap();
    }

    /// The checksum and the bytes of each file in the zip at `path`, in order.
    fn zip_parts(path: &Path) -> Vec<(u32, Vec<u8>)> {
        let mut archive = zip::ZipArchive::new(crate::host_fs::File::open(path).unwrap()).unwrap();
        let mut parts = Vec::new();
        for index in 0..archive.len() {
            let mut entry = archive.by_index_raw(index).unwrap();
            if entry.is_file() {
                let mut bytes = Vec::new();
                std::io::Read::read_to_end(&mut entry, &mut bytes).unwrap();
                parts.push((entry.crc32(), bytes));
            }
        }
        parts
    }

    /// One changed byte costs at most the file it is in, so no way out of the
    /// backup refuses it: its export counts the part and holds what the backup
    /// holds, a move takes it as it is, and a vault made from either opens.
    #[test]
    fn a_backup_with_a_damaged_part_is_exported_and_moved_as_it_is() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        lock_with(&root, b"text");
        let backup = list_backups(&root, "notes").unwrap().remove(0);
        let whole = crate::host_fs::read(&backup.path).unwrap();
        let names = zip_entry_names(&backup.path);
        let blob = names.iter().find(|name| name.ends_with(".blob")).unwrap();
        let out = tempfile::tempdir().unwrap();
        let keys = [backup.key.clone()];
        let vault_from = |path: &Path, id: &str| {
            let settings = sample_settings(id, id);
            let source = path.to_str().unwrap();
            let job = test_job_id();
            let made = crate::vault::import_store(&root, settings, source, None, false, &job);
            open_vault(&root, id, PASSWORD).unwrap();
            crate::vault::close_vault(&root, id).unwrap();
            made.unwrap().parts_damaged
        };
        for (at, (part, in_data)) in [
            (blob.as_str(), 1),
            ("store/header/vault.header", 0),
            ("store/index/root.idx.enc", 0),
            ("notes/vault_settings.toml", 0),
            ("notes/README.md", 0),
        ]
        .into_iter()
        .enumerate()
        {
            let damaged = crate::test_support::ZipBytes(whole.clone()).damage(part, 3);
            crate::host_fs::write(&backup.path, &damaged.0).unwrap();
            let written =
                export_backups(&root, "notes", &keys, out.path(), &test_job_id()).unwrap();
            assert_eq!(written.parts_damaged, 1, "{part}");
            assert_eq!(zip_parts(&written.path), zip_parts(&backup.path), "{part}");
            let id = format!("from-export-{at}");
            assert_eq!(vault_from(&written.path, &id), in_data, "{part}");
        }

        // Several in one file: the parts of each count.
        close_backup(&root);
        let listed = list_backups(&root, "notes").unwrap();
        let both: Vec<String> = listed.into_iter().map(|backup| backup.key).collect();
        assert_eq!(both.len(), 2);
        let bundle = export_backups(&root, "notes", &both, out.path(), &test_job_id()).unwrap();
        assert_eq!(bundle.parts_damaged, 1);

        let before = crate::host_fs::read(&backup.path).unwrap();
        let target = data_folder(&root);
        with_other_drives(|| move_backups(&root, "notes", &keys, &target, &test_job_id())).unwrap();
        let moved = zips_dir(&target, false).join(backup.path.file_name().unwrap());
        assert_eq!(crate::host_fs::read(moved).unwrap(), before);
    }

    #[test]
    fn the_same_backup_twice_is_one_file() {
        let (_tmp, root, name, _) = vault_with_two_backups();
        let out = tempfile::tempdir().unwrap();
        let stamps = [name.clone(), name.clone()];
        let written = export_backups(&root, "notes", &stamps, out.path(), &test_job_id()).unwrap();
        assert_eq!(
            written.path,
            out.path().join(backup_export_name(&root, &name))
        );
    }

    #[test]
    fn several_backups_are_one_stored_zip_holding_packaged_backup_zips() {
        let (_tmp, root, first, second) = vault_with_two_backups();
        let out = tempfile::tempdir().unwrap();
        let stamps = [first.clone(), second.clone()];
        let written = export_backups(&root, "notes", &stamps, out.path(), &test_job_id()).unwrap();
        assert_eq!(written.path, out.path().join("notes-backups.zip"));
        assert_eq!(
            written.size,
            crate::host_fs::metadata(&written.path).unwrap().len()
        );

        let single_dir = tempfile::tempdir().unwrap();
        let single_first = export_backups(
            &root,
            "notes",
            std::slice::from_ref(&first),
            single_dir.path(),
            &test_job_id(),
        )
        .unwrap();
        let single_first_bytes = crate::host_fs::read(&single_first.path).unwrap();

        let mut archive =
            zip::ZipArchive::new(crate::host_fs::File::open(&written.path).unwrap()).unwrap();
        let mut names = Vec::new();
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index).unwrap();
            assert_eq!(entry.compression(), zip::CompressionMethod::Stored);
            if entry.is_dir() {
                assert_eq!(entry.name(), "notes-backups/");
                continue;
            }
            let entry_name = entry.name().to_string();
            let file_only = entry_name
                .strip_prefix("notes-backups/")
                .expect("bundle outer folder");
            let inner_stem = file_only.strip_suffix(".zip").unwrap();
            let mut body = Vec::new();
            std::io::Read::read_to_end(&mut entry, &mut body).unwrap();
            if file_only == backup_export_name(&root, &first) {
                assert_eq!(body, single_first_bytes);
            }
            let inner = zip::ZipArchive::new(std::io::Cursor::new(&body)).unwrap();
            let inner_names: Vec<String> = inner.file_names().map(str::to_string).collect();
            assert!(inner_names.contains(&format!("{inner_stem}/")));
            assert!(inner_names.contains(&format!("{inner_stem}/notes/")));
            assert!(inner_names.contains(&format!("{inner_stem}/notes/store/header/vault.header")));
            assert!(inner_names.contains(&format!("{inner_stem}/.upriv-meta/upriv-backup.json")));
            let carried = probe_import_zip_bytes(&body).unwrap();
            assert_eq!(carried.vault_name.as_deref(), Some("Notes"));
            names.push(entry_name);
        }
        names.sort();
        let mut expected = vec![
            format!("notes-backups/{}", backup_export_name(&root, &first)),
            format!("notes-backups/{}", backup_export_name(&root, &second)),
        ];
        expected.sort();
        assert_eq!(names, expected);
    }

    #[test]
    fn a_taken_name_gets_the_next_free_number_and_nothing_is_replaced() {
        let (_tmp, root, first, second) = vault_with_two_backups();
        let out = tempfile::tempdir().unwrap();
        let expected_file = backup_export_name(&root, &first);
        let older = out.path().join(&expected_file);
        crate::host_fs::write(&older, b"older").unwrap();
        let stamps = std::slice::from_ref(&first);
        let written = export_backups(&root, "notes", stamps, out.path(), &test_job_id()).unwrap();
        let stem = expected_file.strip_suffix(".zip").unwrap();
        assert_eq!(written.path, out.path().join(format!("{stem}_2.zip")));
        assert_eq!(written.number, 2);
        assert_eq!(crate::host_fs::read(&older).unwrap(), b"older");

        crate::host_fs::write(out.path().join("notes-backups.zip"), b"older").unwrap();
        let bundle =
            export_backups(&root, "notes", &[first, second], out.path(), &test_job_id()).unwrap();
        assert_eq!(bundle.path, out.path().join("notes-backups_2.zip"));
    }

    #[test]
    fn a_stopped_export_leaves_no_file() {
        let (_tmp, root, first, second) = vault_with_two_backups();
        let out = tempfile::tempdir().unwrap();
        let stopped = test_job_id();
        crate::session::stop_job(&stopped).unwrap();
        assert!(matches!(
            export_backups(
                &root,
                "notes",
                std::slice::from_ref(&first),
                out.path(),
                &stopped
            ),
            Err(UprivError::JobStopped)
        ));

        // A drive that takes long to free a file: each stop answers first.
        let hold = crate::vault::partial::held::hold_removals_under(out.path());
        for stamps in [vec![first.clone()], vec![first.clone(), second.clone()]] {
            let id = test_job_id();
            let running = Job::start(&id).unwrap();
            crate::session::stop_job(&id).unwrap();
            assert!(matches!(
                write_backup_export(&root, "notes", &stamps, out.path(), &running),
                Err(UprivError::JobStopped)
            ));
        }
        assert_eq!(crate::host_fs::read_dir(out.path()).unwrap().count(), 2);
        let state = crate::runtime_state::load_runtime_state(&root).unwrap();
        assert_eq!(state.unfinished_files.len(), 2, "kept while their files go");
        drop(hold);
        crate::vault::wait_for_partials();
        assert_eq!(crate::host_fs::read_dir(out.path()).unwrap().count(), 0);
        let state = crate::runtime_state::load_runtime_state(&root).unwrap();
        assert!(state.unfinished_files.is_empty());
    }

    #[test]
    fn a_failed_export_leaves_no_file() {
        let (_tmp, root, first, second) = vault_with_two_backups();
        let out = tempfile::tempdir().unwrap();
        let stamps = [first.clone(), second];
        let source = locate_backup_zip(&root, "notes", &stamps[1]).unwrap();
        crate::host_fs::remove_file(&source).unwrap();
        assert!(export_backups(&root, "notes", &stamps, out.path(), &test_job_id()).is_err());
        assert!(export_backups(&root, "notes", &[], out.path(), &test_job_id()).is_err());
        assert_eq!(crate::host_fs::read_dir(out.path()).unwrap().count(), 0);
    }

    #[test]
    fn progress_counts_the_bytes_of_the_backups() {
        let (_tmp, root, first, second) = vault_with_two_backups();
        let out = tempfile::tempdir().unwrap();
        let stamps = [first.clone(), second.clone()];
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        write_backup_export(&root, "notes", &stamps, out.path(), &job).unwrap();
        let expected: u64 = [first, second]
            .iter()
            .map(|name| {
                let path = locate_backup_zip(&root, "notes", name).unwrap();
                zip_payload_bytes(&path)
            })
            .sum();
        // Every byte is in, so the job is in its last step.
        assert_eq!(
            crate::session::job_status(&id),
            Some(crate::session::JobStatus {
                files_done: 0,
                bytes_done: expected,
                bytes_total: expected,
                stoppable: false,
                step: None,
            })
        );
    }

    #[test]
    fn delete_and_rename_wait_until_the_export_ends() {
        let (_tmp, root, name, _) = vault_with_two_backups();
        let vault_dir = root.vault_dir("notes").unwrap();
        let zip = locate_backup_zip(&root, "notes", &name).unwrap();
        let reading = BackupReadGuard::enter(&vault_dir, vec![zip.clone()]).unwrap();
        assert!(matches!(
            delete_notes(&root, false),
            Err(UprivError::VaultSettingsBusy { .. })
        ));
        assert!(matches!(
            crate::vault::rename_vault(&root, "notes", "Journal"),
            Err(UprivError::VaultSettingsBusy { .. })
        ));
        assert!(locate_backup_zip(&root, "notes", &name)
            .unwrap()
            .host_is_file());

        // A second export reads beside the first; the last one out frees the vault.
        let second = BackupReadGuard::enter(&vault_dir, vec![zip]).unwrap();
        drop(reading);
        assert!(matches!(
            delete_notes(&root, false),
            Err(UprivError::VaultSettingsBusy { .. })
        ));
        drop(second);
        delete_notes(&root, false).unwrap();
        assert!(!vault_dir.host_exists());
    }

    #[test]
    fn a_backup_being_exported_is_neither_deleted_nor_pinned() {
        let (_tmp, root, exported, other) = vault_with_two_backups();
        let vault_dir = root.vault_dir("notes").unwrap();
        let zip = locate_backup_zip(&root, "notes", &exported).unwrap();
        let reading = BackupReadGuard::enter(&vault_dir, vec![zip.clone()]).unwrap();

        assert!(matches!(
            delete_keys(&root, &[other.clone(), exported.clone()]),
            Err(UprivError::BackupInUse)
        ));
        assert!(matches!(
            save_backup(&root, "notes", &exported),
            Err(UprivError::BackupInUse)
        ));
        assert!(zip.host_is_file());
        assert!(locate_backup_zip(&root, "notes", &other)
            .unwrap()
            .host_is_file());

        // The other backup is free, and the exported one is once the export ends.
        delete_keys(&root, std::slice::from_ref(&other)).unwrap();
        drop(reading);
        delete_keys(&root, &[exported]).unwrap();
        assert!(!zip.host_exists());
    }

    /// Rotation by `notes`'s settings, keeping its last zip, after the newest
    /// zip of its data folder.
    fn keep_last_one(vault_dir: &Path) -> Result<()> {
        let mut settings = load_vault_settings(vault_dir).unwrap();
        settings.backup.retention = VaultBackupRetention::KeepLast;
        settings.backup.keep_last = 1;
        let newest = backup_zips_newest_first(vault_dir).remove(0);
        let (_, rotated) = apply_retention(
            vault_dir,
            "notes",
            DEFAULT_FOLDER_REF,
            &newest,
            &settings,
            &Job::untracked(),
            || {},
        );
        rotated
    }

    #[test]
    fn rotation_keeps_the_older_copy_when_the_newest_stops_reading() {
        let (_tmp, root, oldest, newest) = vault_with_two_backups();
        let vault_dir = root.vault_dir("notes").unwrap();
        let old = locate_backup_zip(&root, "notes", &oldest).unwrap();
        let latest = locate_backup_zip(&root, "notes", &newest).unwrap();
        let mut settings = load_vault_settings(&vault_dir).unwrap();
        settings.backup.retention = VaultBackupRetention::KeepLast;
        settings.backup.keep_last = 1;
        let original = crate::host_fs::read(&latest).unwrap();
        corrupt_backup_meta_crc(&latest);
        for contents in [
            crate::host_fs::read(&latest).unwrap(),
            b"not a zip".to_vec(),
        ] {
            crate::host_fs::write(&latest, contents).unwrap();
            apply_retention(
                &vault_dir,
                "notes",
                DEFAULT_FOLDER_REF,
                &latest,
                &settings,
                &Job::untracked(),
                || {},
            )
            .1
            .unwrap();
            assert!(old.host_is_file());
            let saved = load_vault_persistence(&vault_dir).unwrap().unwrap();
            assert_eq!(saved.backups_written.len(), 2);
            assert!(saved.backups_deleting.is_empty());
        }
        crate::host_fs::write(&latest, original).unwrap();
        keep_last_one(&vault_dir).unwrap();
        assert!(!old.host_exists());
    }

    #[test]
    fn retention_leaves_a_backup_being_exported_for_a_later_close() {
        let (_tmp, root, oldest, newest) = vault_with_two_backups();
        let vault_dir = root.vault_dir("notes").unwrap();
        let zip = locate_backup_zip(&root, "notes", &oldest).unwrap();
        let reading = BackupReadGuard::enter(&vault_dir, vec![zip.clone()]).unwrap();
        let retain = || keep_last_one(&vault_dir);

        retain().unwrap();
        assert!(zip.host_is_file());

        drop(reading);
        retain().unwrap();
        assert!(!zip.host_exists());
        assert!(locate_backup_zip(&root, "notes", &newest)
            .unwrap()
            .host_is_file());
    }

    #[test]
    fn an_export_refuses_a_backup_that_is_already_gone() {
        let (_tmp, root, name, _) = vault_with_two_backups();
        let vault_dir = root.vault_dir("notes").unwrap();
        let zip = locate_backup_zip(&root, "notes", &name).unwrap();
        crate::host_fs::remove_file(&zip).unwrap();
        assert!(matches!(
            BackupReadGuard::enter(&vault_dir, vec![zip]),
            Err(UprivError::VaultPathNotFound(_))
        ));
        assert!(!crate::session::are_vault_backups_in_use_at(&vault_dir));
    }

    #[test]
    fn an_export_ends_its_hold_on_the_vault() {
        let (_tmp, root, name, _) = vault_with_two_backups();
        let out = tempfile::tempdir().unwrap();
        export_backups(&root, "notes", &[name], out.path(), &test_job_id()).unwrap();
        delete_notes(&root, false).unwrap();
    }

    #[test]
    fn an_export_into_a_upriv_is_refused_and_an_open_vault_exports() {
        use crate::vault::{close_vault, open_vault};

        let (_tmp, root, name, _) = vault_with_two_backups();
        let inside = root.root().join(".upriv/other");
        crate::host_fs::create_dir_all(&inside).unwrap();
        assert!(matches!(
            export_backups(
                &root,
                "notes",
                std::slice::from_ref(&name),
                &inside,
                &test_job_id()
            ),
            Err(UprivError::ExportDestinationReserved(_))
        ));

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let out = tempfile::tempdir().unwrap();
        export_backups(&root, "notes", &[name], out.path(), &test_job_id()).unwrap();
        close_vault(&root, "notes").unwrap();
    }

    use super::super::persistence::load_vault_persistence;
    use crate::folder_list::backup::VaultBackupChoice;
    use crate::folder_list::folder_file::{self, FOLDER_FILE_NAME};
    use crate::folder_list::moved::tests::pretend_drive;
    use crate::folder_list::{Choice, DeviceGroup};
    use crate::vault::{close_vault, open_vault};

    const PASSWORD: &[u8] = b"pass-word-ok";
    const DEFAULT_CHOICE: Choice<VaultBackupChoice> = Choice::Fixed(VaultBackupChoice::Default);

    /// `backups` as the folder of a zip, its ID unknown.
    fn in_folder(backups: &Path) -> ZipPlace<'_> {
        ZipPlace {
            base: backups.parent().unwrap(),
            backups,
            folder_id: None,
        }
    }

    /// A vault `notes` whose backups go to its own rows on this device, top
    /// first.
    fn vault_with_rows(rows: &[&Path], keep_last: u32) -> (tempfile::TempDir, DataFolder) {
        let (tmp, root) = data_folder_with(&[]);
        create_notes(&root, rows, keep_last);
        (tmp, root)
    }

    fn create_notes(root: &DataFolder, rows: &[&Path], keep_last: u32) {
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.keep_last = keep_last;
        backup_rows(&mut settings, rows);
        create_vault(root, settings, PASSWORD, FAST_KDF).unwrap();
    }

    fn close_backup(root: &DataFolder) -> WrittenBackup {
        close_backup_zip(root, "notes", &Job::untracked()).unwrap()
    }

    /// Unlock `notes`, change nothing, and lock it.
    fn lock_unchanged(root: &DataFolder) -> crate::vault::CloseVaultOutcome {
        open_vault(root, "notes", PASSWORD).unwrap();
        close_vault(root, "notes").unwrap()
    }

    /// Unlock `notes`, write `text` into its `/a.txt`, and lock it.
    fn lock_with(root: &DataFolder, text: &[u8]) -> crate::vault::CloseVaultOutcome {
        open_vault(root, "notes", PASSWORD).unwrap();
        crate::vault::fs_write_file(root, "notes", "/a.txt", text).unwrap();
        close_vault(root, "notes").unwrap()
    }

    /// The close `closed` wrote no zip.
    #[track_caller]
    fn assert_no_backup(closed: &crate::vault::CloseVaultOutcome) {
        assert_eq!(closed.backup_folder, None);
        assert_eq!(closed.backup_reason, None);
        assert!(!closed.backup_failed);
        assert!(closed.backup_switched.is_none());
    }

    /// Use always: `choice` goes to the top of this device's backup list of
    /// `notes`.
    fn use_always(root: &DataFolder, choice: Choice<VaultBackupChoice>) {
        let vault_dir = root.vault_dir("notes").unwrap();
        let mut settings = load_vault_settings(&vault_dir).unwrap();
        settings
            .backup
            .devices
            .use_always_here(this_device(), choice);
        crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();
    }

    fn zips_in(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = crate::host_fs::read_dir(dir)
            .map(|entries| {
                entries
                    .flatten()
                    .filter_map(|entry| entry.file_name().to_str().map(str::to_string))
                    .filter(|name| name.ends_with(".zip"))
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    /// The zips in `rotating/` of the backup folder `backups`.
    fn rotating_zips(backups: &Path) -> Vec<String> {
        zips_in(&zips_dir(backups, false))
    }

    fn data_folder(root: &DataFolder) -> PathBuf {
        root.backups_dir("notes").unwrap()
    }

    /// The order of this device's backup list of `notes`.
    fn order(root: &DataFolder) -> Vec<Choice<VaultBackupChoice>> {
        let settings = load_vault_settings(root.vault_dir("notes").unwrap()).unwrap();
        settings.backup.devices.order_here(this_device())
    }

    /// The row `number`, with no name, at the place of its number.
    fn row_named(number: u32, path: &Path) -> crate::folder_list::ChoiceName {
        crate::folder_list::ChoiceName::Row {
            number,
            place: number,
            name: String::new(),
            path: path_text(path),
        }
    }

    #[test]
    fn the_first_row_takes_the_backups_and_lists_them_as_the_folder_in_use() {
        let drive = exact_tempdir();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let written = close_backup(&root);
        let dir = drive.path().join("upriv-backups/notes");
        assert_eq!(backups_of(&written.path).unwrap(), dir);
        assert!(written.switched.is_none());
        assert!(rotating_zips(&data_folder(&root)).is_empty());

        let listing = backup_listing(&root, "notes").unwrap();
        let in_use = listing
            .sections
            .iter()
            .find(|section| section.kind == SectionKind::InUse)
            .expect("the folder in use");
        assert_eq!(in_use.path, dir);
        let told = serde_json::to_value(in_use).unwrap();
        assert_eq!(told["path"], path_text(&dir));
        assert_eq!(in_use.status, FolderState::Ok);
        assert_eq!(in_use.entries.len(), 1);
        assert_eq!(
            in_use.entries[0].key,
            format!("{}/rotating/{}", in_use.folder, in_use.entries[0].file_name)
        );
        assert_eq!(
            locate_backup_zip(&root, "notes", &in_use.entries[0].key).unwrap(),
            written.path
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_backup_folders_upriv_makes_in_a_row_are_its_owner_s_alone() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        close_backup(&root);
        let dir = drive.path().join("upriv-backups/notes");
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&dir.join("rotating")), 0o700);

        let key = list_backups(&root, "notes").unwrap()[0].key.clone();
        save_backup(&root, "notes", &key).unwrap();
        assert_eq!(mode(&dir.join("saves")), 0o700);
    }

    /// The close's answer and Back up now's say whether zips of the vault
    /// are recorded outside the default folder, as the list reads it: true once
    /// one lands in a row's folder, also through closes that write none, and
    /// false once a delete removes the last one.
    #[test]
    fn a_close_and_back_up_now_answer_whether_zips_are_outside_the_data_folder() {
        let drive = exact_tempdir();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let close = |root: &DataFolder| {
            open_vault(root, "notes", PASSWORD).unwrap();
            close_vault(root, "notes").unwrap()
        };
        let save = |root: &DataFolder| save_backup_now(root, "notes", &test_job_id()).unwrap();
        let first = close(&root);
        assert!(
            first.backup_folder.is_some(),
            "the first close writes a zip"
        );
        assert_eq!(first.outside_backups, Some(true));
        assert!(save(&root).outside_backups);
        let unchanged = close(&root);
        assert!(unchanged.backup_folder.is_none(), "unchanged files skip it");
        assert_eq!(unchanged.outside_backups, Some(true));

        // The data folder takes the zips from here on; the row's stay.
        use_always(&root, DEFAULT_CHOICE);
        let moved = close(&root);
        assert!(moved.backup_folder.is_some(), "its zips are elsewhere");
        assert_eq!(moved.outside_backups, Some(true));

        let outside: Vec<String> = backup_listing(&root, "notes")
            .unwrap()
            .sections
            .into_iter()
            .filter(|section| section.path.starts_with(drive.path()))
            .flat_map(|section| section.entries.into_iter().map(|entry| entry.key))
            .collect();
        assert_eq!(outside.len(), 2, "the row's zip and its save");
        crate::vault::delete_backups(&root, "notes", &outside, false, &test_job_id()).unwrap();
        assert_eq!(close(&root).outside_backups, Some(false));
        assert!(!save(&root).outside_backups);
        assert!(
            !crate::vault::vault_list_item(&root, "notes")
                .unwrap()
                .outside_backups
        );
    }

    /// The app's backup list of this device: `path`, then the default folder.
    fn app_backup_row(root: &DataFolder, path: &Path) {
        crate::settings::update_app_settings(root.root(), |settings| {
            settings
                .backup_folders
                .devices
                .set_here(DeviceGroup::with_rows(&[path]));
        })
        .unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_backups_folder_refuses_move_and_import() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(&root, sample_settings("notes", "Notes"), PASSWORD, FAST_KDF).unwrap();
        let written = close_backup(&root);
        let original = std::fs::read(&written.path).unwrap();
        let key = list_backups(&root, "notes").unwrap().remove(0).key;
        let out = tempfile::tempdir().unwrap();
        let zip = crate::vault::export_store_zip(
            &root,
            "notes",
            crate::StoreExportInclude {
                backups: crate::BackupScope::All,
            },
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let drive = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let upriv_folder = drive.path().join("upriv-backups");
        std::os::unix::fs::symlink(elsewhere.path(), &upriv_folder).unwrap();
        app_backup_row(&root, drive.path());
        let target = upriv_folder.join("notes");
        assert!(backup_destinations(&root, "notes")
            .unwrap()
            .iter()
            .any(|destination| destination.path == target));
        assert!(matches!(
            move_backups(&root, "notes", &[key], &target, &test_job_id()),
            Err(UprivError::BackupUnavailable(FolderState::Refused))
        ));
        assert_eq!(std::fs::read(&written.path).unwrap(), original);
        // Nor does an import write behind the link.
        let settings = sample_settings("copy", "Copy");
        let source = zip.path.to_str().unwrap();
        let copied =
            crate::vault::import_store(&root, settings, source, None, true, &test_job_id());
        assert_eq!(copied.unwrap().backups_left_out, 0);
        assert_eq!(std::fs::read_dir(elsewhere.path()).unwrap().count(), 0);
        assert_eq!(
            zips_in(&root.backups_dir("copy").unwrap().join("saves")).len(),
            1,
            "the next folder of the list takes it"
        );
    }

    #[test]
    fn move_offers_this_devices_folders_as_their_lists_name_them() {
        let own = exact_tempdir();
        let named = exact_tempdir();
        let shared = exact_tempdir();
        let (_tmp, root) = vault_with_rows(&[own.path(), named.path()], 1);
        let vault_dir = root.vault_dir("notes").unwrap();
        let mut settings = load_vault_settings(&vault_dir).unwrap();
        let device = this_device().id.clone().unwrap();
        let rows = &mut settings.backup.devices.0.get_mut(&device).unwrap().rows;
        rows[1].name = "USB disk".into();
        crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();
        app_backup_row(&root, shared.path());

        let row = |number, name: &str, folder: &Path| crate::folder_list::ChoiceName::Row {
            number,
            place: number,
            name: name.into(),
            path: path_text(folder),
        };
        let folder = |dir: &Path| Some(path_text(dir));
        assert_eq!(
            backup_destinations(&root, "notes").unwrap(),
            [
                BackupDestination {
                    path: own.path().join("upriv-backups/notes"),
                    choice: row(1, "", own.path()),
                    folder: folder(own.path()),
                },
                BackupDestination {
                    path: named.path().join("upriv-backups/notes"),
                    choice: row(2, "USB disk", named.path()),
                    folder: folder(named.path()),
                },
                BackupDestination {
                    path: shared.path().join("upriv-backups").join("notes"),
                    choice: row(1, "", shared.path()),
                    folder: folder(shared.path()),
                },
                BackupDestination {
                    path: data_folder(&root),
                    choice: crate::folder_list::ChoiceName::Fixed { choice: "default" },
                    folder: None,
                },
            ]
        );
    }

    #[test]
    fn an_app_row_keeps_each_vault_in_its_own_folder() {
        let drive = exact_tempdir();
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(&root, sample_settings("notes", "Notes"), PASSWORD, FAST_KDF).unwrap();
        app_backup_row(&root, drive.path());
        let written = close_backup(&root);
        assert_eq!(
            backups_of(&written.path).unwrap(),
            drive.path().join("upriv-backups").join("notes")
        );
    }

    /// The list's order is the person's: a folder that is away is skipped,
    /// told once, and takes the next backup once it is back.
    #[test]
    fn a_backup_skips_a_folder_that_is_away_and_returns_to_it_once_it_is_back() {
        let tmp = exact_tempdir();
        let (first, away) = (tmp.path().join("first"), tmp.path().join("away"));
        let second = tmp.path().join("second");
        crate::host_fs::create_dir_all(&away).unwrap();
        crate::host_fs::create_dir_all(&second).unwrap();
        let (_keep, root) = vault_with_rows(&[&first, &second], 1);
        let listed = order(&root);

        let written = close_backup(&root);
        let in_second = second.join("upriv-backups/notes");
        assert_eq!(backups_of(&written.path).unwrap(), in_second);
        let told = written.switched.expect("told");
        assert_eq!(told.to, row_named(2, &second));
        assert_eq!(
            told.skipped,
            Some(Skipped {
                choice: row_named(1, &first),
                reason: FolderState::Missing
            })
        );
        assert_eq!(told.found_at, None);
        assert!(!first.host_exists(), "a drive that is away is never made");
        assert_eq!(close_backup(&root).switched, None, "told once");

        // Back, with the second still there: the first takes it again.
        crate::host_fs::replace_unflushed(&away, &first).unwrap();
        let written = close_backup(&root);
        let in_first = first.join("upriv-backups/notes");
        assert_eq!(backups_of(&written.path).unwrap(), in_first);
        let told = written.switched.expect("told");
        assert_eq!((told.to, told.skipped), (row_named(1, &first), None));
        assert_eq!(close_backup(&root).switched, None);
        assert_eq!(order(&root), listed);
        assert_eq!(rotating_zips(&in_second).len(), 1, "what it holds stays");
    }

    /// The choice of this run goes first, and its name stays the one its
    /// place in the saved order gives it.
    #[test]
    fn a_choice_of_this_run_that_is_away_is_named_by_its_saved_place() {
        use crate::folder_list::session::{set_list_pick, Member, Pick};
        let first = exact_tempdir();
        let second = first.path().join("unplugged");
        let (_keep, root) = vault_with_rows(&[first.path(), &second], 1);
        let pick = Pick {
            choice: Member::Row(2),
            path: Some(path_text(&second)),
        };
        set_list_pick(
            root.root(),
            ListKind::BackupFolder,
            Some("notes"),
            Some(pick),
        );
        let told = close_backup(&root).switched.expect("told");
        assert_eq!(told.to, row_named(1, first.path()));
        let skipped = told.skipped.expect("the choice of this run");
        assert_eq!(skipped.choice, row_named(2, &second));
    }

    #[test]
    fn with_every_row_gone_the_data_folder_takes_the_zip() {
        let tmp = tempfile::tempdir().unwrap();
        let (_keep, root) = vault_with_rows(&[&tmp.path().join("gone")], 1);
        let listed = order(&root);
        let written = close_backup(&root);
        assert_eq!(backups_of(&written.path).unwrap(), data_folder(&root));
        assert_eq!(written.folder, DEFAULT_FOLDER_REF);
        assert_eq!(order(&root), listed);
    }

    /// The empty folder an unplugged drive leaves behind is not the drive: no
    /// zip goes there until the person takes the row off and adds it again.
    #[test]
    fn a_folder_upriv_wrote_to_that_is_gone_takes_none_until_its_row_is_added_again() {
        let drive = exact_tempdir();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        close_backup(&root);
        let upriv_folder = drive.path().join("upriv-backups");
        let dir = upriv_folder.join("notes");
        crate::host_fs::remove_dir_all(&upriv_folder).unwrap();

        let written = close_backup(&root);
        assert_eq!(backups_of(&written.path).unwrap(), data_folder(&root));
        let skipped = written.switched.unwrap().skipped.unwrap();
        assert_eq!(skipped.reason, FolderState::UprivFolderGone);
        assert!(!upriv_folder.host_exists());

        let vault_dir = root.vault_dir("notes").unwrap();
        let settings = load_vault_settings(&vault_dir).unwrap();
        let again = crate::folder_list::Row {
            number: 2,
            id: None,
            ..settings.backup.devices.rows_here(this_device())[0].clone()
        };
        let lists = crate::settings::VaultListChanges {
            backup: rows_change(vec![again]),
            ..Default::default()
        };
        crate::settings::save_vault_settings_checked(&root, "notes", &settings, &lists).unwrap();
        let again = close_backup(&root);
        assert_eq!(backups_of(&again.path).unwrap(), dir);
    }

    /// The folder file only helps to find and name a folder: without it, with
    /// another ID, or with a broken one, every backup is listed and the next
    /// goes there.
    #[test]
    fn a_folder_keeps_working_whatever_happens_to_its_file() {
        let drive = exact_tempdir();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 9);
        let upriv_folder = drive.path().join("upriv-backups");
        let dir = upriv_folder.join("notes");
        let folder_file = upriv_folder.join(FOLDER_FILE_NAME);
        let another = format!("id = \"{}\"\nname = \"HD\"\n", "0".repeat(32));
        close_backup(&root);
        assert!(folder_file.is_file());
        let changes: [&dyn Fn(); 4] = [
            &|| std::fs::remove_file(&folder_file).unwrap(),
            &|| std::fs::write(&folder_file, &another).unwrap(),
            &|| std::fs::write(&folder_file, b"broken").unwrap(),
            &|| std::fs::write(&folder_file, b"").unwrap(),
        ];
        for (at, change) in changes.iter().enumerate() {
            change();
            assert_eq!(list_backups(&root, "notes").unwrap().len(), at + 1);
            let written = close_backup(&root);
            assert_eq!(backups_of(&written.path).unwrap(), dir);
            assert_eq!(written.switched, None);
            let listing = backup_listing(&root, "notes").unwrap();
            let in_use = listing
                .sections
                .iter()
                .find(|section| section.kind == SectionKind::InUse)
                .unwrap();
            assert_eq!(in_use.entries.len(), at + 2, "all in one section");
        }
        // The row took the ID and the name another file held, and a file lost
        // after that came back with both.
        let settings = load_vault_settings(root.vault_dir("notes").unwrap()).unwrap();
        let row = &settings.backup.devices.rows_here(this_device())[0];
        let there = folder_file::read(&upriv_folder).unwrap().unwrap();
        assert_eq!((there.id, there.name.as_str()), ("0".repeat(32), "HD"));
        assert_eq!(
            (row.id.as_ref(), row.name.as_str()),
            (Some(&"0".repeat(32)), "HD")
        );
    }

    /// The default folder has an ID in its file, and no name. No list and no
    /// record keeps that ID.
    #[test]
    fn the_default_folder_gets_its_file_with_the_first_backup() {
        let (_tmp, root) = vault_with_rows(&[], 9);
        assert!(!root.backups_folder().host_exists());
        close_backup(&root);
        let file = folder_file::read(&root.backups_folder()).unwrap().unwrap();
        assert_eq!(file.name, "");
        close_backup(&root);
        let after = folder_file::read(&root.backups_folder()).unwrap();
        assert_eq!(after, Some(file));
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 2);
        let vault_dir = root.vault_dir("notes").unwrap();
        let saved = load_vault_persistence(vault_dir).unwrap().unwrap();
        assert!(saved.backup_folders.is_empty());
    }

    /// A row on a folder that holds a copy of the default one: the ID tells
    /// them apart only while each has its own.
    #[test]
    fn a_copy_of_the_default_folder_in_a_row_gets_an_id_of_its_own() {
        let drive = exact_tempdir();
        let (_tmp, root) = vault_with_rows(&[], 9);
        close_backup(&root);
        let default = folder_file::folder_id(&root.backups_folder()).unwrap();
        let copy = drive.path().join("upriv-backups");
        std::fs::create_dir(&copy).unwrap();
        let file = root.backups_folder().join(FOLDER_FILE_NAME);
        std::fs::copy(file, copy.join(FOLDER_FILE_NAME)).unwrap();

        let vault_dir = root.vault_dir("notes").unwrap();
        let mut settings = load_vault_settings(&vault_dir).unwrap();
        backup_rows(&mut settings, &[drive.path()]);
        crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();
        let written = close_backup(&root);
        assert!(written.path.starts_with(&copy));
        let row = folder_file::folder_id(&copy).unwrap();
        assert!(row.is_some() && row != default);
        let kept = folder_file::folder_id(&root.backups_folder()).unwrap();
        assert_eq!(kept, default);
    }

    /// Backups moved by hand from another folder of Upriv's, with its folder
    /// file or without it, are listed in the folder the person put them in.
    #[test]
    fn a_folder_of_backups_copied_by_hand_is_listed_and_used_where_it_is() {
        let tmp = exact_tempdir();
        let (old, new) = (tmp.path().join("old"), tmp.path().join("new"));
        crate::host_fs::create_dir_all(&old).unwrap();
        crate::host_fs::create_dir_all(&new).unwrap();
        let (_keep, root) = vault_with_rows(&[&old], 9);
        close_backup(&root);
        let (from, to) = (
            old.join("upriv-backups/notes"),
            new.join("upriv-backups/notes"),
        );
        std::fs::create_dir_all(to.join("rotating")).unwrap();
        for inside in ["upriv-backups", "upriv-backups/notes/rotating"] {
            for entry in std::fs::read_dir(old.join(inside)).unwrap().flatten() {
                if entry.file_type().unwrap().is_file() {
                    let copied = new.join(inside).join(entry.file_name());
                    std::fs::copy(entry.path(), copied).unwrap();
                }
            }
        }
        let vault_dir = root.vault_dir("notes").unwrap();
        let mut settings = load_vault_settings(&vault_dir).unwrap();
        let kept = settings.backup.devices.rows_here(this_device())[0].clone();
        let group = DeviceGroup::with_rows(&[&old, &new]).with_first(Choice::Row(2));
        settings.backup.devices.set_here(group);
        *settings
            .backup
            .devices
            .row_here_mut(this_device(), 1)
            .unwrap() = kept;
        crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();

        let written = close_backup(&root);
        assert_eq!(backups_of(&written.path).unwrap(), to);
        let listing = backup_listing(&root, "notes").unwrap();
        let count = |dir: &Path| {
            let section = listing.sections.iter().find(|section| section.path == dir);
            section.map(|section| section.entries.len())
        };
        assert_eq!((count(&to), count(&from)), (Some(2), Some(1)));
        // A copy is a folder of its own from its first backup on.
        let id = |row: &Path| {
            let upriv_folder = row.join("upriv-backups");
            folder_file::folder_id(&upriv_folder).unwrap().unwrap()
        };
        assert_ne!(id(&old), id(&new));
    }

    /// The drive took another letter or mount point: its backups are found
    /// there, listed, rotated, and added to, and the person is told where.
    #[test]
    fn a_drive_at_another_letter_keeps_its_backups_and_its_place_in_the_list() {
        let tmp = exact_tempdir();
        let (old, new) = (tmp.path().join("old"), tmp.path().join("new"));
        crate::host_fs::create_dir_all(old.join("Backups")).unwrap();
        let (_keep, root) = vault_with_rows(&[&old.join("Backups")], 1);
        let first = close_backup(&root);
        std::fs::rename(&old, &new).unwrap();
        pretend_drive(&new);
        let dir = new.join("Backups/upriv-backups/notes");

        let listing = backup_listing(&root, "notes").unwrap();
        assert_eq!(listing.sections.len(), 2, "{:?}", listing.sections);
        let in_use = listing
            .sections
            .iter()
            .find(|section| section.kind == SectionKind::InUse)
            .unwrap();
        assert_eq!(in_use.path, dir);
        assert_eq!(in_use.entries.len(), 1);
        assert_eq!(in_use.entries[0].key, written_key(&first));

        let second = close_backup(&root);
        assert_eq!(backups_of(&second.path).unwrap(), dir);
        assert_eq!(second.folder, first.folder, "the same folder's records");
        assert_eq!(
            rotating_zips(&dir),
            [second.path.file_name().unwrap().to_str().unwrap()],
            "keep last goes on there"
        );
        assert!(!old.host_exists());
        let settings = load_vault_settings(root.vault_dir("notes").unwrap()).unwrap();
        let row = &settings.backup.devices.rows_here(this_device())[0];
        assert_eq!(row.path, path_text(&old.join("Backups")));
    }

    /// While the first folder is away and holds the vault as it is, an
    /// unchanged vault writes no zip in the folder that stands in for it.
    #[test]
    fn an_unchanged_vault_waits_for_the_folder_that_holds_it() {
        let tmp = tempfile::tempdir().unwrap();
        let (first, away) = (tmp.path().join("first"), tmp.path().join("away"));
        let second = tmp.path().join("second");
        crate::host_fs::create_dir_all(&first).unwrap();
        crate::host_fs::create_dir_all(&second).unwrap();
        let (_keep, root) = vault_with_rows(&[&first, &second], 9);
        lock_with(&root, b"one");
        std::fs::rename(&first, &away).unwrap();
        assert_no_backup(&lock_unchanged(&root));
        let in_second = second.join("upriv-backups/notes");
        assert!(rotating_zips(&in_second).is_empty());

        // Changed files go to the second, and the first has them once back.
        lock_with(&root, b"two");
        assert_eq!(rotating_zips(&in_second).len(), 1);
        std::fs::rename(&away, &first).unwrap();
        let closed = lock_unchanged(&root);
        assert_eq!(
            closed.backup_folder.as_deref(),
            first.join("upriv-backups/notes").to_str()
        );
        assert_eq!(closed.backup_switched.unwrap().to, row_named(1, &first));
        assert_no_backup(&lock_unchanged(&root));
    }

    #[test]
    fn a_stop_writes_nothing_anywhere() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let stopped = close_backup_zip(&root, "notes", &Job::stopped_by(stop));
        assert!(matches!(stopped, Err(UprivError::JobStopped)));
        assert!(rotating_zips(&drive.path().join("upriv-backups/notes")).is_empty());
        assert!(rotating_zips(&data_folder(&root)).is_empty());
    }

    #[test]
    fn rotation_happens_only_in_the_folder_in_use() {
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first");
        let second = tmp.path().join("second");
        crate::host_fs::create_dir_all(&first).unwrap();
        crate::host_fs::create_dir_all(&second).unwrap();
        let (_keep, root) = vault_with_rows(&[&first, &second], 1);
        let on_first = close_backup(&root);

        use_always(&root, Choice::Row(2));
        let a = close_backup(&root);
        let b = close_backup(&root);
        assert!(!a.path.host_exists(), "keep last rotates the folder in use");
        assert!(b.path.host_is_file());
        assert!(
            on_first.path.host_is_file(),
            "a folder no longer in use is never touched"
        );

        let listing = backup_listing(&root, "notes").unwrap();
        let other = listing
            .sections
            .iter()
            .find(|section| section.kind == SectionKind::Other)
            .expect("the first folder stays listed");
        assert_eq!(other.entries.len(), 1);
    }

    /// The zip is there and its record names it, but a power cut could still
    /// take it away, so it stands in for no earlier one.
    #[cfg(unix)]
    #[test]
    fn a_zip_whose_name_may_not_be_on_the_disk_rotates_nothing() {
        let (_keep, root) = vault_with_rows(&[], 1);
        let backups = data_folder(&root);
        let first = close_backup(&root);
        for failing in [zips_dir(&backups, false).as_path(), root.root()] {
            crate::paths::fail_next_name_flush_of(failing);
            let closed = close_backup_zip(&root, "notes", &Job::untracked());
            assert!(closed.is_err());
            assert!(first.path.host_is_file());
        }
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 3);
        let saved = load_vault_persistence(root.vault_dir("notes").unwrap());
        let written = saved.unwrap().unwrap().backups_written;
        assert_eq!(written.len(), 3);
        assert!(written.iter().all(|zip| zip.pending.is_none()));

        let last = close_backup(&root);
        let left = rotating_zips(&backups);
        assert_eq!(left, [last.path.file_name().unwrap().to_str().unwrap()]);
    }

    #[cfg(unix)]
    #[test]
    fn a_pinned_backup_keeps_its_record_when_its_new_name_may_not_be_on_the_disk() {
        let (_keep, root) = vault_with_rows(&[], 1);
        close_backup(&root);
        let key = list_backups(&root, "notes").unwrap().remove(0).key;
        crate::paths::fail_next_name_flush_of(&zips_dir(&data_folder(&root), true));
        assert!(save_backup(&root, "notes", &key).is_err());

        let listed = list_backups(&root, "notes").unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].saved);
        let saved = load_vault_persistence(root.vault_dir("notes").unwrap());
        assert_eq!(
            saved.unwrap().unwrap().backups_written[0].name,
            listed[0].file_name
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_folder_with_plain_renames_only_takes_and_rotates_backups() {
        crate::host_fs::with_plain_renames_only(|| {
            let (_keep, root) = vault_with_rows(&[], 1);
            let first = close_backup(&root);
            let last = close_backup(&root);
            assert!(!first.path.host_exists());
            assert!(last.path.host_is_file());
        });
    }

    #[test]
    fn a_new_zip_stays_when_the_clock_is_behind_the_last_one() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let dir = drive.path().join("upriv-backups/notes/rotating");
        let vault_dir = root.vault_dir("notes").unwrap();
        let first = close_backup(&root);

        // The last backup has a date far ahead of this machine's clock.
        let future = dir.join("29991231235959-notes.zip");
        crate::host_fs::replace_unflushed(&first.path, &future).unwrap();
        let written_at = backup_written_at(&future).unwrap().unwrap();
        update_vault_persistence(&vault_dir, "notes", |persistence| {
            persistence.backups_written = vec![WrittenZip {
                written_at,
                pending: None,
                name: "29991231235959-notes.zip".into(),
                folder: first.folder.clone(),
                index_hash: None,
                damaged: Vec::new(),
            }];
        })
        .unwrap();

        let newest = close_backup(&root);
        assert!(newest.path.host_is_file(), "the zip just written stays");
        assert!(!future.host_exists(), "the one written before it goes");
    }

    /// A copy of the drive's folder holds the same backups: rotation goes on
    /// there. Another backup under a recorded name is not the one recorded.
    #[test]
    fn rotation_knows_a_copied_backup_and_never_another_one_under_its_name() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let first = close_backup(&root);
        let dir = first.path.parent().unwrap();
        let old = drive.path().join("old");
        std::fs::rename(dir, &old).unwrap();
        std::fs::create_dir(dir).unwrap();
        std::fs::copy(old.join(first.path.file_name().unwrap()), &first.path).unwrap();
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 1);
        let second = close_backup(&root);
        assert!(!first.path.host_exists(), "the copy is the backup recorded");

        std::fs::copy(old.join(first.path.file_name().unwrap()), &second.path).unwrap();
        close_backup(&root);
        assert!(second.path.is_file(), "an earlier backup took its name");
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 2);
    }

    #[test]
    fn retention_never_touches_a_zip_upriv_did_not_write() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let dir = drive.path().join("upriv-backups/notes/rotating");
        let first = close_backup(&root);
        let theirs = dir.join("20000101000000-notes.zip");
        crate::host_fs::copy(&first.path, &theirs).unwrap();
        let own = dir.join("my-holiday-photos.zip");
        crate::host_fs::write(&own, b"not a vault").unwrap();

        close_backup(&root);
        close_backup(&root);

        assert!(theirs.host_is_file(), "another copy's zip stays");
        assert!(own.host_is_file(), "a person's own file stays");
        assert_eq!(zips_in(&dir).len(), 3);
    }

    /// A zip rotation cannot set aside keeps the record it got first: it is
    /// no backup from then on, and the next rotation finishes it.
    #[cfg(unix)]
    #[test]
    fn a_zip_rotation_cannot_set_aside_keeps_its_record_for_the_next_rotation() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let (_tmp, root, oldest, newest) = vault_with_two_backups();
        let vault_dir = root.vault_dir("notes").unwrap();
        let rotating = zips_dir(&default_backup_folder(&vault_dir), false);

        std::fs::set_permissions(&rotating, std::fs::Permissions::from_mode(0o500)).unwrap();
        let failed = keep_last_one(&vault_dir);
        std::fs::set_permissions(&rotating, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(failed.is_err());
        assert_eq!(zips_in(&rotating).len(), 2);
        let listed: Vec<String> = list_backups(&root, "notes")
            .unwrap()
            .into_iter()
            .map(|entry| entry.key)
            .collect();
        assert_eq!(listed, [newest]);
        let saved = load_vault_persistence(&vault_dir).unwrap().unwrap();
        assert_eq!(saved.backups_deleting.len(), 1);
        assert_eq!(saved.backups_deleting[0].name, file_of(&oldest));

        keep_last_one(&vault_dir).unwrap();
        assert_eq!(zips_in(&rotating).len(), 1);
        let saved = load_vault_persistence(&vault_dir).unwrap().unwrap();
        assert!(saved.backups_deleting.is_empty());
    }

    #[test]
    fn another_vault_with_the_same_id_is_not_listed_or_touched() {
        let drive = tempfile::tempdir().unwrap();
        let (_a, first) = vault_with_rows(&[drive.path()], 1);
        let (_b, second) = vault_with_rows(&[drive.path()], 1);
        let theirs = close_backup(&first);
        let ours = close_backup(&second);

        let listed = list_backups(&second, "notes").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].path, ours.path);
        assert!(theirs.path.host_is_file());
    }

    /// A new vault takes the name of a deleted one whose backups stayed on the
    /// drive: it writes beside them, and lists, rotates, and deletes only its
    /// own.
    #[test]
    fn a_new_vault_leaves_the_backups_of_a_deleted_one_of_its_name() {
        use crate::settings::vault_settings::VaultDeletingSection;
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let delete = |outside_backups| {
            let choice = VaultDeletingSection {
                overwrite: DeleteMode::Keys,
                outside_backups,
                identity: None,
            };
            let job = crate::test_support::test_job_id();
            crate::vault::delete_vault(&root, "notes", choice, false, &job).unwrap();
        };
        let theirs = close_backup(&root);
        delete(false);
        let before = crate::host_fs::read(&theirs.path).unwrap();

        create_notes(&root, &[drive.path()], 1);
        let first = close_backup(&root);
        let second = close_backup(&root);
        assert_eq!(second.path.parent(), theirs.path.parent());
        assert!(!first.path.host_exists(), "rotated");
        let listed = list_backups(&root, "notes").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].path, second.path);
        delete(true);
        assert!(!second.path.host_exists());
        assert_eq!(crate::host_fs::read(&theirs.path).unwrap(), before);
    }

    /// The data folder's `upriv-backups/<id>/` can hold another vault's zip
    /// under the same id: the Backups window lists only this vault's.
    #[test]
    fn the_data_folder_section_lists_only_this_vaults_zips() {
        let (_a, other) = vault_with_rows(&[], 1);
        let (_b, root) = vault_with_rows(&[], 1);
        let theirs = close_backup(&other);
        let ours = close_backup(&root);
        let copied = ours.path.with_file_name("theirs.zip");
        crate::host_fs::copy(&theirs.path, &copied).unwrap();

        let listed = list_backups(&root, "notes").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].path, ours.path);
        assert!(copied.host_is_file());
    }

    /// With its header gone a vault still knows its zips by the identity
    /// its blobs' key copies carry; only a vault with no identity anywhere
    /// lists every zip of its folder.
    #[test]
    fn a_vault_with_a_dead_header_knows_its_zips_by_its_key_copies() {
        let drive = tempfile::tempdir().unwrap();
        let (_a, other) = vault_with_rows(&[drive.path()], 1);
        let (_b, root) = vault_with_rows(&[drive.path()], 1);
        close_backup(&other);
        let ours = close_backup(&root);
        let store = root.vault_store_dir("notes").unwrap();
        crate::host_fs::remove_dir_all(store.join(crate::store::HEADER_DIR_NAME)).unwrap();
        let listed = list_backups(&root, "notes").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].path, ours.path);

        crate::host_fs::remove_dir_all(store.join(crate::store::DATA_DIR_NAME)).unwrap();
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 2);
    }

    #[test]
    fn an_unchanged_vault_skips_only_while_a_zip_that_holds_it_is_in_the_folder_in_use() {
        use crate::vault::CloseBackupReason;
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first");
        let second = tmp.path().join("second");
        crate::host_fs::create_dir_all(&first).unwrap();
        crate::host_fs::create_dir_all(&second).unwrap();
        let (_keep, root) = vault_with_rows(&[&first, &second], 3);
        let in_first = first.join("upriv-backups/notes");
        let in_second = second.join("upriv-backups/notes");
        let closed = lock_unchanged(&root);
        assert_eq!(rotating_zips(&in_first).len(), 1);
        assert_eq!(
            closed.backup_reason,
            Some(CloseBackupReason::First),
            "an unchanged vault's first zip says why"
        );
        assert_eq!(closed.backup_folder.as_deref(), in_first.to_str());

        assert_no_backup(&lock_unchanged(&root));
        assert_eq!(rotating_zips(&in_first).len(), 1);

        // Naming the zip renames its record with it: still no zip.
        let last = list_backups(&root, "notes").unwrap().remove(0);
        rename_backup(&root, "notes", &last.key, "Trip").unwrap();
        assert_no_backup(&lock_unchanged(&root));
        assert!(rotating_zips(&in_first).is_empty());

        // With another folder first, it is in one that is not in use.
        use_always(&root, Choice::Row(2));
        let closed = lock_unchanged(&root);
        assert_eq!(rotating_zips(&in_second).len(), 1);
        assert_eq!(closed.backup_reason, Some(CloseBackupReason::Moved));
        assert_no_backup(&lock_unchanged(&root));

        // Each folder holds one: neither takes another.
        use_always(&root, Choice::Row(1));
        assert_no_backup(&lock_unchanged(&root));
    }

    /// A drive that is away cannot tell, so its zip counts. One gone from a
    /// drive that is there does not, and neither does another backup under its
    /// name.
    #[test]
    fn an_unchanged_vault_misses_a_zip_only_where_it_can_look() {
        use crate::vault::CloseBackupReason;
        let tmp = tempfile::tempdir().unwrap();
        let drive = tmp.path().join("drive");
        let away = tmp.path().join("away");
        crate::host_fs::create_dir_all(&drive).unwrap();
        let (_keep, root) = vault_with_rows(&[&drive], 9);
        lock_with(&root, b"one");
        lock_with(&root, b"two");
        let dir = drive.join("upriv-backups/notes/rotating");
        let both = zips_in(&dir);
        assert_eq!(both.len(), 2);

        crate::host_fs::replace_unflushed(&drive, &away).unwrap();
        assert_no_backup(&lock_unchanged(&root));
        crate::host_fs::replace_unflushed(&away, &drive).unwrap();
        assert_no_backup(&lock_unchanged(&root));

        crate::host_fs::copy(dir.join(&both[0]), dir.join(&both[1])).unwrap();
        let closed = lock_unchanged(&root);
        assert_eq!(closed.backup_reason, Some(CloseBackupReason::Missing));
        assert_no_backup(&lock_unchanged(&root));

        for name in zips_in(&dir) {
            crate::host_fs::remove_file(dir.join(name)).unwrap();
        }
        let closed = lock_unchanged(&root);
        assert_eq!(closed.backup_reason, Some(CloseBackupReason::Missing));
        assert_eq!(zips_in(&dir).len(), 1);
    }

    /// Off, unchanged files get no zip, on a drive that is back either: the
    /// next change goes there.
    #[test]
    fn with_keep_current_off_a_drive_that_is_back_waits_for_a_change() {
        let tmp = tempfile::tempdir().unwrap();
        let (drive, away) = (tmp.path().join("drive"), tmp.path().join("away"));
        crate::host_fs::create_dir_all(&away).unwrap();
        let (_keep, root) = vault_with_rows(&[&drive], 9);
        let vault_dir = root.vault_dir("notes").unwrap();
        let mut settings = load_vault_settings(&vault_dir).unwrap();
        settings.backup.keep_current = false;
        crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();
        lock_with(&root, b"one");
        assert_eq!(rotating_zips(&data_folder(&root)).len(), 1);

        crate::host_fs::replace_unflushed(&away, &drive).unwrap();
        let dir = drive.join("upriv-backups/notes");
        assert_no_backup(&lock_unchanged(&root));
        assert!(rotating_zips(&dir).is_empty());
        let closed = lock_with(&root, b"two");
        assert_eq!(
            closed.backup_switched.expect("told").to,
            row_named(1, &drive)
        );
        assert_eq!(rotating_zips(&dir).len(), 1);
    }

    /// A save made by Back up now holds the vault as a close's zip does: no
    /// close of the same files writes one while the save is there, whatever
    /// else goes.
    #[test]
    fn a_close_writes_no_zip_while_a_save_holds_the_vault_as_it_is() {
        use crate::vault::CloseBackupReason;
        let (_tmp, root) = vault_with_rows(&[], 9);
        let save = |root: &DataFolder| {
            save_backup_now(root, "notes", &test_job_id())
                .unwrap()
                .entry
        };
        let left = |root: &DataFolder| -> Vec<String> {
            let listed = list_backups(root, "notes").unwrap();
            listed.into_iter().map(|entry| entry.key).collect()
        };

        // Its first backup is a save: the first close has nothing to add, and
        // one that writes a zip once the save is gone is not the first.
        let first = save(&root).key;
        assert_no_backup(&lock_unchanged(&root));
        assert_eq!(left(&root), [first.as_str()]);
        delete_keys(&root, &[first]).unwrap();
        let closed = lock_unchanged(&root);
        assert_eq!(closed.backup_reason, Some(CloseBackupReason::Missing));

        // A close's zip and a save hold the same files. The zip goes, and the
        // save is enough.
        lock_with(&root, b"one");
        let rotated = left(&root).remove(0);
        let saved = save(&root);
        delete_keys(&root, &[rotated]).unwrap();
        for _ in 0..2 {
            assert_no_backup(&lock_unchanged(&root));
        }

        // With the save gone too, nothing holds them: one zip, once.
        delete_keys(&root, &[saved.key]).unwrap();
        let closed = lock_unchanged(&root);
        assert_eq!(closed.backup_reason, Some(CloseBackupReason::Missing));
        assert_no_backup(&lock_unchanged(&root));

        // Close now writes none, and a save made after it holds its files.
        open_vault(&root, "notes", PASSWORD).unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"two").unwrap();
        assert_no_backup(&crate::vault::close_vault_now(&root, "notes").unwrap());
        save(&root);
        assert_no_backup(&lock_unchanged(&root));
    }

    /// A password or Unlock effort change leaves no zip that holds the store
    /// as it is. A save made after it does.
    #[test]
    fn a_save_after_a_rewrite_leaves_the_next_close_nothing_to_write() {
        use crate::vault::CloseBackupReason;
        const NEW: &[u8] = b"next-pass-ok";
        let (_tmp, root) = vault_with_rows(&[], 9);
        let lock = |root: &DataFolder| {
            open_vault(root, "notes", NEW).unwrap();
            close_vault(root, "notes").unwrap()
        };
        lock_with(&root, b"one");
        crate::vault::change_vault_password(&root, "notes", PASSWORD, NEW, true, &test_job_id())
            .unwrap();
        save_backup_now(&root, "notes", &test_job_id()).unwrap();
        assert_no_backup(&lock(&root));

        crate::vault::change_vault_kdf(&root, "notes", NEW, OTHER_KDF, &test_job_id()).unwrap();
        let closed = lock(&root);
        assert_eq!(closed.backup_reason, Some(CloseBackupReason::Rewritten));
        assert_no_backup(&lock(&root));
    }

    /// The newest zip is the one a person restores, so files that are back to
    /// what an older one holds are changed files. The newest is by when it was
    /// written, wherever a move put its record.
    #[test]
    fn files_back_to_what_an_older_zip_holds_back_up_again() {
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first");
        let second = tmp.path().join("second");
        crate::host_fs::create_dir_all(&first).unwrap();
        crate::host_fs::create_dir_all(&second).unwrap();
        let (_keep, root) = vault_with_rows(&[&first, &second], 9);
        lock_with(&root, b"one");
        let older = list_backups(&root, "notes").unwrap().remove(0).key;
        use_always(&root, Choice::Row(2));
        lock_with(&root, b"two");
        let in_use = second.join("upriv-backups/notes");
        move_backups(&root, "notes", &[older], &in_use, &test_job_id()).unwrap();
        assert_eq!(rotating_zips(&in_use).len(), 2);

        let closed = lock_with(&root, b"one");
        assert_eq!(closed.backup_folder.as_deref(), in_use.to_str());
        assert_eq!(closed.backup_reason, None, "changed files need no reason");
        assert_eq!(rotating_zips(&in_use).len(), 3);
    }

    /// A moved zip holds what it held: moved into the folder in use, it is
    /// the backup of the vault as it is there.
    #[test]
    fn a_zip_moved_into_the_folder_in_use_counts_there() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 9);
        lock_with(&root, b"one");
        let key = list_backups(&root, "notes").unwrap().remove(0).key;
        use_always(&root, DEFAULT_CHOICE);
        crate::host_fs::create_dir_all(data_folder(&root)).unwrap();
        move_backups(&root, "notes", &[key], &data_folder(&root), &test_job_id()).unwrap();
        assert_no_backup(&lock_unchanged(&root));
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 1);
    }

    /// Two devices share the data folder's backups: the zip one wrote is this
    /// device's backup of the same files too, on its first open or not.
    #[test]
    fn another_devices_zip_in_the_folder_in_use_holds_the_vault() {
        use super::super::persistence::BackupDeviceRecord;
        let (_tmp, root) = vault_with_rows(&[], 9);
        let vault_dir = root.vault_dir("notes").unwrap();
        lock_with(&root, b"one");
        let laptop = crate::device::DeviceId::from_machine_id(b"laptop");
        let here = this_device().id.clone().unwrap();
        for before in [
            None,
            Some(BackupDeviceRecord {
                index_hash: Some("the files of an older backup".into()),
                backed_up: true,
                rewritten: false,
            }),
        ] {
            update_vault_persistence(&vault_dir, "notes", |saved| {
                if let Some(record) = saved.last_backups.remove(&here) {
                    saved.last_backups.insert(laptop.clone(), record);
                }
                if let Some(before) = before {
                    saved.last_backups.insert(here.clone(), before);
                }
            })
            .unwrap();
            assert_no_backup(&lock_unchanged(&root));
        }
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 1);
    }

    /// A session a crash cut off left files its records do not know: a zip of
    /// that store claims no tree, and the next close backs up.
    #[test]
    fn a_save_of_a_store_no_close_recorded_does_not_stand_for_it() {
        let (_tmp, root) = vault_with_rows(&[], 9);
        let vault_dir = root.vault_dir("notes").unwrap();
        lock_with(&root, b"one");
        assert!(recorded_tree(&vault_dir).is_some());
        open_vault(&root, "notes", PASSWORD).unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"two").unwrap();
        crate::vault::fs::fs_flush(&root, "notes").unwrap();
        crate::session::abandon_session(&vault_dir);
        crate::runtime_state::mark_session_closed(&root, "notes").unwrap();

        assert_eq!(recorded_tree(&vault_dir), None);
        save_backup_now(&root, "notes", &test_job_id()).unwrap();
        let closed = lock_unchanged(&root);
        assert!(closed.backup_folder.is_some());
        assert_no_backup(&lock_unchanged(&root));
    }

    #[test]
    fn a_named_backup_is_pinned_and_its_name_reads_from_the_file() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let written = close_backup(&root);
        let key = list_backups(&root, "notes").unwrap()[0].key.clone();
        let bytes = crate::host_fs::read(&written.path).unwrap();
        let named = rename_backup(&root, "notes", &key, " Before the trip ").unwrap();
        // Only the file's name changes: the zip keeps its folder and bytes.
        assert_eq!(crate::host_fs::read(&named.path).unwrap(), bytes);
        assert_eq!(named.vault_id, "notes");
        assert_eq!(named.name_room, name_room_of(&named.path));
        assert_eq!(named.name_room.bytes, 230);
        assert!(named.saved);
        assert_eq!(named.name, "Before the trip");
        assert_eq!(named.file_name, "Before the trip.zip");
        // When it was written comes from inside the zip.
        assert_eq!(named.stamp, written.stamp);
        assert!(!written.path.host_exists());
        assert!(named
            .path
            .ends_with(Path::new("saves").join(&named.file_name)));
        let listed = list_backups(&root, "notes").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].name, "Before the trip");

        // Retention never deletes a backup the person named.
        close_backup(&root);
        close_backup(&root);
        assert!(named.path.host_is_file());

        let cleared = rename_backup(&root, "notes", &named.key, "").unwrap();
        assert_eq!(cleared.file_name, format!("{}-notes.zip", written.stamp));
        assert!(cleared.saved);
        let saved = load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .unwrap();
        assert!(saved
            .backups_written
            .iter()
            .any(|written| written.name == cleared.file_name));
    }

    #[test]
    fn a_name_is_the_file_name_and_a_taken_one_takes_the_next_number() {
        let (_tmp, root, first, second) = vault_with_two_backups();
        let (_, first_meta) = locate_backup(&root, "notes", &first).unwrap();
        let trip = rename_backup(&root, "notes", &first, "Trip").unwrap();
        assert_eq!(trip.key, "data/saves/Trip.zip");
        assert_eq!(trip.name, "Trip");
        assert_eq!(trip.stamp, first_meta.stamp);
        let again = rename_backup(&root, "notes", &second, "Trip").unwrap();
        assert_eq!(again.file_name, "Trip_2.zip");
        // Naming a backup as it is named moves nothing.
        let same = rename_backup(&root, "notes", &again.key, "Trip_2").unwrap();
        assert_eq!(same.path, again.path);

        // A Windows device name takes `_`, then a number like any other.
        let con = rename_backup(&root, "notes", &trip.key, "CON").unwrap();
        assert_eq!(con.file_name, "CON_.zip");
        assert_eq!(con.name, "CON_");
        let con_again = rename_backup(&root, "notes", &same.key, "CON").unwrap();
        assert_eq!(con_again.file_name, "CON_2.zip");

        // A name in the form a backup is written with is refused.
        let unnamed_form = format!("{}-notes", first_meta.stamp);
        assert!(matches!(
            rename_backup(&root, "notes", &con.key, &unnamed_form),
            Err(UprivError::BackupNameInvalid)
        ));
        assert!(con.path.host_is_file());

        // An empty name gives it back that form, in `saves/`.
        let cleared = rename_backup(&root, "notes", &con.key, "").unwrap();
        assert_eq!(
            cleared.key,
            format!("data/saves/{}-notes.zip", first_meta.stamp)
        );
        assert_eq!(cleared.name, "");
        let mut listed: Vec<String> = list_backups(&root, "notes")
            .unwrap()
            .into_iter()
            .map(|entry| entry.file_name)
            .collect();
        listed.sort();
        assert_eq!(listed, [cleared.file_name, "CON_2.zip".to_string()]);
    }

    /// A name that differs from the zip's own only in case renames that zip,
    /// on every system: one that folds case reads the two names as one file.
    #[test]
    fn a_name_that_differs_only_in_case_renames_the_same_zip() {
        let (_tmp, root, first, _second) = vault_with_two_backups();
        let trip = rename_backup(&root, "notes", &first, "Trip").unwrap();
        let bytes = crate::host_fs::read(&trip.path).unwrap();
        let lower = rename_backup(&root, "notes", &trip.key, "trip").unwrap();
        assert_eq!(lower.file_name, "trip.zip");
        assert_eq!(crate::host_fs::read(&lower.path).unwrap(), bytes);
        assert_eq!(zips_in(&data_folder(&root).join("saves")), ["trip.zip"]);
        let saved = load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .unwrap();
        let names: Vec<&str> = saved
            .backups_written
            .iter()
            .map(|written| written.name.as_str())
            .collect();
        assert!(names.contains(&"trip.zip"), "{names:?}");
        assert!(!names.contains(&"Trip.zip"), "{names:?}");
    }

    /// A taken name as long as the folder's path lets it be is cut at its
    /// end to take its number.
    #[test]
    fn a_taken_name_at_the_limit_is_cut_to_take_its_number() {
        let drive = tempfile::tempdir().unwrap();
        let row = drive.path().join("a".repeat(150));
        crate::host_fs::create_dir_all(&row).unwrap();
        let (_tmp, root) = vault_with_rows(&[&row], 5);
        close_backup(&root);
        close_backup(&root);
        let listed = list_backups(&root, "notes").unwrap();
        let room = listed[0].name_room.units;
        assert!((3..BACKUP_NAME_MAX_CHARS).contains(&room), "{room}");
        let full = "x".repeat(room);
        let first = rename_backup(&root, "notes", &listed[0].key, &full).unwrap();
        assert_eq!(first.file_name, format!("{full}.zip"));
        assert!(matches!(
            rename_backup(&root, "notes", &listed[1].key, &format!("{full}x")),
            Err(UprivError::BackupNameTooLong)
        ));
        let second = rename_backup(&root, "notes", &listed[1].key, &full).unwrap();
        assert_eq!(second.file_name, format!("{}_2.zip", "x".repeat(room - 2)));
    }

    /// A name a delete not finished holds stays taken, with the delete's
    /// record or, set aside with none, by its `.deleting`: Continue erases
    /// whatever bears it.
    #[test]
    fn a_name_an_unfinished_delete_holds_takes_the_next_number() {
        let (_tmp, root, first, second) = vault_with_two_backups();
        let trip = rename_backup(&root, "notes", &first, "Trip").unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        update_vault_persistence(&vault_dir, "notes", |persistence| {
            persistence
                .backups_written
                .retain(|written| written.name != "Trip.zip");
            persistence
                .backups_deleting
                .push(super::super::persistence::DeletingZip {
                    written_at: None,
                    name: "Trip.zip".into(),
                    folder: DEFAULT_FOLDER_REF.into(),
                    saved: true,
                    overwrite: DeleteMode::Keys,
                });
        })
        .unwrap();
        let aside = trip.path.with_file_name(set_aside_name("Trip.zip"));
        crate::host_fs::replace_unflushed(&trip.path, &aside).unwrap();

        let renamed = rename_backup(&root, "notes", &second, "Trip").unwrap();
        assert_eq!(renamed.file_name, "Trip_2.zip");
        delete_keys(&root, std::slice::from_ref(&trip.key)).unwrap();
        assert!(!aside.host_exists());
        assert!(
            renamed.path.host_is_file(),
            "Continue leaves the renamed zip"
        );

        // A zip set aside with no record holds its name too.
        let stray = renamed.path.with_file_name(set_aside_name("Other.zip"));
        crate::host_fs::write(&stray, b"set aside").unwrap();
        let other = rename_backup(&root, "notes", &renamed.key, "Other").unwrap();
        assert_eq!(other.file_name, "Other_2.zip");
    }

    /// A zip is known by its own record, not by its name: one that takes the
    /// name of a deleted zip does not stand for the files that one held.
    #[test]
    fn a_zip_under_a_deleted_ones_name_does_not_stand_for_it() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        lock_with(&root, b"one");
        let other = list_backups(&root, "notes").unwrap().remove(0);
        lock_with(&root, b"two");
        let last = list_backups(&root, "notes").unwrap().remove(0);
        assert_ne!(last.key, other.key);
        let trip = rename_backup(&root, "notes", &last.key, "Trip").unwrap();
        delete_keys(&root, std::slice::from_ref(&trip.key)).unwrap();
        assert!(!trip.path.host_exists());

        let renamed = rename_backup(&root, "notes", &other.key, "Trip").unwrap();
        assert_eq!(renamed.path, trip.path);
        assert_eq!(
            lock_unchanged(&root).backup_reason,
            Some(crate::vault::CloseBackupReason::Missing)
        );
    }

    /// Taking a name away moves to the next free stamp while the form it is
    /// written with at its own stamp is the name of a zip set aside.
    #[test]
    fn a_name_taken_away_skips_the_stamp_of_a_zip_set_aside() {
        // The newest: no zip holds the second after its stamp.
        let (_tmp, root, _first, newest) = vault_with_two_backups();
        let (_, meta) = locate_backup(&root, "notes", &newest).unwrap();
        let trip = rename_backup(&root, "notes", &newest, "Trip").unwrap();
        let unnamed = format!("{}-notes.zip", meta.stamp);
        crate::host_fs::write(
            trip.path.with_file_name(set_aside_name(&unnamed)),
            b"set aside",
        )
        .unwrap();
        let cleared = rename_backup(&root, "notes", &trip.key, "").unwrap();
        assert_eq!(
            cleared.file_name,
            format!("{}-notes.zip", next_stamp(&meta.stamp))
        );
        // When it was written still comes from inside the zip.
        assert_eq!(cleared.stamp, meta.stamp);
    }

    /// Two folders may each hold a zip of one name: a rename of one changes
    /// only its own folder's records.
    #[test]
    fn a_rename_follows_only_the_records_of_its_own_folder() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        let in_row = close_backup(&root);
        let row_trip = rename_backup(&root, "notes", &written_key(&in_row), "Trip").unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        use_always(&root, DEFAULT_CHOICE);
        let in_data = close_backup(&root);
        assert_eq!(in_data.folder, DEFAULT_FOLDER_REF);
        let data_trip = rename_backup(&root, "notes", &written_key(&in_data), "Trip").unwrap();
        assert_eq!(
            data_trip.file_name, "Trip.zip",
            "another folder's name is free"
        );

        rename_backup(&root, "notes", &data_trip.key, "Other").unwrap();
        let saved = load_vault_persistence(&vault_dir).unwrap().unwrap();
        let named = |folder: &str| -> Vec<String> {
            saved
                .backups_written
                .iter()
                .filter(|written| written.folder == folder)
                .map(|written| written.name.clone())
                .collect()
        };
        assert_eq!(named(&in_row.folder), ["Trip.zip"]);
        assert_eq!(named(DEFAULT_FOLDER_REF), ["Other.zip"]);
        assert!(row_trip.path.host_is_file());
    }

    /// Rotation deletes only backups: a file its record names that holds
    /// none stays, and the record goes.
    #[test]
    fn rotation_leaves_a_recorded_file_that_is_no_backup_and_drops_its_record() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let first = close_backup(&root);
        crate::host_fs::write(&first.path, b"not a backup").unwrap();
        let second = close_backup(&root);
        assert_eq!(crate::host_fs::read(&first.path).unwrap(), b"not a backup");
        let saved = load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .unwrap();
        let names: Vec<String> = saved
            .backups_written
            .iter()
            .map(|written| written.name.clone())
            .collect();
        assert_eq!(names, [second.file_name().unwrap()]);
    }

    /// Delete vault erases only backups outside the default folder: a file a
    /// record names there that holds none stays.
    #[test]
    fn delete_leaves_a_recorded_file_outside_that_is_no_backup() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        let junk = close_backup(&root);
        crate::host_fs::write(&junk.path, b"not a backup").unwrap();
        let kept = close_backup(&root);
        delete_notes(&root, true).unwrap();
        assert!(!kept.path.host_exists());
        assert_eq!(crate::host_fs::read(&junk.path).unwrap(), b"not a backup");
    }

    /// A recorded zip is in `rotating/` or in `saves/`, and the place without
    /// it holds no file the delete leaves.
    #[test]
    fn delete_counts_only_the_files_it_leaves_outside() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        let junk = close_backup(&root);
        crate::host_fs::write(&junk.path, b"not a backup").unwrap();
        let kept = close_backup(&root);
        let saved = load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .unwrap();
        let folder = saved.backup_folders[0].reference.clone();
        let dir = backups_of(&kept.path).unwrap();
        let mut targets: Vec<PathBuf> = [&junk, &kept]
            .iter()
            .flat_map(|zip| delete_places(dir, &zip.file_name().unwrap()))
            .collect();
        assert_eq!(leave_other_files(&saved, &folder, &mut targets).unwrap(), 1);
        assert!(targets.contains(&kept.path));
        assert!(!targets.contains(&junk.path));
    }

    /// Flip one byte inside the `.upriv-meta/upriv-backup.json` payload of
    /// `zip` so its zip CRC-32 fails on read (`io::ErrorKind::Other`).
    fn corrupt_backup_meta_crc(zip: &Path) {
        let mut archive = zip::ZipArchive::new(crate::host_fs::File::open(zip).unwrap()).unwrap();
        let start = archive
            .by_name(".upriv-meta/upriv-backup.json")
            .unwrap()
            .data_start() as usize;
        drop(archive);
        let mut raw = crate::host_fs::read(zip).unwrap();
        raw[start] ^= 0xff;
        crate::host_fs::write(zip, &raw).unwrap();
    }

    /// The read of a zip whose `upriv-backup.json` a newer Upriv wrote:
    /// `format_version` 2.
    fn is_backup_too_new(read: Result<Option<String>>) -> bool {
        matches!(
            read,
            Err(UprivError::FileTooNew {
                file: crate::settings::tolerant::FileKind::Backup,
                format_version: 2,
            })
        )
    }

    /// A zip a newer Upriv wrote is not listed, its folder's section counts
    /// it, and rotation keeps it and its record, within `keep_last` and past
    /// it, without counting it.
    #[test]
    fn a_newer_backup_is_counted_not_listed_and_never_rotated() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 2);
        let newer = close_backup(&root);
        crate::test_support::make_backup_too_new(&newer.path);
        assert!(is_backup_too_new(super::super::zip_io::backup_written(
            &newer.path
        )));

        let second = close_backup(&root);
        let third = close_backup(&root);
        assert!(newer.path.host_is_file());
        assert!(second.path.host_is_file());
        let saved = load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .unwrap();
        let names: Vec<String> = saved
            .backups_written
            .iter()
            .map(|written| written.name.clone())
            .collect();
        assert_eq!(
            names,
            [
                newer.file_name().unwrap(),
                second.file_name().unwrap(),
                third.file_name().unwrap()
            ]
        );

        let listing = backup_listing(&root, "notes").unwrap();
        let section = listing
            .sections
            .iter()
            .find(|section| Some(section.path.as_path()) == backups_of(&newer.path))
            .unwrap();
        assert_eq!(section.too_new_count, 1);
        assert_eq!(section.export_availability(), ExportAvailability::TooNew);
        assert_eq!(section.entries.len(), 2);
        assert!(section.entries.iter().all(|entry| entry.path != newer.path));
    }

    /// Delete vault refuses before it marks the vault while a zip it would
    /// delete was written by a newer Upriv: one of the data folder's
    /// backups.
    #[test]
    fn delete_refuses_while_a_data_folder_backup_is_newer() {
        let (_tmp, root) = vault_with_rows(&[], 5);
        let newer = close_backup(&root);
        crate::test_support::make_backup_too_new(&newer.path);
        assert!(matches!(
            delete_notes(&root, false),
            Err(UprivError::FileTooNew { .. })
        ));
        let vault_dir = root.vault_dir("notes").unwrap();
        assert!(load_vault_settings(&vault_dir).unwrap().deleting.is_none());
        assert!(newer.path.host_is_file());
    }

    /// An outside zip a newer Upriv wrote refuses Delete vault while its
    /// switch is on; off, the delete leaves the outside zips and goes on.
    #[test]
    fn delete_refuses_while_an_outside_backup_it_would_delete_is_newer() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        let newer = close_backup(&root);
        crate::test_support::make_backup_too_new(&newer.path);
        assert!(matches!(
            delete_notes(&root, true),
            Err(UprivError::FileTooNew { .. })
        ));
        let vault_dir = root.vault_dir("notes").unwrap();
        assert!(load_vault_settings(&vault_dir).unwrap().deleting.is_none());

        delete_notes(&root, false).unwrap();
        assert!(!vault_dir.host_exists());
        assert!(newer.path.host_is_file());
    }

    /// A zip whose read fails with an I/O error (such as a CRC error) is
    /// neither dropped by rotation nor skipped by delete: rotation keeps its
    /// record and leaves the file, and delete still wipes it.
    #[test]
    fn a_zip_that_fails_to_read_keeps_its_rotation_record_and_stays_a_delete_target() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let first = close_backup(&root);
        corrupt_backup_meta_crc(&first.path);
        assert!(super::super::zip_io::backup_written(&first.path).is_err());

        let second = close_backup(&root);
        assert!(first.path.host_is_file());
        let saved = load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .unwrap();
        let names: Vec<String> = saved
            .backups_written
            .iter()
            .map(|written| written.name.clone())
            .collect();
        assert_eq!(
            names,
            [first.file_name().unwrap(), second.file_name().unwrap()]
        );

        // Delete treats an unreadable recorded zip as a target, not as another file.
        assert!(!is_other_file(&first.path).unwrap());
        delete_notes(&root, true).unwrap();
        assert!(!first.path.host_exists());
        assert!(!second.path.host_exists());
    }

    /// On Unix (when not running as root), a recorded zip whose permissions
    /// refuse reads (`PermissionDenied`) keeps its rotation record and stays a
    /// delete target.
    #[cfg(unix)]
    #[test]
    fn an_unreadable_zip_keeps_its_rotation_record_and_stays_a_delete_target() {
        use std::os::unix::fs::PermissionsExt;
        // Root bypasses mode 000 read checks.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let first = close_backup(&root);
        std::fs::set_permissions(&first.path, std::fs::Permissions::from_mode(0o000)).unwrap();
        let read_err = super::super::zip_io::backup_written(&first.path).unwrap_err();
        assert!(matches!(
            read_err,
            UprivError::Io(ref error) if error.kind() == std::io::ErrorKind::PermissionDenied
        ));

        let second = close_backup(&root);
        let vault_dir = root.vault_dir("notes").unwrap();
        let saved = load_vault_persistence(&vault_dir).unwrap().unwrap();
        let names: Vec<String> = saved
            .backups_written
            .iter()
            .map(|written| written.name.clone())
            .collect();
        assert_eq!(
            names,
            [first.file_name().unwrap(), second.file_name().unwrap()]
        );

        assert!(!is_other_file(&first.path).unwrap());
        let outside = outside_zips(&root, &vault_dir, true).unwrap();
        let targets: Vec<&PathBuf> = outside
            .folders
            .iter()
            .flat_map(|folder| folder.targets.iter())
            .collect();
        assert!(targets.contains(&&first.path), "{targets:?}");

        std::fs::set_permissions(&first.path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }

    /// While the vault keeps every backup, each close's zip goes to `saves/`,
    /// so a Keep last chosen later rotates only the zips written after it.
    #[test]
    fn keeping_every_backup_puts_each_close_zip_in_saves_beyond_any_later_rotation() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.retention = VaultBackupRetention::KeepAll;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let saves = default_backup_folder(&vault_dir).join("saves");
        let kept: Vec<PathBuf> = (0..2)
            .map(|_| {
                close_backup_zip(&root, "notes", &Job::untracked())
                    .unwrap()
                    .path
            })
            .collect();
        for path in &kept {
            assert_eq!(path.parent(), Some(saves.as_path()));
        }

        let mut settings = load_vault_settings(&vault_dir).unwrap();
        settings.backup.retention = VaultBackupRetention::KeepLast;
        settings.backup.keep_last = 1;
        crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();
        let first = close_backup_zip(&root, "notes", &Job::untracked())
            .unwrap()
            .path;
        let second = close_backup_zip(&root, "notes", &Job::untracked())
            .unwrap()
            .path;
        assert_eq!(
            first.parent(),
            Some(zips_dir(&default_backup_folder(&vault_dir), false).as_path())
        );
        assert!(!first.host_exists(), "a zip written after it rotates");
        assert!(second.host_is_file());
        for path in &kept {
            assert!(
                path.host_is_file(),
                "a zip kept while every backup was kept stays"
            );
        }
    }

    /// In Count mode, a non-backup file or an unreadable zip under a recorded
    /// name within `keep_last` does not count toward `keep_last`, so real
    /// backups stay: the non-backup stays on disk and drops its record, while
    /// the unreadable zip keeps its record. In `KeepAll` mode, files are not
    /// opened or dropped.
    #[test]
    fn a_non_backup_or_unreadable_zip_within_keep_last_does_not_push_out_real_backups() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 2);
        let first = close_backup(&root);
        let second = close_backup(&root);
        crate::host_fs::write(&second.path, b"not a backup").unwrap();
        let third = close_backup(&root);

        assert!(first.path.host_is_file(), "real backup stays");
        assert!(third.path.host_is_file());
        assert_eq!(crate::host_fs::read(&second.path).unwrap(), b"not a backup");
        let saved = load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .unwrap();
        let names: Vec<String> = saved
            .backups_written
            .iter()
            .map(|written| written.name.clone())
            .collect();
        assert_eq!(
            names,
            [first.file_name().unwrap(), third.file_name().unwrap()]
        );

        // An unreadable zip within `keep_last` keeps its record and does not count either.
        corrupt_backup_meta_crc(&third.path);
        let fourth = close_backup(&root);
        assert!(first.path.host_is_file(), "real backup stays");
        assert!(third.path.host_is_file());
        assert!(fourth.path.host_is_file());
        let saved = load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .unwrap();
        let names: Vec<String> = saved
            .backups_written
            .iter()
            .map(|written| written.name.clone())
            .collect();
        assert_eq!(
            names,
            [
                first.file_name().unwrap(),
                third.file_name().unwrap(),
                fourth.file_name().unwrap(),
            ]
        );

        // `KeepAll` does not open files or drop records.
        let vault_dir = root.vault_dir("notes").unwrap();
        let mut settings = load_vault_settings(&vault_dir).unwrap();
        settings.backup.retention = VaultBackupRetention::KeepAll;
        crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();
        crate::host_fs::write(&fourth.path, b"junk in keep all").unwrap();
        let fifth = close_backup(&root);
        let saved = load_vault_persistence(&vault_dir).unwrap().unwrap();
        let names: Vec<String> = saved
            .backups_written
            .iter()
            .map(|written| written.name.clone())
            .collect();
        assert_eq!(
            names,
            [
                first.file_name().unwrap(),
                third.file_name().unwrap(),
                fourth.file_name().unwrap(),
                fifth.file_name().unwrap(),
            ]
        );
    }

    /// Deleting rows list unnamed zips first, newest first by their stamp,
    /// then named zips in name order.
    #[test]
    fn deleting_rows_list_unnamed_newest_first_then_named_by_name() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let backups = default_backup_folder(&vault_dir);
        for (dir, _) in zips_dirs(&backups) {
            crate::host_fs::create_dir_all(dir).unwrap();
        }

        let files = [
            ("20260101000000-notes.zip", false),
            ("Beta.zip", true),
            ("20260103000000-notes.zip", false),
            ("Alpha-1.zip", true),
            ("20260102000000.zip", false),
            ("Alpha.zip", true),
        ];
        for (name, saved) in files {
            let aside = zips_dir(&backups, saved).join(set_aside_name(name));
            crate::host_fs::write(aside, b"set aside").unwrap();
        }
        update_vault_persistence(&vault_dir, "notes", |persistence| {
            for (name, saved) in files {
                persistence.backups_deleting.push(DeletingZip {
                    written_at: None,
                    name: name.to_string(),
                    folder: DEFAULT_FOLDER_REF.to_string(),
                    saved,
                    overwrite: DeleteMode::Keys,
                });
            }
        })
        .unwrap();

        let listing = backup_listing(&root, "notes").unwrap();
        let ordered: Vec<&str> = listing.sections[0]
            .deleting
            .iter()
            .map(|row| row.file_name.as_str())
            .collect();
        assert_eq!(
            ordered,
            [
                "20260103000000-notes.zip",
                "20260102000000.zip",
                "20260101000000-notes.zip",
                "Alpha.zip",
                "Alpha-1.zip",
                "Beta.zip",
            ]
        );
    }

    /// Newest first goes by when each zip was written, as its
    /// `upriv-backup.json` says, whatever its file is named.
    #[test]
    fn newest_first_follows_when_each_zip_was_written_not_its_name() {
        let (_tmp, root, first, second) = vault_with_two_backups();
        let backups = zips_dir(&data_folder(&root), false);
        // By name the older comes first.
        let older = backups.join("a.zip");
        let newer = backups.join("b.zip");
        crate::host_fs::replace_unflushed(backups.join(file_of(&first)), &older).unwrap();
        crate::host_fs::replace_unflushed(backups.join(file_of(&second)), &newer).unwrap();
        crate::host_fs::write(backups.join("c.zip"), b"not a backup").unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let expected = [newer, older];
        assert_eq!(backup_zips_newest_first(&vault_dir), expected);
        assert_eq!(every_backup_zip_newest_first(&vault_dir), expected);
    }

    /// The room of a backup folder whose `rotating/`, the longer of its two
    /// folders, has a path of `len` UTF-16 units.
    fn room_at(len: usize) -> NameRoom {
        let folder = format!("/{}", "a".repeat(len - "//rotating".len()));
        assert_eq!(folder.len() + "/rotating".len(), len);
        NameRoom::of(Path::new(&folder))
    }

    const STAMP: &str = "20260101000000";

    #[test]
    fn a_backup_name_keeps_what_a_system_can_hold() {
        assert_eq!(
            stored_backup_name("  Trip   to the sea. ").unwrap(),
            "Trip to the sea"
        );
        assert_eq!(
            stored_backup_name("❤️ antes da viagem").unwrap(),
            "_ antes da viagem"
        );
        let long = "x".repeat(BACKUP_NAME_MAX_CHARS + 1);
        for typed in ["", "   ", ". .", long.as_str()] {
            assert!(
                matches!(
                    stored_backup_name(typed),
                    Err(UprivError::BackupNameInvalid)
                ),
                "{typed:?}"
            );
        }
        let room = room_at(40);
        assert_eq!(named_zip_filename(&room, "a/b: c").unwrap(), "a_b_ c.zip");
        // A Windows device name takes `_`, as the names an import makes do.
        assert_eq!(named_zip_filename(&room, "CON").unwrap(), "CON_.zip");
        assert_eq!(
            named_zip_filename(&room, "20260101000000 Trip").unwrap(),
            "20260101000000 Trip.zip"
        );
        // A name in the form a backup is written with would read back as none.
        for name in [
            "20260101000000",
            "20260101000000-notes",
            "20260101000000-no",
        ] {
            assert!(
                matches!(
                    named_zip_filename(&room, name),
                    Err(UprivError::BackupNameInvalid)
                ),
                "{name}"
            );
        }
        assert_eq!(backup_name_of("Trip 2.zip"), "Trip 2");
        assert_eq!(
            backup_name_of("20260101000000 Trip.zip"),
            "20260101000000 Trip"
        );
        assert_eq!(backup_name_of("20260101000000-notes.zip"), "");
        assert_eq!(backup_name_of("20260101000000.zip"), "");
    }

    /// Only the form a backup is written with has no name: its stamp, then
    /// nothing, or `-` and the start of an id.
    #[test]
    fn a_file_has_no_name_only_in_the_form_a_backup_is_written_with() {
        for file in [
            "20260101000000-notes.zip",
            "20260101000000-no.zip",
            "20260101000000-my-notes.zip",
            "20260101000000-my-.zip",
            "20260101000000-写真_1.zip",
            "20260101000000.zip",
        ] {
            assert_eq!(unnamed_stamp(file).as_deref(), Some(STAMP), "{file}");
        }
        for file in [
            "20260101000000-.zip",
            "20260101000000-Notes.zip",
            "20260101000000x.zip",
            "20260101000000 Trip.zip",
            "20260101000000_2.zip",
            "2026010100000.zip",
            "Trip.zip",
        ] {
            assert_eq!(unnamed_stamp(file), None, "{file}");
        }
    }

    #[test]
    fn a_zip_file_name_names_one_file_of_its_folder_on_every_system() {
        let longest = format!("{}.zip", "x".repeat(251));
        for file in [
            "Trip.zip",
            "20260101000000-notes.zip",
            "CON_.zip",
            "a b.zip",
            longest.as_str(),
        ] {
            assert!(is_zip_file_name(file), "{file}");
        }
        let too_long = format!("{}.zip", "x".repeat(252));
        for file in [
            ".zip",
            "notes.txt",
            "C:x.zip",
            "a.zip:b.zip",
            "CON.zip",
            "a/b.zip",
            "a\\b.zip",
            "a\u{1}.zip",
            too_long.as_str(),
        ] {
            assert!(!is_zip_file_name(file), "{file:?}");
        }
    }

    /// The id part is cut at its end while the path, with the `.deleting` a
    /// delete adds, would pass Windows' limit; it goes when none fits. The
    /// zip's folder keeps the whole id. A name has the room `.zip` leaves,
    /// and a number cuts the end of the name to fit.
    #[test]
    fn a_zip_name_is_cut_to_fit_the_path() {
        // 259 - (228 + 1 + 9) = 21 units for the file name.
        assert_eq!(
            backup_zip_filename(&room_at(228), STAMP, "notes").unwrap(),
            "20260101000000-no.zip"
        );
        // The cut falls between two characters.
        assert_eq!(
            backup_zip_filename(&room_at(227), STAMP, "a\u{20000}\u{20000}").unwrap(),
            "20260101000000-a\u{20000}.zip"
        );
        assert_eq!(
            backup_zip_filename(&room_at(230), STAMP, "notes").unwrap(),
            "20260101000000.zip"
        );
        // A backup is always written, even when no name fits.
        assert_eq!(
            backup_zip_filename(&room_at(245), STAMP, "notes").unwrap(),
            "20260101000000.zip"
        );
        // The window takes 17 characters of a name there; core refuses more.
        assert_eq!(
            room_at(228).for_name(),
            BackupNameRoom {
                units: 17,
                bytes: 230
            }
        );
        let fits = "x".repeat(17);
        assert_eq!(
            named_zip_filename(&room_at(228), &fits).unwrap(),
            format!("{fits}.zip")
        );
        assert!(matches!(
            named_zip_filename(&room_at(228), &"x".repeat(18)),
            Err(UprivError::BackupNameTooLong)
        ));
        assert_eq!(
            numbered_zip_filename(&room_at(228), &fits, 2).unwrap(),
            format!("{}_2.zip", "x".repeat(15))
        );
        assert_eq!(
            numbered_zip_filename(&room_at(228), "Trip", 12).unwrap(),
            "Trip_12.zip"
        );
        // A folder whose path leaves no room takes no name.
        assert_eq!(room_at(250).for_name().units, 0);
        assert_eq!(numbered_zip_filename(&room_at(250), "Trip", 2), None);
    }

    /// A file name holds at most 255 bytes on Linux and Android: the room of
    /// a name counts its bytes too, and a number cuts a name of wide
    /// characters between them. The longest name leaves room for its export,
    /// numbered or not.
    #[test]
    fn a_backup_name_and_its_export_fit_in_255_bytes() {
        let room = room_at(40);
        // 255 less the 25 of `-backup_99.zip.upriv-part`.
        assert_eq!(room.for_name().bytes, 230);
        let wide = "\u{20000}".repeat(57);
        let fits = format!("{wide}ab");
        assert_eq!(
            named_zip_filename(&room, &fits).unwrap(),
            format!("{fits}.zip")
        );
        let (_tmp, root, key, _) = vault_with_two_backups();
        let named = rename_backup(&root, "notes", &key, &fits).unwrap();
        let out = tempfile::tempdir().unwrap();
        let export = || {
            let keys = std::slice::from_ref(&named.key);
            export_backups(&root, "notes", keys, out.path(), &test_job_id()).unwrap()
        };
        assert_eq!(export().number, 1);
        let second = export();
        assert_eq!(second.path, out.path().join(format!("{fits}-backup_2.zip")));
        assert!(matches!(
            named_zip_filename(&room, &format!("{wide}abc")),
            Err(UprivError::BackupNameTooLong)
        ));
        assert_eq!(
            numbered_zip_filename(&room, &fits, 2).unwrap(),
            format!("{wide}_2.zip")
        );
        assert_eq!(
            numbered_zip_filename(&room, &format!("{wide}\u{20000}"), 2).unwrap(),
            format!("{wide}_2.zip")
        );
    }

    #[test]
    fn forgetting_a_folder_drops_its_zips_from_the_list_and_leaves_the_files() {
        let tmp = exact_tempdir();
        let first = tmp.path().join("first");
        crate::host_fs::create_dir_all(&first).unwrap();
        let (_keep, root) = vault_with_rows(&[&first], 1);
        let written = close_backup(&root);
        forget_backup_folder(&root, "notes", &written.folder).unwrap();
        let saved = load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .unwrap();
        assert!(saved.backup_folders.is_empty());
        assert!(saved.backups_written.is_empty());
        assert!(written.path.host_is_file());
        assert!(forget_backup_folder(&root, "notes", DEFAULT_FOLDER_REF).is_err());

        crate::vault::rename_vault(&root, "notes", "Work").unwrap();
        let after_rename = close_backup_zip(&root, "work", &Job::untracked()).unwrap();
        assert_eq!(
            backups_of(&after_rename.path).unwrap(),
            first.join("upriv-backups/work")
        );
    }

    #[test]
    fn a_stopped_outside_backup_drops_its_pending_folder_reference() {
        let drive = tempfile::tempdir().unwrap();
        let (_keep, root) = vault_with_rows(&[drive.path()], 1);
        let vault_dir = root.vault_dir("notes").unwrap();
        let backups = drive.path().join("upriv-backups/notes");
        let hold = crate::vault::partial::held::hold_removals_under(&backups);
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        crate::session::stop_job(&id).unwrap();
        let err = job
            .settle(write_backup_zip(
                &vault_dir,
                "notes",
                &in_folder(&backups),
                BackupDir::Rotating,
                &CopiedStore::default(),
                &job,
            ))
            .unwrap_err();
        assert!(matches!(err, UprivError::JobStopped), "{err:?}");
        let pending = load_vault_persistence(&vault_dir).unwrap().unwrap();
        assert_eq!(pending.backups_written.len(), 1, "kept while its file goes");
        assert_eq!(pending.backup_folders.len(), 1);
        assert!(
            !pending.has_outside_backups(),
            "a zip not written yet counts as none"
        );

        drop(hold);
        crate::vault::wait_for_partials();
        let saved = load_vault_persistence(&vault_dir).unwrap().unwrap();
        assert!(saved.backups_written.is_empty());
        assert!(saved.backup_folders.is_empty());
        assert!(!saved.has_outside_backups());
    }

    #[test]
    fn a_folder_that_cannot_be_read_shows_its_status_and_the_rest_still_list() {
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first");
        let second = tmp.path().join("second");
        crate::host_fs::create_dir_all(&first).unwrap();
        crate::host_fs::create_dir_all(&second).unwrap();
        let (_keep, root) = vault_with_rows(&[&first, &second], 1);
        close_backup(&root);
        use_always(&root, Choice::Row(2));
        close_backup(&root);
        crate::host_fs::replace_unflushed(&first, tmp.path().join("away")).unwrap();

        let listing = backup_listing(&root, "notes").unwrap();
        let other = listing
            .sections
            .iter()
            .find(|section| section.kind == SectionKind::Other)
            .unwrap();
        assert_eq!(other.status, FolderState::Missing);
        assert!(other.entries.is_empty());
        let in_use = listing
            .sections
            .iter()
            .find(|section| section.kind == SectionKind::InUse)
            .unwrap();
        assert_eq!(in_use.entries.len(), 1);
        let saved = load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(
            saved.backup_folders.len(),
            2,
            "a folder that is away keeps its zips listed"
        );
    }

    #[test]
    fn importing_backups_uses_the_new_vaults_chosen_folder() {
        let (_tmp, root) = vault_with_rows(&[], 5);
        let written = close_backup(&root);
        let out = exact_tempdir();
        let zip = crate::vault::export_store_zip(
            &root,
            "notes",
            crate::StoreExportInclude {
                backups: crate::BackupScope::All,
            },
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let drive = exact_tempdir();
        let mut settings = sample_settings("copy", "Copy");
        backup_rows(&mut settings, &[drive.path()]);
        let saves = drive.path().join("upriv-backups/copy").join("saves");
        crate::host_fs::create_dir_all(&saves).unwrap();
        let taken = saves.join(written.path.file_name().unwrap());
        crate::host_fs::write(&taken, b"keep").unwrap();
        let source = zip.path.to_str().unwrap();
        crate::vault::import_store(&root, settings, source, None, true, &test_job_id()).unwrap();
        let entries = list_backups(&root, "copy").unwrap();
        assert_eq!(crate::host_fs::read(taken).unwrap(), b"keep");
        assert!(entries[0].file_name.ends_with("_2.zip"));
        assert_eq!(entries.len(), 1);
        assert!(entries[0].saved && entries[0].path.starts_with(drive.path()));
        assert!(!root.backups_dir("copy").unwrap().host_exists());
    }

    #[test]
    fn interrupted_external_import_reports_only_unconfirmed_saves_once() {
        let (_tmp, root) = vault_with_rows(&[], 5);
        close_backup(&root);
        let out = tempfile::tempdir().unwrap();
        let zip = crate::vault::export_store_zip(
            &root,
            "notes",
            crate::StoreExportInclude {
                backups: crate::BackupScope::All,
            },
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let drive = tempfile::tempdir().unwrap();
        let mut settings = sample_settings("copy", "Copy");
        backup_rows(&mut settings, &[drive.path()]);
        let source = zip.path.to_str().unwrap();
        crate::vault::import_store(&root, settings, source, None, true, &test_job_id()).unwrap();
        let vault = root.vault_dir("copy").unwrap();
        let backup = list_backups(&root, "copy").unwrap().remove(0).path;
        let sweep = || {
            super::super::unfinished::record_import(&root, "copy", &vault).unwrap();
            crate::vault::sweep_unfinished(&root)
                .unwrap()
                .unconfirmed_backups
        };
        assert!(sweep().is_empty());
        let away = drive.path().join("away");
        let dir = backup.parent().unwrap().parent().unwrap();
        std::fs::rename(dir, &away).unwrap();
        assert_eq!(sweep(), ["copy"]);
        assert!(!dir.exists());
        assert!(crate::vault::sweep_unfinished(&root)
            .unwrap()
            .unconfirmed_backups
            .is_empty());
        std::fs::rename(&away, dir).unwrap();
        std::fs::write(&backup, b"unrelated").unwrap();
        assert_eq!(sweep(), ["copy"]);
        assert_eq!(std::fs::read(&backup).unwrap(), b"unrelated");
        crate::vault::open_vault(&root, "copy", PASSWORD).unwrap();
        crate::vault::close_vault(&root, "copy").unwrap();
    }

    #[test]
    fn an_import_puts_its_backups_in_the_first_folder_that_answers() {
        let (_tmp, root) = vault_with_rows(&[], 5);
        close_backup(&root);
        let out = tempfile::tempdir().unwrap();
        let zip = crate::vault::export_store_zip(
            &root,
            "notes",
            crate::StoreExportInclude {
                backups: crate::BackupScope::All,
            },
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let mut settings = sample_settings("copy", "Copy");
        let offline = out.path().join("offline");
        backup_rows(&mut settings, &[&offline]);
        let source = zip.path.to_str().unwrap();
        let copied =
            crate::vault::import_store(&root, settings, source, None, true, &test_job_id());
        assert_eq!(copied.unwrap().backups_left_out, 0);
        assert!(!offline.exists());
        let saves = root.backups_dir("copy").unwrap().join("saves");
        assert_eq!(zips_in(&saves).len(), 1);
        crate::vault::open_vault(&root, "copy", PASSWORD).unwrap();
        crate::vault::close_vault(&root, "copy").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn moving_a_save_keeps_the_original_if_the_destination_parent_flush_fails() {
        let (_tmp, root) = vault_with_rows(&[], 5);
        save_backup_now(&root, "notes", &test_job_id()).unwrap();
        let save = list_backups(&root, "notes").unwrap().remove(0);
        let original = crate::host_fs::read(&save.path).unwrap();
        let drive = tempfile::tempdir().unwrap();
        app_backup_row(&root, drive.path());
        let upriv_folder = drive.path().join("upriv-backups");
        let target = upriv_folder.join("notes");
        let saves = target.join("saves");
        crate::paths::fail_next_name_flush_of(drive.path());
        let moved = with_other_drives(|| {
            move_backups(&root, "notes", &[save.key], &target, &test_job_id())
        });
        assert!(moved.is_err());
        assert_eq!(crate::host_fs::read(&save.path).unwrap(), original);
        assert_eq!(
            crate::host_fs::read(saves.join(save.file_name)).unwrap(),
            original
        );
    }

    /// The copy of a move holds its two files, not the vault: the vault opens
    /// and closes meanwhile, with a backup into the same folder.
    #[test]
    fn a_vault_opens_and_closes_while_one_of_its_backups_is_copied() {
        let drive = exact_tempdir();
        let (_tmp, root) = vault_with_rows(&[], 5);
        let source = close_backup(&root);
        app_backup_row(&root, drive.path());
        let target = drive.path().join("upriv-backups").join("notes");
        let vault = root.vault_dir("notes").unwrap();
        let key = list_backups(&root, "notes").unwrap().remove(0).key;
        let mut copy = with_backups_settled(&root, "notes", |vault| {
            with_other_drives(|| {
                movement::begin_move(&root, "notes", vault, &key, &source.path, &target)
            })
        })
        .unwrap()
        .unwrap();

        crate::vault::open_vault(&root, "notes", PASSWORD).unwrap();
        crate::vault::fs_write_file(&root, "notes", "/new.txt", b"new").unwrap();
        let closed = crate::vault::close_vault(&root, "notes").unwrap();
        assert_eq!(closed.backup_folder, Some(path_text(&target)));
        assert!(matches!(
            save_backup(&root, "notes", &key),
            Err(UprivError::BackupInUse)
        ));

        copy.fill(&source.path, &Job::untracked()).unwrap();
        with_backups_settled(&root, "notes", |vault| {
            copy.publish(vault, DeleteMode::None)
        })
        .unwrap();
        // The original's records still name the vault's folder until its erase
        // ends.
        assert!(matches!(
            crate::vault::rename_vault(&root, "notes", "Other"),
            Err(UprivError::VaultSettingsBusy { .. })
        ));
        assert!(!source.path.host_exists());
        let there = target
            .join("rotating")
            .join(source.path.file_name().unwrap());
        assert_eq!(
            backup_written_at(&there).unwrap(),
            crate::time::filename_stamp_to_iso_millis(&source.stamp)
        );
        let saved = load_vault_persistence(&vault).unwrap().unwrap();
        assert_eq!(saved.backups_written.len(), 2);
        assert!(saved
            .backups_written
            .iter()
            .all(|zip| zip.pending.is_none()));
    }

    /// On one drive a move writes no byte of the zip: the same file, with its
    /// record, in its new folder, and nothing left to erase in any mode.
    #[cfg(unix)]
    #[test]
    fn a_move_on_one_drive_renames_the_zip_and_its_record_follows() {
        use std::os::unix::fs::MetadataExt;
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[], 5);
        let vault = root.vault_dir("notes").unwrap();
        close_backup(&root);
        save_backup_now(&root, "notes", &test_job_id()).unwrap();
        update_vault_persistence(&vault, "notes", |saved| {
            for zip in &mut saved.backups_written {
                zip.damaged = vec!["a damaged blob".into()];
            }
        })
        .unwrap();
        let records = || {
            let saved = load_vault_persistence(&vault).unwrap().unwrap();
            assert!(saved.backups_deleting.is_empty());
            saved.backups_written
        };
        let before = records();
        app_backup_row(&root, drive.path());
        let target = drive.path().join("upriv-backups").join("notes");
        for entry in list_backups(&root, "notes").unwrap() {
            let inode = std::fs::metadata(&entry.path).unwrap().ino();
            let job = test_job_id();
            let key = [entry.key];
            move_backups(&root, "notes", &key, &target, &job).unwrap();
            let there = zips_dir(&target, entry.saved);
            // `rotating/` holds its README too.
            let left = std::fs::read_dir(&there).unwrap().count();
            assert_eq!(left, 1 + usize::from(!entry.saved));
            let moved = std::fs::metadata(there.join(&entry.file_name)).unwrap();
            assert_eq!(moved.ino(), inode);
            assert!(!entry.path.host_exists());
        }
        let after = records();
        assert_eq!(after.len(), 2);
        for (zip, old) in after.iter().zip(&before) {
            assert_eq!(zip.folder, "f1");
            let same = WrittenZip {
                folder: old.folder.clone(),
                ..zip.clone()
            };
            assert_eq!(&same, old);
        }
    }

    /// A rename a power cut may take back is an error, and the record names
    /// the zip where it is.
    #[cfg(unix)]
    #[test]
    fn a_renamed_backup_whose_name_was_not_flushed_keeps_its_record() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[], 5);
        let source = close_backup(&root).path;
        app_backup_row(&root, drive.path());
        let target = drive.path().join("upriv-backups").join("notes");
        let key = [list_backups(&root, "notes").unwrap().remove(0).key];
        crate::paths::fail_next_name_flush_of(drive.path());
        assert!(move_backups(&root, "notes", &key, &target, &test_job_id()).is_err());
        assert!(!source.host_exists());
        let listed = list_backups(&root, "notes").unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].path.starts_with(&target));
        let vault = root.vault_dir("notes").unwrap();
        let saved = load_vault_persistence(&vault).unwrap().unwrap();
        assert_eq!(saved.backups_written[0].folder, "f1");
    }

    /// The zip is where its record says, whichever write of the move failed.
    #[cfg(unix)]
    #[test]
    fn a_backup_whose_record_could_not_follow_is_where_the_record_says() {
        use std::os::unix::fs::PermissionsExt;
        for record_in_place in [false, true] {
            let drive = tempfile::tempdir().unwrap();
            let (_tmp, root) = vault_with_rows(&[], 5);
            let vault = root.vault_dir("notes").unwrap();
            let first = close_backup(&root);
            app_backup_row(&root, drive.path());
            let target = drive.path().join("upriv-backups").join("notes");
            let move_all =
                |keys: &[String]| move_backups(&root, "notes", keys, &target, &test_job_id());
            // The first one makes the folders there: the second writes nothing
            // but its record.
            move_all(&[list_backups(&root, "notes").unwrap().remove(0).key]).unwrap();
            use_always(&root, DEFAULT_CHOICE);
            lock_with(&root, b"second");
            let second = list_backups(&root, "notes")
                .unwrap()
                .into_iter()
                .find(|entry| entry.file_name != first.path.file_name().unwrap().to_str().unwrap())
                .unwrap();
            let allow = |mode| {
                std::fs::set_permissions(&vault, std::fs::Permissions::from_mode(mode)).unwrap();
            };
            if record_in_place {
                crate::paths::fail_folder_flushes(1);
            } else {
                allow(0o500);
            }
            let moved = move_all(std::slice::from_ref(&second.key));
            allow(0o700);
            assert!(moved.is_err());
            let there = zips_dir(&target, false).join(&second.file_name);
            assert_eq!(second.path.host_exists(), !record_in_place);
            assert_eq!(there.host_exists(), record_in_place);
            let saved = load_vault_persistence(&vault).unwrap().unwrap();
            let record = saved
                .backups_written
                .iter()
                .find(|zip| zip.name == second.file_name)
                .unwrap();
            assert_eq!(record.folder == "f1", record_in_place);
        }
    }

    #[cfg(unix)]
    #[test]
    fn zips_whose_new_names_the_drive_did_not_take_get_their_own_back() {
        let dir = tempfile::tempdir().unwrap();
        let zips = ["a.zip", "b.zip"].map(|name| dir.path().join(name));
        for zip in &zips {
            std::fs::write(zip, b"zip").unwrap();
        }
        let mut targets = zips.to_vec();
        crate::paths::fail_next_name_flush_of(dir.path());
        assert!(set_zips_aside(&mut targets).is_err());
        assert_eq!(targets, zips);
        assert!(zips.iter().all(|zip| zip.is_file()));
        set_zips_aside(&mut targets).unwrap();
        assert!(zips.iter().all(|zip| !zip.exists()));
        assert!(targets.iter().all(|zip| zip.is_file()));
    }

    /// What a crash between the rename and the record leaves: the zip stays
    /// in its new folder, listed there, and no rotation touches it.
    #[test]
    fn a_zip_renamed_before_its_record_stays_and_is_listed() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let source = close_backup(&root).path;
        let there = zips_dir(&data_folder(&root), false);
        crate::host_fs::create_dir_all(&there).unwrap();
        let moved = there.join(source.file_name().unwrap());
        crate::host_fs::rename_through(&source, &moved).unwrap();
        use_always(&root, DEFAULT_CHOICE);
        for note in [b"one", b"two"] {
            lock_with(&root, note);
        }
        assert!(moved.host_is_file());
        assert_eq!(rotating_zips(&data_folder(&root)).len(), 2);
        let listed = list_backups(&root, "notes").unwrap();
        assert!(listed.iter().any(|entry| entry.path == moved));
    }

    /// A move changes neither when a zip was written nor its turn to go.
    #[test]
    fn a_moved_zip_keeps_its_place_in_the_order_of_rotation() {
        for copied in [false, true] {
            let drive = tempfile::tempdir().unwrap();
            let (_tmp, root) = vault_with_rows(&[drive.path()], 2);
            lock_with(&root, b"oldest");
            let oldest = [list_backups(&root, "notes").unwrap().remove(0).key];
            use_always(&root, DEFAULT_CHOICE);
            let target = data_folder(&root);
            lock_with(&root, b"older");
            let older = rotating_zips(&target);
            lock_with(&root, b"newer");
            let mut expected = rotating_zips(&target);
            expected.retain(|name| !older.contains(name));
            let move_it = || move_backups(&root, "notes", &oldest, &target, &test_job_id());
            if copied {
                with_other_drives(move_it).unwrap();
            } else {
                move_it().unwrap();
            }
            let before = rotating_zips(&target);
            lock_with(&root, b"newest");
            let left = rotating_zips(&target);
            expected.extend(left.iter().filter(|&name| !before.contains(name)).cloned());
            assert_eq!(left, expected, "copied: {copied}");
        }
    }

    /// The name of an unfinished zip that could not be removed is taken: the
    /// move lands beside it.
    #[test]
    fn a_move_lands_beside_an_unfinished_zip_that_stays() {
        for copied in [false, true] {
            let drive = tempfile::tempdir().unwrap();
            let (_tmp, root) = vault_with_rows(&[], 5);
            let source = close_backup(&root).path;
            app_backup_row(&root, drive.path());
            let target = drive.path().join("upriv-backups").join("notes");
            let rotating = zips_dir(&target, false);
            crate::host_fs::create_dir_all(&rotating).unwrap();
            let name = source.file_name().unwrap().to_str().unwrap();
            let partial = rotating.join(format!("{name}.partial"));
            crate::host_fs::write(&partial, b"another device writes this").unwrap();
            let key = [list_backups(&root, "notes").unwrap().remove(0).key];
            let move_it = || move_backups(&root, "notes", &key, &target, &test_job_id());
            if copied {
                with_other_drives(move_it).unwrap();
            } else {
                move_it().unwrap();
            }
            assert!(partial.host_is_file());
            let left = zips_in(&rotating);
            assert_eq!(left.len(), 1);
            assert_ne!(left[0], name);
        }
    }

    /// Windows gives a file that takes a name another file just left that
    /// file's creation time.
    #[test]
    fn a_backup_moved_away_comes_back_right_after() {
        let drive = exact_tempdir();
        let (_tmp, root) = vault_with_rows(&[], 5);
        let source = close_backup(&root).path;
        app_backup_row(&root, drive.path());
        let there = drive.path().join("upriv-backups").join("notes");
        let original = std::fs::read(&source).unwrap();
        for (copied, target) in [
            (true, &there),
            (true, &data_folder(&root)),
            (true, &there),
            (false, &data_folder(&root)),
            (false, &there),
        ] {
            let key = [list_backups(&root, "notes").unwrap().remove(0).key];
            let move_it = || move_backups(&root, "notes", &key, target, &test_job_id());
            if copied {
                with_other_drives(move_it).unwrap();
            } else {
                move_it().unwrap();
            }
            let moved = list_backups(&root, "notes").unwrap();
            assert_eq!(moved.len(), 1);
            assert_eq!(
                moved[0].path.parent().unwrap().parent(),
                Some(target.as_path())
            );
            assert_eq!(std::fs::read(&moved[0].path).unwrap(), original);
        }
    }

    #[cfg(unix)]
    #[test]
    fn moving_to_default_flushes_the_data_folder_before_the_source() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        let source = close_backup(&root).path;
        let target = data_folder(&root);
        let key = list_backups(&root, "notes").unwrap().remove(0).key;
        crate::paths::take_name_flushes();
        crate::paths::fail_next_name_flush_of(root.root());
        let moved =
            with_other_drives(|| move_backups(&root, "notes", &[key], &target, &test_job_id()));
        assert!(moved.is_err());
        assert!(source.host_exists());
        let mut flushed = crate::paths::take_name_flushes();
        flushed.sort();
        assert_eq!(
            flushed,
            [
                root.root().to_owned(),
                root.backups_folder(),
                target.clone(),
                target.join("rotating"),
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_backups_folder_hides_backups_and_refuses_a_previously_listed_key() {
        let (_tmp, root) = vault_with_rows(&[], 5);
        close_backup(&root);
        save_backup_now(&root, "notes", &test_job_id()).unwrap();
        let entries = list_backups(&root, "notes").unwrap();
        assert_eq!(entries.len(), 2);
        let upriv_folder = root.backups_folder();
        let other = root.root().join("elsewhere");
        std::fs::rename(&upriv_folder, &other).unwrap();
        std::os::unix::fs::symlink(&other, &upriv_folder).unwrap();
        assert!(list_backups(&root, "notes").unwrap().is_empty());
        for entry in entries {
            assert!(locate_backup_zip(&root, "notes", &entry.key).is_err());
        }
        assert!(matches!(
            carry_backups(&root, "notes", crate::BackupScope::AvailableAll),
            Err(UprivError::BackupUnavailable(FolderState::Refused))
        ));
        std::fs::remove_file(&upriv_folder).unwrap();
        std::fs::rename(other, upriv_folder).unwrap();
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn one_unreadable_zip_blocks_export_without_forgetting_the_backup() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let (_tmp, root) = vault_with_rows(&[], 5);
        let first = close_backup(&root);
        save_backup_now(&root, "notes", &test_job_id()).unwrap();
        let dir = first.path.parent().unwrap();
        std::fs::write(dir.join("unrelated.zip"), b"not a backup").unwrap();
        std::fs::set_permissions(&first.path, std::fs::Permissions::from_mode(0o000)).unwrap();
        // The folder still answers: its readable backup stays listed, and the
        // window counts the one that did not read.
        let listing = backup_listing(&root, "notes").unwrap();
        assert_eq!(listing.sections[0].status, FolderState::Ok);
        assert_eq!(listing.sections[0].unreadable_count, 1);
        assert_eq!(listing.sections[0].entries.len(), 1);
        let preview = backup_preview(&root, "notes").unwrap();
        assert_eq!(preview[0].availability, ExportAvailability::Refused);
        for scope in [crate::BackupScope::All, crate::BackupScope::AvailableAll] {
            assert!(matches!(
                carry_backups(&root, "notes", scope),
                Err(UprivError::BackupUnavailable(FolderState::Refused))
            ));
        }
        let saved = load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(saved.backups_written.len(), 2);
        std::fs::set_permissions(&first.path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let (_guard, items) = carry_backups(&root, "notes", crate::BackupScope::All).unwrap();
        assert_eq!(items.len(), 2);
    }

    #[test]
    fn a_partial_listing_blocks_both_preview_and_export_even_with_consent() {
        let (_tmp, root) = vault_with_rows(&[], 5);
        let backup = close_backup(&root);
        let dir = backups_of(&backup.path).unwrap();
        let saves = dir.join("saves");
        if saves.exists() {
            std::fs::remove_dir(&saves).unwrap();
        }
        std::fs::write(&saves, b"not a directory").unwrap();
        let preview = backup_preview(&root, "notes").unwrap();
        let row = preview.iter().find(|row| row.path == dir).unwrap();
        assert_eq!(row.count, 1);
        assert_eq!(row.availability, ExportAvailability::Refused);
        for scope in [crate::BackupScope::All, crate::BackupScope::AvailableAll] {
            assert!(matches!(
                carry_backups(&root, "notes", scope),
                Err(UprivError::BackupUnavailable(FolderState::Refused))
            ));
        }
        std::fs::remove_file(&saves).unwrap();
        assert!(carry_backups(&root, "notes", crate::BackupScope::All).is_ok());
    }

    #[test]
    fn moving_a_batch_keeps_both_tiers_and_never_overwrites() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        let written = close_backup(&root);
        save_backup_now(&root, "notes", &test_job_id()).unwrap();
        let target = data_folder(&root);
        let rotating = zips_dir(&target, false);
        crate::host_fs::create_dir_all(&rotating).unwrap();
        let taken = rotating.join(written.path.file_name().unwrap());
        crate::host_fs::write(&taken, b"keep").unwrap();
        let keys: Vec<_> = list_backups(&root, "notes")
            .unwrap()
            .into_iter()
            .map(|item| item.key)
            .collect();
        assert_eq!(keys.len(), 2);
        let stopped = test_job_id();
        crate::session::stop_job(&stopped).unwrap();
        assert!(matches!(
            move_backups(&root, "notes", &keys, &target, &stopped),
            Err(UprivError::JobStopped)
        ));
        assert!(written.path.host_exists());
        assert!(move_backups(&root, "notes", &keys, drive.path(), &test_job_id()).is_err());
        move_backups(&root, "notes", &keys, &target, &test_job_id()).unwrap();
        assert_eq!(crate::host_fs::read(taken).unwrap(), b"keep");
        assert!(!written.path.host_exists());
        let moved = list_backups(&root, "notes").unwrap();
        assert_eq!(moved.len(), 2);
        assert!(moved.iter().all(|item| item.path.starts_with(&target)));
        assert!(moved
            .iter()
            .all(|item| unnamed_stamp(&item.file_name).is_some()));
        assert_eq!(moved.iter().filter(|item| item.saved).count(), 1);
    }

    #[test]
    fn data_folder_export_collects_same_named_backups_in_saves() {
        let _guard = crate::test_support::data_folder_job_lock();
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        let written = close_backup(&root);
        let data = zips_dir(&data_folder(&root), false);
        crate::host_fs::create_dir_all(&data).unwrap();
        crate::host_fs::copy(&written.path, data.join(written.path.file_name().unwrap())).unwrap();
        let out = tempfile::tempdir().unwrap();
        use crate::BackupScope;
        for (backups, count) in [
            (BackupScope::None, 0),
            (BackupScope::InUse, 1),
            (BackupScope::All, 2),
        ] {
            let export = crate::vault::export_data_folder_at(
                &root,
                false,
                out.path(),
                &format!("copy-{count}"),
                crate::vault::DataFolderExportInclude {
                    backups,
                    logs: false,
                },
                &test_job_id(),
            )
            .unwrap();
            let files: HashSet<_> = zip_entry_names(&export.path)
                .into_iter()
                .filter(|n| n.ends_with(".zip"))
                .collect();
            assert_eq!(files.len(), count);
            assert!(files
                .iter()
                .all(|n| n.contains("/Upriv/upriv-backups/notes/saves/")));
        }
    }

    #[test]
    fn store_export_scope_selects_the_active_folder() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        let written = close_backup(&root);
        let name = written.path.file_name().unwrap().to_owned();
        let data = zips_dir(&data_folder(&root), false);
        crate::host_fs::create_dir_all(&data).unwrap();
        crate::host_fs::copy(&written.path, data.join(&name)).unwrap();
        use crate::BackupScope;
        for (scope, count) in [(BackupScope::InUse, 1), (BackupScope::All, 2)] {
            let (_guard, items) = carry_backups(&root, "notes", scope).unwrap();
            assert_eq!(items.len(), count);
            assert!(items.iter().any(|item| item.path == written.path));
        }
    }

    #[test]
    fn a_bundle_tells_apart_zips_with_one_name_in_two_folders() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        let written = close_backup(&root);
        let name = written.path.file_name().unwrap().to_owned();
        let data = zips_dir(&data_folder(&root), false);
        crate::host_fs::create_dir_all(&data).unwrap();
        crate::host_fs::copy(&written.path, data.join(&name)).unwrap();
        let out = tempfile::tempdir().unwrap();
        let name = name.to_string_lossy().into_owned();
        let bundle = export_backups(
            &root,
            "notes",
            &[
                format!("data/rotating/{name}"),
                format!("{}/rotating/{name}", written.folder),
            ],
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let expected_name = format!("{}-backup.zip", name.strip_suffix(".zip").unwrap());
        assert_eq!(
            zip_entry_names(&bundle.path),
            vec![
                "notes-backups/".to_string(),
                format!("notes-backups/{expected_name}"),
                format!("notes-backups/{}-{expected_name}", written.folder),
            ]
        );
    }

    #[test]
    fn delete_with_the_switch_on_removes_what_the_vault_wrote_in_every_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first");
        let second = tmp.path().join("second");
        crate::host_fs::create_dir_all(&first).unwrap();
        crate::host_fs::create_dir_all(&second).unwrap();
        let (_keep, root) = vault_with_rows(&[&first, &second], 1);
        close_backup(&root);
        use_always(&root, Choice::Row(2));
        close_backup(&root);
        let theirs = second.join("upriv-backups/notes").join("my-file.txt");
        crate::host_fs::write(&theirs, b"kept").unwrap();

        let outcome = delete_notes(&root, true).unwrap();
        assert!(!first.join("upriv-backups/notes").host_exists());
        assert_eq!(
            rotating_zips(&second.join("upriv-backups/notes")),
            Vec::<String>::new()
        );
        assert!(
            theirs.host_is_file(),
            "a person's own file keeps its folder"
        );
        assert!(outcome.folders.is_empty());
        assert_eq!(outcome.outside, crate::vault::OutsideBackups::Removed);
    }

    #[test]
    fn delete_with_the_switch_off_leaves_every_folder_alone() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let written = close_backup(&root);
        let outcome = delete_notes(&root, false).unwrap();
        assert_eq!(outcome.outside, crate::vault::OutsideBackups::Kept);
        assert!(written.path.host_is_file());
    }

    #[test]
    fn delete_keeps_the_zips_of_a_folder_that_cannot_be_reached() {
        let tmp = tempfile::tempdir().unwrap();
        let drive = tmp.path().join("drive");
        crate::host_fs::create_dir_all(&drive).unwrap();
        let (_keep, root) = vault_with_rows(&[&drive], 1);
        close_backup(&root);
        crate::host_fs::replace_unflushed(&drive, tmp.path().join("away")).unwrap();
        let outcome = delete_notes(&root, true).unwrap();
        assert_eq!(outcome.outside, crate::vault::OutsideBackups::Failed);
        assert!(tmp
            .path()
            .join("away")
            .join("upriv-backups/notes")
            .host_is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn a_vault_delete_erases_every_zip_whose_delete_did_not_finish_with_its_own_mode() {
        for outside in [false, true] {
            let drive = tempfile::tempdir().unwrap();
            let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
            crate::vault::wipe::overwrite_with_zeros();
            let first = close_backup(&root);
            let second = close_backup(&root);
            let aside = cut_off_backup_delete(&root, &first, DeleteMode::None, true);
            let not_yet = cut_off_backup_delete(&root, &second, DeleteMode::None, false);
            let listed = crate::vault::vault_list_item(&root, "notes").unwrap();
            assert!(!listed.outside_backups, "a zip being deleted is no backup");
            let links: Vec<crate::test_support::KeptFile> = [&aside, &not_yet]
                .iter()
                .map(|file| crate::test_support::keep_file(file))
                .collect();

            let outcome = delete_notes_in(&root, outside, DeleteMode::All).unwrap();
            assert_eq!(outcome.outside, crate::vault::OutsideBackups::Removed);
            assert!(outcome.folders.is_empty());
            assert!(!drive.path().join("upriv-backups/notes").host_exists());
            for link in links {
                let left = link.read();
                assert!(left.iter().all(|byte| *byte == 0), "the delete's own mode");
            }
        }
    }

    #[test]
    fn a_zip_whose_delete_did_not_finish_stays_in_a_folder_that_does_not_answer() {
        let tmp = exact_tempdir();
        let drive = tmp.path().join("drive");
        crate::host_fs::create_dir_all(&drive).unwrap();
        let (_keep, root) = vault_with_rows(&[&drive], 1);
        let written = close_backup(&root);
        cut_off_backup_delete(&root, &written, DeleteMode::Keys, true);
        crate::host_fs::replace_unflushed(&drive, tmp.path().join("away")).unwrap();

        let outcome = delete_notes_in(&root, false, DeleteMode::Keys).unwrap();
        assert_eq!(outcome.outside, crate::vault::OutsideBackups::Failed);
        assert_eq!(outcome.folders, vec![drive.join("upriv-backups/notes")]);
        let away = tmp.path().join("away/upriv-backups/notes/rotating");
        assert!(away
            .join(format!("{}-notes.zip{SET_ASIDE_SUFFIX}", written.stamp))
            .host_is_file());
    }

    #[test]
    fn with_the_switch_off_the_written_zips_stay_and_the_unfinished_ones_go() {
        let tmp = exact_tempdir();
        let first = tmp.path().join("first");
        let second = tmp.path().join("second");
        crate::host_fs::create_dir_all(&first).unwrap();
        crate::host_fs::create_dir_all(&second).unwrap();
        let (_keep, root) = vault_with_rows(&[&first, &second], 1);
        let kept = close_backup(&root);
        use_always(&root, Choice::Row(2));
        let unfinished = close_backup(&root);
        cut_off_backup_delete(&root, &unfinished, DeleteMode::Keys, true);

        let outcome = delete_notes_in(&root, false, DeleteMode::Keys).unwrap();
        assert_eq!(outcome.outside, crate::vault::OutsideBackups::Kept);
        assert_eq!(outcome.folders, vec![first.join("upriv-backups/notes")]);
        assert!(kept.path.host_is_file());
        assert!(!second.join("upriv-backups/notes").host_exists());
    }

    #[test]
    fn the_list_shows_outside_backups_only_once_one_is_written() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let listed = |root: &DataFolder| crate::vault::vault_list_item(root, "notes").unwrap();
        assert!(!listed(&root).outside_backups);
        close_backup(&root);
        assert!(listed(&root).outside_backups);
    }

    #[test]
    fn a_completed_backup_does_not_authorize_removing_same_named_partials() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        let written = close_backup(&root);
        let dir = drive.path().join("upriv-backups/notes");
        let name = format!("{}-notes.zip", written.stamp);
        let listed = dir.join("rotating").join(format!("{name}.partial"));
        let listed_in_saves = dir.join("saves").join(format!("{name}.partial"));
        let theirs = dir.join("rotating/20000101000000-notes.zip.partial");
        crate::host_fs::create_dir_all(dir.join("saves")).unwrap();
        for file in [&listed, &listed_in_saves, &theirs] {
            crate::host_fs::write(file, b"unfinished").unwrap();
        }

        let vault_dir = root.vault_dir("notes").unwrap();
        discard_listed_partials(
            &vault_dir,
            &dir,
            written.folder_file.as_ref().map(|file| file.id.as_str()),
        );

        assert!(listed.host_is_file());
        assert!(listed_in_saves.host_is_file());
        assert!(theirs.host_is_file(), "a partial it did not list stays");
        assert!(written.path.host_is_file());
    }

    #[test]
    fn a_stamp_in_use_anywhere_moves_to_the_next_free_second() {
        let dir = tempfile::tempdir().unwrap();
        let backups = dir.path();
        let [rotating, saves] = zips_dirs(backups).map(|(dir, _)| dir);
        for dir in [&rotating, &saves] {
            crate::host_fs::create_dir_all(dir).unwrap();
        }
        crate::host_fs::write(rotating.join("20260101000000-notes.zip"), b"zip").unwrap();
        crate::host_fs::write(saves.join("20260101000001-notes.zip"), b"zip").unwrap();
        // A zip set aside for its delete keeps its name taken.
        crate::host_fs::write(
            rotating.join(set_aside_name("20260101000003-notes.zip")),
            b"zip",
        )
        .unwrap();
        let listed = HashSet::from(["20260101000002".to_string()]);

        assert_eq!(
            unused_backup_stamp(backups, &listed, "20260101000000".into()).unwrap(),
            "20260101000004"
        );
    }

    /// The next second is a time, so the `upriv-backup.json` of a zip
    /// written at it reads.
    #[test]
    fn the_next_stamp_is_the_next_second() {
        assert_eq!(next_stamp("20261208021359"), "20261208021400");
        assert_eq!(next_stamp("20261231235959"), "20270101000000");
        let dir = tempfile::tempdir().unwrap();
        let rotating = zips_dir(dir.path(), false);
        crate::host_fs::create_dir_all(&rotating).unwrap();
        crate::host_fs::write(rotating.join("20261208021359-notes.zip"), b"zip").unwrap();
        let stamp = unused_backup_stamp(dir.path(), &HashSet::new(), "20261208021359".into());
        assert_eq!(stamp.unwrap(), "20261208021400");
        let bytes = super::super::backup_meta::backup_meta_bytes(&next_stamp("20261208235959"));
        assert_eq!(
            super::super::backup_meta::parse_backup_meta(&bytes)
                .unwrap()
                .as_deref(),
            Some("20261209000000")
        );
    }

    /// `notes`, whose closes keep their last zip and whose Overwriting mode
    /// is `mode`, holding a file of a few pieces, closed with its positions
    /// list. Overwrites on this thread write zeros.
    #[cfg(unix)]
    fn rotating(mode: DeleteMode) -> (tempfile::TempDir, DataFolder) {
        crate::vault::wipe::overwrite_with_zeros();
        let (tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.keep_last = 1;
        settings.security.overwrite = mode;
        create_vault(&root, settings, PASSWORD, FAST_KDF).unwrap();
        open_vault(&root, "notes", PASSWORD).unwrap();
        let file = crate::test_support::patterned(3 * u64::from(crate::store::CHUNK_SIZE), 6);
        crate::vault::fs_write_file(&root, "notes", "/a.bin", &file).unwrap();
        close_vault(&root, "notes").unwrap();
        (tmp, root)
    }

    /// An open read handle for the zip `written`, with its bytes now.
    #[cfg(unix)]
    fn linked_zip(
        written: &WrittenBackup,
        _dir: &Path,
    ) -> (crate::test_support::KeptFile, Vec<u8>) {
        let link = crate::test_support::keep_file(&written.path);
        let bytes = link.read();
        (link, bytes)
    }

    /// `before`, the bytes of the zip at `zip`, once what opens it is zeros.
    #[cfg(unix)]
    fn keys_zeroed(zip: &Path, before: &[u8]) -> Vec<u8> {
        let mut after = before.to_vec();
        for (start, len) in super::super::zip_io::store_zip_ranges(zip).unwrap() {
            after[start as usize..(start + len) as usize].fill(0);
        }
        assert_ne!(after, vec![0; before.len()], "the bodies stay");
        after
    }

    fn written_key(written: &WrittenBackup) -> String {
        entry_key(
            &written.folder,
            false,
            written.path.file_name().unwrap().to_str().unwrap(),
        )
    }

    /// Rotation erases the zip it takes away by the vault's mode, with no
    /// password: Don't overwrite removes it, Overwrite the keys reaches what
    /// opens it by its own positions list, Overwrite everything every byte.
    #[cfg(unix)]
    #[test]
    fn rotation_erases_the_old_zip_by_the_vault_s_mode() {
        for mode in [DeleteMode::None, DeleteMode::Keys, DeleteMode::All] {
            let (tmp, root) = rotating(mode);
            let oldest = close_backup(&root);
            let (link, before) = linked_zip(&oldest, &tmp.path().join("links"));
            let expected = match mode {
                DeleteMode::None => before.clone(),
                DeleteMode::Keys => keys_zeroed(&oldest.path, &before),
                DeleteMode::All => vec![0; before.len()],
            };
            let newest = close_backup(&root);
            assert!(!oldest.path.host_exists(), "{mode:?}");
            assert!(newest.path.host_is_file());
            assert_eq!(link.read(), expected, "{mode:?}");
            let saved = load_vault_persistence(root.vault_dir("notes").unwrap())
                .unwrap()
                .unwrap();
            assert!(saved.backups_deleting.is_empty());
            assert_eq!(saved.backups_written.len(), 1);
        }
    }

    /// A zip whose positions list is missing, or was written for another
    /// index, goes whole in Overwrite the keys.
    #[cfg(unix)]
    #[test]
    fn rotation_overwrites_whole_a_zip_with_no_list_for_its_index() {
        for stale in [false, true] {
            let (tmp, root) = rotating(DeleteMode::Keys);
            let list = root
                .vault_store_dir("notes")
                .unwrap()
                .join(crate::paths::POSITIONS_FILE_NAME);
            if stale {
                let bytes = crate::host_fs::read(&list).unwrap();
                let mut read: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                read["index"] = serde_json::json!(crate::store::index_file_hash(b"other"));
                crate::host_fs::write(&list, serde_json::to_vec(&read).unwrap()).unwrap();
            } else {
                crate::host_fs::remove_file(&list).unwrap();
            }
            let oldest = close_backup(&root);
            assert!(super::super::zip_io::store_zip_ranges(&oldest.path).is_none());
            let (link, _) = linked_zip(&oldest, &tmp.path().join("links"));
            close_backup(&root);
            assert!(!oldest.path.host_exists());
            let after = link.read();
            assert!(after.iter().all(|byte| *byte == 0), "stale: {stale}");
        }
    }

    /// Overwrite everything reaches what opens the zip it rotates away
    /// before any other byte. A stop (the close's Close now) or a crash after
    /// that leaves the zip set aside, never listed as a backup and never read
    /// by a backup export, and the next close's rotation finishes it.
    #[cfg(unix)]
    #[test]
    fn a_rotation_stopped_or_cut_leaves_its_zip_aside_for_the_next_close() {
        for crash in [false, true] {
            let (tmp, root) = rotating(DeleteMode::All);
            let oldest = close_backup(&root);
            let (link, before) = linked_zip(&oldest, &tmp.path().join("links"));
            let first_pass = keys_zeroed(&oldest.path, &before);
            let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let stopping = std::sync::Arc::clone(&stop);
            let seen = link.clone();
            super::super::erase::after_first_pass(move || {
                assert_eq!(seen.read(), first_pass);
                if !crash {
                    stopping.store(true, std::sync::atomic::Ordering::Relaxed);
                }
                crash
            });
            close_backup_zip(&root, "notes", &Job::stopped_by(stop)).unwrap();
            let name = oldest.path.file_name().unwrap().to_str().unwrap();
            let aside = oldest.path.with_file_name(set_aside_name(name));
            assert!(aside.host_is_file(), "crash: {crash}");
            assert!(!list_backups(&root, "notes")
                .unwrap()
                .iter()
                .any(|entry| entry.file_name == name));
            let deleting: Vec<String> = backup_listing(&root, "notes")
                .unwrap()
                .sections
                .into_iter()
                .flat_map(|section| section.deleting)
                .map(|row| row.file_name)
                .collect();
            assert_eq!(deleting, [name]);
            let out = tempfile::tempdir().unwrap();
            assert!(matches!(
                export_backups(
                    &root,
                    "notes",
                    &[written_key(&oldest)],
                    out.path(),
                    &test_job_id()
                ),
                Err(UprivError::VaultPathNotFound(_))
            ));

            close_backup(&root);
            assert!(!aside.host_exists());
            let after = link.read();
            assert!(after.iter().all(|byte| *byte == 0), "crash: {crash}");
            let saved = load_vault_persistence(root.vault_dir("notes").unwrap())
                .unwrap()
                .unwrap();
            assert!(saved.backups_deleting.is_empty());
        }
    }

    /// A `persistence.json` edited by hand names files outside every backup
    /// folder: an absolute name in the data folder's records, and a folder
    /// that is no backup folder. Neither rotation at a close nor Delete vault
    /// with its outside backups touches them.
    #[test]
    fn records_naming_files_outside_the_backup_folders_reach_none() {
        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("secret.txt");
        let zip_named = outside.path().join("20260101000000-notes.zip");
        crate::host_fs::write(&secret, b"keep me").unwrap();
        crate::host_fs::write(&zip_named, b"keep me too").unwrap();
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.keep_last = 1;
        create_vault(&root, settings, PASSWORD, FAST_KDF).unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let craft = || {
            let mut saved = load_vault_persistence(&vault_dir).unwrap().unwrap();
            saved
                .backup_folders
                .push(super::super::persistence::BackupFolderRef {
                    reference: "f7".into(),
                    device: "desk".into(),
                    system: DeviceSystem::current(),
                    path: outside.path().to_string_lossy().into_owned(),
                    id: None,
                });
            saved.backups_written.push(WrittenZip {
                written_at: "2026-01-01T00:00:00.000Z".into(),
                pending: None,
                name: "20260101000000-notes.zip".into(),
                folder: "f7".into(),
                index_hash: None,
                damaged: Vec::new(),
            });
            for (name, folder) in [
                (secret.to_string_lossy().into_owned(), DEFAULT_FOLDER_REF),
                ("20260101000000-notes.zip".to_string(), "f7"),
            ] {
                saved.backups_deleting.push(DeletingZip {
                    written_at: None,
                    name,
                    folder: folder.into(),
                    saved: false,
                    overwrite: DeleteMode::All,
                });
            }
            super::super::persistence::save_vault_persistence(&vault_dir, &saved).unwrap();
        };
        let untouched = || {
            assert_eq!(crate::host_fs::read(&secret).unwrap(), b"keep me");
            assert_eq!(crate::host_fs::read(&zip_named).unwrap(), b"keep me too");
        };

        close_backup(&root);
        craft();
        close_backup(&root);
        close_backup(&root);
        untouched();

        craft();
        delete_notes_in(&root, true, DeleteMode::All).unwrap();
        assert!(!vault_dir.host_exists());
        untouched();
        assert!(outside.path().host_is_dir());
    }

    /// A delete of the Backups window cut short in the folder in use is
    /// finished by the next close's rotation, in the mode it began with.
    #[cfg(unix)]
    #[test]
    fn rotation_finishes_a_delete_cut_short_in_its_own_mode() {
        let (tmp, root) = rotating(DeleteMode::None);
        let first = close_backup(&root);
        let (link, _) = linked_zip(&first, &tmp.path().join("links"));
        let aside = cut_off_backup_delete(&root, &first, DeleteMode::All, true);
        close_backup(&root);
        assert!(!aside.host_exists());
        let after = link.read();
        assert!(after.iter().all(|byte| *byte == 0));
        let saved = load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .unwrap();
        assert!(saved.backups_deleting.is_empty());
    }

    /// Each zip's effort is weighed against the vault's: less memory or fewer
    /// passes is weaker, a mix of more and less is weaker too, and more of one
    /// with less of neither is stronger.
    #[test]
    fn backup_entry_reports_weaker_and_stronger_unlock_against_the_vault() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(&root, sample_settings("notes", "Notes"), PASSWORD, FAST_KDF).unwrap();
        open_vault(&root, "notes", PASSWORD).unwrap();
        crate::vault::fs_write_file(&root, "notes", "/doc.txt", b"secret content").unwrap();
        close_vault(&root, "notes").unwrap();
        let change = |cost: KdfCost| {
            crate::vault::change_vault_kdf(&root, "notes", PASSWORD, cost, &test_job_id()).unwrap();
        };
        let marks = |key: &str| {
            let entry = list_backups(&root, "notes")
                .unwrap()
                .into_iter()
                .find(|entry| entry.key == key)
                .unwrap();
            (entry.weaker_unlock, entry.stronger_unlock)
        };

        let at_fast = list_backups(&root, "notes").unwrap().remove(0).key;
        assert_eq!(marks(&at_fast), (false, false));

        // More memory: the backup from before has less of it.
        change(OTHER_KDF);
        let at_other = save_backup_now(&root, "notes", &test_job_id())
            .unwrap()
            .entry
            .key;
        assert_eq!(marks(&at_other), (false, false));
        assert_eq!(marks(&at_fast), (true, false), "less memory");

        // Less memory with more passes: a backup with fewer passes is weaker,
        // and so is one with more memory and fewer passes.
        change(KdfCost::new(FAST_KDF.memory_mib(), FAST_KDF.passes() + 1).unwrap());
        assert_eq!(marks(&at_fast), (true, false), "fewer passes");
        assert_eq!(marks(&at_other), (true, false), "a mix");

        // Back to the first effort: the backup with more memory and the same
        // passes is stronger.
        change(FAST_KDF);
        assert_eq!(marks(&at_fast), (false, false));
        assert_eq!(marks(&at_other), (false, true), "more memory");
    }

    #[test]
    fn backup_entry_reports_vault_id_from_inside_each_zip_across_renames() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(&root, sample_settings("notes", "Notes"), PASSWORD, FAST_KDF).unwrap();
        open_vault(&root, "notes", PASSWORD).unwrap();
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"v1").unwrap();
        close_vault(&root, "notes").unwrap();

        let original = list_backups(&root, "notes").unwrap().remove(0);
        assert_eq!(original.vault_id, "notes");

        crate::vault::rename_vault(&root, "notes", "Journal").unwrap();
        let after_rename = save_backup_now(&root, "journal", &test_job_id()).unwrap();
        assert_eq!(after_rename.entry.vault_id, "journal");

        let listed = list_backups(&root, "journal").unwrap();
        let old_in_list = listed
            .iter()
            .find(|e| e.file_name == original.file_name)
            .unwrap();
        let new_in_list = listed
            .iter()
            .find(|e| e.file_name == after_rename.entry.file_name)
            .unwrap();
        assert_eq!(old_in_list.vault_id, "notes");
        assert_eq!(new_in_list.vault_id, "journal");
    }

    #[test]
    fn named_backup_exports_under_its_backup_name_with_its_vault_id_folder() {
        let (_tmp, root, first, second) = vault_with_two_backups();
        let renamed_first = rename_backup(&root, "notes", &first, "Before trip").unwrap();
        let renamed_second = rename_backup(&root, "notes", &second, "Before trip").unwrap();
        // The name is the file's, so a name taken in that folder takes a number.
        assert_eq!(renamed_second.file_name, "Before trip_2.zip");
        assert_eq!(renamed_second.name, "Before trip_2");
        // Rename the vault so the exported backup proves it uses its own internal id ("notes").
        crate::vault::rename_vault(&root, "notes", "Journal").unwrap();

        let out = tempfile::tempdir().unwrap();
        let exported = export_backups(
            &root,
            "journal",
            std::slice::from_ref(&renamed_first.key),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(exported.path, out.path().join("Before trip-backup.zip"));
        let names = zip_entry_names(&exported.path);
        assert!(names.contains(&"Before trip-backup/".to_string()));
        assert!(names.contains(&"Before trip-backup/notes/".to_string()));
        assert!(names.contains(&"Before trip-backup/notes/store/header/vault.header".to_string()));

        let collision = export_backups(
            &root,
            "journal",
            std::slice::from_ref(&renamed_first.key),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(collision.path, out.path().join("Before trip-backup_2.zip"));
        let collision_names = zip_entry_names(&collision.path);
        assert!(collision_names.contains(&"Before trip-backup_2/notes/".to_string()));

        // A bundle holds each under its own name.
        let bundle = export_backups(
            &root,
            "journal",
            &[renamed_first.key.clone(), renamed_second.key.clone()],
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(bundle.path, out.path().join("journal-backups.zip"));
        assert_eq!(
            zip_entry_names(&bundle.path),
            vec![
                "journal-backups/".to_string(),
                "journal-backups/Before trip-backup.zip".to_string(),
                "journal-backups/Before trip_2-backup.zip".to_string(),
            ]
        );

        // A backup name containing `..` inside its label (e.g. `Jan..Feb`) is a
        // valid single file segment and exports in a multi-backup bundle too.
        let dotted = rename_backup(&root, "journal", &renamed_second.key, "Jan..Feb").unwrap();
        let dotted_bundle = export_backups(
            &root,
            "journal",
            &[renamed_first.key, dotted.key],
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(
            zip_entry_names(&dotted_bundle.path),
            vec![
                "journal-backups_2/".to_string(),
                "journal-backups_2/Before trip-backup.zip".to_string(),
                "journal-backups_2/Jan..Feb-backup.zip".to_string(),
            ]
        );
    }

    #[test]
    fn backup_entry_marks_backups_from_a_different_password_generation() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(&root, sample_settings("notes", "Notes"), PASSWORD, FAST_KDF).unwrap();
        open_vault(&root, "notes", PASSWORD).unwrap();
        crate::vault::fs_write_file(&root, "notes", "/secret.txt", b"payload").unwrap();
        close_vault(&root, "notes").unwrap();

        let before = list_backups(&root, "notes").unwrap().remove(0);
        assert!(!before.different_password);

        // Changing the unlock effort alone keeps the same password generation.
        crate::vault::change_vault_kdf(&root, "notes", PASSWORD, OTHER_KDF, &test_job_id())
            .unwrap();
        let after_effort = list_backups(&root, "notes").unwrap().remove(0);
        assert!(after_effort.weaker_unlock);
        assert!(!after_effort.different_password);

        // Changing the password advances `since`: earlier backups and Back up first are marked.
        let changed = crate::vault::change_vault_password(
            &root,
            "notes",
            PASSWORD,
            b"new-password-ok",
            true,
            &test_job_id(),
        )
        .unwrap();
        let back_up_first_name = changed.backup.expect("Back up first save written");
        let after_pw_save = save_backup_now(&root, "notes", &test_job_id()).unwrap();
        assert!(!after_pw_save.entry.different_password);

        let listed = list_backups(&root, "notes").unwrap();
        let old_entry = listed.iter().find(|e| e.key == before.key).unwrap();
        let pre_change_save = listed
            .iter()
            .find(|e| e.file_name == back_up_first_name)
            .unwrap();
        let post_change_save = listed
            .iter()
            .find(|e| e.key == after_pw_save.entry.key)
            .unwrap();
        assert!(old_entry.different_password);
        assert!(old_entry.weaker_unlock);
        assert!(pre_change_save.different_password);
        assert!(!pre_change_save.weaker_unlock);
        assert!(!post_change_save.different_password);

        // Renaming an earlier-password backup preserves its different_password flag.
        let renamed = rename_backup(&root, "notes", &before.key, "Old snapshot").unwrap();
        assert!(renamed.different_password);
    }

    mod follow;

    mod lost_data {
        use super::*;
        use crate::vault::{close_vault, fs_write_file, open_vault, update_blobs};
        use std::time::{Duration, SystemTime};

        const PW: &[u8] = b"pass-word-ok";

        /// `notes`, keeping one backup in `rotating/`, closed after `a.txt` and
        /// `b.txt` were written: its data folder holds that close's zip.
        fn notes_with_a_backup() -> (tempfile::TempDir, DataFolder) {
            notes_keeping(1)
        }

        /// [`notes_with_a_backup`], keeping `keep_last` backups there.
        fn notes_keeping(keep_last: u32) -> (tempfile::TempDir, DataFolder) {
            let (tmp, root) = data_folder_with(&[]);
            let mut settings = sample_settings("notes", "Notes");
            settings.backup.keep_last = keep_last;
            create_vault(&root, settings, PW, FAST_KDF).unwrap();
            open_vault(&root, "notes", PW).unwrap();
            fs_write_file(&root, "notes", "/a.txt", &[b'a'; 4000]).unwrap();
            fs_write_file(&root, "notes", "/b.txt", b"second").unwrap();
            close_vault(&root, "notes").unwrap();
            (tmp, root)
        }

        fn blob_of(root: &DataFolder, path: &str) -> (String, PathBuf) {
            let store = root.vault_store_dir("notes").unwrap();
            let opened = crate::store::open_store(&store, PW).unwrap();
            let (file_id, _, _) = opened.index.find(path).unwrap().as_file().unwrap();
            let blob = crate::store::blob_path(&store, file_id).unwrap();
            (file_id.to_string(), blob)
        }

        /// Make every blob of `notes` read as last changed two days ago:
        /// written long before its backup.
        fn age_blobs(root: &DataFolder) {
            let then = SystemTime::now() - Duration::from_secs(2 * 24 * 60 * 60);
            let store = root.vault_store_dir("notes").unwrap();
            for (blob, _) in crate::store::list_blobs(&store).unwrap() {
                std::fs::File::options()
                    .write(true)
                    .open(&blob)
                    .unwrap()
                    .set_modified(then)
                    .unwrap();
            }
        }

        /// Flip one byte of the first piece of `blob`, as a drive might.
        fn flip_a_byte(blob: &Path) {
            let mut bytes = std::fs::read(blob).unwrap();
            let at = crate::store::KEY_COPY_LEN as usize + 100;
            bytes[at] ^= 0x01;
            std::fs::write(blob, bytes).unwrap();
        }

        /// Open `notes`, write `c.txt`, and close: a backup and a rotation.
        fn close_with_a_change(root: &DataFolder) -> crate::vault::CloseVaultOutcome {
            open_vault(root, "notes", PW).unwrap();
            fs_write_file(root, "notes", "/c.txt", b"third").unwrap();
            close_vault(root, "notes").unwrap()
        }

        fn rotating_and_saves(root: &DataFolder) -> (usize, usize) {
            let entries = list_backups(root, "notes").unwrap();
            let saved = entries.iter().filter(|entry| entry.saved).count();
            (entries.len() - saved, saved)
        }

        fn changed_blobs(root: &DataFolder) -> Vec<String> {
            load_vault_persistence(root.vault_dir("notes").unwrap())
                .unwrap()
                .unwrap()
                .changed_blobs
        }

        #[test]
        fn a_blob_changed_on_the_disk_keeps_the_older_backup_and_its_file_is_checked() {
            let (_tmp, root) = notes_with_a_backup();
            let (file_id, blob) = blob_of(&root, "a.txt");
            age_blobs(&root);
            flip_a_byte(&blob);
            age_blobs(&root);

            let closed = close_with_a_change(&root);

            assert_eq!(closed.backup_kept, 1);
            assert_eq!(rotating_and_saves(&root), (1, 1), "the older zip is a save");
            assert_eq!(changed_blobs(&root), [file_id]);

            // The pass after the next open reads the file through and marks it.
            open_vault(&root, "notes", PW).unwrap();
            let ended = update_blobs(&root, "notes", &test_job_id()).unwrap();
            assert_eq!(ended.checks, crate::vault::Checks::Done);
            let vault_dir = root.vault_dir("notes").unwrap();
            let marks = crate::session::with_open_session(&vault_dir, |session| {
                Ok([
                    session.index.find("a.txt").unwrap().problem,
                    session.index.find("b.txt").unwrap().problem,
                ])
            })
            .unwrap();
            assert_eq!(marks, [Some(crate::store::FileProblem::Damaged), None]);
            assert!(changed_blobs(&root).is_empty());
            close_vault(&root, "notes").unwrap();
        }

        /// When the older zip was written comes from its
        /// `upriv-backup.json`, so a zip whose name holds no stamp is
        /// weighed the same.
        #[test]
        fn an_older_zip_is_dated_from_inside_whatever_its_name() {
            let (_tmp, root) = notes_with_a_backup();
            let (file_id, blob) = blob_of(&root, "a.txt");
            let rotating = zips_dir(&root.backups_dir("notes").unwrap(), false);
            let older = rotating.join("Trip.zip");
            crate::host_fs::replace_unflushed(rotating.join(&zips_in(&rotating)[0]), &older)
                .unwrap();
            age_blobs(&root);
            flip_a_byte(&blob);
            age_blobs(&root);
            let newest = close_backup(&root);
            let store = root.vault_store_dir("notes").unwrap();

            let known = HashSet::new();
            let lost = crate::vault::lost_data::lost_since(&older, &newest.path, &store, &known)
                .unwrap()
                .unwrap();
            assert_eq!(lost.changed, [file_id]);
            assert!(lost.gone.is_empty());
            // A file that holds no backup is weighed as none.
            let junk = rotating.join("junk.zip");
            crate::host_fs::write(&junk, b"not a backup").unwrap();
            assert_eq!(
                crate::vault::lost_data::lost_since(&junk, &newest.path, &store, &known).unwrap(),
                None
            );
        }

        #[test]
        fn missing_blobs_without_a_valid_positions_list_defer_rotation() {
            let (_tmp, root) = notes_with_a_backup();
            let (_, blob) = blob_of(&root, "a.txt");
            std::fs::remove_file(&blob).unwrap();
            let store = root.vault_store_dir("notes").unwrap();
            std::fs::remove_file(store.join(crate::paths::POSITIONS_FILE_NAME)).unwrap();
            close_backup(&root);
            assert_eq!(rotating_and_saves(&root), (2, 0));
        }

        #[test]
        fn a_blob_gone_from_the_disk_keeps_the_older_backup() {
            let (_tmp, root) = notes_with_a_backup();
            let (_, blob) = blob_of(&root, "a.txt");
            std::fs::remove_file(&blob).unwrap();

            let closed = close_with_a_change(&root);

            assert_eq!(closed.backup_kept, 1);
            assert_eq!(rotating_and_saves(&root), (1, 1));
            assert!(
                changed_blobs(&root).is_empty(),
                "a missing file is marked by the open"
            );
        }

        #[test]
        fn a_file_the_vault_wrote_since_or_a_recent_change_is_no_finding() {
            let (_tmp, root) = notes_with_a_backup();
            age_blobs(&root);
            open_vault(&root, "notes", PW).unwrap();
            fs_write_file(&root, "notes", "/a.txt", b"rewritten").unwrap();
            let closed = close_vault(&root, "notes").unwrap();
            assert_eq!(closed.backup_kept, 0);
            assert_eq!(rotating_and_saves(&root), (1, 0));

            // A change within the last day may be the vault's own on a drive
            // whose clock differs: it is not checked.
            let (_, blob) = blob_of(&root, "b.txt");
            flip_a_byte(&blob);
            let closed = close_with_a_change(&root);
            assert_eq!(closed.backup_kept, 0);
            assert_eq!(rotating_and_saves(&root), (1, 0));
            assert!(changed_blobs(&root).is_empty());
        }

        /// Whether a save of `notes` holds `path` as `bytes`.
        fn a_save_holds(root: &DataFolder, path: &str, bytes: &[u8]) -> bool {
            let saves: Vec<_> = list_backups(root, "notes")
                .unwrap()
                .into_iter()
                .filter(|entry| entry.saved)
                .collect();
            saves.iter().any(|save| {
                let id = format!("from-{}", save.stamp);
                let source = format!("backup:notes/{}", save.key);
                let settings = sample_settings(&id, &id);
                crate::vault::import_store(root, settings, &source, None, false, &test_job_id())
                    .unwrap();
                open_vault(root, &id, PW).unwrap();
                let read = crate::vault::fs_read_file(root, &id, path);
                close_vault(root, &id).unwrap();
                read.is_ok_and(|found| found == bytes)
            })
        }

        /// The disk does not read a part of a file written minutes ago: the
        /// close's zip holds zeros there, so the older zip stays, once. When
        /// the disk reads it again, the next close replaces that zip.
        #[cfg(unix)]
        #[test]
        fn a_part_the_disk_does_not_read_keeps_the_older_backup_whatever_its_age() {
            use crate::host_fs::test_bad_sectors::bad_sector;
            use crate::vault::CloseBackupReason;

            let (_tmp, root) = notes_with_a_backup();
            let (file_id, blob) = blob_of(&root, "a.txt");
            let bad = bad_sector(&blob, crate::store::KEY_COPY_LEN + 10);

            let closed = close_with_a_change(&root);
            assert_eq!(closed.backup_kept, 1);
            assert_eq!(rotating_and_saves(&root), (1, 1));
            assert_eq!(changed_blobs(&root), [file_id]);
            assert!(a_save_holds(&root, "/a.txt", &[b'a'; 4000]));

            // Every zip from here on lacks the same part: none is kept for it.
            for text in [b"fourth", b"fifth!"] {
                open_vault(&root, "notes", PW).unwrap();
                fs_write_file(&root, "notes", "/d.txt", text).unwrap();
                let closed = close_vault(&root, "notes").unwrap();
                assert_eq!(closed.backup_kept, 0);
                assert_eq!(rotating_and_saves(&root), (1, 1));
            }

            drop(bad);
            open_vault(&root, "notes", PW).unwrap();
            update_blobs(&root, "notes", &test_job_id()).unwrap();
            let closed = close_vault(&root, "notes").unwrap();
            assert_eq!(closed.backup_reason, Some(CloseBackupReason::Incomplete));
            assert_eq!(rotating_and_saves(&root), (1, 1));
            open_vault(&root, "notes", PW).unwrap();
            let closed = close_vault(&root, "notes").unwrap();
            assert_eq!(
                closed.backup_reason, None,
                "that zip holds every file whole"
            );
        }

        /// A file the vault itself marks as damaged is known to be damaged in
        /// every zip from then on, however recently it was written.
        #[test]
        fn a_file_marked_damaged_keeps_the_older_backup_once() {
            let (_tmp, root) = notes_with_a_backup();
            let wide = vec![b'w'; 2 * crate::store::CHUNK_SIZE as usize];
            open_vault(&root, "notes", PW).unwrap();
            fs_write_file(&root, "notes", "/wide.bin", &wide).unwrap();
            close_vault(&root, "notes").unwrap();
            let (_, blob) = blob_of(&root, "wide.bin");
            flip_a_byte(&blob);

            open_vault(&root, "notes", PW).unwrap();
            assert!(crate::vault::fs_read_file(&root, "notes", "/wide.bin").is_err());
            let closed = close_vault(&root, "notes").unwrap();
            assert_eq!(closed.backup_kept, 0, "nothing changed, so no zip");
            let closed = close_with_a_change(&root);
            assert_eq!(closed.backup_kept, 1);
            assert_eq!(rotating_and_saves(&root), (1, 1));
            assert!(a_save_holds(&root, "/wide.bin", &wide));

            // The damaged part stays through an edit of another part.
            for text in [b"one", b"two"] {
                open_vault(&root, "notes", PW).unwrap();
                let at = u64::from(crate::store::CHUNK_SIZE);
                crate::vault::fs_write_range(&root, "notes", "/wide.bin", at, text).unwrap();
                let closed = close_vault(&root, "notes").unwrap();
                assert_eq!(closed.backup_kept, 0);
                assert_eq!(rotating_and_saves(&root), (1, 1));
            }
        }

        /// With more zips kept, one that holds the file whole leaves only for
        /// `saves/`, whichever close pushes it out.
        #[test]
        fn a_good_zip_among_several_is_kept_when_its_turn_comes() {
            let (_tmp, root) = notes_keeping(3);
            let (_, blob) = blob_of(&root, "a.txt");
            flip_a_byte(&blob);
            open_vault(&root, "notes", PW).unwrap();
            assert!(crate::vault::fs_read_file(&root, "notes", "/a.txt").is_err());
            close_vault(&root, "notes").unwrap();
            let mut kept = 0;
            for round in 0..5 {
                open_vault(&root, "notes", PW).unwrap();
                fs_write_file(&root, "notes", "/n.txt", format!("{round}").as_bytes()).unwrap();
                kept += close_vault(&root, "notes").unwrap().backup_kept;
            }
            assert_eq!(kept, 1);
            assert_eq!(rotating_and_saves(&root), (3, 1));
            assert!(a_save_holds(&root, "/a.txt", &[b'a'; 4000]));
        }

        /// Keeping an older zip with lost data never removes another zip in
        /// `saves/` that already holds its name: the kept zip takes the next
        /// free stamp and both stay.
        #[test]
        fn keeping_lost_data_with_a_taken_name_in_saves_keeps_both() {
            let (_tmp, root) = notes_with_a_backup();
            let backups = root.backups_dir("notes").unwrap();
            let [rotating, saves] = zips_dirs(&backups).map(|(dir, _)| dir);
            crate::host_fs::create_dir_all(&saves).unwrap();
            let older_name = zips_in(&rotating)[0].clone();
            let older_bytes = crate::host_fs::read(rotating.join(&older_name)).unwrap();
            let existing = saves.join(&older_name);
            crate::host_fs::write(&existing, b"existing-save-placeholder").unwrap();

            let (_, blob) = blob_of(&root, "a.txt");
            std::fs::remove_file(&blob).unwrap();

            let closed = close_with_a_change(&root);
            assert_eq!(closed.backup_kept, 1);
            assert_eq!(
                crate::host_fs::read(&existing).unwrap(),
                b"existing-save-placeholder"
            );
            let kept_name = zips_in(&saves)
                .into_iter()
                .find(|name| name != &older_name)
                .expect("kept backup moved under next free stamp");
            assert_eq!(
                crate::host_fs::read(saves.join(&kept_name)).unwrap(),
                older_bytes
            );
        }
    }
}
