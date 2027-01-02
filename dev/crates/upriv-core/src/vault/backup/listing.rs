//! What each folder of a vault's backups holds ([`super::folders`]). A folder
//! that does not answer says so, and the others are listed all the same.

use super::folders::{ask_in_use, vault_here, KnownFolders};
use super::*;
use crate::folder_list::folder_file;

/// One folder's backups, and what it can do now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupFolderListing {
    /// [`super::BackupFolder::folder`].
    pub folder: String,
    /// Where it is now: its drive can have another letter or mount point.
    #[serde(serialize_with = "crate::host_fs::serialize_path")]
    pub path: PathBuf,
    /// The name its own file holds ([`folder_file`]). `None` when that file is
    /// not there or does not read, and for the default folder, which has none.
    pub name: Option<String>,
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
    pub pinned: bool,
    /// Of the file found; 0 when its folder could not be read.
    pub size_bytes: u64,
    pub mode: DeleteMode,
}

/// `backup_folder_list`: what the folder `folder` names ([`BackupFolder`])
/// holds of this vault's backups now. The records of zips that are gone from
/// it go.
///
/// [`BackupFolder`]: super::BackupFolder
pub fn backup_folder_list(
    root: &DataFolder,
    vault_id: &str,
    folder: &str,
) -> Result<BackupFolderListing> {
    let vault_dir = vault_here(root, vault_id)?;
    let saved = load_persistence_following(&vault_dir, Some(folder))?;
    let known = KnownFolders::of(root, vault_id, &vault_dir, saved.as_ref());
    let (dir, status) = known.locate(folder, &vault_dir, saved.as_ref())?;
    let vault = ZipsOf::of(&vault_dir.join(STORE_DIR_NAME));
    let mut gone = Vec::new();
    let listing = listing_of(
        folder,
        &dir,
        status,
        &vault_dir,
        saved.as_ref(),
        vault,
        &mut gone,
    );
    forget_zips_gone(&vault_dir, vault_id, saved.as_ref(), &listing);
    forget_deletes_gone(&vault_dir, vault_id, gone);
    Ok(listing)
}

/// A folder of [`scoped_listing`].
struct ScopedFolder {
    in_use: bool,
    listing: BackupFolderListing,
}

/// The folders `scope` names, each with what it holds. Nothing is written.
fn scoped_listing(
    root: &DataFolder,
    vault_id: &str,
    scope: super::super::BackupScope,
) -> Result<Vec<ScopedFolder>> {
    use super::super::BackupScope;
    if scope == BackupScope::None {
        return Ok(Vec::new());
    }
    let vault_dir = vault_here(root, vault_id)?;
    let mut saved = load_vault_persistence(&vault_dir)?;
    if let Some(saved) = &mut saved {
        follow_moved_folders(saved, &vault_dir, None);
    }
    let known = KnownFolders::of(root, vault_id, &vault_dir, saved.as_ref());
    let in_use = ask_in_use(root, vault_id, &vault_dir);
    let in_use_key = known.key_of(&in_use.target);
    let vault = ZipsOf::of(&vault_dir.join(STORE_DIR_NAME));
    let mut listed = Vec::new();
    for folder in &known.folders {
        let key = folder.folder.as_str();
        let is_in_use = key == in_use_key;
        let is_default = key == DEFAULT_FOLDER_REF;
        let in_scope = scope == BackupScope::All && (is_default || folder.recorded);
        if !is_in_use && !in_scope {
            continue;
        }
        let (dir, status) = if is_in_use && !is_default {
            (in_use.target.dir.clone(), in_use.state)
        } else {
            known.locate(key, &vault_dir, saved.as_ref())?
        };
        listed.push(ScopedFolder {
            in_use: is_in_use,
            listing: listing_of(
                key,
                &dir,
                status,
                &vault_dir,
                saved.as_ref(),
                vault,
                &mut Vec::new(),
            ),
        });
    }
    Ok(listed)
}

/// Every backup of the vault Upriv can see, folder by folder.
pub fn list_backups(root: &DataFolder, vault_id: &str) -> Result<Vec<BackupEntry>> {
    let listed = scoped_listing(root, vault_id, super::super::BackupScope::All)?;
    Ok(listed
        .into_iter()
        .flat_map(|folder| folder.listing.entries)
        .collect())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum ExportAvailability {
    Ready,
    Skippable,
    Refused,
    TooNew,
}

/// Whether the zips of a folder whose status is `status` can be read. One that
/// takes no new zip still gives the ones it holds.
fn is_readable(status: FolderState) -> bool {
    matches!(
        status,
        FolderState::Ok
            | FolderState::NoRoom
            | FolderState::FileTooLarge
            | FolderState::NoPermission
    )
}

impl BackupFolderListing {
    pub(super) fn export_availability(&self) -> ExportAvailability {
        if self.too_new_count > 0 {
            ExportAvailability::TooNew
        } else if self.status == FolderState::Refused || self.unreadable_count > 0 {
            ExportAvailability::Refused
        } else if is_readable(self.status) {
            ExportAvailability::Ready
        } else {
            ExportAvailability::Skippable
        }
    }

    /// Say which of the backups `saved`, the vault's record, names.
    fn mark_record(&mut self, vault_dir: &Path, saved: Option<&VaultPersistence>) {
        if self.folder == DEFAULT_FOLDER_REF {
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
    pub(super) path: PathBuf,
    active: bool,
    pub(super) availability: ExportAvailability,
    pub(super) count: usize,
    bytes: u64,
}

pub fn backup_preview(root: &DataFolder, id: &str) -> Result<Vec<BackupPreview>> {
    let listed = scoped_listing(root, id, super::super::BackupScope::All)?;
    Ok(listed
        .into_iter()
        .map(|ScopedFolder { in_use, listing }| BackupPreview {
            vault: id.to_owned(),
            availability: listing.export_availability(),
            path: listing.path,
            active: in_use,
            count: listing.entries.len(),
            bytes: listing.entries.iter().map(|entry| entry.size_bytes).sum(),
        })
        .collect())
}

/// The backups an export that takes `scope` carries. With `partial`, a folder
/// that does not answer is left out.
pub(super) fn backups_to_carry(
    root: &DataFolder,
    vault_id: &str,
    scope: super::super::BackupScope,
    partial: bool,
) -> Result<Vec<BackupEntry>> {
    let mut entries = Vec::new();
    for ScopedFolder { listing, .. } in scoped_listing(root, vault_id, scope)? {
        match listing.export_availability() {
            ExportAvailability::Ready => entries.extend(listing.entries),
            ExportAvailability::Skippable if partial => {}
            ExportAvailability::Skippable => {
                return Err(UprivError::BackupUnavailable(listing.status))
            }
            ExportAvailability::Refused | ExportAvailability::TooNew => {
                return Err(UprivError::BackupUnavailable(FolderState::Refused));
            }
        }
    }
    Ok(entries)
}

/// What the folder `folder` names, which is at `dir` and answered `status`,
/// holds of the backups of `vault`. The records in `saved` of a delete that
/// started there are listed in `deleting`, never in `entries`, or go to `gone`
/// with its path once their zips are gone.
fn listing_of(
    folder: &str,
    dir: &Path,
    mut status: FolderState,
    vault_dir: &Path,
    saved: Option<&VaultPersistence>,
    vault: ZipsOf,
    gone: &mut Vec<(PathBuf, DeletingZip)>,
) -> BackupFolderListing {
    let mut records: Vec<DeletingZip> = saved
        .iter()
        .flat_map(|saved| saved.deleting_in(folder))
        .cloned()
        .collect();
    let mut entries = Vec::new();
    let mut too_new_count = 0;
    let mut unreadable_count = 0;
    let readable = is_readable(status);
    let is_row = folder != DEFAULT_FOLDER_REF;
    let name = (readable && is_row)
        .then(|| folder_file::read(upriv_folder_of(dir)).ok().flatten())
        .flatten()
        .map(|file| file.name);
    if readable {
        for pinned in [true, false] {
            let listed = collect_backup_dir(
                dir,
                folder,
                pinned,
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
            .any(|record| record.name == entry.file_name && record.pinned == entry.pinned)
    });
    entries.sort_by(|a, b| {
        b.stamp
            .cmp(&a.stamp)
            .then_with(|| a.file_name.cmp(&b.file_name))
    });
    let deleting = deleting_rows(folder, dir, readable, &records, gone);
    let mut listing = BackupFolderListing {
        folder: folder.to_owned(),
        path: dir.to_path_buf(),
        name,
        status,
        entries,
        deleting,
        too_new_count,
        unreadable_count,
    };
    listing.mark_record(vault_dir, saved);
    listing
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
    pinned: bool,
    vault: ZipsOf,
    out: &mut Vec<BackupEntry>,
    too_new: &mut usize,
    unreadable: &mut usize,
) -> Result<()> {
    if !check_backup_path(dir, pinned)? {
        return Ok(());
    }
    let at = zips_dir(dir, pinned);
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
            folder, pinned, file_name, meta, size, path, vault,
        ));
    }
    Ok(())
}

/// The rows of a folder's zips whose delete did not finish: its records,
/// and, in the data folder alone, a set-aside zip with none, read as `keys`
/// (a folder elsewhere can hold another vault's files). A record whose
/// folder answers and holds neither its zip nor its set-aside file goes to
/// `gone`, with its folder.
fn deleting_rows(
    folder: &str,
    dir: &Path,
    readable: bool,
    records: &[DeletingZip],
    gone: &mut Vec<(PathBuf, DeletingZip)>,
) -> Vec<BackupDeletingEntry> {
    let row =
        |file_name: &str, pinned: bool, size_bytes: u64, mode: DeleteMode| BackupDeletingEntry {
            key: entry_key(folder, pinned, file_name),
            file_name: file_name.to_string(),
            name: backup_name_of(file_name),
            pinned,
            size_bytes,
            mode,
        };
    let mut rows = Vec::new();
    for record in records {
        match readable.then(|| record_file_len(dir, record)).flatten() {
            Some(size) => rows.push(row(&record.name, record.pinned, size, record.overwrite)),
            None if readable && record_gone(dir, record) => {
                gone.push((dir.to_path_buf(), record.clone()))
            }
            None => rows.push(row(&record.name, record.pinned, 0, record.overwrite)),
        }
    }
    if folder == DEFAULT_FOLDER_REF && readable {
        for (at, pinned) in zips_dirs(dir) {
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
                        .any(|record| record.name == zip && record.pinned == pinned)
                {
                    continue;
                }
                let size = entry
                    .known_len()
                    .or_else(|| entry.metadata().ok().map(|meta| meta.len()))
                    .unwrap_or_default();
                rows.push(row(zip, pinned, size, DeleteMode::Keys));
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

/// The size when a regular file can be inspected.
fn record_file_len(base: &Path, record: &DeletingZip) -> Option<u64> {
    record_places(base, record).into_iter().find_map(|path| {
        let meta = crate::host_fs::symlink_metadata(&path).ok()?;
        meta.host_is_file().then_some(meta.len())
    })
}

/// References go when their zips are gone: a folder that answers, holds the
/// vault's folder, and no longer has a zip on the list is not asked again.
/// Best effort: a busy vault keeps them for a later listing.
fn forget_zips_gone(
    vault_dir: &Path,
    vault_id: &str,
    saved: Option<&VaultPersistence>,
    listing: &BackupFolderListing,
) {
    let Some(saved) = saved else {
        return;
    };
    // A zip whose read failed may be the one recorded.
    if listing.status != FolderState::Ok
        || listing.unreadable_count > 0
        || !listing.path.host_is_dir()
        || another_folder(saved, &listing.folder)
    {
        return;
    }
    let is_listed = |zip: &WrittenZip| listing.entries.iter().any(|e| e.file_name == zip.name);
    let gone: Vec<&WrittenZip> = saved
        .written_in(&listing.folder)
        .filter(|written| !is_listed(written))
        .collect();
    if gone.is_empty() {
        return;
    }
    let _ = try_with_vault_dir_lock(vault_dir, || {
        update_vault_persistence(vault_dir, vault_id, |persistence| {
            let folders = &persistence.backup_folders;
            let dir = listing.path.as_path();
            let is_there = listing.folder == DEFAULT_FOLDER_REF
                || folders.iter().any(|folder| {
                    folder.reference == listing.folder && folder.candidate().as_deref() == Some(dir)
                });
            // A move cut off before its record leaves zips in the folder of
            // the vault's new name.
            let renamed = upriv_folder_of(dir).join(vault_id);
            let gone: Vec<&WrittenZip> = gone
                .into_iter()
                .filter(|zip| is_there && is_gone(dir, zip) && is_gone(&renamed, zip))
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

/// The folders of the vault's backups, each asked by itself, as the Backups
/// window shows them.
#[cfg(test)]
pub(crate) fn listed_folders(root: &DataFolder, vault_id: &str) -> Vec<BackupFolderListing> {
    let in_use = backup_folder_in_use(root, vault_id).unwrap().folder;
    let known = backup_folders(root, vault_id).unwrap().folders;
    known
        .iter()
        .filter(|known| known.recorded || [DEFAULT_FOLDER_REF, &in_use].contains(&&*known.folder))
        .map(|known| backup_folder_list(root, vault_id, &known.folder).unwrap())
        .collect()
}

/// What the folder in use holds.
#[cfg(test)]
pub(crate) fn listed_in_use(root: &DataFolder, vault_id: &str) -> BackupFolderListing {
    let in_use = backup_folder_in_use(root, vault_id).unwrap().folder;
    backup_folder_list(root, vault_id, &in_use).unwrap()
}
