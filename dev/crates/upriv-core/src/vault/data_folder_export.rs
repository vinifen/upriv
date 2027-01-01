//! Copy a data folder of this device's list, the one in use or another,
//! into one zip, `<name>.zip`, that unzips to `<name>/Upriv/`: the whole
//! `.upriv`, the Upriv folder’s `README.md`, and optionally
//! each vault's backups in `upriv-backups/<id>/saves/`, ready to select
//! as a data folder. The person picks the name, which names the zip and its
//! outer folder; the window fills in `upriv-<UTC stamp>`.
//!
//! Vault bodies are already ciphertext, so the zip is Stored and has no
//! password, like a backup zip. Each vault's waiting folder (`erasing/`)
//! stays out: what waits there was let go of, and only its overwrite reads
//! it. The logs go in only with Include logs.
//!
//! Every vault stays held until the zip is written: open, rename, delete,
//! the password and Unlock effort changes, export, and Back up now refuse with
//! `vault_busy`. A new vault, an import, and a backup delete or pin refuse with
//! `data_folder_exporting`. Settings, groups, and logs keep working: each
//! write replaces its file whole or appends to it, so the copy holds one
//! complete version of every file.
//!
//! The UI watches and stops the copy by its job id (`job_status`,
//! `job_stop`); a stopped copy leaves no file.

use std::collections::BTreeMap;
use std::io::{BufReader, ErrorKind, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use zip::write::FileOptions;
use zip::{CompressionMethod, DateTime, ZipArchive, ZipWriter};

use crate::device::DeviceSystem;
use crate::error::{Result, UprivError};
use crate::folder_list::backup_dirs::zips_dirs;
use crate::folder_list::{BACKUPS_FOLDER_NAME, FOLDER_FILE_NAME};
use crate::host_fs::HostFsQuery;
use crate::host_fs::{File, Metadata};
use crate::lockfile::VaultLock;
use crate::logging::{log_event, LogLevel};
use crate::paths::listing::folders_in;
use crate::paths::{
    is_refused_in_a_name, is_windows_reserved_device_name, text_for_file_name, vault_id_is_valid,
    DataFolder, DATA_FOLDER_README, ERASING_DIR_NAME, README_NAME, UPRIV_DIR_NAME, UPRIV_FOLDER,
};
use crate::runtime_state::{hold_vault, UnfinishedWork};
use crate::session::{
    any_backups_in_use_under, any_preparing_under, any_session_under, is_vault_closing_at,
    is_vault_open_at, vault_activity_blocks_root_switch, with_vault_dir_lock,
    with_vault_registry_lock, DataFolderJob, DataFolderJobGuard, Job, JobKind, PreparingGuard,
};

use super::backup::SET_ASIDE_SUFFIX;
use super::data_folder::data_folder_target;
use super::export_folder::{
    check_export_folder, name_taken_as, no_room, require_export_room, unreachable_folder_as_io,
    ExportFile, PART_SUFFIX,
};
use super::partial::{clear_export, PartialWork};
use super::persistence::{export_copy, persistence_path, PERSISTENCE_FILE_NAME};
use super::unfinished::{forget_file, reserve_file};
use super::unread::{note_unread_blobs, GapReader};
use super::zip_io::{
    buffered_zip_file, open_regular_nofollow, zip_entry_overhead, zip_err, PacedFile, ZIP_SLACK,
};

/// The data-folder zip written by [`export_data_folder`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DataFolderExport {
    pub path: PathBuf,
    pub size: u64,
}

const LOGS_DIR_NAME: &str = "logs";
/// Locks of open vault sessions. They belong to the process that holds them,
/// so the copy keeps the folder and leaves its files out.
const RUNTIME_DIR_NAME: &str = "runtime";
const COPY_BUFFER: usize = 256 * 1024;
/// Longest zip name, in bytes of UTF-8. `<name>.zip.upriv-part` still fits the
/// 255 a file name may hold on every system.
const DATA_FOLDER_ZIP_NAME_MAX_BYTES: usize = 200;

/// What a data-folder zip holds besides `.upriv` with its settings,
/// records, and vaults.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DataFolderExportInclude {
    /// Each vault's backups in `upriv-backups/<id>/saves/`. Without
    /// them a vault of the copy writes a new zip at its next close.
    pub backups: super::BackupScope,
    /// Every file of `.upriv/logs/` as it is, the one being written
    /// included: the copy's first launch writes on into it. Without them the
    /// folder goes in empty.
    pub logs: bool,
}

/// Zip the data folder of this device's row `row`, or Default with `None`,
/// into `dest_dir/<name>.zip` as the job `job_id`. The environment's data
/// folder refuses (`data_folder_explicit`), and so does a choice that holds
/// none. Copying the data folder in use, or any on a phone, waits for no
/// other work in this process; another keeps the vaults of the one in use
/// open meanwhile.
pub fn export_data_folder(
    row: Option<u32>,
    dest_dir: &Path,
    name: &str,
    include: DataFolderExportInclude,
    job_id: &str,
) -> Result<DataFolderExport> {
    Job::run(job_id, JobKind::DataFolderExport, None, |job| {
        let target = data_folder_target(row, || UprivError::DataFolderExportBusy)?;
        let require_process_idle =
            target.in_use || DeviceSystem::current() == DeviceSystem::Android;
        let root = DataFolder::new(&target.folder);
        export_in(&root, require_process_idle, dest_dir, name, include, job)
    })
}

pub fn data_folder_backup_preview(row: Option<u32>) -> Result<Vec<super::BackupPreview>> {
    let target = data_folder_target(row, || UprivError::DataFolderExportBusy)?;
    let root = DataFolder::new(&target.folder);
    let dirs = folders_in(&root.vaults_dir())?;
    let mut result = Vec::new();
    for dir in dirs {
        let Some(id) = dir.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if vault_id_is_valid(id) {
            result.extend(super::backup_preview(&root, id)?);
        }
    }
    Ok(result)
}

/// [`export_data_folder`] of the data folder at `root`.
#[cfg(test)]
pub(crate) fn export_data_folder_at(
    root: &DataFolder,
    require_process_idle: bool,
    dest_dir: &Path,
    name: &str,
    include: DataFolderExportInclude,
    job_id: &str,
) -> Result<DataFolderExport> {
    Job::run(job_id, JobKind::DataFolderExport, None, |job| {
        export_in(root, require_process_idle, dest_dir, name, include, job)
    })
}

/// Zip `.upriv` of `root` into `dest_dir/<name>.zip` as `job`. Every vault
/// must be closed or in recovery, and no other work may hold one; with
/// `require_process_idle`, no vault work may run in this process at all.
fn export_in(
    root: &DataFolder,
    require_process_idle: bool,
    dest_dir: &Path,
    name: &str,
    include: DataFolderExportInclude,
    job: &Job,
) -> Result<DataFolderExport> {
    let name = &text_for_file_name(name);
    validate_data_folder_zip_name(name)?;
    crate::paths::validate_data_folder(root.root())?;
    check_export_folder(root, dest_dir)?;
    // Asked before the vaults are held; the write itself refuses a late arrival.
    let target = ZipTarget::new(dest_dir, name);
    if target.file.is_taken() {
        return Err(UprivError::DataFolderExportNameTaken(target.file.dest));
    }
    let held = hold_data_folder(root, require_process_idle)?;
    let written = write_data_folder_zip(root, &target, include, job)
        .map_err(|error| unreachable_folder_as_io(no_room(error), root));
    if let Ok(export) = &written {
        log_exported(export, held.vaults.len());
    }
    written
}

/// The name a data-folder zip and the folder at its top share, or a data
/// folder's own name a delete confirms ([`data_folder_name`]). Portable rules,
/// so the copy unzips the same on Linux, Windows, macOS, and Android: no
/// characters any of them refuse, no Windows device name, no leading dot that
/// would hide it, and no trailing dot or space that Windows drops.
fn validate_data_folder_zip_name(name: &str) -> Result<()> {
    let refused = name.is_empty()
        || name.len() > DATA_FOLDER_ZIP_NAME_MAX_BYTES
        || name.trim() != name
        || name.starts_with('.')
        || name.ends_with('.')
        || name.contains(is_refused_in_a_name)
        || is_windows_reserved_device_name(name);
    if refused {
        return Err(UprivError::DataFolderExportNameInvalid);
    }
    Ok(())
}

/// The two folders of a data-folder zip: `<name>` outside, `Upriv` inside
/// (`<name>/Upriv/.upriv/`), whatever the data folder's own name.
struct DataFolderPackage {
    outer: String,
    folder: String,
}

impl DataFolderPackage {
    fn root(&self) -> String {
        format!("{}/{}", self.outer, self.folder)
    }

    fn member(&self, path: &str) -> String {
        format!("{}/{}", self.root(), path.trim_start_matches('/'))
    }
}

/// Where one export writes: `<name>.zip`, which unzips to `<name>/Upriv/`.
struct ZipTarget {
    package: DataFolderPackage,
    file: ExportFile,
}

impl ZipTarget {
    fn new(dest_dir: &Path, name: &str) -> Self {
        Self {
            package: DataFolderPackage {
                outer: name.to_string(),
                folder: UPRIV_FOLDER.to_string(),
            },
            file: ExportFile::new(dest_dir, &format!("{name}.zip")),
        }
    }
}

/// The name of the folder that holds `.upriv`, which Delete data folder asks
/// the person to confirm. A phone's storage-access tree has no path and is
/// `Upriv`, as is a folder whose name some system cannot hold.
pub(crate) fn data_folder_name(root: &DataFolder) -> String {
    if crate::host_fs::is_bridge_path(root.root()) {
        return UPRIV_FOLDER.into();
    }
    let stored = root
        .root()
        .to_str()
        .map(|_| crate::host_fs::path_text(root.root()))
        .and_then(|s| crate::paths::stored::stored_here(&s).ok());
    if stored
        .as_deref()
        .is_none_or(|s| matches!(s, "~" | "/media/~" | "/run/media/~"))
    {
        return UPRIV_FOLDER.into();
    }
    let own = root
        .root()
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| validate_data_folder_zip_name(name).is_ok());
    own.unwrap_or(UPRIV_FOLDER).to_string()
}

/// The whole-data-folder job guard plus one exclusive hold per vault folder.
pub(crate) struct HeldDataFolder {
    _running: DataFolderJobGuard,
    /// Each vault's own lock, against another app ([`hold_vault`]).
    _locks: Vec<VaultLock>,
    pub(crate) vaults: Vec<PreparingGuard>,
}

/// Options for [`hold_data_folder_for`].
pub(crate) struct HoldDataFolderOptions {
    pub(crate) kind: DataFolderJob,
    pub(crate) busy_error: fn() -> UprivError,
    /// Hold every vault against another app too, and fail with `busy_error`
    /// while one has a vault. Delete takes those locks itself, so it can name
    /// the vault that blocks it.
    pub(crate) hold_locks: bool,
    /// Refuse while any vault activity or backup read runs anywhere in this
    /// process (required for deleting the active data folder and for every
    /// data folder delete on Android).
    pub(crate) require_process_idle: bool,
}

fn hold_data_folder(root: &DataFolder, require_process_idle: bool) -> Result<HeldDataFolder> {
    hold_data_folder_for(
        root,
        HoldDataFolderOptions {
            kind: DataFolderJob::Export,
            busy_error: || UprivError::DataFolderExportBusy,
            hold_locks: true,
            require_process_idle,
        },
    )
}

pub(crate) fn hold_data_folder_for(
    root: &DataFolder,
    options: HoldDataFolderOptions,
) -> Result<HeldDataFolder> {
    let vaults_dir = root.vaults_dir();
    // Create and import make `vaults/<id>/` and mark it inside this section,
    // so a vault on its way in is either counted below or refused afterwards.
    with_vault_registry_lock(|| {
        if options.require_process_idle && vault_activity_blocks_root_switch() {
            return Err((options.busy_error)());
        }
        let running = DataFolderJobGuard::enter(root.root(), options.kind)?;
        if any_session_under(&vaults_dir)
            || any_preparing_under(&vaults_dir)
            || any_backups_in_use_under(&vaults_dir)
        {
            return Err((options.busy_error)());
        }
        let mut vaults = Vec::new();
        let mut locks = Vec::new();
        for dir in folders_in(&vaults_dir)? {
            match PreparingGuard::enter_exclusive(&dir) {
                Ok(hold) => vaults.push(hold),
                Err(UprivError::VaultBusy) => return Err((options.busy_error)()),
                Err(error) => return Err(error),
            }
            // The core of an app that went away may still be closing it. A
            // folder whose name is no vault id has no lock.
            let id = dir.file_name().and_then(|name| name.to_str());
            let id = id.filter(|id| options.hold_locks && vault_id_is_valid(id));
            match id.map(|id| hold_vault(root, id)) {
                Some(Ok(lock)) => locks.extend(lock),
                Some(Err(_)) => return Err((options.busy_error)()),
                None => {}
            }
        }
        // An open that finished between the check and its hold is a session now.
        if any_session_under(&vaults_dir) || any_backups_in_use_under(&vaults_dir) {
            return Err((options.busy_error)());
        }
        Ok(HeldDataFolder {
            _running: running,
            _locks: locks,
            vaults,
        })
    })
}

fn write_data_folder_zip(
    root: &DataFolder,
    target: &ZipTarget,
    include: DataFolderExportInclude,
    job: &Job,
) -> Result<DataFolderExport> {
    let ZipTarget {
        package,
        file: target,
    } = target;
    let upriv = root.root().join(UPRIV_DIR_NAME);
    // Capture the exact state before recording this job. Both walks use the
    // same image. No other pending operation is removed or reinterpreted.
    let snapshot = crate::runtime_state::export_snapshot(root)?;
    let records = persistence_copies(&root.vaults_dir())?;
    let mut held = Vec::new();
    let mut backups = Vec::new();
    if include.backups != super::BackupScope::None {
        let dirs = folders_in(&root.vaults_dir())?;
        for dir in dirs {
            job.ensure_running()?;
            let Some(id) = dir.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !vault_id_is_valid(id) {
                continue;
            }
            let base = root.backups_dir(id)?;
            if backups_folder_meta(&root.backups_folder())?.is_some()
                && backups_folder_meta(&base)?.is_some()
            {
                for (dir, _) in zips_dirs(&base) {
                    backups_folder_meta(&dir)?;
                }
            }
            let (guard, files) = super::backup::carry_backups(root, id, include.backups)?;
            held.push(guard);
            for file in files {
                backups.push((id.to_owned(), file));
            }
        }
    }
    let tree = DataFolderTree {
        snapshot: snapshot.as_deref(),
        records: &records,
        upriv: &upriv,
        runtime: upriv.join(RUNTIME_DIR_NAME),
        logs: upriv.join(LOGS_DIR_NAME),
        vaults_dir: root.vaults_dir(),
        backups,
        include,
    };
    let mut size = SizeSink::default();
    tree.walk(package, &mut size)?;
    job.set_total(size.bytes);
    let needed = size
        .bytes
        .saturating_add(size.overhead)
        .saturating_add(ZIP_SLACK);
    require_export_room(&target.dir, needed)?;
    // Another export may have taken this name since it was checked.
    let taken = || UprivError::DataFolderExportNameTaken(target.dest.clone());
    let (file, record) = reserve_file(root, UnfinishedWork::DataFolderExport, &target.partial, job)
        .map_err(|e| name_taken_as(e, taken))?;
    let mut unread = BTreeMap::new();
    let installed = (|| {
        let written = write_zip(&tree, package, file, job)?;
        if !written.unread.is_empty() {
            // The whole drive gone reads as errors too, and is no copy to keep.
            crate::paths::validate_data_folder(root.root())?;
        }
        unread = written.unread;
        verify_zip(&target.partial, package, written.entries)?;
        if !record.owns(&target.partial) {
            return Err(std::io::Error::from(ErrorKind::InvalidData).into());
        }
        // Every byte is in: the flush and the rename finish, and a stop from
        // here on is refused rather than taken and then ignored.
        job.final_step()?;
        target
            .install()
            .map_err(|error| name_taken_as(error, taken))
    })();
    let partial_gone = installed.is_ok()
        || clear_export(
            root,
            &target.partial,
            PartialWork::DataFolderExport,
            &record,
        );
    if partial_gone {
        forget_file(root, &record);
    }
    installed?;
    for (id, blobs) in unread {
        note_unread_blobs(&root.vault_dir(&id)?, &id, blobs);
    }
    let size = crate::host_fs::metadata(&target.dest)?.len();
    Ok(DataFolderExport {
        path: target.dest.clone(),
        size,
    })
}

/// What [`write_zip`] put in the zip.
#[derive(Default)]
struct WrittenEntries {
    entries: usize,
    /// The blobs with zeros where the disk could not read them, by vault id.
    unread: BTreeMap<String, Vec<String>>,
}

fn write_zip(
    tree: &DataFolderTree<'_>,
    package: &DataFolderPackage,
    file: File,
    job: &Job,
) -> Result<WrittenEntries> {
    let mut sink = ZipSink {
        zip: ZipWriter::new(buffered_zip_file(PacedFile::new(file))),
        job,
        buf: vec![0; COPY_BUFFER],
        vaults_dir: &tree.vaults_dir,
        written: WrittenEntries::default(),
    };
    tree.walk(package, &mut sink)?;
    let mut out = sink
        .zip
        .finish()
        .map_err(|error| zip_err(Path::new(&package.outer), error))?;
    // Dropping a buffered writer would discard a failed last flush.
    out.flush()?;
    Ok(sink.written)
}

/// Read back the central directory: every entry is listed and the data
/// folder's `.upriv/` is there. File bodies are not read a second time.
fn verify_zip(path: &Path, package: &DataFolderPackage, entries: usize) -> Result<()> {
    let archive =
        ZipArchive::new(BufReader::new(File::open(path)?)).map_err(|error| zip_err(path, error))?;
    let marker = format!("{}/", package.member(UPRIV_DIR_NAME));
    if archive.len() != entries || !archive.file_names().any(|name| name == marker) {
        return Err(UprivError::VaultStoreInvalid {
            path: path.to_path_buf(),
            detail: "the data folder zip does not list every entry".into(),
        });
    }
    Ok(())
}

/// How many vaults went into the zip and its size. How the export ended is the
/// job's own log.
fn log_exported(export: &DataFolderExport, vaults: usize) {
    let vaults = vaults.to_string();
    let bytes = export.size.to_string();
    log_event(
        LogLevel::Info,
        "data_folder_exported",
        &[("vaults", vaults.as_str()), ("bytes", bytes.as_str())],
    );
}

/// Exclude unfinished writes, pending backup erasures and unfiltered
/// recovery records set aside by quarantine.
fn is_transient_file(name: &str) -> bool {
    name.starts_with("persistence.json.corrupt.")
        || name.starts_with("state.json.corrupt.")
        || name.ends_with(PART_SUFFIX)
        || name.ends_with(".partial")
        || name.ends_with(SET_ASIDE_SUFFIX)
        || crate::paths::is_temp_file_name(name)
        || crate::paths::is_aside_file_name(name)
}

/// What one walk of `.upriv` reports. The size pass and the zip pass see the
/// same entries in the same order.
trait Sink {
    /// `name` is the zip path, ending in `/`.
    fn dir(&mut self, name: &str, meta: &Metadata) -> Result<()>;
    fn file(
        &mut self,
        path: &Path,
        name: &str,
        meta: &Metadata,
        snapshot: Option<&[u8]>,
    ) -> Result<()>;
    /// A file Upriv writes into the copy, the README of an Upriv folder,
    /// with the zip's own date and mode, as a store zip's README.
    fn text(&mut self, name: &str, bytes: &[u8]) -> Result<()>;
}

/// Each vault's `persistence.json` as the copy holds it ([`export_copy`]), by
/// its path. Every vault is held until the zip is written, so no record
/// changes between this read and the walks.
fn persistence_copies(vaults_dir: &Path) -> Result<BTreeMap<PathBuf, Vec<u8>>> {
    let mut copies = BTreeMap::new();
    for dir in folders_in(vaults_dir)? {
        if let Some(bytes) = export_copy(&dir)? {
            copies.insert(persistence_path(&dir), bytes);
        }
    }
    Ok(copies)
}

struct DataFolderTree<'a> {
    snapshot: Option<&'a [u8]>,
    records: &'a BTreeMap<PathBuf, Vec<u8>>,
    upriv: &'a Path,
    runtime: PathBuf,
    logs: PathBuf,
    vaults_dir: PathBuf,
    /// `upriv-backups/` beside `.upriv`.
    backups: Vec<(String, super::carried_backups::CarriedBackup)>,
    include: DataFolderExportInclude,
}

impl DataFolderTree<'_> {
    /// `leaf` of `dir` stays out of the zip: a file no copy keeps, or the one
    /// that tells this data folder from its copies.
    fn leaves_out_file(&self, dir: &Path, leaf: &str) -> bool {
        is_transient_file(leaf) || (dir == self.upriv && leaf == FOLDER_FILE_NAME)
    }

    /// `dir` goes into the zip with nothing in it.
    fn keeps_only_the_folder(&self, dir: &Path) -> bool {
        dir == self.runtime || (!self.include.logs && dir == self.logs)
    }

    /// `dir` stays out of the zip: a vault's waiting folder.
    fn leaves_out(&self, dir: &Path) -> bool {
        self.is_vault_folder(dir, ERASING_DIR_NAME)
    }

    /// `dir` is the folder `name` of a vault, `vaults/<id>/<name>`.
    fn is_vault_folder(&self, dir: &Path, name: &str) -> bool {
        dir.file_name() == Some(std::ffi::OsStr::new(name))
            && dir.parent().and_then(Path::parent) == Some(self.vaults_dir.as_path())
    }

    fn walk(&self, package: &DataFolderPackage, sink: &mut impl Sink) -> Result<()> {
        let meta = crate::host_fs::metadata(self.upriv)?;
        sink.dir(&format!("{}/", package.outer), &meta)?;
        sink.dir(&format!("{}/", package.root()), &meta)?;
        sink.text(&package.member(README_NAME), DATA_FOLDER_README.bytes())?;
        let upriv = format!("{}/", package.member(UPRIV_DIR_NAME));
        self.walk_dir(self.upriv, &upriv, &meta, sink)?;
        let base = package.member(BACKUPS_FOLDER_NAME);
        let mut previous = None;
        for (id, file) in &self.backups {
            if previous != Some(id) {
                if previous.is_none() {
                    sink.dir(&format!("{base}/"), &meta)?;
                }
                sink.dir(&format!("{base}/{id}/"), &meta)?;
                sink.dir(&format!("{base}/{id}/saves/"), &meta)?;
                previous = Some(id);
            }
            let metadata = crate::host_fs::symlink_metadata(&file.path)?;
            if !metadata.is_file() {
                return Err(refused(&file.path, "backup is not a regular file"));
            }
            sink.file(
                &file.path,
                &format!("{base}/{id}/saves/{}", file.member),
                &metadata,
                None,
            )?;
        }
        Ok(())
    }

    fn walk_dir(
        &self,
        dir: &Path,
        name: &str,
        meta: &Metadata,
        sink: &mut impl Sink,
    ) -> Result<()> {
        sink.dir(name, meta)?;
        if self.keeps_only_the_folder(dir) {
            return Ok(());
        }
        for (leaf, entry) in super::zip_io::sorted_zip_entries(dir)? {
            let path = entry.path();
            let file_type = entry.file_type()?;
            if file_type.is_symlink() {
                return Err(refused(&path, "refusing to copy a symlink into a zip"));
            }
            let meta = match entry.metadata() {
                Ok(meta) => meta,
                // Replaced or removed since the listing.
                Err(error) if error.kind() == ErrorKind::NotFound => continue,
                Err(error) => return Err(error.into()),
            };
            if file_type.host_is_dir() {
                if self.leaves_out(&path) {
                    continue;
                }
                let child = format!("{name}{leaf}/");
                if path.parent() == Some(self.vaults_dir.as_path()) {
                    with_vault_dir_lock(&path, || self.walk_vault(&path, &child, &meta, sink))?;
                } else {
                    self.walk_dir(&path, &child, &meta, sink)?;
                }
            } else if file_type.host_is_file() {
                if !self.leaves_out_file(dir, &leaf) {
                    let snapshot = if dir == self.upriv && leaf == "state.json" {
                        let Some(bytes) = self.snapshot else { continue };
                        Some(bytes)
                    } else if dir.parent() == Some(self.vaults_dir.as_path())
                        && leaf == PERSISTENCE_FILE_NAME
                    {
                        // Never fall back to raw bytes, including for a late arrival.
                        let Some(bytes) = self.records.get(&path) else {
                            continue;
                        };
                        Some(bytes.as_slice())
                    } else {
                        None
                    };
                    sink.file(&path, &format!("{name}{leaf}"), &meta, snapshot)?;
                }
            } else {
                return Err(refused(&path, "refusing to copy a special file into a zip"));
            }
        }
        Ok(())
    }

    /// One vault folder, under the lock delete and rename take, so neither
    /// moves it out from under the copy.
    fn walk_vault(
        &self,
        dir: &Path,
        name: &str,
        meta: &Metadata,
        sink: &mut impl Sink,
    ) -> Result<()> {
        if !dir.host_is_dir() {
            // Deleted while this walk waited for its lock.
            return Ok(());
        }
        if is_vault_open_at(dir) || is_vault_closing_at(dir) {
            return Err(UprivError::DataFolderExportBusy);
        }
        self.walk_dir(dir, name, meta, sink)
    }
}

/// The metadata of the backups folder `dir`: `None` when it is not there or
/// is no folder (an entry of that name that is not Upriv's stays out), and
/// an error for a link.
fn backups_folder_meta(dir: &Path) -> Result<Option<Metadata>> {
    match crate::host_fs::symlink_metadata(dir) {
        Ok(meta) if meta.file_type().is_symlink() => {
            Err(refused(dir, "refusing to copy a symlink into a zip"))
        }
        Ok(meta) if meta.host_is_dir() => Ok(Some(meta)),
        Ok(_) => Ok(None),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn refused(path: &Path, detail: &str) -> UprivError {
    UprivError::VaultStoreInvalid {
        path: path.to_path_buf(),
        detail: detail.into(),
    }
}

/// Bytes to copy, and what the zip adds around them.
#[derive(Default)]
struct SizeSink {
    bytes: u64,
    overhead: u64,
}

impl Sink for SizeSink {
    fn dir(&mut self, name: &str, _meta: &Metadata) -> Result<()> {
        self.overhead += zip_entry_overhead(name);
        Ok(())
    }

    fn file(
        &mut self,
        _path: &Path,
        name: &str,
        meta: &Metadata,
        snapshot: Option<&[u8]>,
    ) -> Result<()> {
        self.bytes = self
            .bytes
            .saturating_add(snapshot.map_or_else(|| meta.len(), |s| s.len() as u64));
        self.overhead += zip_entry_overhead(name);
        Ok(())
    }

    fn text(&mut self, name: &str, bytes: &[u8]) -> Result<()> {
        self.bytes = self.bytes.saturating_add(bytes.len() as u64);
        self.overhead += zip_entry_overhead(name);
        Ok(())
    }
}

struct ZipSink<'a, W: Write + Seek> {
    zip: ZipWriter<W>,
    job: &'a Job,
    buf: Vec<u8>,
    vaults_dir: &'a Path,
    written: WrittenEntries,
}

impl<W: Write + Seek> ZipSink<'_, W> {
    /// Copy `input`, the file `from`, into the entry just started.
    fn copy(&mut self, from: &Path, input: &mut impl Read) -> Result<()> {
        loop {
            self.job.ensure_running()?;
            let read = match input.read(&mut self.buf) {
                Ok(0) => return Ok(()),
                Ok(read) => read,
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(error) => return Err(error.into()),
            };
            self.zip
                .write_all(&self.buf[..read])
                .map_err(|error| zip_err(from, error))?;
            self.job.advance(read as u64);
        }
    }

    /// The blob `file_id` at `path` holds zeros in the zip.
    fn note_unread(&mut self, path: &Path, file_id: &str) {
        let vault = path
            .strip_prefix(self.vaults_dir)
            .ok()
            .and_then(|inside| inside.components().next())
            .and_then(|vault| vault.as_os_str().to_str());
        if let Some(vault) = vault {
            let blobs = self.written.unread.entry(vault.to_string()).or_default();
            blobs.push(file_id.to_string());
        }
    }
}

impl<W: Write + Seek> Sink for ZipSink<'_, W> {
    fn dir(&mut self, name: &str, meta: &Metadata) -> Result<()> {
        self.job.ensure_running()?;
        self.zip
            .add_directory(name, entry_options(meta))
            .map_err(|error| zip_err(Path::new(name), error))?;
        self.written.entries += 1;
        Ok(())
    }

    fn file(
        &mut self,
        path: &Path,
        name: &str,
        listed: &Metadata,
        snapshot: Option<&[u8]>,
    ) -> Result<()> {
        self.job.ensure_running()?;
        if let Some(bytes) = snapshot {
            self.zip
                .start_file(name, entry_options(listed))
                .map_err(|e| zip_err(path, e))?;
            self.zip.write_all(bytes)?;
            self.job.advance(bytes.len() as u64);
            self.written.entries += 1;
            return Ok(());
        }
        // A file replaced whole since the listing is copied as it is now.
        let (mut file, meta) = match open_regular_nofollow(path) {
            Ok(file) => file,
            Err(UprivError::Io(error)) if error.kind() == ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        };
        let options = entry_options(&meta).large_file(meta.len() >= u64::from(u32::MAX));
        self.zip
            .start_file(name, options)
            .map_err(|error| zip_err(path, error))?;
        if let Some(file_id) = crate::store::blob_file_id(path) {
            let mut blob = GapReader::new(file, meta.len());
            self.copy(path, &mut blob)?;
            if blob.has_gaps() {
                self.note_unread(path, file_id);
            }
        } else {
            self.copy(path, &mut file)?;
        }
        self.written.entries += 1;
        Ok(())
    }

    fn text(&mut self, name: &str, bytes: &[u8]) -> Result<()> {
        self.job.ensure_running()?;
        let options = FileOptions::default().compression_method(CompressionMethod::Stored);
        self.zip
            .start_file(name, options)
            .map_err(|error| zip_err(Path::new(name), error))?;
        self.zip.write_all(bytes)?;
        self.job.advance(bytes.len() as u64);
        self.written.entries += 1;
        Ok(())
    }
}

/// Stored, with the file's date and, on Unix, its permission bits, so a
/// private file stays private once unzipped.
fn entry_options(meta: &Metadata) -> FileOptions {
    let options = FileOptions::default().compression_method(CompressionMethod::Stored);
    let options = match zip_time(meta) {
        Some(time) => options.last_modified_time(time),
        None => options,
    };
    #[cfg(unix)]
    let options = {
        use std::os::unix::fs::PermissionsExt;
        options.unix_permissions(meta.permissions().mode())
    };
    options
}

/// The last change in UTC. A zip date carries no zone.
fn zip_time(meta: &Metadata) -> Option<DateTime> {
    let seconds = meta
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_secs();
    let (year, month, day, hour, minute, second) = crate::time::utc_ymdhms(seconds);
    DateTime::from_date_and_time(
        u16::try_from(year).ok()?,
        month as u8,
        day as u8,
        hour as u8,
        minute as u8,
        second as u8,
    )
    .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::{ensure_data_folder_idle, job_status, stop_job};
    use crate::settings::VaultSettings;
    use crate::test_support::{data_folder_with, test_job_id, FAST_KDF};
    use crate::vault::backup_delete::delete_backups;
    use crate::vault::create::create_vault;
    use crate::vault::fs::{fs_read_file, fs_write_file};
    use crate::vault::list_vaults;
    use crate::vault::open_close::{close_vault, open_vault};

    const PASSWORD: &[u8] = b"pass-word-ok";
    const NAME: &str = "upriv-2026-10-19-101500";

    /// What a copy holds besides `.upriv`: the backups or not, no logs.
    fn include(backups: bool) -> DataFolderExportInclude {
        DataFolderExportInclude {
            backups: if backups {
                crate::BackupScope::InUse
            } else {
                crate::BackupScope::None
            },
            logs: false,
        }
    }

    fn sample_settings(id: &str, name: &str) -> VaultSettings {
        toml::from_str(&format!(
            "[vault]\nid = \"{id}\"\ndisplay_name = \"{name}\"\norder = 1\n[storage]\nmode = \"encrypted\"\n"
        ))
        .expect("settings")
    }

    /// A data folder with one closed vault that holds `/secret.txt`.
    fn notes_root() -> (tempfile::TempDir, DataFolder) {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(&root, sample_settings("notes", "Notes"), PASSWORD, FAST_KDF).unwrap();
        open_vault(&root, "notes", PASSWORD).unwrap();
        fs_write_file(&root, "notes", "/secret.txt", b"kept-secret").unwrap();
        close_vault(&root, "notes").unwrap();
        (tmp, root)
    }

    fn zip_names(path: &Path) -> Vec<String> {
        let archive = ZipArchive::new(File::open(path).unwrap()).unwrap();
        archive.file_names().map(str::to_string).collect()
    }

    fn entry_count(dir: &Path) -> usize {
        crate::host_fs::read_dir(dir).unwrap().count()
    }

    #[test]
    fn the_unzipped_copy_opens_as_a_data_folder() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = notes_root();
        let dest = tempfile::tempdir().unwrap();
        let export = export_data_folder_at(
            &root,
            false,
            dest.path(),
            NAME,
            include(true),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(export.path, dest.path().join(format!("{NAME}.zip")));
        let top = format!("{NAME}/Upriv");
        assert_eq!(
            export.size,
            crate::host_fs::metadata(&export.path).unwrap().len()
        );
        assert_eq!(entry_count(dest.path()), 1);

        let mut archive = ZipArchive::new(File::open(&export.path).unwrap()).unwrap();
        let settings = archive
            .by_name(&format!("{top}/.upriv/app_settings.toml"))
            .unwrap()
            .last_modified();
        assert!(settings.year() > 1980);
        let unzipped = tempfile::tempdir().unwrap();
        archive.extract(unzipped.path()).unwrap();

        let copy = DataFolder::discover(unzipped.path().join(&top)).unwrap();
        let ids: Vec<String> = list_vaults(&copy)
            .unwrap()
            .into_iter()
            .map(|item| item.id)
            .collect();
        assert_eq!(ids, ["notes"]);
        open_vault(&copy, "notes", PASSWORD).unwrap();
        assert_eq!(
            fs_read_file(&copy, "notes", "/secret.txt").unwrap(),
            b"kept-secret"
        );
        close_vault(&copy, "notes").unwrap();
    }

    /// The copy is another folder: its `upriv-backups` has no ID until Upriv
    /// writes a backup there, and then one of its own.
    #[test]
    fn the_backups_folder_of_the_unzipped_copy_gets_an_id_of_its_own() {
        use crate::folder_list::folder_file::folder_id;
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = notes_root();
        let save = |root: &DataFolder| crate::vault::save_backup_now(root, "notes", &test_job_id());
        save(&root).unwrap();
        let original = folder_id(&root.backups_folder()).unwrap();
        assert!(original.is_some());
        let dest = tempfile::tempdir().unwrap();
        let (to, with) = (dest.path(), include(true));
        let export = export_data_folder_at(&root, false, to, NAME, with, &test_job_id()).unwrap();
        let mut archive = ZipArchive::new(File::open(&export.path).unwrap()).unwrap();
        let unzipped = tempfile::tempdir().unwrap();
        archive.extract(unzipped.path()).unwrap();

        let copy = DataFolder::discover(unzipped.path().join(NAME).join("Upriv")).unwrap();
        assert_eq!(folder_id(&copy.backups_folder()).unwrap(), None);
        save(&copy).unwrap();
        let own = folder_id(&copy.backups_folder()).unwrap();
        assert!(own.is_some() && own != original);
    }

    #[cfg(unix)]
    #[test]
    fn a_blob_the_disk_does_not_read_stays_a_problem_of_its_vault() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = notes_root();
        let store = root.vault_store_dir("notes").unwrap();
        let (blob, file_id) = crate::store::list_blobs(&store).unwrap().remove(0);
        let _bad = crate::host_fs::test_bad_sectors::bad_sector(&blob, 0);
        let dest = tempfile::tempdir().unwrap();
        let export = export_data_folder_at(
            &root,
            false,
            dest.path(),
            NAME,
            include(false),
            &test_job_id(),
        )
        .unwrap();
        assert!(zip_names(&export.path)
            .iter()
            .any(|name| name.ends_with(&format!("{file_id}.blob"))));
        let saved = crate::vault::load_vault_persistence(root.vault_dir("notes").unwrap());
        assert_eq!(saved.unwrap().unwrap().changed_blobs, [file_id]);
    }

    #[test]
    fn the_zip_holds_the_data_folder_as_upriv_with_its_readme() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let tmp = tempfile::tempdir().unwrap();
        for (folder, own) in [("My data", "My data"), (".hidden", "Upriv")] {
            let path = tmp.path().join(folder);
            crate::host_fs::create_dir_all(path.join(".upriv/vaults")).unwrap();
            crate::host_fs::write(
                path.join(".upriv/app_settings.toml"),
                "[package]\nversion = 1\n",
            )
            .unwrap();
            let root = DataFolder::discover(&path).unwrap();
            // A delete confirms the folder by its own name.
            assert_eq!(data_folder_name(&root), own);
            let dest = tempfile::tempdir().unwrap();
            let export = export_data_folder_at(
                &root,
                false,
                dest.path(),
                NAME,
                include(true),
                &test_job_id(),
            )
            .unwrap();
            let names = zip_names(&export.path);
            // The typed name is the zip's and its outer folder's; inside, the
            // data folder is always `Upriv`.
            for want in [
                format!("{NAME}/"),
                format!("{NAME}/Upriv/"),
                format!("{NAME}/Upriv/README.md"),
                format!("{NAME}/Upriv/.upriv/app_settings.toml"),
            ] {
                assert!(names.contains(&want), "{want} missing from {names:?}");
            }
            let mut archive = ZipArchive::new(File::open(&export.path).unwrap()).unwrap();
            let mut readme = Vec::new();
            archive
                .by_name(&format!("{NAME}/Upriv/README.md"))
                .unwrap()
                .read_to_end(&mut readme)
                .unwrap();
            assert_eq!(readme, DATA_FOLDER_README.bytes());
        }
    }

    /// A data folder whose `app_settings.toml` is missing is still one: its copy
    /// holds the README and what `.upriv` holds.
    #[test]
    fn a_data_folder_with_no_settings_file_is_copied_with_its_readme() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let tmp = tempfile::tempdir().unwrap();
        crate::host_fs::create_dir_all(tmp.path().join(".upriv/vaults")).unwrap();
        let root = DataFolder::discover(tmp.path()).unwrap();
        let dest = tempfile::tempdir().unwrap();
        let export = export_data_folder_at(
            &root,
            false,
            dest.path(),
            NAME,
            include(true),
            &test_job_id(),
        )
        .unwrap();
        let names = zip_names(&export.path);
        for want in [
            format!("{NAME}/Upriv/README.md"),
            format!("{NAME}/Upriv/.upriv/vaults/"),
        ] {
            assert!(names.contains(&want), "{want} missing from {names:?}");
        }
        assert_eq!(
            export.size,
            crate::host_fs::metadata(&export.path).unwrap().len()
        );
    }

    #[test]
    fn recovery_files_are_checked_without_repair_before_reserving_the_zip() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = notes_root();
        let dest = tempfile::tempdir().unwrap();
        let dir = root.vault_dir("notes").unwrap();
        for path in [persistence_path(&dir), root.state_path()] {
            let original = crate::host_fs::read(&path).unwrap();
            for (text, newer) in [("{", false), (r#"{"format_version":2}"#, true)] {
                crate::host_fs::write(&path, text).unwrap();
                for backups in [true, false] {
                    let error = export_data_folder_at(
                        &root,
                        false,
                        dest.path(),
                        NAME,
                        include(backups),
                        &test_job_id(),
                    )
                    .unwrap_err();
                    if newer {
                        assert!(matches!(error, UprivError::FileTooNew { .. }));
                    } else {
                        assert!(matches!(error, UprivError::DataFolderExportInvalidRecord));
                    }
                    assert_eq!(entry_count(dest.path()), 0);
                    assert_eq!(crate::host_fs::read_to_string(&path).unwrap(), text);
                }
            }
            crate::host_fs::write(path, original).unwrap();
        }
        crate::host_fs::write(root.state_path(), r#"{"extra":true}"#).unwrap();
        assert!(matches!(
            export_data_folder_at(
                &root,
                false,
                dest.path(),
                NAME,
                include(true),
                &test_job_id()
            ),
            Err(UprivError::DataFolderExportInvalidRecord)
        ));
        crate::host_fs::write(root.state_path(), "").unwrap();
        crate::host_fs::write(
            dir.join("persistence.json.corrupt.20261213120000"),
            "private",
        )
        .unwrap();
        let export = export_data_folder_at(
            &root,
            false,
            dest.path(),
            NAME,
            include(true),
            &test_job_id(),
        )
        .unwrap();
        assert!(!zip_names(&export.path)
            .iter()
            .any(|n| n.contains(".corrupt.") || n.ends_with("/state.json")));
    }

    #[test]
    fn the_copy_leaves_out_locks_and_unfinished_writes() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = data_folder_with(&[]);
        let upriv = root.root().join(UPRIV_DIR_NAME);
        let rotating = root.backups_dir("notes").unwrap().join("rotating");
        for dir in [
            upriv.join("logs"),
            upriv.join("runtime"),
            upriv.join("other"),
            upriv.join("vaults/notes"),
            rotating.clone(),
        ] {
            crate::host_fs::create_dir_all(dir).unwrap();
        }
        for (path, body) in [
            (upriv.join("runtime/notes.lock"), "lock"),
            (upriv.join("logs/session.log"), "private"),
            (upriv.join("state.json"), "{\"format_version\":1}"),
            (upriv.join(FOLDER_FILE_NAME), "its own ID"),
            (root.backups_folder().join(FOLDER_FILE_NAME), "its own ID"),
            (upriv.join("app_settings.toml.tmp.41.7"), "half"),
            (upriv.join("vault_groups.toml.tmp.41.8"), "half"),
            (upriv.join("other/kept.txt"), "kept"),
            (rotating.join("20260101000000-notes.zip.partial"), "half"),
            (
                rotating.join("20260102000000-notes.zip.deleting"),
                "set aside",
            ),
        ] {
            crate::host_fs::write(path, body).unwrap();
        }
        let (_source, source) = notes_root();
        let saved = crate::vault::backup::save_backup_now(&source, "notes", &test_job_id())
            .unwrap()
            .entry
            .path;
        std::fs::copy(saved, rotating.join("20260101000000-notes.zip")).unwrap();
        let dest = tempfile::tempdir().unwrap();
        let export = export_data_folder_at(
            &root,
            false,
            dest.path(),
            NAME,
            include(true),
            &test_job_id(),
        )
        .unwrap();
        let top = format!("{NAME}/Upriv");
        let names = zip_names(&export.path);
        let mut archive = ZipArchive::new(File::open(&export.path).unwrap()).unwrap();
        let mut state = String::new();
        archive
            .by_name(&format!("{top}/.upriv/state.json"))
            .unwrap()
            .read_to_string(&mut state)
            .unwrap();
        assert_eq!(state, r#"{"format_version":1}"#);
        for kept in [
            format!("{NAME}/"),
            format!("{top}/"),
            format!("{top}/.upriv/runtime/"),
            format!("{top}/.upriv/logs/"),
            format!("{top}/.upriv/state.json"),
            format!("{top}/.upriv/other/kept.txt"),
            format!("{top}/upriv-backups/notes/saves/20260101000000-notes.zip"),
        ] {
            assert!(names.contains(&kept), "{kept} missing from {names:?}");
        }
        for name in &names {
            assert!(!name.ends_with(".log"));
            assert!(!name.ends_with(".lock"), "{name}");
            assert!(!name.ends_with(FOLDER_FILE_NAME), "{name}");
            assert!(!name.contains(".tmp"), "{name}");
            assert!(!name.ends_with(".partial"), "{name}");
            assert!(!name.ends_with(".deleting"), "{name}");
        }
    }

    #[test]
    fn the_copy_owns_no_zip_its_vault_wrote_outside_the_data_folder() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        use crate::device::DeviceSystem;
        use crate::vault::erase::DeleteMode;
        use crate::vault::persistence::{
            save_vault_persistence, BackupFolderRef, DeletingZip, VaultPersistence, WrittenZip,
            DEFAULT_FOLDER_REF,
        };
        let (_tmp, root) = notes_root();
        let dir = root.vault_dir("notes").unwrap();
        let folder = |reference: &str, path: &str| BackupFolderRef {
            reference: reference.into(),
            device: "desk".into(),
            system: DeviceSystem::Linux,
            path: path.into(),
            id: None,
        };
        let written = |name: &str, folder: &str| WrittenZip {
            written_at: "2026-01-01T00:00:00.000Z".into(),
            pending: None,
            name: name.into(),
            folder: folder.into(),
            index_hash: None,
            damaged: Vec::new(),
        };
        let mut saved = VaultPersistence::closed("notes".into(), "Notes".into(), None);
        saved.backup_folders = vec![
            folder("f1", "/mnt/b/upriv-backups/notes"),
            folder("f2", "/mnt/c/upriv-backups/notes"),
        ];
        saved.backups_written = vec![
            written("20260101000000-notes.zip", DEFAULT_FOLDER_REF),
            written("20260102000000-notes.zip", "f1"),
            written("20260103000000-notes.zip", "f2"),
        ];
        saved.backups_deleting = vec![DeletingZip {
            written_at: None,
            name: "20260100000000-notes.zip".into(),
            folder: "f2".into(),
            saved: false,
            overwrite: DeleteMode::Keys,
        }];
        save_vault_persistence(&dir, &saved).unwrap();
        let before = crate::host_fs::read(persistence_path(&dir)).unwrap();

        let dest = tempfile::tempdir().unwrap();
        let export = export_data_folder_at(
            &root,
            false,
            dest.path(),
            NAME,
            include(true),
            &test_job_id(),
        )
        .unwrap();
        let top = format!("{NAME}/Upriv");
        let mut archive = ZipArchive::new(File::open(&export.path).unwrap()).unwrap();
        let mut copied = Vec::new();
        archive
            .by_name(&format!("{top}/.upriv/vaults/notes/persistence.json"))
            .unwrap()
            .read_to_end(&mut copied)
            .unwrap();
        let copy: serde_json::Value = serde_json::from_slice(&copied).unwrap();
        let field = |list: &str, key: &str| -> Vec<String> {
            copy[list]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item[key].as_str().unwrap().to_string())
                .collect()
        };
        assert!(copy.get("backups_written").is_none());
        assert_eq!(field("backups_deleting", "folder"), ["f2"]);
        assert_eq!(field("backup_folders", "ref"), ["f2"]);
        assert_eq!(
            crate::host_fs::read(persistence_path(&dir)).unwrap(),
            before
        );
    }

    #[test]
    fn the_copy_leaves_each_vaults_waiting_folder_out() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = notes_root();
        let upriv = root.root().join(UPRIV_DIR_NAME);
        let waiting = upriv.join("vaults/notes").join(ERASING_DIR_NAME);
        crate::host_fs::create_dir_all(&waiting).unwrap();
        crate::host_fs::write(
            waiting.join("00000000-0000-4000-8000-000000000001.blob"),
            "let go of",
        )
        .unwrap();
        // A folder of that name anywhere else is no vault's waiting folder.
        let other = upriv.join("other").join(ERASING_DIR_NAME);
        crate::host_fs::create_dir_all(&other).unwrap();
        crate::host_fs::write(other.join("kept.txt"), "kept").unwrap();
        let dest = tempfile::tempdir().unwrap();
        let export = export_data_folder_at(
            &root,
            false,
            dest.path(),
            NAME,
            include(true),
            &test_job_id(),
        )
        .unwrap();
        let top = format!("{NAME}/Upriv");
        let names = zip_names(&export.path);
        for kept in [
            format!("{top}/.upriv/vaults/notes/vault_settings.toml"),
            format!("{top}/.upriv/other/{ERASING_DIR_NAME}/kept.txt"),
        ] {
            assert!(names.contains(&kept), "{kept} missing from {names:?}");
        }
        let left_out = format!("{top}/.upriv/vaults/notes/{ERASING_DIR_NAME}");
        assert!(
            names.iter().all(|name| !name.starts_with(&left_out)),
            "{names:?}"
        );
    }

    /// The backups of each vault of the copy go in beside `.upriv` only
    /// when requested, pins included; a folder there named for no
    /// vault stays out.
    #[test]
    fn the_backups_beside_the_data_folder_go_in_only_when_included() {
        let (_tmp, root) = notes_root();
        let saved = crate::vault::backup::save_backup_now(&root, "notes", &test_job_id())
            .unwrap()
            .entry
            .path;
        let backups = root.backups_dir("notes").unwrap();
        let stray = root.backups_dir("gone").unwrap().join("rotating");
        let rotating = backups.join("rotating");
        for dir in [&stray, &rotating, &backups.join("personal")] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::copy(&saved, rotating.join("20260101000000-notes.zip")).unwrap();
        std::fs::copy(&saved, backups.join("saves/20260101000001-notes.zip")).unwrap();
        std::fs::copy(&saved, stray.join("20260101000002-gone.zip")).unwrap();
        std::fs::copy(&saved, backups.join("personal/copy.zip")).unwrap();
        for dir in [&backups, &rotating] {
            std::fs::write(dir.join("personal.txt"), b"mine").unwrap();
            std::fs::copy(&saved, dir.join("personal.zip.partial")).unwrap();
        }
        std::fs::write(backups.join("saves/personal.zip"), b"mine").unwrap();
        let top = format!("{NAME}/Upriv");
        for backups_in in [false, true] {
            let dest = tempfile::tempdir().unwrap();
            let id = test_job_id();
            let job = Job::start(&id).unwrap();
            let target = ZipTarget::new(dest.path(), NAME);
            let export = write_data_folder_zip(&root, &target, include(backups_in), &job).unwrap();
            let status = job_status(&id).unwrap();
            assert_eq!(status.bytes_done, status.bytes_total);
            let names = zip_names(&export.path);
            let held = [
                format!("{top}/upriv-backups/"),
                format!("{top}/upriv-backups/notes/saves/20260101000000-notes.zip"),
                format!("{top}/upriv-backups/notes/saves/20260101000001-notes.zip"),
            ];
            for name in held {
                assert_eq!(names.contains(&name), backups_in, "{name} in {names:?}");
            }
            assert!(!names.iter().any(|name| name.contains("personal")));
            assert!(!names.iter().any(|name| name.contains("gone")), "{names:?}");
        }
    }

    #[test]
    fn the_logs_go_in_only_when_included() {
        let (_tmp, root) = data_folder_with(&[]);
        let logs = root.root().join(UPRIV_DIR_NAME).join(LOGS_DIR_NAME);
        crate::host_fs::create_dir_all(&logs).unwrap();
        crate::host_fs::write(logs.join("current-1-20261216120000.log"), "line\n").unwrap();
        let top = format!("{NAME}/Upriv");
        for logs_in in [false, true] {
            let dest = tempfile::tempdir().unwrap();
            let job = Job::start(&test_job_id()).unwrap();
            let include = DataFolderExportInclude {
                backups: crate::BackupScope::None,
                logs: logs_in,
            };
            let export =
                write_data_folder_zip(&root, &ZipTarget::new(dest.path(), NAME), include, &job)
                    .unwrap();
            let names = zip_names(&export.path);
            assert!(names.contains(&format!("{top}/.upriv/logs/")));
            assert_eq!(
                names.contains(&format!("{top}/.upriv/logs/current-1-20261216120000.log")),
                logs_in,
                "{names:?}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_link_among_the_backups_stops_the_export() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = notes_root();
        let elsewhere = tempfile::tempdir().unwrap();
        let backups = root.backups_dir("notes").unwrap();
        for link in [&backups, &backups.join("rotating"), &backups.join("saves")] {
            let _ = crate::host_fs::remove_dir_all(&backups);
            crate::host_fs::create_dir_all(link.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(elsewhere.path(), link).unwrap();
            let dest = tempfile::tempdir().unwrap();
            let to = dest.path();
            let include = include(true);
            assert!(matches!(
                export_data_folder_at(&root, false, to, NAME, include, &test_job_id()),
                Err(UprivError::VaultStoreInvalid { .. })
            ));
            assert_eq!(entry_count(to), 0);
            std::fs::remove_file(link).unwrap();
        }
    }

    #[test]
    fn an_open_vault_keeps_the_data_folder_from_exporting() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = notes_root();
        open_vault(&root, "notes", PASSWORD).unwrap();
        let dest = tempfile::tempdir().unwrap();
        let job = test_job_id();
        assert!(matches!(
            export_data_folder_at(&root, false, dest.path(), NAME, include(true), &job),
            Err(UprivError::DataFolderExportBusy)
        ));
        assert!(job_status(&job).is_none());
        ensure_data_folder_idle(root.root()).unwrap();
        close_vault(&root, "notes").unwrap();
        assert_eq!(entry_count(dest.path()), 0);
    }

    #[test]
    fn a_running_export_holds_vaults_and_refuses_new_ones() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = notes_root();
        let dest = tempfile::tempdir().unwrap();
        let held = hold_data_folder(&root, false).unwrap();
        assert!(matches!(
            open_vault(&root, "notes", PASSWORD),
            Err(UprivError::VaultBusy)
        ));
        assert!(matches!(
            create_vault(&root, sample_settings("more", "More"), PASSWORD, FAST_KDF),
            Err(UprivError::DataFolderExporting)
        ));
        assert!(!root.vault_dir("more").unwrap().host_exists());
        assert!(matches!(
            delete_backups(&root, "notes", &[], false, &test_job_id()),
            Err(UprivError::DataFolderExporting)
        ));
        assert!(matches!(
            export_data_folder_at(
                &root,
                false,
                dest.path(),
                NAME,
                include(true),
                &test_job_id()
            ),
            Err(UprivError::DataFolderExporting)
        ));
        assert!(crate::session::vault_activity_blocks_root_switch());
        assert!(matches!(
            ensure_data_folder_idle(root.root()),
            Err(UprivError::DataFolderExporting)
        ));

        drop(held);
        ensure_data_folder_idle(root.root()).unwrap();
        open_vault(&root, "notes", PASSWORD).unwrap();
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn progress_reaches_the_measured_total() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = notes_root();
        let dest = tempfile::tempdir().unwrap();
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        let _held = hold_data_folder(&root, false).unwrap();
        write_data_folder_zip(
            &root,
            &ZipTarget::new(dest.path(), NAME),
            include(true),
            &job,
        )
        .unwrap();
        let status = job_status(&id).unwrap();
        assert!(status.bytes_total > 0);
        assert_eq!(status.bytes_done, status.bytes_total);
    }

    #[test]
    fn a_cancelled_export_leaves_no_zip() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = notes_root();
        let dest = tempfile::tempdir().unwrap();
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        let held = hold_data_folder(&root, false).unwrap();
        assert_eq!(stop_job(&id).unwrap(), crate::session::JobStop::Stopping);
        assert!(matches!(
            write_data_folder_zip(
                &root,
                &ZipTarget::new(dest.path(), NAME),
                include(true),
                &job
            ),
            Err(UprivError::JobStopped)
        ));
        crate::vault::wait_for_partials();
        assert_eq!(entry_count(dest.path()), 0);
        drop(held);
        drop(job);
        assert!(job_status(&id).is_none());
    }

    #[test]
    fn an_export_stopped_before_it_starts_holds_nothing() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = notes_root();
        let dest = tempfile::tempdir().unwrap();
        let job = test_job_id();
        stop_job(&job).unwrap();
        assert!(matches!(
            export_data_folder_at(&root, false, dest.path(), NAME, include(true), &job),
            Err(UprivError::JobStopped)
        ));
        assert_eq!(entry_count(dest.path()), 0);
        ensure_data_folder_idle(root.root()).unwrap();
        open_vault(&root, "notes", PASSWORD).unwrap();
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_stopped_export_answers_while_its_file_is_still_being_removed() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = notes_root();
        let dest = tempfile::tempdir().unwrap();
        // A drive that takes long to free a file: the stop answers first.
        let hold = crate::vault::partial::held::hold_removals_under(dest.path());
        let id = test_job_id();
        let running = Job::start(&id).unwrap();
        stop_job(&id).unwrap();
        assert!(matches!(
            running.settle(export_in(
                &root,
                false,
                dest.path(),
                NAME,
                include(false),
                &running
            )),
            Err(UprivError::JobStopped)
        ));
        assert_eq!(entry_count(dest.path()), 1);
        let state = crate::runtime_state::load_runtime_state(&root).unwrap();
        assert_eq!(state.unfinished_files.len(), 1, "kept while its file goes");
        // Nothing waits for the removal: the vaults are free again.
        ensure_data_folder_idle(root.root()).unwrap();

        drop(hold);
        crate::vault::wait_for_partials();
        assert_eq!(entry_count(dest.path()), 0);
        let state = crate::runtime_state::load_runtime_state(&root).unwrap();
        assert!(state.unfinished_files.is_empty());
    }

    #[test]
    fn the_zip_cannot_go_inside_a_upriv_folder() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = data_folder_with(&[]);
        let inside = root.root().join(".upriv/other");
        crate::host_fs::create_dir_all(&inside).unwrap();
        assert!(matches!(
            export_data_folder_at(&root, false, &inside, NAME, include(true), &test_job_id()),
            Err(UprivError::ExportDestinationReserved(_))
        ));
        let other = tempfile::tempdir().unwrap();
        let other_upriv = other.path().join(".upriv");
        crate::host_fs::create_dir_all(&other_upriv).unwrap();
        assert!(matches!(
            export_data_folder_at(
                &root,
                false,
                &other_upriv,
                NAME,
                include(true),
                &test_job_id()
            ),
            Err(UprivError::ExportDestinationReserved(_))
        ));
        assert_eq!(entry_count(&inside), 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_destination_leaves_no_reservation() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = data_folder_with(&[]);
        let dest = tempfile::tempdir().unwrap();
        let real = dest.path().join("real");
        let alias = dest.path().join("alias");
        std::fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        assert!(
            export_data_folder_at(&root, false, &alias, NAME, include(true), &test_job_id())
                .is_err()
        );
        assert_eq!(entry_count(&real), 0);
        export_data_folder_at(&root, false, &real, NAME, include(true), &test_job_id()).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_in_the_data_folder_stops_the_export() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = data_folder_with(&[]);
        let elsewhere = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), root.root().join(".upriv/other")).unwrap();
        let dest = tempfile::tempdir().unwrap();
        assert!(matches!(
            export_data_folder_at(
                &root,
                false,
                dest.path(),
                NAME,
                include(true),
                &test_job_id()
            ),
            Err(UprivError::VaultStoreInvalid { .. })
        ));
        assert_eq!(entry_count(dest.path()), 0);
    }

    #[test]
    fn zip_names_follow_the_shared_rules() {
        let cases: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../apps/shared/src/domain/data-folder-export/zip-name-cases.json"
        ))
        .expect("zip-name-cases.json");
        for name in cases["valid"].as_array().expect("valid") {
            let name = name.as_str().expect("str");
            assert!(validate_data_folder_zip_name(name).is_ok(), "{name:?}");
        }
        for name in cases["invalid"].as_array().expect("invalid") {
            let name = name.as_str().expect("str");
            assert!(
                matches!(
                    validate_data_folder_zip_name(name),
                    Err(UprivError::DataFolderExportNameInvalid)
                ),
                "{name:?}"
            );
        }
    }

    #[test]
    fn a_zip_name_is_measured_in_bytes() {
        let longest = "a".repeat(DATA_FOLDER_ZIP_NAME_MAX_BYTES);
        assert!(validate_data_folder_zip_name(&longest).is_ok());
        assert!(validate_data_folder_zip_name(&format!("{longest}a")).is_err());
        // Two bytes each in UTF-8.
        let accented = "é".repeat(DATA_FOLDER_ZIP_NAME_MAX_BYTES / 2);
        assert!(validate_data_folder_zip_name(&accented).is_ok());
        assert!(validate_data_folder_zip_name(&format!("{accented}é")).is_err());
    }

    #[test]
    fn an_invalid_name_writes_nothing() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = notes_root();
        let dest = tempfile::tempdir().unwrap();
        let job = test_job_id();
        assert!(matches!(
            export_data_folder_at(&root, false, dest.path(), "../escape", include(true), &job),
            Err(UprivError::DataFolderExportNameInvalid)
        ));
        assert_eq!(entry_count(dest.path()), 0);
        assert!(job_status(&job).is_none());
    }

    #[test]
    fn an_emoji_of_the_name_is_an_underscore_in_the_zip() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = notes_root();
        let dest = tempfile::tempdir().unwrap();
        let job = test_job_id();
        let export =
            export_data_folder_at(&root, false, dest.path(), "❤️ Casa", include(true), &job)
                .unwrap();
        assert_eq!(export.path, dest.path().join("_ Casa.zip"));
        let names = zip_names(&export.path);
        assert!(names.iter().all(|name| name.starts_with("_ Casa/")));
    }

    #[test]
    fn a_name_already_in_the_folder_is_kept_and_refused() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = notes_root();
        let dest = tempfile::tempdir().unwrap();
        let existing = dest.path().join(format!("{NAME}.zip"));
        crate::host_fs::write(&existing, "kept").unwrap();
        let job = test_job_id();
        assert!(matches!(
            export_data_folder_at(&root, false, dest.path(), NAME, include(true), &job),
            Err(UprivError::DataFolderExportNameTaken(path)) if path == existing
        ));
        assert_eq!(crate::host_fs::read(&existing).unwrap(), b"kept");
        assert_eq!(entry_count(dest.path()), 1);
        assert!(job_status(&job).is_none());

        // A zip of that name still being written holds the name too.
        let other = tempfile::tempdir().unwrap();
        let partial = other.path().join(format!("{NAME}.zip{PART_SUFFIX}"));
        crate::host_fs::write(&partial, "half").unwrap();
        assert!(matches!(
            export_data_folder_at(
                &root,
                false,
                other.path(),
                NAME,
                include(true),
                &test_job_id()
            ),
            Err(UprivError::DataFolderExportNameTaken(_))
        ));
        assert_eq!(crate::host_fs::read(&partial).unwrap(), b"half");
    }

    #[test]
    fn a_name_taken_during_the_copy_is_refused() {
        let _job_slot = crate::test_support::data_folder_job_lock();
        let (_tmp, root) = notes_root();
        let dest = tempfile::tempdir().unwrap();
        let target = ZipTarget::new(dest.path(), NAME);
        crate::host_fs::write(&target.file.partial, "another export").unwrap();
        let job = Job::start(&test_job_id()).unwrap();
        let _held = hold_data_folder(&root, false).unwrap();
        assert!(matches!(
            write_data_folder_zip(&root, &target, include(true), &job),
            Err(UprivError::DataFolderExportNameTaken(_))
        ));
        assert_eq!(
            crate::host_fs::read(&target.file.partial).unwrap(),
            b"another export"
        );
    }

    #[test]
    fn unfinished_writes_are_recognized_by_name() {
        for name in [
            "app_settings.toml.tmp.41.7",
            "root.idx.enc.copy.tmp.9.1765400000000000000",
            "vault.header.old.41.7",
            "20260101000000-notes.zip.partial",
            "upriv-2026-10-18-143012.zip.upriv-part",
        ] {
            assert!(is_transient_file(name), "{name}");
        }
        for name in [
            "app_settings.toml",
            "app_settings.toml.tmp",
            "app_settings.toml.tmp.41",
            "app_settings.toml.tmp.x.7",
            "notas.old.zip",
            "notas.old.41.zip",
            ".tmp.41.7",
            "vault_groups.toml.bak",
            "upriv-2026-10-18.log",
            "root.idx.enc",
        ] {
            assert!(!is_transient_file(name), "{name}");
        }
    }
}
