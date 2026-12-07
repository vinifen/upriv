//! Frozen ciphertext copies of `store/` as Stored zips with no zip password.
//!
//! A vault's backups go to the folder its backup list selects on this device:
//! the data folder (`vaults/<id>/backups/`) or a row ([`super::backup_folder`]).
//! When that folder fails, the first choice of the chain that works takes the
//! zip, and the switch is saved. Each folder holds `<stamp>-<id>.zip` and
//! `saves/`; a named backup is `saves/<stamp>-<id> <name>.zip`. A backup
//! stays in the folder it was written to: zips elsewhere stay listed, and only
//! the folder in use rotates.
//!
//! A key names a zip by its folder's reference, never by a path:
//! `<folder>/<name>` or `<folder>/saves/<name>`, with `data` for the data
//! folder and `use` for the folder in use before a zip of this vault is
//! recorded there.
//!
//! Upriv deletes on its own only the zips on the list it keeps of what it
//! wrote (`backups_written`), so a person's own files, and a copy of the data
//! folder that shares a folder, are left alone.

#[allow(unused_imports)]
use crate::host_fs::HostFsQuery;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::Serialize;

use super::backup_delete::{
    drop_records, erase_targets, mode_counts, record_targets, set_targets_aside, Target,
};
use super::backup_folder::{
    check_readable, check_target, targets, zip_bytes_of, BackupTarget, Targets, BACKUPS_DIR,
};
use super::embedded_settings::snapshot_settings_bytes;
use super::erase::{DeleteMode, Eraser, Reach};
use super::export_folder::{
    check_export_folder, ExportedFile, NumberedExportName, NumberedExportTarget,
};
use super::lost_data::{lost_since, LostData};
use super::partial::{discard_partial, PartialWork};
use super::persistence::{
    load_vault_persistence, update_vault_persistence, DeletingZip, VaultPersistence, WrittenZip,
    DATA_FOLDER_REF,
};
use super::release::ReleaseSetting;
use crate::config::list_saves::save_backup_switch;
use crate::config::{load_vault_config, VaultBackupMode, VaultConfig};
use crate::device::{this_device, DeviceSystem};
use crate::error::{Result, UprivError};
use crate::failure::classify_write_failure;
use crate::folder_list::backup::{selections_taking, switches, BackupSelections};
use crate::folder_list::{fail_over, Failover, Switch, Try};
use crate::folder_probe::{
    flush_is_unsupported, FolderState, FOLDER_STATUS_CHECK_LIMIT, FOLDER_SWITCH_CHECK_LIMIT,
};
use crate::logging::{log_event, LogLevel};
use crate::paths::{VaultRoot, STORE_DIR_NAME};
use crate::runtime_state::{refuse_if_held_elsewhere, UnfinishedWork};
use crate::session::{
    ensure_backups_not_read, ensure_data_folder_export_idle, try_with_vault_dir_lock,
    with_vault_dir_lock, BackupReadGuard, Job, JobKind,
};
use crate::store::{load_header, KdfCost, KeyId, VaultHeader};
use crate::time::utc_filename_stamp;

pub(super) const SAVES_DIR: &str = "saves";
/// The key of the folder in use before a zip of this vault is recorded there.
pub(super) const IN_USE_KEY: &str = "use";
/// Ends the name of a zip set aside for its delete: `<name>.deleting`.
/// Nothing reads it as a backup.
pub(crate) const SET_ASIDE_SUFFIX: &str = ".deleting";
/// Names a finished zip tries when another computer took each one first.
const INSTALL_NAME_TRIES: usize = 8;
/// Longest name of a backup, in characters.
pub const BACKUP_NAME_MAX_CHARS: usize = 80;

/// One zip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupEntry {
    /// Selects this zip: `<folder>/<file>` or `<folder>/saves/<file>`.
    pub key: String,
    pub stamp: String,
    /// On-disk name, `<stamp>-<id>.zip` or `<stamp>-<id> <name>.zip`.
    pub file_name: String,
    /// The name the person gave it; empty when it has none.
    pub name: String,
    /// Vault id recorded inside this backup zip (`config.toml`), or the zip
    /// name's slug when absent.
    pub vault_id: String,
    pub created_at: String,
    pub size_bytes: u64,
    pub saved: bool,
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
}

/// Which folder a section of the listing shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SectionKind {
    DataFolder,
    /// The folder this device writes to now, when it is not the data folder.
    InUse,
    /// A folder Upriv no longer writes to or deletes from on its own.
    Other,
}

/// One folder's backups, and what it can do now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSection {
    /// `data`, a folder reference, or `use`.
    pub folder: String,
    pub kind: SectionKind,
    pub path: PathBuf,
    /// The device that wrote there; none for the data folder.
    pub device: Option<SectionDevice>,
    pub status: FolderState,
    /// The backups it holds. A zip whose delete started is never one.
    pub entries: Vec<BackupEntry>,
    /// The zips whose delete started there and did not finish.
    pub deleting: Vec<BackupDeletingEntry>,
}

/// A zip whose delete started and did not finish: set aside as
/// `<name>.deleting`, or still under its name. Continue or Delete now
/// finishes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupDeletingEntry {
    /// Selects it, with the zip's name: `<folder>/<name>` or
    /// `<folder>/saves/<name>`.
    pub key: String,
    pub stamp: String,
    /// The zip's name.
    pub file_name: String,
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

/// Every backup Upriv can see, one section per folder: the data folder, the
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

/// A backup that was just written, and the switches its folder needed,
/// not saved yet.
#[derive(Debug, Clone)]
pub(crate) struct WrittenBackup {
    pub stamp: String,
    pub path: PathBuf,
    /// The reference of the folder it is in.
    pub folder: String,
    pub switches: Vec<Switch>,
    /// Older zips rotation kept in `saves/` because they hold data the vault
    /// lost on the disk outside Upriv ([`super::lost_data`]).
    pub kept: usize,
    taking: BackupSelections,
}

impl WrittenBackup {
    /// Save the switches this backup needed. The caller holds the vault's
    /// directory lock.
    fn save_switches(&mut self, root: &VaultRoot, vault_dir: &Path) {
        if self.switches.is_empty() {
            return;
        }
        let saved = save_backup_switch(root, vault_dir, self.taking);
        for switch in &mut self.switches {
            switch.saved = saved;
            switch.log();
        }
    }
}

/// A save made by Back up now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedBackup {
    pub entry: BackupEntry,
    pub switches: Vec<Switch>,
    /// Zips of this vault are recorded in folders outside the data folder
    /// once this one is ([`VaultPersistence::has_outside_backups`]), as the
    /// vault list reads it.
    pub outside_backups: bool,
}

/// A zip name: `<stamp>-<id>.zip`, or `<stamp>-<id> <name>.zip` for a backup
/// the person named. A vault id has no spaces and a stamp is 14 digits, so
/// both read from the name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ZipName {
    pub(super) stamp: String,
    pub(super) id: String,
    pub(super) name: String,
}

/// A zip set aside for its delete (`<name>.zip.deleting`) is no backup, and
/// does not parse.
pub(super) fn parse_zip_name(file: &str) -> Option<ZipName> {
    let stem = file.strip_suffix(".zip")?;
    let (stamp, rest) = stem.split_once('-')?;
    let (id, name) = match rest.split_once(' ') {
        Some((id, name)) if !name.is_empty() && name.trim() == name => (id, name),
        Some(_) => return None,
        None => (rest, ""),
    };
    (is_backup_stamp(stamp) && crate::paths::slug_id_is_valid(id)).then(|| ZipName {
        stamp: stamp.to_string(),
        id: id.to_string(),
        name: name.to_string(),
    })
}

/// A zip of a vault named by its file name alone: it parses as one
/// ([`parse_zip_name`]) and holds no path separator, so joined to a folder it
/// stays in that folder.
pub(super) fn is_zip_file_name(file: &str) -> bool {
    !file.contains(['/', '\\']) && parse_zip_name(file).is_some()
}

fn stamp_from_zip_name(name: &str) -> Option<String> {
    parse_zip_name(name).map(|parsed| parsed.stamp)
}

fn stamp_from_partial_name(name: &str) -> Option<String> {
    stamp_from_zip_name(name.strip_suffix(".partial")?)
}

/// The stamp of a zip set aside for its delete. Its name stays taken until
/// the zip is gone: the delete erases what bears that name.
fn stamp_from_set_aside_name(name: &str) -> Option<String> {
    stamp_from_zip_name(name.strip_suffix(SET_ASIDE_SUFFIX)?)
}

/// Stamp embedded in `backups/<stamp>-<id>.zip` (UTC `YYYYMMDDHHmmss`).
fn is_backup_stamp(stamp: &str) -> bool {
    stamp.len() == 14 && stamp.bytes().all(|b| b.is_ascii_digit())
}

fn backup_zip_filename(stamp: &str, vault_id: &str) -> Result<String> {
    if !is_backup_stamp(stamp) || !crate::paths::slug_id_is_valid(vault_id) {
        return Err(UprivError::VaultPathNotFound(format!("{stamp}-{vault_id}")));
    }
    Ok(format!("{stamp}-{vault_id}.zip"))
}

/// The file name of a backup named `name`: up to [`BACKUP_NAME_MAX_CHARS`]
/// characters, with those a system refuses as `_`. An empty name is the
/// plain name.
fn named_zip_filename(stamp: &str, vault_id: &str, name: &str) -> Result<String> {
    let plain = backup_zip_filename(stamp, vault_id)?;
    let name = crate::paths::normalize_stored_name(name);
    if name.is_empty() {
        return Ok(plain);
    }
    if name.chars().count() > BACKUP_NAME_MAX_CHARS {
        return Err(UprivError::BackupNameInvalid);
    }
    let safe: String = name
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*') || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let safe = safe.trim_end_matches(['.', ' ']).to_string();
    if safe.is_empty() {
        return Err(UprivError::BackupNameInvalid);
    }
    Ok(format!("{stamp}-{vault_id} {safe}.zip"))
}

/// A parsed key: the folder, `saves/` or not, and the file.
pub(super) struct BackupKey<'a> {
    pub(super) folder: &'a str,
    pub(super) saved: bool,
    pub(super) file: &'a str,
}

fn is_folder_key(folder: &str) -> bool {
    folder == DATA_FOLDER_REF
        || folder == IN_USE_KEY
        || folder
            .strip_prefix('f')
            .is_some_and(|number| !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit()))
}

pub(super) fn parse_backup_key(key: &str) -> Result<BackupKey<'_>> {
    let refused = || UprivError::VaultPathNotFound(key.into());
    let (folder, rest) = key.split_once('/').ok_or_else(refused)?;
    let (saved, file) = match rest.strip_prefix("saves/") {
        Some(file) => (true, file),
        None => (false, rest),
    };
    if !is_folder_key(folder) || !is_zip_file_name(file) {
        return Err(refused());
    }
    Ok(BackupKey {
        folder,
        saved,
        file,
    })
}

/// `vaults/<id>/backups/<key>`: the locator of a backup a new vault is made from.
pub(crate) fn split_backup_locator(rest: &str) -> Option<String> {
    parse_backup_key(rest).ok().map(|_| rest.to_string())
}

pub(super) fn entry_key(folder: &str, saved: bool, file: &str) -> String {
    if saved {
        format!("{folder}/{SAVES_DIR}/{file}")
    } else {
        format!("{folder}/{file}")
    }
}

/// The folder a key's folder names for this vault.
pub(super) fn key_dir(
    root: &VaultRoot,
    vault_id: &str,
    vault_dir: &Path,
    saved: Option<&VaultPersistence>,
    folder: &str,
) -> Result<PathBuf> {
    match folder {
        DATA_FOLDER_REF => Ok(vault_dir.join(BACKUPS_DIR)),
        IN_USE_KEY => Ok(targets(root, vault_id, vault_dir).selected.dir),
        reference => saved
            .and_then(|saved| saved.folder(reference))
            .map(|folder| PathBuf::from(&folder.dir))
            .ok_or_else(|| UprivError::VaultPathNotFound(reference.into())),
    }
}

/// The zip a key names: a regular file that holds a vault store, and whose
/// delete has not started (no record of it, set aside or not yet).
pub(super) fn locate_backup_zip(root: &VaultRoot, vault_id: &str, key: &str) -> Result<PathBuf> {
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
    let dir = if parsed.saved {
        dir.join(SAVES_DIR)
    } else {
        dir
    };
    let path = dir.join(parsed.file);
    let is_zip =
        crate::host_fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().host_is_file());
    if !is_zip || !super::zip_io::zip_contains_store_header(&path) {
        return Err(UprivError::VaultPathNotFound(key.into()));
    }
    Ok(path)
}

/// The zip a key names, held for a read until the guard is dropped: a backup
/// delete of it and a delete or rename of its vault refuse meanwhile, and
/// retention leaves it, so it stays the file the read began on. It is found
/// and held under the vault's lock, where a delete sets zips aside, so no
/// delete takes it between the two. A read of a backup needs no other hold:
/// the vault may be open, closing, or held by another process.
pub(super) fn hold_backup_zip(
    root: &VaultRoot,
    vault_id: &str,
    key: &str,
) -> Result<(BackupReadGuard, PathBuf)> {
    let vault_dir = root.vault_dir(vault_id)?;
    with_vault_dir_lock(&vault_dir, || {
        let zip = locate_backup_zip(root, vault_id, key)?;
        Ok((BackupReadGuard::enter(&vault_dir, vec![zip.clone()])?, zip))
    })
}

/// The reference of the folder in use: the data folder, a reference this
/// device or another wrote there under, or `use`.
fn in_use_ref(saved: Option<&VaultPersistence>, target: &BackupTarget) -> String {
    if target.is_data_folder() {
        return DATA_FOLDER_REF.to_string();
    }
    let dir = target.dir.to_string_lossy();
    let key = this_device().record_key();
    let refs = saved
        .map(|saved| saved.backup_folders.as_slice())
        .unwrap_or(&[]);
    refs.iter()
        .find(|folder| folder.dir == dir && folder.device == key)
        .or_else(|| refs.iter().find(|folder| folder.dir == dir))
        .map_or_else(|| IN_USE_KEY.to_string(), |folder| folder.reference.clone())
}

pub fn backup_listing(root: &VaultRoot, vault_id: &str) -> Result<BackupListing> {
    let vault_dir = root.vault_dir(vault_id)?;
    if !vault_dir.host_is_dir() {
        return Err(UprivError::VaultNotFound(vault_dir));
    }
    let saved = load_vault_persistence(&vault_dir)?;
    // A vault whose header is gone cannot tell its zips from another vault's
    // in a folder outside the data folder, and that is when it needs them most.
    let header = load_header(vault_dir.join(STORE_DIR_NAME)).ok();
    let vault = ZipsOf::from_header(header.as_ref());
    let in_use = targets(root, vault_id, &vault_dir).selected;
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
        section(folder, kind, dir, device, status, vault, records, &mut gone)
    };
    let mut sections = vec![listed(
        DATA_FOLDER_REF.to_string(),
        SectionKind::DataFolder,
        &vault_dir.join(BACKUPS_DIR),
        None,
        FolderState::Ok,
    )];
    let mut shown: HashSet<PathBuf> = HashSet::new();
    shown.insert(vault_dir.join(BACKUPS_DIR));
    if !in_use.is_data_folder() {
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
        let status = check_target(
            &vault_dir,
            &in_use,
            zip_bytes_of(&vault_dir),
            FOLDER_STATUS_CHECK_LIMIT,
        );
        sections.push(listed(
            reference,
            SectionKind::InUse,
            &in_use.dir,
            Some(device),
            status,
        ));
        shown.insert(in_use.dir.clone());
    }
    for folder in saved.iter().flat_map(|saved| saved.backup_folders.iter()) {
        let dir = PathBuf::from(&folder.dir);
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
    forget_zips_gone(&vault_dir, vault_id, saved.as_ref(), &sections);
    forget_deletes_gone(&vault_dir, vault_id, gone);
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
        let gone: Vec<DeletingZip> = gone
            .into_iter()
            .filter(|(base, record)| record_file_len(base, record).is_none())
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
/// one recorded there.
pub(super) fn record_places(base: &Path, record: &DeletingZip) -> [PathBuf; 2] {
    let dir = if record.saved {
        base.join(SAVES_DIR)
    } else {
        base.to_path_buf()
    };
    [
        dir.join(set_aside_name(&record.name)),
        dir.join(&record.name),
    ]
}

/// The size of the file the zip of `record` is now, set aside or not;
/// `None` when neither is there.
pub(super) fn record_file_len(base: &Path, record: &DeletingZip) -> Option<u64> {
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
    let row = |file_name: &str, saved: bool, size_bytes: u64, mode: DeleteMode| {
        let parsed = parse_zip_name(file_name)?;
        Some(BackupDeletingEntry {
            key: entry_key(folder, saved, file_name),
            stamp: parsed.stamp,
            file_name: file_name.to_string(),
            name: parsed.name,
            saved,
            size_bytes,
            mode,
        })
    };
    let mut rows = Vec::new();
    for record in records {
        match readable.then(|| record_file_len(dir, record)).flatten() {
            Some(size) => rows.extend(row(&record.name, record.saved, size, record.mode)),
            None if readable => gone.push((dir.to_path_buf(), record.clone())),
            None => rows.extend(row(&record.name, record.saved, 0, record.mode)),
        }
    }
    if kind == SectionKind::DataFolder && readable {
        for (at, saved) in [(dir.to_path_buf(), false), (dir.join(SAVES_DIR), true)] {
            let Ok(entries) = crate::host_fs::read_dir(&at) else {
                continue;
            };
            for entry in entries.flatten() {
                let file_name = entry.file_name();
                let Some(zip) = file_name
                    .to_str()
                    .and_then(|name| name.strip_suffix(SET_ASIDE_SUFFIX))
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
                rows.extend(row(zip, saved, size, DeleteMode::Keys));
            }
        }
    }
    rows.sort_by(|a, b| b.stamp.cmp(&a.stamp).then_with(|| a.key.cmp(&b.key)));
    rows
}

/// What a listing compares each zip's header with: the vault's own header,
/// when it reads.
#[derive(Debug, Clone, Copy)]
struct ZipsOf {
    identity: Option<uuid::Uuid>,
    /// When true, skip zips whose header does not carry `identity`.
    filter_by_identity: bool,
    /// The effort the vault's password opens it with now.
    kdf: Option<KdfCost>,
    /// The password generation (`since`) of the vault's top header block.
    password_since: Option<KeyId>,
}

impl ZipsOf {
    fn from_header(header: Option<&VaultHeader>) -> Self {
        Self {
            identity: header.map(|header| header.content_identity),
            filter_by_identity: true,
            kdf: header.and_then(VaultHeader::kdf_cost),
            password_since: header.map(|header| header.top.since),
        }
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
    records: Vec<DeletingZip>,
    gone: &mut Vec<(PathBuf, DeletingZip)>,
) -> BackupSection {
    let mut entries = Vec::new();
    let readable = matches!(
        status,
        FolderState::Ok
            | FolderState::NoRoom
            | FolderState::FileTooLarge
            | FolderState::NoPermission
    );
    if readable {
        let checked = match kind {
            SectionKind::DataFolder => ZipsOf {
                filter_by_identity: false,
                ..vault
            },
            SectionKind::InUse | SectionKind::Other => vault,
        };
        for saved in [true, false] {
            let at = if saved {
                dir.join(SAVES_DIR)
            } else {
                dir.to_path_buf()
            };
            if collect_backup_dir(&at, &folder, saved, checked, &mut entries).is_err() {
                log_event(LogLevel::Warn, "backup_folder_list_failed", &[]);
            }
        }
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
    }
}

/// With `vault.filter_by_identity` and `vault.identity`, only zips of that
/// vault: a folder outside the data folder can hold another vault's backups
/// under the same name. Without filtering, every zip that holds a vault store.
/// Each zip's header is read once, which also checks its unlock effort and
/// password generation against the vault.
fn collect_backup_dir(
    dir: &Path,
    folder: &str,
    saved: bool,
    vault: ZipsOf,
    out: &mut Vec<BackupEntry>,
) -> Result<()> {
    if !dir.host_is_dir() {
        return Ok(());
    }
    for entry in crate::host_fs::read_dir(dir)? {
        let entry = entry?;
        let Some(file_name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let Some(parsed) = parse_zip_name(&file_name) else {
            continue;
        };
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if !kind.host_is_file() {
            continue;
        }
        let path = entry.path();
        let (header, embedded_id) = backup_zip_meta(&path);
        let is_this_vaults = match (vault.filter_by_identity, vault.identity) {
            (true, Some(identity)) => header
                .as_ref()
                .is_some_and(|header| header.content_identity == identity),
            _ => header.is_some() || super::zip_io::zip_contains_store_header(&path),
        };
        if !is_this_vaults {
            continue;
        }
        let size = match entry.known_len() {
            Some(len) => len,
            None => entry.metadata()?.len(),
        };
        let entry_vault_id = embedded_id.unwrap_or_else(|| parsed.id.clone());
        out.push(BackupEntry {
            key: entry_key(folder, saved, &file_name),
            created_at: crate::time::filename_stamp_to_iso(&parsed.stamp).unwrap_or_default(),
            stamp: parsed.stamp,
            name: parsed.name,
            vault_id: entry_vault_id,
            file_name,
            size_bytes: size,
            saved,
            path,
            weaker_unlock: weaker_unlock(header.as_ref(), vault.kdf),
            stronger_unlock: stronger_unlock(header.as_ref(), vault.kdf),
            different_password: different_password(header.as_ref(), vault),
        });
    }
    Ok(())
}

/// Read the backup zip's header and embedded `[vault].id` in a single open.
fn backup_zip_meta(path: &Path) -> (Option<VaultHeader>, Option<String>) {
    let Ok(file) = crate::paths::open_nofollow(path, crate::paths::NofollowMode::Read) else {
        return (None, None);
    };
    let Ok(mut archive) = zip::ZipArchive::new(std::io::BufReader::new(file)) else {
        return (None, None);
    };
    let header_name = format!(
        "{STORE_DIR_NAME}/{}/{}",
        crate::store::HEADER_DIR_NAME,
        crate::store::HEADER_FILE_NAME
    );
    let header = read_small_zip_entry(&mut archive, &header_name, 64 * 1024)
        .and_then(|raw| crate::store::parse_header_bytes(&raw).ok());
    let embedded_id = read_small_zip_entry(
        &mut archive,
        super::embedded_settings::ZIP_CONFIG_ENTRY,
        64 * 1024,
    )
    .and_then(|raw| super::embedded_settings::parse_embedded_settings(&raw).ok())
    .map(|settings| settings.config.vault.id)
    .filter(|id| !id.trim().is_empty());
    (header, embedded_id)
}

fn read_small_zip_entry<R: std::io::Read + std::io::Seek>(
    archive: &mut zip::ZipArchive<R>,
    name: &str,
    max: u64,
) -> Option<Vec<u8>> {
    use std::io::Read;
    let entry = archive.by_name(name).ok()?;
    if entry.size() > max {
        return None;
    }
    let mut bytes = Vec::with_capacity(entry.size() as usize);
    entry.take(max + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= max).then_some(bytes)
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
    let gone: Vec<&WrittenZip> = saved
        .backups_written
        .iter()
        .filter(|written| {
            sections.iter().any(|section| {
                section.folder == written.folder
                    && section.status == FolderState::Ok
                    && section.path.host_is_dir()
                    && !section
                        .entries
                        .iter()
                        .any(|entry| entry.file_name == written.name)
            })
        })
        .collect();
    if gone.is_empty() {
        return;
    }
    let gone: Vec<WrittenZip> = gone.into_iter().cloned().collect();
    let _ = try_with_vault_dir_lock(vault_dir, || {
        update_vault_persistence(vault_dir, vault_id, |persistence| {
            persistence
                .backups_written
                .retain(|written| !gone.contains(written));
            persistence.drop_empty_folders();
        })
    });
}

pub fn list_backups(root: &VaultRoot, vault_id: &str) -> Result<Vec<BackupEntry>> {
    backup_listing(root, vault_id).map(|listing| listing.entries().cloned().collect())
}

fn zips_named_in(place: &Path, zips: &mut Vec<(String, PathBuf)>) {
    for dir in [place.join(SAVES_DIR), place.to_path_buf()] {
        let Ok(entries) = crate::host_fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            if let Some(stamp) = name.to_str().and_then(stamp_from_zip_name) {
                zips.push((stamp, entry.path()));
            }
        }
    }
}

fn newest_first(mut zips: Vec<(String, PathBuf)>) -> Vec<PathBuf> {
    zips.sort_by(|a, b| b.0.cmp(&a.0));
    zips.into_iter().map(|(_, path)| path).collect()
}

/// The backup zips in the data folder, pins included, newest first, by name
/// alone: nothing is opened. An open reads these, and never waits on a drive.
pub(crate) fn backup_zips_newest_first(vault_dir: &Path) -> Vec<PathBuf> {
    let mut zips = Vec::new();
    zips_named_in(&vault_dir.join(BACKUPS_DIR), &mut zips);
    newest_first(zips)
}

/// [`backup_zips_newest_first`] with the zips of every folder that holds this
/// vault's backups and answers: a rebuild has no time limit, and may need
/// every backup there is.
pub(crate) fn every_backup_zip_newest_first(vault_dir: &Path) -> Vec<PathBuf> {
    let mut zips = Vec::new();
    zips_named_in(&vault_dir.join(BACKUPS_DIR), &mut zips);
    let saved = load_vault_persistence(vault_dir).ok().flatten();
    for folder in saved.iter().flat_map(|saved| saved.backup_folders.iter()) {
        let dir = PathBuf::from(&folder.dir);
        if check_readable(&dir, FOLDER_STATUS_CHECK_LIMIT).is_ok() {
            zips_named_in(&dir, &mut zips);
        }
    }
    newest_first(zips)
}

/// Where this device's last backup, the zip with `stamp` in `folder`, stands
/// against the folder in use: [`LastBackupPlace::Kept`] while it is there, or
/// that folder cannot be reached to tell, and an unchanged vault writes no new
/// zip then. After a switch it is in another folder, and the next close
/// writes one.
fn last_backup_place(
    root: &VaultRoot,
    vault_id: &str,
    vault_dir: &Path,
    stamp: &str,
    folder: &str,
) -> LastBackupPlace {
    if !is_backup_stamp(stamp) {
        return LastBackupPlace::Gone;
    }
    let saved = load_vault_persistence(vault_dir).ok().flatten();
    let in_use = targets(root, vault_id, vault_dir).selected;
    let dir = if folder == DATA_FOLDER_REF {
        vault_dir.join(BACKUPS_DIR)
    } else {
        match saved.as_ref().and_then(|saved| saved.folder(folder)) {
            Some(recorded) => PathBuf::from(&recorded.dir),
            None => return LastBackupPlace::Gone,
        }
    };
    if dir != in_use.dir {
        return LastBackupPlace::OtherFolder;
    }
    if !in_use.is_data_folder()
        && check_readable(&dir, FOLDER_STATUS_CHECK_LIMIT) == FolderState::NotResponding
    {
        return LastBackupPlace::Kept;
    }
    let mut zips = Vec::new();
    zips_named_in(&dir, &mut zips);
    if zips.iter().any(|(found, _)| found == stamp) {
        return LastBackupPlace::Kept;
    }
    let folder_away = !in_use.is_data_folder()
        && !in_use
            .place
            .row_folder()
            .is_some_and(|row| row.host_is_dir());
    if folder_away {
        LastBackupPlace::Kept
    } else {
        LastBackupPlace::Gone
    }
}

/// What the close knows about this device's last backup.
pub(crate) struct LastBackup {
    pub stamp: String,
    pub folder: String,
}

/// Where this device's last backup zip stands, for a close of a vault whose
/// files have not changed since that zip.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LastBackupPlace {
    /// In the folder in use, or that folder cannot be reached to tell: no zip.
    Kept,
    /// Written to another folder than the one in use now.
    OtherFolder,
    /// No longer in the folder in use.
    Gone,
}

/// A close's question: an unchanged vault writes no zip while its last one
/// is in the folder in use.
pub(crate) fn close_backup_place(
    root: &VaultRoot,
    vault_id: &str,
    last: &LastBackup,
) -> LastBackupPlace {
    root.vault_dir(vault_id)
        .map_or(LastBackupPlace::Gone, |vault_dir| {
            last_backup_place(root, vault_id, &vault_dir, &last.stamp, &last.folder)
        })
}

/// Write this vault's close backup where its backups go, then rotate that
/// folder ([`apply_retention`]), by `config`, the vault config the close read,
/// as `job`, which the close's Close now stops. A switch is saved and logged.
/// The close decides whether a zip is due (its `[backup]` settings, or a
/// session that always backs up); this writes it, with no file of
/// `leave_out` (paths below `store/`): the blobs the vault let go of that are
/// still in `data/`.
pub(crate) fn backup_on_close(
    root: &VaultRoot,
    vault_id: &str,
    config: &VaultConfig,
    leave_out: &HashSet<PathBuf>,
    job: &Job,
) -> Result<WrittenBackup> {
    let vault_dir = root.vault_dir(vault_id)?;
    let mut written = job.settle(write_backup(
        root,
        vault_id,
        &vault_dir,
        BackupDir::Standard,
        leave_out,
        job,
    ))?;
    let _ = with_vault_dir_lock(&vault_dir, || {
        written.save_switches(root, &vault_dir);
        Ok(())
    });
    let (kept, rotated) = apply_retention(
        &vault_dir,
        vault_id,
        &written.folder,
        &written.path,
        config,
        job,
    );
    written.kept = kept;
    match rotated {
        // Close now ended it; the next close's rotation finishes it.
        Ok(()) | Err(UprivError::JobCancelled) => {}
        Err(error) => log_prune_failed(vault_id, &error),
    }
    Ok(written)
}

/// Rotation failed: what it set aside stays for the next close's rotation.
fn log_prune_failed(vault_id: &str, error: &UprivError) {
    let class = classify_write_failure(error);
    log_event(
        LogLevel::Warn,
        "vault_backup_prune_failed",
        &[
            ("id", vault_id),
            ("reason", class.reason),
            ("kind", class.kind),
        ],
    );
}

/// [`backup_on_close`] with the vault config as it is now, leaving nothing
/// out: the backup of a close whose take-out left no blob in `data/`.
#[cfg(test)]
pub(crate) fn close_backup_zip(
    root: &VaultRoot,
    vault_id: &str,
    job: &Job,
) -> Result<WrittenBackup> {
    let config = load_vault_config(root.vault_dir(vault_id)?)?;
    backup_on_close(root, vault_id, &config, &HashSet::new(), job)
}

/// Zip this closed vault's `store/` straight into `saves/` where its backups
/// go, as the job `job_id`. A save is never pruned and is written even when
/// close backups are off. Open, delete, and rename of this vault wait until the
/// zip is written. A save stopped before its zip is in place leaves no file.
pub fn save_backup_now(root: &VaultRoot, vault_id: &str, job_id: &str) -> Result<SavedBackup> {
    Job::run(job_id, JobKind::BackupSave, Some(vault_id), |job| {
        let hold =
            super::export::hold_closed_vault(root, vault_id, super::export::ClosedVaultUse::Store)?;
        super::export::with_held_vault(&hold, || {
            let mut written = job.settle(write_backup(
                root,
                vault_id,
                &hold.vault_dir,
                BackupDir::Saves,
                &HashSet::new(),
                job,
            ))?;
            written.save_switches(root, &hold.vault_dir);
            let file_name = backup_zip_filename(&written.stamp, vault_id)?;
            let outside_backups = load_vault_persistence(&hold.vault_dir)
                .ok()
                .flatten()
                .is_some_and(|saved| saved.has_outside_backups());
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
                    path: written.path,
                    // A copy of the vault as it is opens as it does.
                    weaker_unlock: false,
                    stronger_unlock: false,
                    different_password: false,
                },
                switches: written.switches,
                outside_backups,
            })
        })
    })
}

/// `id` for a log line, only when it is a vault folder id: a request may carry
/// anything there.
pub(crate) fn vault_id_log_field(vault_id: &str) -> Option<(&'static str, &str)> {
    crate::paths::slug_id_is_valid(vault_id).then_some(("id", vault_id))
}

/// Write a zip where this vault's backups go: the selected folder, or the
/// first choice of the chain that works when it fails. A write that fails in
/// a row's folder moves on as well; the data folder ends the chain, and its
/// failure is the backup's. The zip holds no file of `leave_out`.
fn write_backup(
    root: &VaultRoot,
    vault_id: &str,
    vault_dir: &Path,
    into: BackupDir,
    leave_out: &HashSet<PathBuf>,
    job: &Job,
) -> Result<WrittenBackup> {
    let Targets {
        lists,
        selected,
        chain,
    } = targets(root, vault_id, vault_dir);
    let needed = zip_bytes_of(vault_dir);
    let outcome = fail_over(&selected, &chain, |target| {
        write_to(vault_dir, vault_id, target, needed, into, leave_out, job)
    });
    let device = this_device();
    let (target, (stamp, path), switched) = match outcome {
        Failover::Kept(written) => (&selected, written, None),
        Failover::Switched {
            link,
            value,
            reason,
        } => (link, value, Some(reason)),
        Failover::Stopped(error) => return Err(error),
        Failover::Unavailable(reason) => return Err(UprivError::BackupUnavailable(reason)),
    };
    let (taking, switches) = match switched {
        Some(reason) => {
            let taking = selections_taking(&lists.app, &lists.vault, device, &target.place);
            let made = switches(&lists.app, &lists.vault, device, vault_id, taking, reason);
            (taking, made)
        }
        None => (BackupSelections::default(), Vec::new()),
    };
    let folder = record_written(vault_dir, vault_id, target, &path);
    Ok(WrittenBackup {
        stamp,
        path,
        folder,
        switches,
        kept: 0,
        taking,
    })
}

fn write_to(
    vault_dir: &Path,
    vault_id: &str,
    target: &BackupTarget,
    needed: Option<u64>,
    into: BackupDir,
    leave_out: &HashSet<PathBuf>,
    job: &Job,
) -> Try<(String, PathBuf), UprivError> {
    if job.is_stopped() {
        return Try::Stop(UprivError::JobCancelled);
    }
    let state = check_target(vault_dir, target, needed, FOLDER_SWITCH_CHECK_LIMIT);
    if !state.is_ok() {
        return Try::Fails(state);
    }
    discard_listed_partials(vault_dir, &target.dir);
    match write_backup_zip(vault_dir, vault_id, &target.dir, into, leave_out, job) {
        Ok(written) => Try::Works(written),
        Err(_) if job.is_stopped() => Try::Stop(UprivError::JobCancelled),
        Err(UprivError::JobCancelled) => Try::Stop(UprivError::JobCancelled),
        Err(error) if target.is_data_folder() => Try::Stop(error),
        Err(error) => {
            log_event(
                LogLevel::Warn,
                "vault_backup_folder_failed",
                &[
                    ("id", vault_id),
                    ("reason", FolderState::of_failure(&error).as_str()),
                ],
            );
            job.start_over();
            Try::Fails(FolderState::of_failure(&error))
        }
    }
}

/// Put the zip at `path` on the list, under its folder's reference, and make
/// it this device's last backup. Returns the reference.
fn record_written(vault_dir: &Path, vault_id: &str, target: &BackupTarget, path: &Path) -> String {
    let mut folder = DATA_FOLDER_REF.to_string();
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let recorded = update_vault_persistence(vault_dir, vault_id, |persistence| {
        if !target.is_data_folder() {
            persistence
                .backup_folder_id
                .get_or_insert_with(|| vault_id.to_string());
            folder = persistence.folder_ref_for(&target.dir.to_string_lossy());
        }
        for written in persistence
            .backups_written
            .iter_mut()
            .filter(|written| written.name == name && written.folder == DATA_FOLDER_REF)
        {
            written.folder = folder.clone();
        }
    });
    if recorded.is_err() {
        log_event(
            LogLevel::Warn,
            "vault_backup_unrecorded",
            &[("id", vault_id)],
        );
    }
    folder
}

/// Where a zip written before a flow changes `store/` goes: the data folder,
/// so the work never waits on another drive, while it holds the zip and the
/// `reserve` the flow itself needs there; else the folder in use, when it
/// holds the zip. `None` when neither has the room.
fn start_backup_place(
    root: &VaultRoot,
    vault_id: &str,
    vault_dir: &Path,
    needed: u64,
    reserve: u64,
) -> Option<BackupTarget> {
    let data = BackupTarget::of(
        crate::folder_list::backup::BackupPlace::DataFolder,
        vault_dir,
        vault_id,
    );
    let Some(available) = crate::host_fs::free_bytes(&data.dir) else {
        return Some(data);
    };
    if available >= needed.saturating_add(reserve) {
        return Some(data);
    }
    let in_use = targets(root, vault_id, vault_dir).selected;
    (!in_use.is_data_folder()
        && check_target(vault_dir, &in_use, Some(needed), FOLDER_SWITCH_CHECK_LIMIT).is_ok())
    .then_some(in_use)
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
        Err(_) if job.is_stopped() => return Err(UprivError::JobCancelled),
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
    root: &VaultRoot,
    vault_id: &str,
    vault_dir: &Path,
    reserve: u64,
    into: BackupDir,
    job: &Job,
) -> std::result::Result<PathBuf, BackupSkip> {
    load_vault_config(vault_dir).map_err(|_| BackupSkip::Failed)?;
    let needed = super::zip_io::store_zip_bytes(&vault_dir.join(STORE_DIR_NAME)).unwrap_or(0);
    let place =
        start_backup_place(root, vault_id, vault_dir, needed, reserve).ok_or(BackupSkip::NoRoom)?;
    let (_, zip) = write_backup_zip(vault_dir, vault_id, &place.dir, into, &HashSet::new(), job)
        .map_err(|_| BackupSkip::Failed)?;
    record_written(vault_dir, vault_id, &place, &zip);
    Ok(zip)
}

/// The save a password change writes at its start when its switch is on: the
/// store as it is, under the password from before the change. `reserve` is
/// what the change itself needs in the data folder. The person may stop this
/// zip alone ([`crate::skip_job_backup`]); the change goes on without it.
pub(crate) fn backup_before_password_change(
    root: &VaultRoot,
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
    let backups = vault_dir.join(BACKUPS_DIR);
    let saves = backups.join(SAVES_DIR);
    for (dir, work) in [
        (&backups, PartialWork::Backup),
        (&saves, PartialWork::BackupSave),
    ] {
        let Ok(entries) = crate::host_fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let unfinished = file_name
                .to_str()
                .is_some_and(|name| stamp_from_partial_name(name).is_some());
            if unfinished {
                discard_partial(&dir.join(&file_name), work);
            }
        }
    }
}

/// The copy of `store/` a rebuild writes before its tree step
/// ([`super::rebuild`]): a save, which retention never rotates, kept until
/// the person deletes it, because a rebuild is a best guess and this copy is
/// the way back. A rebuild goes on without it only when it does not fit or
/// fails: nothing stops this copy alone.
pub(crate) fn copy_before_rebuild(
    root: &VaultRoot,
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
    /// The folder itself, rotated by retention.
    Standard,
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
        self != Self::Standard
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
/// list: a `.partial` of a copy of this data folder may still be in use.
fn discard_listed_partials(vault_dir: &Path, place: &Path) {
    let Ok(Some(saved)) = load_vault_persistence(vault_dir) else {
        return;
    };
    let names: HashSet<&str> = saved
        .backups_written
        .iter()
        .map(|written| written.name.as_str())
        .collect();
    for (dir, work) in [
        (place.to_path_buf(), PartialWork::Backup),
        (place.join(SAVES_DIR), PartialWork::BackupSave),
    ] {
        let Ok(entries) = crate::host_fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let listed = file_name
                .to_str()
                .and_then(|name| name.strip_suffix(".partial"))
                .is_some_and(|name| names.contains(name));
            if listed {
                discard_partial(&dir.join(&file_name), work);
            }
        }
    }
}

/// Put `name` on this vault's list before its zip exists: a zip that lands
/// always has its entry. Its folder is the data folder until the zip lands
/// ([`record_written`]). An unsaved list leaves the zip for the person to
/// delete.
fn list_written_zip(vault_dir: &Path, vault_id: &str, name: &str) {
    let listed = update_vault_persistence(vault_dir, vault_id, |persistence| {
        if !persistence
            .backups_written
            .iter()
            .any(|kept| kept.name == name)
        {
            persistence.backups_written.push(WrittenZip {
                name: name.to_string(),
                folder: DATA_FOLDER_REF.to_string(),
            });
        }
    });
    if listed.is_err() {
        log_event(
            LogLevel::Warn,
            "vault_backup_unrecorded",
            &[("id", vault_id)],
        );
    }
}

/// Write the zip as `<name>.partial`, with no file of `leave_out`, check it,
/// then rename it into `backups`, the place it belongs in. A stop from `job`
/// is honored until that rename. A save is the whole of its job, so from
/// there on its stop is refused rather than taken and then ignored; every
/// other zip is one step of longer work, which a stop still ends after it.
/// Returns its stamp and where it landed.
fn write_backup_zip(
    vault_dir: &Path,
    vault_id: &str,
    backups: &Path,
    into: BackupDir,
    leave_out: &HashSet<PathBuf>,
    job: &Job,
) -> Result<(String, PathBuf)> {
    let dir = if into.in_saves() {
        backups.join(SAVES_DIR)
    } else {
        backups.to_path_buf()
    };
    crate::host_fs::create_dir_all_private(&dir)?;
    // One stamp across both folders, so a save never shares a name with a backup.
    let listed = listed_stamps(vault_dir);
    let stamp = unused_backup_stamp(backups, &listed, utc_filename_stamp())?;
    let name = backup_zip_filename(&stamp, vault_id)?;
    list_written_zip(vault_dir, vault_id, &name);
    let partial = dir.join(format!("{name}.partial"));
    let store = vault_dir.join(STORE_DIR_NAME);
    crate::store::ensure_danger_notice(&store)?;
    let settings = snapshot_settings_bytes(vault_dir, &store)?;
    let checked = (|| {
        super::zip_io::zip_store_with_config_to_path(
            &store,
            &super::zip_io::StoreEnvelope::BACKUP,
            &settings,
            &stamp,
            &partial,
            leave_out,
            job,
        )?;
        sync_closed_file(&partial)?;
        if into.checks_tree() {
            super::zip_io::verify_store_zip_copies(&partial, job)?;
        } else {
            super::zip_io::verify_store_zip_entries(&partial, job)?;
        }
        if into.whole_job() {
            job.final_step()
        } else {
            job.ensure_running()
        }
    })();
    let work = if into.in_saves() {
        PartialWork::BackupSave
    } else {
        PartialWork::Backup
    };
    if let Err(error) = checked {
        discard_partial(&partial, work);
        return Err(error);
    }
    let target = InstallTarget {
        vault_dir,
        vault_id,
        backups,
        dir: &dir,
        listed: &listed,
    };
    let (stamp, dest) = match install_zip(&target, &partial, stamp) {
        Ok(installed) => installed,
        Err(error) => {
            discard_partial(&partial, work);
            return Err(error);
        }
    };
    // The new name must be durable before retention unlinks the previous one.
    // Otherwise a crash can publish the deletion and lose the new copy.
    sync_dir(&dir)?;
    if into.in_saves() {
        // `saves/` itself may be new.
        sync_dir(backups)?;
    }
    let event = if into.in_saves() {
        "vault_backup_saved"
    } else {
        "vault_backup_created"
    };
    log_event(
        LogLevel::Info,
        event,
        &[("id", vault_id), ("stamp", stamp.as_str())],
    );
    Ok((stamp, dest))
}

/// Where a finished zip is going.
struct InstallTarget<'a> {
    vault_dir: &'a Path,
    vault_id: &'a str,
    backups: &'a Path,
    dir: &'a Path,
    listed: &'a HashSet<String>,
}

/// Rename the finished zip into place without replacing anything: two computers
/// can write to one chosen folder in the same second. A name taken meanwhile
/// moves the zip to the next free stamp.
fn install_zip(
    target: &InstallTarget<'_>,
    partial: &Path,
    mut stamp: String,
) -> Result<(String, PathBuf)> {
    for _ in 0..INSTALL_NAME_TRIES {
        let name = backup_zip_filename(&stamp, target.vault_id)?;
        let dest = target.dir.join(&name);
        match crate::host_fs::rename_no_replace(partial, &dest) {
            Ok(()) => return Ok((stamp, dest)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                stamp = unused_backup_stamp(target.backups, target.listed, next_stamp(&stamp))?;
                list_written_zip(
                    target.vault_dir,
                    target.vault_id,
                    &backup_zip_filename(&stamp, target.vault_id)?,
                );
            }
            Err(error) => return Err(error.into()),
        }
    }
    Err(UprivError::VaultStoreInvalid {
        path: target.backups.to_path_buf(),
        detail: "could not find a free backup name".into(),
    })
}

/// Rotation: keep the newest zips this vault wrote in `folder`, the folder in
/// use, as `config` (the vault config the close read) says, and erase the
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
    config: &VaultConfig,
    job: &Job,
) -> (usize, Result<()>) {
    if job.is_stopped() {
        return (0, Ok(()));
    }
    let setting = ReleaseSetting::of(config);
    let picked = with_vault_dir_lock(vault_dir, || {
        let rotation = rotation_targets(vault_dir, vault_id, folder, newest, config, setting.mode)?;
        let kept = keep_lost_data(vault_dir, vault_id, &rotation.keep);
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
    let erased = erase.settle(erase_targets(&targets, setting.wipe, &erase));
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
/// move stays a standard backup, listed, for the next close to weigh again.
fn keep_lost_data(vault_dir: &Path, vault_id: &str, keep: &[KeepLost]) -> usize {
    let mut kept = 0;
    let mut changed: Vec<String> = Vec::new();
    for one in keep {
        let event = if move_into_saves(vault_dir, &one.zip, &one.name).is_ok() {
            kept += 1;
            changed.extend(one.lost.changed.iter().cloned());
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
/// with its own mode, then each zip beyond what `config` keeps that no copy
/// reads, with `mode`. A zip beyond them that holds data the vault lost
/// outside Upriv since, against `newest`, the zip this close wrote, is kept
/// instead ([`super::lost_data`]). One write of `persistence.json` records
/// the new ones and drops the zips gone from the folder from the list of
/// zips Upriv wrote. Call under the vault folder's lock, where a copy takes
/// the zips it reads.
fn rotation_targets(
    vault_dir: &Path,
    vault_id: &str,
    folder: &str,
    newest: &Path,
    config: &VaultConfig,
    mode: DeleteMode,
) -> Result<Rotation> {
    let mut rotation = Rotation {
        targets: Vec::new(),
        keep: Vec::new(),
    };
    let Some(saved) = load_vault_persistence(vault_dir)? else {
        return Ok(rotation);
    };
    let dir = if folder == DATA_FOLDER_REF {
        vault_dir.join(BACKUPS_DIR)
    } else {
        match saved.folder(folder) {
            Some(found) => PathBuf::from(&found.dir),
            None => return Ok(rotation),
        }
    };
    let store = vault_dir.join(STORE_DIR_NAME);
    let dir_text = dir.to_string_lossy();
    let in_folder = |reference: &str| {
        reference == folder
            || saved
                .folder(reference)
                .is_some_and(|found| found.dir == dir_text)
    };
    let mut targets: Vec<Target> = saved
        .backups_deleting
        .iter()
        .filter(|deleting| in_folder(&deleting.folder))
        .map(|deleting| Target {
            base: dir.clone(),
            record: deleting.clone(),
            new: false,
        })
        .collect();
    let keep = config.backup.keep_last.max(1) as usize;
    let mut kept = 0usize;
    let mut remaining = Vec::with_capacity(saved.backups_written.len());
    for written in saved.backups_written.iter().rev() {
        if !in_folder(&written.folder) {
            remaining.push(written.clone());
            continue;
        }
        let standard = dir.join(&written.name);
        if !standard.host_is_file() {
            if dir.join(SAVES_DIR).join(&written.name).host_is_file() {
                remaining.push(written.clone());
            }
            continue;
        }
        if config.backup.mode == VaultBackupMode::KeepAll || kept < keep {
            kept += 1;
            remaining.push(written.clone());
        } else if ensure_backups_not_read(vault_dir, std::slice::from_ref(&standard)).is_err() {
            remaining.push(written.clone());
        } else if let Some(lost) = stamp_from_zip_name(&written.name)
            .map(|stamp| lost_since(&standard, &stamp, newest, &store))
            .filter(|lost| !lost.is_empty())
        {
            remaining.push(written.clone());
            rotation.keep.push(KeepLost {
                zip: standard,
                name: written.name.clone(),
                lost,
            });
        } else {
            targets.push(Target {
                base: dir.clone(),
                record: DeletingZip {
                    name: written.name.clone(),
                    folder: written.folder.clone(),
                    saved: false,
                    mode,
                },
                new: true,
            });
        }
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
/// each refuses a zip it holds. They also refuse while the core of an app that
/// went away still holds the vault, since its close writes and prunes these
/// zips. That check runs under the directory lock, which an open of this
/// process holds until its session is in: the open's own vault lock is never
/// taken for another's.
pub(super) fn with_backups_settled<T>(
    root: &VaultRoot,
    vault_id: &str,
    f: impl FnOnce(&Path) -> Result<T>,
) -> Result<T> {
    let vault_dir = root.vault_dir(vault_id)?;
    ensure_data_folder_export_idle(root.root())?;
    with_vault_dir_lock(&vault_dir, || {
        ensure_data_folder_export_idle(root.root())?;
        refuse_if_held_elsewhere(root, vault_id)?;
        f(&vault_dir)
    })
}

/// Pin a backup: it moves into `saves/` of its folder, where retention never
/// rotates it.
pub fn promote_backup_save(root: &VaultRoot, vault_id: &str, key: &str) -> Result<()> {
    with_backups_settled(root, vault_id, |vault_dir| {
        let parsed = parse_backup_key(key)?;
        if parsed.saved {
            return Err(UprivError::VaultPathNotFound(key.into()));
        }
        let src = locate_backup_zip(root, vault_id, key)?;
        move_into_saves(vault_dir, &src, parsed.file).map(|_| ())
    })
}

/// Move `src` into `saves/` beside it as `file`. A pin whose name is already
/// a vault zip there keeps that one and drops `src`.
fn move_into_saves(vault_dir: &Path, src: &Path, file: &str) -> Result<PathBuf> {
    ensure_backups_not_read(vault_dir, &[src.to_path_buf()])?;
    let folder = src
        .parent()
        .ok_or_else(|| UprivError::VaultPathNotFound(file.into()))?;
    let saves = if folder.file_name().is_some_and(|name| name == SAVES_DIR) {
        folder.to_path_buf()
    } else {
        folder.join(SAVES_DIR)
    };
    crate::host_fs::create_dir_all_private(&saves)?;
    let dest = saves.join(file);
    if dest == src {
        return Ok(dest);
    }
    match crate::host_fs::symlink_metadata(&dest) {
        Ok(meta) if meta.file_type().host_is_file() => {
            if !super::zip_io::zip_contains_store_header(&dest) {
                return Err(UprivError::VaultStoreInvalid {
                    path: dest,
                    detail: "backup pin name is already taken".into(),
                });
            }
            crate::host_fs::remove_file(src)?;
            return Ok(dest);
        }
        Ok(_) => return Err(UprivError::VaultPathNotFound(file.into())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    crate::host_fs::rename_no_replace(src, &dest)?;
    Ok(dest)
}

/// `backup_rename`: name a backup, or take its name away with an empty one.
/// The name follows the vault id in the file name; naming a backup pins it,
/// in one rename into `saves/`. Its entry on the list follows in the same
/// step; a rename cut short only stops that zip from being deleted
/// automatically. Refused while the backup is being exported.
pub fn rename_backup(
    root: &VaultRoot,
    vault_id: &str,
    key: &str,
    name: &str,
) -> Result<BackupEntry> {
    with_backups_settled(root, vault_id, |vault_dir| {
        let parsed = parse_backup_key(key)?;
        let zip =
            parse_zip_name(parsed.file).ok_or_else(|| UprivError::VaultPathNotFound(key.into()))?;
        let src = locate_backup_zip(root, vault_id, key)?;
        let file = if name.trim().is_empty() && zip.name.is_empty() {
            parsed.file.to_string()
        } else {
            named_zip_filename(&zip.stamp, &zip.id, name)?
        };
        let dest = move_into_saves(vault_dir, &src, &file)?;
        let previous = parsed.file.to_string();
        update_vault_persistence(vault_dir, vault_id, |persistence| {
            for written in persistence
                .backups_written
                .iter_mut()
                .filter(|written| written.name == previous)
            {
                written.name = file.clone();
            }
        })?;
        let size_bytes = crate::host_fs::metadata(&dest)?.len();
        let named = parse_zip_name(&file)
            .map(|parsed| parsed.name)
            .unwrap_or_default();
        let vault_header = load_header(vault_dir.join(STORE_DIR_NAME)).ok();
        let vault = ZipsOf::from_header(vault_header.as_ref());
        let (header, embedded_id) = backup_zip_meta(&dest);
        let entry_vault_id = embedded_id.unwrap_or_else(|| zip.id.clone());
        Ok(BackupEntry {
            key: entry_key(parsed.folder, true, &file),
            created_at: crate::time::filename_stamp_to_iso(&zip.stamp).unwrap_or_default(),
            stamp: zip.stamp,
            file_name: file,
            name: named,
            vault_id: entry_vault_id,
            size_bytes,
            saved: true,
            path: dest,
            weaker_unlock: weaker_unlock(header.as_ref(), vault.kdf),
            stronger_unlock: stronger_unlock(header.as_ref(), vault.kdf),
            different_password: different_password(header.as_ref(), vault),
        })
    })
}

/// `backup_folder_forget`: Upriv stops listing a folder that holds zips of
/// this vault, and forgets the zips it wrote there and those whose delete
/// did not finish there. The files stay, and nothing reads them again.
pub fn forget_backup_folder(root: &VaultRoot, vault_id: &str, folder: &str) -> Result<()> {
    if folder == DATA_FOLDER_REF || !is_folder_key(folder) {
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

/// The person selected a backup folder: when this device wrote there
/// before, its next backup makes the vault's folder there again if it is
/// missing, rather than reading the absence as a drive that is away.
pub(crate) fn reuse_selected_backup_folder(root: &VaultRoot, vault_id: &str) -> Result<()> {
    let vault_dir = root.vault_dir(vault_id)?;
    let target = targets(root, vault_id, &vault_dir).selected;
    if target.is_data_folder() {
        return Ok(());
    }
    let key = this_device().record_key();
    let dir = target.dir.to_string_lossy();
    let vault_dir = vault_dir.as_path();
    let Some(saved) = load_vault_persistence(vault_dir)? else {
        return Ok(());
    };
    if !saved
        .backup_folders
        .iter()
        .any(|folder| folder.dir == dir && folder.device == key && !folder.reuse)
    {
        return Ok(());
    }
    update_vault_persistence(vault_dir, vault_id, |persistence| {
        for folder in persistence
            .backup_folders
            .iter_mut()
            .filter(|folder| folder.dir == dir && folder.device == key)
        {
            folder.reuse = true;
        }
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

/// A vault's backups outside the data folder, read before a delete takes the
/// record of them away: per folder, the zips it wrote there and the zips
/// whose delete did not finish there.
pub(crate) struct OutsideZips {
    folders: Vec<OutsideFolder>,
}

struct OutsideFolder {
    dir: PathBuf,
    /// The zips this vault wrote there.
    written: Vec<String>,
    /// What the delete erases there: the zips whose delete did not finish,
    /// set aside or not yet, and, when asked, the zips it wrote.
    targets: Vec<PathBuf>,
    /// The folder answered within [`FOLDER_STATUS_CHECK_LIMIT`]; only one
    /// with targets is asked.
    answers: bool,
}

/// Read the backups `vault_dir`'s vault keeps outside the data folder, and
/// ask each folder that holds something to erase whether it answers.
/// `with_written` takes the zips it wrote too. Nothing is read from a folder
/// before it answers, so a drive that stopped answering holds nothing up.
pub(crate) fn outside_zips(vault_dir: &Path, with_written: bool) -> OutsideZips {
    let Some(saved) = load_vault_persistence(vault_dir).ok().flatten() else {
        return OutsideZips {
            folders: Vec::new(),
        };
    };
    let folders = saved
        .backup_folders
        .iter()
        .filter_map(|folder| {
            let dir = PathBuf::from(&folder.dir);
            let written: Vec<String> = saved
                .written_in(&folder.reference)
                .map(|written| written.name.clone())
                .collect();
            let mut targets: Vec<PathBuf> = saved
                .deleting_in(&folder.reference)
                .flat_map(|deleting| record_places(&dir, deleting))
                .collect();
            if with_written {
                targets.extend(written.iter().flat_map(|name| zip_places(&dir, name)));
            }
            if written.is_empty() && targets.is_empty() {
                return None;
            }
            let answers = !targets.is_empty()
                && check_readable(&dir, FOLDER_STATUS_CHECK_LIMIT) == FolderState::Ok;
            Some(OutsideFolder {
                dir,
                written,
                targets,
                answers,
            })
        })
        .collect();
    OutsideZips { folders }
}

impl OutsideZips {
    /// The folders that hold zips this vault wrote.
    pub(crate) fn written_folders(&self) -> Vec<PathBuf> {
        self.folders
            .iter()
            .filter(|folder| !folder.written.is_empty())
            .map(|folder| folder.dir.clone())
            .collect()
    }

    /// True when the delete erases something outside the data folder.
    pub(crate) fn has_targets(&self) -> bool {
        self.folders.iter().any(|folder| !folder.targets.is_empty())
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
    /// Upriv's that is left empty. Returns the folders that kept a target:
    /// they did not answer, or a zip could not be erased, which the log names
    /// by its reason. A stop ends it.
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
                Err(UprivError::JobCancelled) => return Err(UprivError::JobCancelled),
                Err(error) => {
                    let class = classify_write_failure(&error);
                    log_event(
                        LogLevel::Warn,
                        "vault_delete_outside_kept",
                        &[("reason", class.reason), ("kind", class.kind)],
                    );
                    kept.push(folder.dir.clone());
                    continue;
                }
            }
            // A folder that still holds anything refuses, and stays.
            let _ = crate::host_fs::remove_dir(folder.dir.join(SAVES_DIR));
            let _ = crate::host_fs::remove_dir(&folder.dir);
            if let Some(shared) = folder.dir.parent() {
                if crate::folder_list::names_folder(
                    shared,
                    crate::folder_list::SHARED_BACKUPS_CONTAINER,
                ) {
                    let _ = crate::host_fs::remove_dir(shared);
                }
            }
        }
        Ok(kept)
    }
}

/// Where a zip this vault wrote can be in a backup folder: in it, or in its
/// `saves/` once pinned, as retention finds it.
fn zip_places(dir: &Path, name: &str) -> [PathBuf; 2] {
    [dir.join(name), dir.join(SAVES_DIR).join(name)]
}

/// The name a zip takes while its delete runs: `<name>.deleting`.
pub(super) fn set_aside_name(name: &str) -> String {
    format!("{name}{SET_ASIDE_SUFFIX}")
}

/// Export backups of this vault into `dest_dir` as the job `job_id`. Each
/// exported backup is a Stored `.zip` holding its vault in
/// `<stem>/<backup_vault_id>/` (the same two-folder package a vault export
/// writes). One backup is written as `<name>-backup.zip` when named or
/// `<stamp>-<id>-backup.zip` when unnamed; several go into one Stored zip,
/// `upriv-backups-<id>.zip`, holding each backup as its own packaged
/// `-backup.zip` inside `upriv-backups-<id>/`. A name already in the folder
/// is never replaced: the file takes the next free number after an underscore
/// (`<stem>_2.zip`, `upriv-backups-<id>_2.zip`, with its outer folder named
/// the same) and the export logs `backup_export_numbered`. A stopped or failed
/// export leaves no file.
///
/// Backups are frozen files, so this vault may be open and every other export
/// stays free. Until the export ends, delete and rename of this vault refuse,
/// delete, pin, and rename of these backups refuse (`backup_in_use`), and
/// retention leaves them for a later close.
pub fn export_backups(
    root: &VaultRoot,
    vault_id: &str,
    keys: &[String],
    dest_dir: &Path,
    job_id: &str,
) -> Result<ExportedFile> {
    let written = Job::run(job_id, JobKind::BackupExport, Some(vault_id), |job| {
        write_backup_export(root, vault_id, keys, dest_dir, job)
    });
    log_backup_export_numbered(vault_id, &written);
    written
}

fn write_backup_export(
    root: &VaultRoot,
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
        refuse_if_held_elsewhere(root, vault_id)?;
        let sources = backup_export_sources(root, vault_id, keys)?;
        let zips = sources.iter().map(|source| source.path.clone()).collect();
        Ok((BackupReadGuard::enter(&vault_dir, zips)?, sources))
    })?;
    let stem = match sources.as_slice() {
        [single] => single_backup_export_stem(&single.file),
        _ => format!("upriv-backups-{vault_id}"),
    };
    let target = NumberedExportTarget::new(dest_dir, NumberedExportName::new(&stem, "zip"))?;
    let outer_stem = target.stem();
    target.write(
        root,
        job,
        UnfinishedWork::BackupExport,
        Some(vault_id),
        |partial| match sources.as_slice() {
            [single] => super::zip_io::repackage_store_zip_to_path(
                &single.path,
                &super::package::Package::new(&outer_stem, &single.vault_id),
                partial,
                job,
            ),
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
                super::zip_io::zip_packaged_backups_to_path(&outer_stem, &entries, partial, job)
            }
        },
    )
}

/// Export file stem for a single backup zip: `<name>-backup` when named, or
/// `<stamp>-<id>-backup` when unnamed.
fn single_backup_export_stem(file_name: &str) -> String {
    if let Some(parsed) = parse_zip_name(file_name) {
        let named = parsed.name.trim();
        if !named.is_empty() && named != "." && named != ".." && !named.contains(['/', '\\']) {
            return format!("{named}-backup");
        }
    }
    let base = file_name.strip_suffix(".zip").unwrap_or(file_name);
    format!("{base}-backup")
}

/// The vault folder id written inside an exported backup zip: `[vault].id`
/// from the backup's own `config.toml`, falling back to its filename id, then
/// the current vault's id.
fn backup_export_vault_id(
    source: &Path,
    file_name: &str,
    current_vault_id: &str,
) -> Result<String> {
    let (_, embedded_id) = backup_zip_meta(source);
    if let Some(id) = embedded_id.and_then(|id| {
        let trimmed = id.trim();
        crate::paths::slug_id_is_valid(trimmed).then(|| trimmed.to_string())
    }) {
        return Ok(id);
    }
    if let Some(parsed) = parse_zip_name(file_name) {
        if crate::paths::slug_id_is_valid(&parsed.id) {
            return Ok(parsed.id);
        }
    }
    Ok(crate::paths::vault_id_component(current_vault_id)?.to_string())
}

/// `backup_export_numbered` when the name was taken and the file got a number.
/// How the export ended is the job's own log. No path or name goes to the log.
fn log_backup_export_numbered(vault_id: &str, written: &Result<ExportedFile>) {
    let Ok(file) = written else {
        return;
    };
    if file.number <= 1 {
        return;
    }
    let number = file.number.to_string();
    let mut fields = vec![("number", number.as_str())];
    fields.extend(vault_id_log_field(vault_id));
    log_event(LogLevel::Info, "backup_export_numbered", &fields);
}

struct BackupExportSource {
    file: String,
    bundle_name: String,
    path: PathBuf,
    vault_id: String,
}

/// Each backup to export once, with the `-backup.zip` name it takes in a
/// bundle and its internal vault id. Zips that share a name are told apart by
/// their folder (`saves-<stem>.zip` when the same file sits in standard and
/// `saves/`, `<folder>-<stem>.zip` outside the data folder), or numbered
/// (`<stem>_2.zip`, …) when two distinct backups share a display name.
fn backup_export_sources(
    root: &VaultRoot,
    vault_id: &str,
    keys: &[String],
) -> Result<Vec<BackupExportSource>> {
    if keys.is_empty() {
        return Err(UprivError::VaultPathNotFound(vault_id.into()));
    }
    let mut seen = std::collections::BTreeSet::new();
    let mut rows: Vec<(String, String, bool, PathBuf, String)> = Vec::new();
    for key in keys {
        let parsed = parse_backup_key(key)?;
        let path = locate_backup_zip(root, vault_id, key)?;
        if !seen.insert(path.clone()) {
            continue;
        }
        let entry_vault_id = backup_export_vault_id(&path, parsed.file, vault_id)?;
        rows.push((
            parsed.file.to_string(),
            parsed.folder.to_string(),
            parsed.saved,
            path,
            entry_vault_id,
        ));
    }
    // The zips that keep their plain name come first: the data folder, standard ones.
    rows.sort_by_key(|(_, folder, saved, _, _)| (folder != DATA_FOLDER_REF, *saved));
    let non_saved_files: std::collections::BTreeSet<String> = rows
        .iter()
        .filter(|(_, _, saved, _, _)| !*saved)
        .map(|(file, _, _, _, _)| file.clone())
        .collect();
    let mut used = std::collections::BTreeSet::new();
    let mut entries: Vec<BackupExportSource> = Vec::new();
    for (file, folder, saved, path, entry_vault_id) in rows {
        let stem = single_backup_export_stem(&file);
        let mut candidates = vec![format!("{stem}.zip")];
        if saved && non_saved_files.contains(&file) {
            candidates.push(format!("saves-{stem}.zip"));
        }
        if folder != DATA_FOLDER_REF {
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
            file,
            bundle_name,
            path,
            vault_id: entry_vault_id,
        });
    }
    Ok(entries)
}

/// One listing per directory. A stamp is taken by a finished zip, a
/// `.partial`, or a zip set aside for its delete.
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
        if stamp_from_zip_name(name).as_deref() == Some(stamp)
            && entry.file_type().is_ok_and(|kind| kind.host_is_file())
        {
            return true;
        }
    }
    false
}

fn stamp_is_used(backups: &Path, stamp: &str) -> bool {
    dir_has_stamp(backups, stamp) || dir_has_stamp(&backups.join(SAVES_DIR), stamp)
}

fn next_stamp(stamp: &str) -> String {
    let n = stamp.parse::<u64>().unwrap_or(0).saturating_add(1);
    format!("{n:014}")
}

/// The stamps on this vault's list: a zip in another folder holds one too, so
/// a name is never on the list for two zips.
fn listed_stamps(vault_dir: &Path) -> HashSet<String> {
    load_vault_persistence(vault_dir)
        .ok()
        .flatten()
        .map(|saved| {
            saved
                .backups_written
                .iter()
                .filter_map(|written| stamp_from_zip_name(&written.name))
                .collect()
        })
        .unwrap_or_default()
}

fn unused_backup_stamp(
    backups: &Path,
    listed: &HashSet<String>,
    mut stamp: String,
) -> Result<String> {
    for _ in 0..64 {
        if is_backup_stamp(&stamp) && !listed.contains(&stamp) && !stamp_is_used(backups, &stamp) {
            return Ok(stamp);
        }
        stamp = next_stamp(&stamp);
    }
    Err(UprivError::VaultStoreInvalid {
        path: backups.to_path_buf(),
        detail: "could not allocate a unique backup stamp".into(),
    })
}

pub(crate) fn copy_ciphertext_tree(src: &Path, dst: &Path, job: &Job) -> Result<()> {
    crate::host_fs::create_dir_all(dst)?;
    for entry in crate::host_fs::read_dir(src)? {
        job.ensure_running()?;
        let entry = entry?;
        let to = dst.join(entry.file_name());
        let ft = entry.file_type()?;
        if ft.is_symlink() {
            return Err(UprivError::VaultStoreInvalid {
                path: entry.path(),
                detail: "refusing to copy a symlink into a backup".into(),
            });
        }
        if ft.host_is_dir() {
            copy_ciphertext_tree(&entry.path(), &to, job)?;
        } else if ft.host_is_file() {
            copy_regular_nofollow(&entry.path(), &to)?;
        } else {
            return Err(UprivError::VaultStoreInvalid {
                path: entry.path(),
                detail: "refusing to copy a special file into a backup".into(),
            });
        }
    }
    // Children are already durable (each file is synced before this). Syncing
    // the directory publishes their names. Same helper import uses.
    sync_dir(dst)?;
    Ok(())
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

/// Persist a directory entry. No-op off Unix, where opening a directory for
/// `sync_all` is not the same call. A storage-access directory open is a local
/// stand-in, so syncing it neither publishes the rename nor should fail the
/// write after the provider already returned. A file system that offers no
/// folder flush has nothing more to do.
pub(super) fn sync_dir(path: &Path) -> Result<()> {
    if crate::host_fs::is_bridge_path(path) {
        return Ok(());
    }
    #[cfg(unix)]
    {
        let dir = crate::host_fs::File::open(path)?;
        match dir.sync_all() {
            Err(error) if !flush_is_unsupported(&error) => return Err(error.into()),
            _ => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

fn copy_regular_nofollow(src: &Path, dst: &Path) -> Result<()> {
    #[cfg(unix)]
    let mut input = {
        use std::os::unix::fs::OpenOptionsExt;
        crate::host_fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(src)
            .map_err(|_| UprivError::VaultStoreInvalid {
                path: src.to_path_buf(),
                detail: "refusing to copy a symlink into a backup".into(),
            })?
    };
    #[cfg(not(unix))]
    let mut input = crate::host_fs::File::open(src)?;
    let meta = input.metadata()?;
    if !meta.host_is_file() {
        return Err(UprivError::VaultStoreInvalid {
            path: src.to_path_buf(),
            detail: "refusing to copy a non-regular file into a backup".into(),
        });
    }
    let mut output = crate::host_fs::File::create(dst)?;
    std::io::copy(&mut input, &mut output)?;
    output.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[allow(unused_imports)]
    use crate::host_fs::HostFsQuery;
    use crate::test_support::{backup_rows, test_job_id, vault_root_with, FAST_KDF, OTHER_KDF};
    use crate::vault::create_vault;

    /// Delete the vault `notes` in `keys` mode, with the zips it wrote outside
    /// the data folder when `outside`.
    fn delete_notes(root: &VaultRoot, outside: bool) -> Result<crate::vault::VaultDeleteOutcome> {
        delete_notes_in(root, outside, DeleteMode::Keys)
    }

    /// Delete the backups `keys` of the vault `notes` by its setting.
    fn delete_keys(
        root: &VaultRoot,
        keys: &[String],
    ) -> Result<super::super::backup_delete::BackupDeleteOutcome> {
        super::super::backup_delete::delete_backups(root, "notes", keys, false, &test_job_id())
    }

    fn delete_notes_in(
        root: &VaultRoot,
        outside: bool,
        mode: DeleteMode,
    ) -> Result<crate::vault::VaultDeleteOutcome> {
        let choice = crate::config::vault_config::VaultDeletingSection {
            outside_backups: outside,
            mode,
        };
        crate::vault::delete_vault(root, "notes", choice, false, &test_job_id())
    }

    /// Leave the zip `written` as a backup delete cut short leaves it:
    /// recorded with `mode`, off the list of written zips, and set aside as
    /// `<name>.deleting` when `set_aside`. Returns where it is now.
    fn cut_off_backup_delete(
        root: &VaultRoot,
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
                    name: name.to_string(),
                    folder: written.folder.clone(),
                    saved: false,
                    mode,
                });
        })
        .unwrap();
        if !set_aside {
            return written.path.clone();
        }
        let aside = written
            .path
            .with_file_name(format!("{name}{SET_ASIDE_SUFFIX}"));
        crate::host_fs::rename(&written.path, &aside).unwrap();
        aside
    }

    /// Overwrites of the vault `notes` write zeros, so a test reads them.
    #[cfg(unix)]
    fn zero_wipes(root: &VaultRoot) {
        let dir = root.vault_dir("notes").unwrap();
        let mut config = load_vault_config(&dir).unwrap();
        config.security.wipe_pattern = crate::config::vault_config::VaultWipePattern::Zeros;
        crate::config::save_vault_config(&dir, &config).unwrap();
    }

    fn sample_config(id: &str, name: &str) -> crate::config::VaultConfig {
        toml::from_str(&format!(
            r#"
[vault]
id = "{id}"
display_name = "{name}"
order = 1
[storage]
mode = "encrypted_dir"
"#
        ))
        .expect("config")
    }

    #[test]
    fn a_change_whose_backup_is_stopped_alone_goes_on_with_no_zip_left() {
        let (_tmp, root) = vault_root_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let job = Job::start(&test_job_id()).unwrap();
        job.stop_backup_alone();
        let copied = backup_before_password_change(&root, "notes", 0, &job).unwrap();
        assert_eq!(copied, CopyBefore::Skipped(BackupSkip::Stopped));
        job.ensure_running().expect("the change goes on");
        let saves = root
            .vault_dir("notes")
            .unwrap()
            .join(BACKUPS_DIR)
            .join(SAVES_DIR);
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
        let (_tmp, root) = vault_root_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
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
        let (_tmp, root) = vault_root_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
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
            "data/saves/../x.zip",
            "f/20260101000000-notes.zip",
            "elsewhere/20260101000000-notes.zip",
            "20260101000000-notes.zip",
        ] {
            assert!(
                promote_backup_save(&root, "notes", bad).is_err(),
                "promote must reject {bad}"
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
        let backups = tmp.path().join("backups");
        let saves = backups.join("saves");
        crate::host_fs::create_dir_all(&saves).unwrap();
        let finished = backups.join("20260101000000-notes.zip");
        let saved = saves.join("20260101000001-notes.zip");
        let other = backups.join("notes.partial");
        for keep in [&finished, &saved, &other] {
            crate::host_fs::write(keep, b"keep").unwrap();
        }
        let unfinished = [
            backups.join("20260101000002-notes.zip.partial"),
            saves.join("20260101000003-notes.zip.partial"),
        ];
        for path in &unfinished {
            crate::host_fs::write(path, b"half").unwrap();
        }

        discard_unfinished_backups(tmp.path());

        assert!(!unfinished[0].host_exists());
        assert!(!unfinished[1].host_exists());
        assert!(finished.host_exists());
        assert!(saved.host_exists());
        assert!(other.host_exists());
    }

    #[test]
    fn discarding_unfinished_backups_needs_no_backups_folder() {
        let tmp = tempfile::tempdir().unwrap();
        discard_unfinished_backups(tmp.path());
    }

    #[test]
    fn copy_ciphertext_tree_preserves_bytes() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("store");
        crate::host_fs::create_dir_all(src.join("header")).unwrap();
        crate::host_fs::create_dir_all(src.join("data")).unwrap();
        crate::host_fs::write(src.join("header").join("vault.header"), b"header-bytes").unwrap();
        crate::host_fs::write(src.join("data").join("a.blob"), b"cipher-bytes").unwrap();
        let dst = tmp.path().join("frozen");
        copy_ciphertext_tree(&src, &dst, &Job::untracked()).unwrap();
        assert_eq!(
            crate::host_fs::read(dst.join("header").join("vault.header")).unwrap(),
            b"header-bytes"
        );
        assert_eq!(
            crate::host_fs::read(dst.join("data").join("a.blob")).unwrap(),
            b"cipher-bytes"
        );
    }

    #[test]
    fn close_backup_is_one_stored_zip() {
        let (_tmp, root) = vault_root_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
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
        let zip = root
            .vault_dir("notes")
            .unwrap()
            .join("backups")
            .join(format!("{stamp}-notes.zip"));
        assert!(zip.host_is_file());
        let listed = list_backups(&root, "notes").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].stamp, stamp);
        assert_eq!(listed[0].file_name, format!("{stamp}-notes.zip"));
        assert!(!listed[0].saved);
        let backups = zip.parent().unwrap();
        crate::host_fs::write(backups.join(format!("{stamp}.zip")), b"not-a-backup").unwrap();
        crate::host_fs::write(backups.join(format!("{stamp}-nope.zip")), b"bad-id").unwrap();
        let listed = list_backups(&root, "notes").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].file_name, format!("{stamp}-notes.zip"));
        let out = tempfile::tempdir().unwrap();
        let extracted = out.path().join("store");
        super::super::zip_io::unzip_store_path(&zip, &extracted, &Job::untracked()).unwrap();
        assert!(extracted.join("header").join("vault.header").host_is_file());
        let notice_name = crate::store::STORE_DANGER_FILE_NAME;
        let packed = format!("{}/{notice_name}", crate::paths::STORE_DIR_NAME);
        let mut archive = zip::ZipArchive::new(crate::host_fs::File::open(&zip).unwrap()).unwrap();
        let mut found = false;
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index).unwrap();
            if entry.name() == packed {
                let mut body = Vec::new();
                std::io::Read::read_to_end(&mut entry, &mut body).unwrap();
                let on_disk = crate::host_fs::read(
                    root.vault_dir("notes")
                        .unwrap()
                        .join(crate::paths::STORE_DIR_NAME)
                        .join(notice_name),
                )
                .unwrap();
                assert_eq!(body, on_disk);
                found = true;
            }
        }
        assert!(found, "backup zip keeps the store danger notice");
        let index = crate::host_fs::read(
            extracted
                .join(crate::store::INDEX_DIR_NAME)
                .join(crate::store::INDEX_FILE_NAME),
        )
        .unwrap();
        assert_eq!(
            crate::host_fs::read(
                extracted
                    .join(crate::store::INDEX_DIR_NAME)
                    .join(crate::store::INDEX_COPY_FILE_NAME),
            )
            .unwrap(),
            index
        );
        assert!(!extracted.join("config.toml").host_exists());
        assert!(!extracted.join("README.md").host_exists());
        let readme = super::super::zip_io::read_zip_root_entry(
            crate::host_fs::File::open(&zip).unwrap(),
            super::super::embedded_settings::ZIP_README_ENTRY,
        )
        .unwrap()
        .expect("README.md");
        let store_bytes = super::super::sum_regular_file_bytes(
            &root
                .vault_dir("notes")
                .unwrap()
                .join(crate::paths::STORE_DIR_NAME),
        )
        .unwrap();
        let expected =
            super::super::embedded_settings::store_zip_readme(&stamp, store_bytes).unwrap();
        assert_eq!(readme, expected.into_bytes());
        // A backup holds its envelope at the zip root; its settings name the vault.
        let carried =
            crate::vault::read_import_zip_bytes_settings(&crate::host_fs::read(&zip).unwrap())
                .unwrap();
        assert_eq!(carried.vault_name.as_deref(), Some("Notes"));
        let parsed = carried.settings.expect("config.toml");
        assert_eq!(parsed.config.vault.display_name, "Notes");
        assert_eq!(parsed.kdf, Some(FAST_KDF));
        promote_backup_save(&root, "notes", &format!("data/{stamp}-notes.zip")).unwrap();
        let saved = root
            .vault_dir("notes")
            .unwrap()
            .join("backups")
            .join("saves")
            .join(format!("{stamp}-notes.zip"));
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

    #[test]
    fn save_now_pins_a_zip_that_close_retention_keeps() {
        let (_tmp, root) = vault_root_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let saved = save_backup_now(&root, "notes", &test_job_id())
            .unwrap()
            .entry;
        assert!(saved.saved);
        let zip = root
            .vault_dir("notes")
            .unwrap()
            .join("backups")
            .join("saves")
            .join(&saved.file_name);
        assert!(super::super::zip_io::zip_contains_store_header(&zip));
        let zip_len = crate::host_fs::metadata(&zip).unwrap().len();
        assert_eq!(saved.size_bytes, zip_len);
        assert_eq!(list_backups(&root, "notes").unwrap(), vec![saved.clone()]);

        // `keep_last = 1` rotates standard backups only.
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
        let (_tmp, root) = vault_root_with(&[]);
        let mut config = sample_config("notes", "Notes");
        config.backup.enabled = false;
        create_vault(&root, config, b"pass-word-ok", FAST_KDF).unwrap();
        let saved = save_backup_now(&root, "notes", &test_job_id())
            .unwrap()
            .entry;
        assert_eq!(list_backups(&root, "notes").unwrap(), vec![saved]);
    }

    #[test]
    fn a_save_holds_the_primary_index_twice_when_a_seal_stopped_between_them() {
        let (_tmp, root) = vault_root_with(&[]);
        let mut config = sample_config("notes", "Notes");
        config.backup.enabled = false;
        create_vault(&root, config, b"pass-word-ok", FAST_KDF).unwrap();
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
        for name in ["store/index/root.idx.enc", "store/index/root.idx.enc.copy"] {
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
        let (_tmp, root) = vault_root_with(&[]);
        let mut config = sample_config("notes", "Notes");
        config.backup.enabled = false;
        create_vault(&root, config, b"pass-word-ok", FAST_KDF).unwrap();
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
        let (_tmp, root) = vault_root_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let job = test_job_id();
        crate::session::cancel_job(&job).unwrap();
        assert!(matches!(
            save_backup_now(&root, "notes", &job),
            Err(UprivError::JobCancelled)
        ));

        let vault_dir = root.vault_dir("notes").unwrap();
        let id = test_job_id();
        let running = Job::start(&id).unwrap();
        crate::session::cancel_job(&id).unwrap();
        assert!(matches!(
            running.settle(write_backup_zip(
                &vault_dir,
                "notes",
                &vault_dir.join(BACKUPS_DIR),
                BackupDir::Saves,
                &HashSet::new(),
                &running
            )),
            Err(UprivError::JobCancelled)
        ));
        let saves = vault_dir.join("backups").join("saves");
        assert_eq!(crate::host_fs::read_dir(&saves).unwrap().count(), 0);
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
        let (_tmp, root) = vault_root_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let backups = vault_dir.join(BACKUPS_DIR);

        // The rename and the flushes of a save finish its job.
        let id = test_job_id();
        let saving = Job::start(&id).unwrap();
        write_backup_zip(
            &vault_dir,
            "notes",
            &backups,
            BackupDir::Saves,
            &HashSet::new(),
            &saving,
        )
        .unwrap();
        assert!(matches!(
            crate::session::cancel_job(&id),
            Err(UprivError::JobNotStoppable)
        ));

        // The backup at the start of a password change is one step of that change.
        let id = test_job_id();
        let changing = Job::start(&id).unwrap();
        write_backup_zip(
            &vault_dir,
            "notes",
            &backups,
            BackupDir::ChangeSave,
            &HashSet::new(),
            &changing,
        )
        .unwrap();
        assert_eq!(
            crate::session::cancel_job(&id).unwrap(),
            crate::session::JobStop::Stopping
        );
    }

    #[test]
    fn save_now_refuses_an_open_vault_and_leaves_no_file() {
        use crate::vault::{close_vault, open_vault};

        let (_tmp, root) = vault_root_with(&[]);
        let mut config = sample_config("notes", "Notes");
        config.backup.enabled = false;
        create_vault(&root, config, b"pass-word-ok", FAST_KDF).unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let err = save_backup_now(&root, "notes", &test_job_id()).unwrap_err();
        assert!(matches!(err, UprivError::VaultMustBeClosed));
        let backups = root.vault_dir("notes").unwrap().join("backups");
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

    #[test]
    fn each_store_zip_is_listed_by_file_name() {
        let (_tmp, root) = vault_root_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let stamp = close_backup_zip(&root, "notes", &Job::untracked())
            .unwrap()
            .stamp;
        let backups = root.vault_dir("notes").unwrap().join("backups");
        let original = backups.join(format!("{stamp}-notes.zip"));
        let other = backups.join(format!("{stamp}-other.zip"));
        crate::host_fs::copy(&original, &other).unwrap();
        crate::host_fs::write(backups.join(format!("{stamp}-extra.zip")), b"not-a-vault").unwrap();
        let listed = list_backups(&root, "notes").unwrap();
        let names: Vec<String> = listed.iter().map(|entry| entry.file_name.clone()).collect();
        assert_eq!(
            names,
            vec![format!("{stamp}-notes.zip"), format!("{stamp}-other.zip"),]
        );
        let found = locate_backup_zip(&root, "notes", &format!("data/{stamp}-other.zip")).unwrap();
        assert_eq!(found, other);
        delete_keys(&root, &[format!("data/{stamp}-other.zip")]).unwrap();
        assert!(!other.host_exists());
        assert!(original.host_is_file());
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 1);
    }

    #[test]
    fn same_file_name_in_saves_is_a_separate_backup() {
        let (_tmp, root) = vault_root_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let stamp = close_backup_zip(&root, "notes", &Job::untracked())
            .unwrap()
            .stamp;
        let backups = root.vault_dir("notes").unwrap().join("backups");
        let name = format!("{stamp}-notes.zip");
        let original = backups.join(&name);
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
            &[format!("data/{name}"), format!("data/saves/{name}")],
            bundle_dir.path(),
            &test_job_id(),
        )
        .unwrap();
        let expected_name = format!("{}-backup.zip", name.strip_suffix(".zip").unwrap());
        assert_eq!(
            zip_entry_names(&bundle.path),
            vec![
                "upriv-backups-notes/".to_string(),
                format!("upriv-backups-notes/{expected_name}"),
                format!("upriv-backups-notes/saves-{expected_name}"),
            ]
        );
        let key = format!("data/{name}");
        delete_keys(&root, &[key.clone(), key]).unwrap();
        assert!(!original.host_exists());
        assert!(pinned.host_is_file());
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 1);
        assert!(list_backups(&root, "notes").unwrap()[0].saved);
    }

    #[test]
    fn promote_keeps_the_zip_when_the_pin_name_is_not_a_vault() {
        let (_tmp, root) = vault_root_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let stamp = close_backup_zip(&root, "notes", &Job::untracked())
            .unwrap()
            .stamp;
        let backups = root.vault_dir("notes").unwrap().join("backups");
        let name = format!("{stamp}-notes.zip");
        let original = backups.join(&name);
        let saves = backups.join("saves");
        crate::host_fs::create_dir_all(&saves).unwrap();
        crate::host_fs::write(saves.join(&name), b"not-a-vault").unwrap();
        let err = promote_backup_save(&root, "notes", &format!("data/{name}")).unwrap_err();
        assert!(matches!(err, UprivError::VaultStoreInvalid { .. }));
        assert!(original.host_is_file());
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn symlink_is_not_a_backup() {
        let (_tmp, root) = vault_root_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let stamp = close_backup_zip(&root, "notes", &Job::untracked())
            .unwrap()
            .stamp;
        let backups = root.vault_dir("notes").unwrap().join("backups");
        let name = format!("{stamp}-notes.zip");
        let original = backups.join(&name);
        let hold = backups.join("hold.zip");
        crate::host_fs::rename(&original, &hold).unwrap();
        std::os::unix::fs::symlink(&hold, &original).unwrap();
        assert!(list_backups(&root, "notes").unwrap().is_empty());
        let key = format!("data/{name}");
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

    /// A vault `notes` with two standard backups, and their keys.
    fn vault_with_two_backups() -> (tempfile::TempDir, VaultRoot, String, String) {
        let (tmp, root) = vault_root_with(&[]);
        let mut config = sample_config("notes", "Notes");
        config.backup.mode = VaultBackupMode::KeepAll;
        create_vault(&root, config, b"pass-word-ok", FAST_KDF).unwrap();
        let first = close_backup_zip(&root, "notes", &Job::untracked())
            .unwrap()
            .stamp;
        let second = close_backup_zip(&root, "notes", &Job::untracked())
            .unwrap()
            .stamp;
        (
            tmp,
            root,
            format!("data/{first}-notes.zip"),
            format!("data/{second}-notes.zip"),
        )
    }

    /// The file a key names.
    fn file_of(key: &str) -> &str {
        key.rsplit('/').next().unwrap()
    }

    fn backup_export_name(key: &str) -> String {
        format!("{}.zip", single_backup_export_stem(file_of(key)))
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
        assert_eq!(written.path, out.path().join(backup_export_name(&name)));
        assert_eq!(written.number, 1);
        let bytes = crate::host_fs::read(&written.path).unwrap();
        assert_eq!(written.size, bytes.len() as u64);

        let stem = single_backup_export_stem(file_of(&name));
        let names = zip_entry_names(&written.path);
        assert!(names.contains(&format!("{stem}/")));
        assert!(names.contains(&format!("{stem}/notes/")));
        assert!(names.contains(&format!("{stem}/notes/README.md")));
        assert!(names.contains(&format!("{stem}/notes/config.toml")));
        assert!(names.contains(&format!("{stem}/notes/store/header/vault.header")));

        // Imports cleanly and preserves settings and store contents.
        let carried = crate::vault::read_import_zip_bytes_settings(&bytes).unwrap();
        assert_eq!(carried.vault_name.as_deref(), Some("Notes"));
        let imported = crate::vault::import_store_zip(
            &root,
            sample_config("from-export", "From export"),
            &bytes,
            &test_job_id(),
        )
        .unwrap();
        crate::vault::open_vault(&root, &imported, b"pass-word-ok").unwrap();
        crate::vault::close_vault(&root, &imported).unwrap();
    }

    #[test]
    fn the_same_backup_twice_is_one_file() {
        let (_tmp, root, name, _) = vault_with_two_backups();
        let out = tempfile::tempdir().unwrap();
        let stamps = [name.clone(), name.clone()];
        let written = export_backups(&root, "notes", &stamps, out.path(), &test_job_id()).unwrap();
        assert_eq!(written.path, out.path().join(backup_export_name(&name)));
    }

    #[test]
    fn several_backups_are_one_stored_zip_holding_packaged_backup_zips() {
        let (_tmp, root, first, second) = vault_with_two_backups();
        let out = tempfile::tempdir().unwrap();
        let stamps = [first.clone(), second.clone()];
        let written = export_backups(&root, "notes", &stamps, out.path(), &test_job_id()).unwrap();
        assert_eq!(written.path, out.path().join("upriv-backups-notes.zip"));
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
                assert_eq!(entry.name(), "upriv-backups-notes/");
                continue;
            }
            let entry_name = entry.name().to_string();
            let file_only = entry_name
                .strip_prefix("upriv-backups-notes/")
                .expect("bundle outer folder");
            let inner_stem = file_only.strip_suffix(".zip").unwrap();
            let mut body = Vec::new();
            std::io::Read::read_to_end(&mut entry, &mut body).unwrap();
            if file_only == backup_export_name(&first) {
                assert_eq!(body, single_first_bytes);
            }
            let inner = zip::ZipArchive::new(std::io::Cursor::new(&body)).unwrap();
            let inner_names: Vec<String> = inner.file_names().map(str::to_string).collect();
            assert!(inner_names.contains(&format!("{inner_stem}/")));
            assert!(inner_names.contains(&format!("{inner_stem}/notes/")));
            assert!(inner_names.contains(&format!("{inner_stem}/notes/store/header/vault.header")));
            let carried = crate::vault::read_import_zip_bytes_settings(&body).unwrap();
            assert_eq!(carried.vault_name.as_deref(), Some("Notes"));
            names.push(entry_name);
        }
        names.sort();
        let mut expected = vec![
            format!("upriv-backups-notes/{}", backup_export_name(&first)),
            format!("upriv-backups-notes/{}", backup_export_name(&second)),
        ];
        expected.sort();
        assert_eq!(names, expected);
    }

    #[test]
    fn a_taken_name_gets_the_next_free_number_and_nothing_is_replaced() {
        let (_tmp, root, first, second) = vault_with_two_backups();
        let out = tempfile::tempdir().unwrap();
        let expected_file = backup_export_name(&first);
        let older = out.path().join(&expected_file);
        crate::host_fs::write(&older, b"older").unwrap();
        let stamps = std::slice::from_ref(&first);
        let written = export_backups(&root, "notes", stamps, out.path(), &test_job_id()).unwrap();
        let stem = expected_file.strip_suffix(".zip").unwrap();
        assert_eq!(written.path, out.path().join(format!("{stem}_2.zip")));
        assert_eq!(written.number, 2);
        assert_eq!(crate::host_fs::read(&older).unwrap(), b"older");

        crate::host_fs::write(out.path().join("upriv-backups-notes.zip"), b"older").unwrap();
        let bundle =
            export_backups(&root, "notes", &[first, second], out.path(), &test_job_id()).unwrap();
        assert_eq!(bundle.path, out.path().join("upriv-backups-notes_2.zip"));
    }

    #[test]
    fn a_numbered_backup_export_is_not_a_backup_name() {
        // An id may end in a number; the export's number follows an
        // underscore, which no id holds, so the copy names no other vault.
        for id in ["notes", "pictures-2"] {
            let backup = backup_zip_filename("20261124193307", id).unwrap();
            assert!(parse_zip_name(&backup).is_some());
            let stem = backup.strip_suffix(".zip").unwrap();
            let numbered = NumberedExportName::new(stem, "zip").file_name(2);
            assert_eq!(numbered, format!("20261124193307-{id}_2.zip"));
            assert_eq!(parse_zip_name(&numbered), None);
        }
    }

    #[test]
    fn a_stopped_export_leaves_no_file() {
        let (_tmp, root, first, second) = vault_with_two_backups();
        let out = tempfile::tempdir().unwrap();
        let stopped = test_job_id();
        crate::session::cancel_job(&stopped).unwrap();
        assert!(matches!(
            export_backups(
                &root,
                "notes",
                std::slice::from_ref(&first),
                out.path(),
                &stopped
            ),
            Err(UprivError::JobCancelled)
        ));

        for stamps in [vec![first.clone()], vec![first.clone(), second.clone()]] {
            let id = test_job_id();
            let running = Job::start(&id).unwrap();
            crate::session::cancel_job(&id).unwrap();
            assert!(matches!(
                write_backup_export(&root, "notes", &stamps, out.path(), &running),
                Err(UprivError::JobCancelled)
            ));
        }
        assert_eq!(crate::host_fs::read_dir(out.path()).unwrap().count(), 0);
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
            Err(UprivError::VaultConfigBusy { .. })
        ));
        assert!(matches!(
            crate::vault::rename_vault(&root, "notes", "Journal"),
            Err(UprivError::VaultConfigBusy { .. })
        ));
        assert!(locate_backup_zip(&root, "notes", &name)
            .unwrap()
            .host_is_file());

        // A second export reads beside the first; the last one out frees the vault.
        let second = BackupReadGuard::enter(&vault_dir, vec![zip]).unwrap();
        drop(reading);
        assert!(matches!(
            delete_notes(&root, false),
            Err(UprivError::VaultConfigBusy { .. })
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
            promote_backup_save(&root, "notes", &exported),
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

    /// Rotation by `notes`'s config, keeping its last zip, after the newest
    /// zip of its data folder.
    fn keep_last_one(vault_dir: &Path) -> Result<()> {
        let mut config = load_vault_config(vault_dir).unwrap();
        config.backup.mode = VaultBackupMode::KeepLast;
        config.backup.keep_last = 1;
        let newest = backup_zips_newest_first(vault_dir).remove(0);
        let (_, rotated) = apply_retention(
            vault_dir,
            "notes",
            DATA_FOLDER_REF,
            &newest,
            &config,
            &Job::untracked(),
        );
        rotated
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
        assert!(!crate::session::is_vault_backup_read_at(&vault_dir));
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
        let inside = root.root().join(".upriv/app");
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
    use crate::folder_list::Selection;
    use crate::vault::{close_vault, open_vault};

    const PASSWORD: &[u8] = b"pass-word-ok";

    /// A vault `notes` whose backups go to its own rows on this device, the
    /// first selected.
    fn vault_with_rows(rows: &[&Path], keep_last: u32) -> (tempfile::TempDir, VaultRoot) {
        let (tmp, root) = vault_root_with(&[]);
        let mut config = sample_config("notes", "Notes");
        config.backup.keep_last = keep_last;
        backup_rows(&mut config, rows);
        create_vault(&root, config, PASSWORD, FAST_KDF).unwrap();
        (tmp, root)
    }

    fn close_backup(root: &VaultRoot) -> WrittenBackup {
        close_backup_zip(root, "notes", &Job::untracked()).unwrap()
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

    fn data_folder(root: &VaultRoot) -> PathBuf {
        root.vault_dir("notes").unwrap().join(BACKUPS_DIR)
    }

    fn selection_here(
        root: &VaultRoot,
    ) -> Selection<crate::folder_list::backup::VaultBackupChoice> {
        let config = load_vault_config(root.vault_dir("notes").unwrap()).unwrap();
        config.backup.devices.selection_here(this_device())
    }

    #[test]
    fn a_selected_row_takes_the_backups_and_lists_them_as_the_folder_in_use() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let written = close_backup(&root);
        let dir = drive.path().join("upriv-notes-backups");
        assert_eq!(written.path.parent().unwrap(), dir);
        assert!(written.switches.is_empty());
        assert!(zips_in(&data_folder(&root)).is_empty());

        let listing = backup_listing(&root, "notes").unwrap();
        let in_use = listing
            .sections
            .iter()
            .find(|section| section.kind == SectionKind::InUse)
            .expect("the folder in use");
        assert_eq!(in_use.path, dir);
        assert_eq!(in_use.status, FolderState::Ok);
        assert_eq!(in_use.entries.len(), 1);
        assert_eq!(
            in_use.entries[0].key,
            format!("{}/{}", in_use.folder, in_use.entries[0].file_name)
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
        let dir = drive.path().join("upriv-notes-backups");
        assert_eq!(mode(&dir), 0o700);

        let key = list_backups(&root, "notes").unwrap()[0].key.clone();
        promote_backup_save(&root, "notes", &key).unwrap();
        assert_eq!(mode(&dir.join(SAVES_DIR)), 0o700);
    }

    /// The close's answer and Back up now's say whether zips of the vault
    /// are recorded outside the data folder, as the list reads it: true once
    /// one lands in a row's folder, also through closes that write none, and
    /// false once a delete removes the last one.
    #[test]
    fn a_close_and_back_up_now_answer_whether_zips_are_outside_the_data_folder() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let close = |root: &VaultRoot| {
            open_vault(root, "notes", PASSWORD).unwrap();
            close_vault(root, "notes").unwrap()
        };
        let save = |root: &VaultRoot| save_backup_now(root, "notes", &test_job_id()).unwrap();
        let first = close(&root);
        assert!(
            first.backup_folder.is_some(),
            "the first close writes a zip"
        );
        assert!(first.outside_backups);
        assert!(save(&root).outside_backups);
        let unchanged = close(&root);
        assert!(unchanged.backup_folder.is_none(), "unchanged files skip it");
        assert!(unchanged.outside_backups);

        // The data folder takes the zips from here on; the row's stay.
        let dir = root.vault_dir("notes").unwrap();
        let mut config = load_vault_config(&dir).unwrap();
        let device = this_device().id.clone().unwrap();
        config.backup.devices.0.get_mut(&device).unwrap().selected =
            Selection::Fixed(crate::folder_list::backup::VaultBackupChoice::DataFolder);
        crate::config::save_vault_config(&dir, &config).unwrap();
        let moved = close(&root);
        assert!(moved.backup_folder.is_some(), "its last zip is elsewhere");
        assert!(moved.outside_backups);

        let outside: Vec<String> = backup_listing(&root, "notes")
            .unwrap()
            .sections
            .into_iter()
            .filter(|section| section.path.starts_with(drive.path()))
            .flat_map(|section| section.entries.into_iter().map(|entry| entry.key))
            .collect();
        assert_eq!(outside.len(), 2, "the row's zip and its save");
        crate::vault::delete_backups(&root, "notes", &outside, false, &test_job_id()).unwrap();
        assert!(!close(&root).outside_backups);
        assert!(!save(&root).outside_backups);
        assert!(
            !crate::vault::vault_list_item(&root, "notes")
                .unwrap()
                .outside_backups
        );
    }

    #[test]
    fn an_app_row_keeps_each_vault_in_its_own_folder() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_root_with(&[]);
        create_vault(&root, sample_config("notes", "Notes"), PASSWORD, FAST_KDF).unwrap();
        crate::config::update_app_settings(root.root(), |settings| {
            let device = this_device();
            settings.backups.devices.0.insert(
                device.id.clone().unwrap(),
                crate::folder_list::DeviceGroup {
                    rows: vec![crate::folder_list::Row {
                        number: 1,
                        name: String::new(),
                        path: drive.path().display().to_string(),
                    }],
                    selected: Selection::Row(1),
                    next_number: 2,
                    ..crate::folder_list::DeviceGroup::for_device(device)
                },
            );
        })
        .unwrap();
        let written = close_backup(&root);
        assert_eq!(
            written.path.parent().unwrap(),
            drive.path().join("upriv-backups").join("notes")
        );
    }

    #[test]
    fn an_unplugged_row_hands_over_and_the_switch_is_saved() {
        let tmp = tempfile::tempdir().unwrap();
        let unplugged = tmp.path().join("unplugged");
        let second = tmp.path().join("second");
        crate::host_fs::create_dir_all(&second).unwrap();
        let (_keep, root) = vault_with_rows(&[&unplugged, &second], 1);

        let written = close_backup(&root);
        assert_eq!(
            written.path.parent().unwrap(),
            second.join("upriv-notes-backups")
        );
        assert_eq!(written.switches.len(), 1);
        assert_eq!(written.switches[0].reason, FolderState::Missing);
        assert!(written.switches[0].saved);
        assert!(
            !unplugged.host_exists(),
            "a drive that is not there is never made"
        );
        assert_eq!(selection_here(&root), Selection::Row(2));
    }

    #[test]
    fn with_every_row_gone_the_data_folder_takes_the_zip() {
        let tmp = tempfile::tempdir().unwrap();
        let (_keep, root) = vault_with_rows(&[&tmp.path().join("gone")], 1);
        let written = close_backup(&root);
        assert_eq!(written.path.parent().unwrap(), data_folder(&root));
        assert_eq!(written.folder, DATA_FOLDER_REF);
        assert_eq!(
            selection_here(&root),
            Selection::Fixed(crate::folder_list::backup::VaultBackupChoice::Inherit)
        );
    }

    #[test]
    fn a_folder_this_device_wrote_to_is_away_until_selected_again() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        close_backup(&root);
        let dir = drive.path().join("upriv-notes-backups");
        crate::host_fs::remove_dir_all(&dir).unwrap();

        // Another drive at the same path: the vault's folder is not there.
        let written = close_backup(&root);
        assert_eq!(written.path.parent().unwrap(), data_folder(&root));
        assert!(!dir.host_exists());

        let mut config = load_vault_config(root.vault_dir("notes").unwrap()).unwrap();
        backup_rows(&mut config, &[drive.path()]);
        crate::config::save_vault_config(root.vault_dir("notes").unwrap(), &config).unwrap();
        reuse_selected_backup_folder(&root, "notes").unwrap();
        let again = close_backup(&root);
        assert_eq!(again.path.parent().unwrap(), dir);
    }

    #[test]
    fn a_stop_writes_nothing_anywhere() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let stopped = close_backup_zip(&root, "notes", &Job::stopped_by(stop));
        assert!(matches!(stopped, Err(UprivError::JobCancelled)));
        assert!(zips_in(&drive.path().join("upriv-notes-backups")).is_empty());
        assert!(zips_in(&data_folder(&root)).is_empty());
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

        let mut config = load_vault_config(root.vault_dir("notes").unwrap()).unwrap();
        config
            .backup
            .devices
            .select_here(this_device(), Selection::Row(2));
        crate::config::save_vault_config(root.vault_dir("notes").unwrap(), &config).unwrap();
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

    #[test]
    fn a_new_zip_stays_when_the_clock_is_behind_the_last_one() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let dir = drive.path().join("upriv-notes-backups");
        let vault_dir = root.vault_dir("notes").unwrap();
        let first = close_backup(&root);

        // The last backup has a date far ahead of this machine's clock.
        let future = dir.join("29991231235959-notes.zip");
        crate::host_fs::rename(&first.path, &future).unwrap();
        update_vault_persistence(&vault_dir, "notes", |persistence| {
            persistence.backups_written = vec![WrittenZip {
                name: "29991231235959-notes.zip".into(),
                folder: first.folder.clone(),
            }];
        })
        .unwrap();

        let newest = close_backup(&root);
        assert!(newest.path.host_is_file(), "the zip just written stays");
        assert!(!future.host_exists(), "the one written before it goes");
    }

    #[test]
    fn retention_never_touches_a_zip_upriv_did_not_write() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let dir = drive.path().join("upriv-notes-backups");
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
        let backups = vault_dir.join(BACKUPS_DIR);

        std::fs::set_permissions(&backups, std::fs::Permissions::from_mode(0o500)).unwrap();
        let failed = keep_last_one(&vault_dir);
        std::fs::set_permissions(&backups, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(failed.is_err());
        assert_eq!(zips_in(&backups).len(), 2);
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
        assert_eq!(zips_in(&backups).len(), 1);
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

    #[test]
    fn a_vault_with_a_dead_header_lists_every_zip_in_its_folder() {
        let drive = tempfile::tempdir().unwrap();
        let (_a, other) = vault_with_rows(&[drive.path()], 1);
        let (_b, root) = vault_with_rows(&[drive.path()], 1);
        close_backup(&other);
        close_backup(&root);
        let header = root
            .vault_store_dir("notes")
            .unwrap()
            .join(crate::store::HEADER_DIR_NAME);
        crate::host_fs::remove_dir_all(&header).unwrap();
        assert_eq!(list_backups(&root, "notes").unwrap().len(), 2);
    }

    #[test]
    fn an_unchanged_vault_skips_only_while_its_last_zip_is_in_the_folder_in_use() {
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first");
        let second = tmp.path().join("second");
        crate::host_fs::create_dir_all(&first).unwrap();
        crate::host_fs::create_dir_all(&second).unwrap();
        let (_keep, root) = vault_with_rows(&[&first, &second], 3);
        open_vault(&root, "notes", PASSWORD).unwrap();
        let closed = close_vault(&root, "notes").unwrap();
        assert_eq!(zips_in(&first.join("upriv-notes-backups")).len(), 1);
        assert_eq!(
            closed.backup_reason,
            Some(crate::vault::CloseBackupReason::First),
            "an unchanged vault's first zip says why"
        );
        assert_eq!(
            closed.backup_folder.as_deref(),
            first.join("upriv-notes-backups").to_str()
        );

        open_vault(&root, "notes", PASSWORD).unwrap();
        let closed = close_vault(&root, "notes").unwrap();
        assert_eq!(
            zips_in(&first.join("upriv-notes-backups")).len(),
            1,
            "unchanged: no zip"
        );
        assert_eq!(closed.backup_reason, None);
        assert_eq!(closed.backup_folder, None);

        let mut config = load_vault_config(root.vault_dir("notes").unwrap()).unwrap();
        config
            .backup
            .devices
            .select_here(this_device(), Selection::Row(2));
        crate::config::save_vault_config(root.vault_dir("notes").unwrap(), &config).unwrap();
        open_vault(&root, "notes", PASSWORD).unwrap();
        let closed = close_vault(&root, "notes").unwrap();
        assert_eq!(
            zips_in(&second.join("upriv-notes-backups")).len(),
            1,
            "after a switch the next close writes a zip"
        );
        assert_eq!(
            closed.backup_reason,
            Some(crate::vault::CloseBackupReason::Moved)
        );
    }

    #[test]
    fn an_unchanged_vault_writes_nothing_while_its_drive_does_not_answer_and_is_there() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 3);
        open_vault(&root, "notes", PASSWORD).unwrap();
        close_vault(&root, "notes").unwrap();
        let dir = drive.path().join("upriv-notes-backups");
        let only = zips_in(&dir);
        assert_eq!(only.len(), 1);
        let saved = load_vault_persistence(root.vault_dir("notes").unwrap())
            .unwrap()
            .unwrap();
        let record = saved.this_device_record().unwrap();
        let last = LastBackup {
            stamp: record.stamp.clone().unwrap(),
            folder: record.folder.clone().unwrap(),
        };
        assert_eq!(
            close_backup_place(&root, "notes", &last),
            LastBackupPlace::Kept
        );
        crate::host_fs::remove_file(dir.join(&only[0])).unwrap();
        assert_eq!(
            close_backup_place(&root, "notes", &last),
            LastBackupPlace::Gone
        );
    }

    #[test]
    fn a_named_backup_is_pinned_and_its_name_reads_from_the_file() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let written = close_backup(&root);
        let key = list_backups(&root, "notes").unwrap()[0].key.clone();
        let named = rename_backup(&root, "notes", &key, " Before the trip ").unwrap();
        assert!(named.saved);
        assert_eq!(named.name, "Before the trip");
        assert_eq!(
            named.file_name,
            format!("{}-notes Before the trip.zip", written.stamp)
        );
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
    fn a_backup_name_keeps_what_a_system_can_hold() {
        assert_eq!(
            named_zip_filename("20260101000000", "notes", "a/b: c").unwrap(),
            "20260101000000-notes a_b_ c.zip"
        );
        assert_eq!(
            named_zip_filename("20260101000000", "notes", "   ").unwrap(),
            "20260101000000-notes.zip"
        );
        let long = "x".repeat(BACKUP_NAME_MAX_CHARS + 1);
        assert!(matches!(
            named_zip_filename("20260101000000", "notes", &long),
            Err(UprivError::BackupNameInvalid)
        ));
        assert_eq!(
            parse_zip_name("20260101000000-notes Trip 2.zip"),
            Some(ZipName {
                stamp: "20260101000000".into(),
                id: "notes".into(),
                name: "Trip 2".into(),
            })
        );
        assert_eq!(parse_zip_name("20260101000000-notes .zip"), None);
    }

    #[test]
    fn forgetting_a_folder_drops_its_zips_from_the_list_and_leaves_the_files() {
        let tmp = tempfile::tempdir().unwrap();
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
        assert!(forget_backup_folder(&root, "notes", DATA_FOLDER_REF).is_err());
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
        let mut config = load_vault_config(root.vault_dir("notes").unwrap()).unwrap();
        config
            .backup
            .devices
            .select_here(this_device(), Selection::Row(2));
        crate::config::save_vault_config(root.vault_dir("notes").unwrap(), &config).unwrap();
        close_backup(&root);
        crate::host_fs::rename(&first, tmp.path().join("away")).unwrap();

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
    fn a_renamed_vault_keeps_finding_its_folder() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        let first = close_backup(&root);
        crate::vault::rename_vault(&root, "notes", "Journal").unwrap();
        let written = close_backup_zip(&root, "journal", &Job::untracked()).unwrap();
        assert_eq!(written.path.parent(), first.path.parent());
        assert_eq!(list_backups(&root, "journal").unwrap().len(), 2);
    }

    #[test]
    fn a_bundle_tells_apart_zips_with_one_name_in_two_folders() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        let written = close_backup(&root);
        let name = written.path.file_name().unwrap().to_owned();
        let data = data_folder(&root);
        crate::host_fs::create_dir_all(&data).unwrap();
        crate::host_fs::copy(&written.path, data.join(&name)).unwrap();
        let out = tempfile::tempdir().unwrap();
        let name = name.to_string_lossy().into_owned();
        let bundle = export_backups(
            &root,
            "notes",
            &[format!("data/{name}"), format!("{}/{name}", written.folder)],
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let expected_name = format!("{}-backup.zip", name.strip_suffix(".zip").unwrap());
        assert_eq!(
            zip_entry_names(&bundle.path),
            vec![
                "upriv-backups-notes/".to_string(),
                format!("upriv-backups-notes/{expected_name}"),
                format!("upriv-backups-notes/{}-{expected_name}", written.folder),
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
        let mut config = load_vault_config(root.vault_dir("notes").unwrap()).unwrap();
        config
            .backup
            .devices
            .select_here(this_device(), Selection::Row(2));
        crate::config::save_vault_config(root.vault_dir("notes").unwrap(), &config).unwrap();
        close_backup(&root);
        let theirs = second.join("upriv-notes-backups").join("my-file.txt");
        crate::host_fs::write(&theirs, b"kept").unwrap();

        let outcome = delete_notes(&root, true).unwrap();
        assert!(!first.join("upriv-notes-backups").host_exists());
        assert_eq!(
            zips_in(&second.join("upriv-notes-backups")),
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
        crate::host_fs::rename(&drive, tmp.path().join("away")).unwrap();
        let outcome = delete_notes(&root, true).unwrap();
        assert_eq!(outcome.outside, crate::vault::OutsideBackups::Failed);
        assert!(tmp
            .path()
            .join("away")
            .join("upriv-notes-backups")
            .host_is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn a_vault_delete_erases_every_zip_whose_delete_did_not_finish_with_its_own_mode() {
        for outside in [false, true] {
            let drive = tempfile::tempdir().unwrap();
            let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
            zero_wipes(&root);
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
            assert!(!drive.path().join("upriv-notes-backups").host_exists());
            for link in links {
                let left = link.read();
                assert!(left.iter().all(|byte| *byte == 0), "the delete's own mode");
            }
        }
    }

    #[test]
    fn a_zip_whose_delete_did_not_finish_stays_in_a_folder_that_does_not_answer() {
        let tmp = tempfile::tempdir().unwrap();
        let drive = tmp.path().join("drive");
        crate::host_fs::create_dir_all(&drive).unwrap();
        let (_keep, root) = vault_with_rows(&[&drive], 1);
        let written = close_backup(&root);
        cut_off_backup_delete(&root, &written, DeleteMode::Keys, true);
        crate::host_fs::rename(&drive, tmp.path().join("away")).unwrap();

        let outcome = delete_notes_in(&root, false, DeleteMode::Keys).unwrap();
        assert_eq!(outcome.outside, crate::vault::OutsideBackups::Failed);
        assert_eq!(outcome.folders, vec![drive.join("upriv-notes-backups")]);
        let away = tmp.path().join("away").join("upriv-notes-backups");
        assert_eq!(
            crate::host_fs::read_dir(&away).unwrap().count(),
            1,
            "the set-aside zip stays"
        );
    }

    #[test]
    fn with_the_switch_off_the_written_zips_stay_and_the_unfinished_ones_go() {
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first");
        let second = tmp.path().join("second");
        crate::host_fs::create_dir_all(&first).unwrap();
        crate::host_fs::create_dir_all(&second).unwrap();
        let (_keep, root) = vault_with_rows(&[&first, &second], 1);
        let kept = close_backup(&root);
        let mut config = load_vault_config(root.vault_dir("notes").unwrap()).unwrap();
        config
            .backup
            .devices
            .select_here(this_device(), Selection::Row(2));
        crate::config::save_vault_config(root.vault_dir("notes").unwrap(), &config).unwrap();
        let unfinished = close_backup(&root);
        cut_off_backup_delete(&root, &unfinished, DeleteMode::Keys, true);

        let outcome = delete_notes_in(&root, false, DeleteMode::Keys).unwrap();
        assert_eq!(outcome.outside, crate::vault::OutsideBackups::Kept);
        assert_eq!(outcome.folders, vec![first.join("upriv-notes-backups")]);
        assert!(kept.path.host_is_file());
        assert!(!second.join("upriv-notes-backups").host_exists());
    }

    #[test]
    fn the_list_shows_outside_backups_only_once_one_is_written() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 1);
        let listed = |root: &VaultRoot| crate::vault::vault_list_item(root, "notes").unwrap();
        assert!(!listed(&root).outside_backups);
        close_backup(&root);
        assert!(listed(&root).outside_backups);
    }

    #[test]
    fn a_partial_this_vault_listed_is_cleared_and_no_other_file_is() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = vault_with_rows(&[drive.path()], 5);
        let written = close_backup(&root);
        let dir = drive.path().join("upriv-notes-backups");
        let name = format!("{}-notes.zip", written.stamp);
        let listed = dir.join(format!("{name}.partial"));
        let listed_in_saves = dir.join(SAVES_DIR).join(format!("{name}.partial"));
        let theirs = dir.join("20000101000000-notes.zip.partial");
        crate::host_fs::create_dir_all(dir.join(SAVES_DIR)).unwrap();
        for file in [&listed, &listed_in_saves, &theirs] {
            crate::host_fs::write(file, b"unfinished").unwrap();
        }

        discard_listed_partials(&root.vault_dir("notes").unwrap(), &dir);

        assert!(!listed.host_is_file());
        assert!(!listed_in_saves.host_is_file());
        assert!(theirs.host_is_file(), "a partial it did not list stays");
        assert!(written.path.host_is_file());
    }

    #[test]
    fn a_stamp_in_use_anywhere_moves_to_the_next_free_second() {
        let dir = tempfile::tempdir().unwrap();
        let backups = dir.path();
        crate::host_fs::create_dir_all(backups.join(SAVES_DIR)).unwrap();
        crate::host_fs::write(backups.join("20260101000000-notes.zip"), b"zip").unwrap();
        crate::host_fs::write(
            backups.join(SAVES_DIR).join("20260101000001-notes.zip"),
            b"zip",
        )
        .unwrap();
        // A zip set aside for its delete keeps its name taken.
        crate::host_fs::write(
            backups.join(set_aside_name("20260101000003-notes.zip")),
            b"zip",
        )
        .unwrap();
        let listed = HashSet::from(["20260101000002".to_string()]);

        assert_eq!(
            unused_backup_stamp(backups, &listed, "20260101000000".into()).unwrap(),
            "20260101000004"
        );
    }

    /// `notes`, whose closes keep their last zip and whose Overwriting mode
    /// is `mode`, with zeros, holding a file of a few pieces, closed with its
    /// positions list.
    #[cfg(unix)]
    fn rotating(mode: DeleteMode) -> (tempfile::TempDir, VaultRoot) {
        let (tmp, root) = vault_root_with(&[]);
        let mut config = sample_config("notes", "Notes");
        config.backup.keep_last = 1;
        config.security.overwrite = mode;
        config.security.wipe_pattern = crate::config::vault_config::VaultWipePattern::Zeros;
        create_vault(&root, config, PASSWORD, FAST_KDF).unwrap();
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

    #[cfg(unix)]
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
        let (_tmp, root) = vault_root_with(&[]);
        let mut config = sample_config("notes", "Notes");
        config.backup.keep_last = 1;
        create_vault(&root, config, PASSWORD, FAST_KDF).unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let craft = || {
            let mut saved = load_vault_persistence(&vault_dir).unwrap().unwrap();
            saved
                .backup_folders
                .push(super::super::persistence::BackupFolderRef {
                    reference: "f7".into(),
                    device: "desk".into(),
                    system: DeviceSystem::current(),
                    dir: outside.path().to_string_lossy().into_owned(),
                    reuse: false,
                });
            saved.backups_written.push(WrittenZip {
                name: "20260101000000-notes.zip".into(),
                folder: "f7".into(),
            });
            for (name, folder) in [
                (secret.to_string_lossy().into_owned(), DATA_FOLDER_REF),
                ("20260101000000-notes.zip".to_string(), "f7"),
            ] {
                saved.backups_deleting.push(DeletingZip {
                    name,
                    folder: folder.into(),
                    saved: false,
                    mode: DeleteMode::All,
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
        let (_tmp, root) = vault_root_with(&[]);
        create_vault(&root, sample_config("notes", "Notes"), PASSWORD, FAST_KDF).unwrap();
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
        let (_tmp, root) = vault_root_with(&[]);
        create_vault(&root, sample_config("notes", "Notes"), PASSWORD, FAST_KDF).unwrap();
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

        // Two distinct backups sharing a display name get distinct entries in a bundle.
        let bundle = export_backups(
            &root,
            "journal",
            &[renamed_first.key.clone(), renamed_second.key.clone()],
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(bundle.path, out.path().join("upriv-backups-journal.zip"));
        assert_eq!(
            zip_entry_names(&bundle.path),
            vec![
                "upriv-backups-journal/".to_string(),
                "upriv-backups-journal/Before trip-backup.zip".to_string(),
                "upriv-backups-journal/Before trip-backup_2.zip".to_string(),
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
                "upriv-backups-journal_2/".to_string(),
                "upriv-backups-journal_2/Before trip-backup.zip".to_string(),
                "upriv-backups-journal_2/Jan..Feb-backup.zip".to_string(),
            ]
        );
    }

    #[test]
    fn backup_entry_marks_backups_from_a_different_password_generation() {
        let (_tmp, root) = vault_root_with(&[]);
        create_vault(&root, sample_config("notes", "Notes"), PASSWORD, FAST_KDF).unwrap();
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
            "",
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

    mod lost_data {
        use super::*;
        use crate::vault::{close_vault, fs_write_file, open_vault, update_blobs};
        use std::time::{Duration, SystemTime};

        const PW: &[u8] = b"pass-word-ok";

        /// `notes`, keeping one standard backup, closed after `a.txt` and
        /// `b.txt` were written: its data folder holds that close's zip.
        fn notes_with_a_backup() -> (tempfile::TempDir, VaultRoot) {
            let (tmp, root) = vault_root_with(&[]);
            let mut config = sample_config("notes", "Notes");
            config.backup.keep_last = 1;
            create_vault(&root, config, PW, FAST_KDF).unwrap();
            open_vault(&root, "notes", PW).unwrap();
            fs_write_file(&root, "notes", "/a.txt", &[b'a'; 4000]).unwrap();
            fs_write_file(&root, "notes", "/b.txt", b"second").unwrap();
            close_vault(&root, "notes").unwrap();
            (tmp, root)
        }

        fn blob_of(root: &VaultRoot, path: &str) -> (String, PathBuf) {
            let store = root.vault_store_dir("notes").unwrap();
            let opened = crate::store::open_store(&store, PW).unwrap();
            let (file_id, _, _) = opened.index.find(path).unwrap().as_file().unwrap();
            let blob = crate::store::blob_path(&store, file_id).unwrap();
            (file_id.to_string(), blob)
        }

        /// Make every blob of `notes` read as last changed two days ago:
        /// written long before its backup.
        fn age_blobs(root: &VaultRoot) {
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
        fn close_with_a_change(root: &VaultRoot) -> crate::vault::CloseVaultOutcome {
            open_vault(root, "notes", PW).unwrap();
            fs_write_file(root, "notes", "/c.txt", b"third").unwrap();
            close_vault(root, "notes").unwrap()
        }

        fn standard_and_saves(root: &VaultRoot) -> (usize, usize) {
            let entries = list_backups(root, "notes").unwrap();
            let saved = entries.iter().filter(|entry| entry.saved).count();
            (entries.len() - saved, saved)
        }

        fn changed_blobs(root: &VaultRoot) -> Vec<String> {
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
            assert_eq!(standard_and_saves(&root), (1, 1), "the older zip is a save");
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

        #[test]
        fn a_blob_gone_from_the_disk_keeps_the_older_backup() {
            let (_tmp, root) = notes_with_a_backup();
            let (_, blob) = blob_of(&root, "a.txt");
            std::fs::remove_file(&blob).unwrap();

            let closed = close_with_a_change(&root);

            assert_eq!(closed.backup_kept, 1);
            assert_eq!(standard_and_saves(&root), (1, 1));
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
            assert_eq!(standard_and_saves(&root), (1, 0));

            // A change within the last day may be the vault's own on a drive
            // whose clock differs: it is not checked.
            let (_, blob) = blob_of(&root, "b.txt");
            flip_a_byte(&blob);
            let closed = close_with_a_change(&root);
            assert_eq!(closed.backup_kept, 0);
            assert_eq!(standard_and_saves(&root), (1, 0));
            assert!(changed_blobs(&root).is_empty());
        }
    }
}
