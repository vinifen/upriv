//! Logical import of a `.zip` of readable files: ordinary documents, or a
//! plain-text export of a vault.
//!
//! This is not a Upriv store zip. Entries are streamed into a new `store/`.
//! Nothing is unpacked onto disk. Each entry the import reads is held to the
//! size it declares, and those sizes together to [`FILES_ZIP_EXPAND_FACTOR`]
//! times the archive's length. Before the vault exists, the files must fit on
//! the data folder's drive, each as one file (`ImportBlocked`) and all
//! together (`ImportSpaceShort`), as a `.7z`'s do. A zip the import cannot
//! use answers `ImportArchiveInvalid`, and a failure of the archive's own file
//! answers as it is. A plain-text export holds its files in its package's
//! vault folder (`super::package`), with `.upriv-meta/` beside that folder;
//! every part of `.upriv-meta/` is optional. The new vault takes the name
//! its settings carry, or else the vault folder's
//! (`super::package::imported_vault_name`).

use crate::host_fs::HostFsQuery;
use std::cell::Cell;
use std::collections::HashSet;
use std::io::{Cursor, ErrorKind, Read, Seek, SeekFrom};
use std::path::Path;

use zeroize::Zeroizing;
use zip::ZipArchive;

use crate::config::VaultConfig;
use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::paths::{DataFolder, STORE_DIR_NAME};
use crate::session::{Job, JobKind};
use crate::store::{is_skipped_on_import, KdfCost, HEADER_DIR_NAME, HEADER_FILE_NAME, META_DIR};

use super::backup_meta::backup_meta_path;
use super::fs::{
    fs_ensure_folder_path_staged, fs_seal_staged_imports, fs_seal_staged_wave, fs_write_staged,
};
use super::import_job::{fill_new_vault, ImportedVault};
use super::import_names::ImportNames;
use super::meta_folder::{
    meta_member, read_carried_effort, read_carried_layout, read_carried_settings, CarriedSettings,
    ImportExtras, MetaMember,
};
use super::os_import::{ensure_archive_fits, log_renamed};
use super::package::{imported_vault_name, is_os_junk, Package};
use super::zip_io::{buffered_zip_reader, StoreEnvelope};

/// Deflate of text can be well above the store-zip factor. Still finite.
const FILES_ZIP_EXPAND_FACTOR: u64 = 64;
/// Zip comment of a plain-text export. Its package's vault folder is the
/// vault's top folder, and a `store/` there is a document. A zip tool that packs it
/// again drops the comment; a carried `.upriv-meta/` still marks it.
pub(crate) const PLAIN_ZIP_COMMENT: &str = "Upriv plain-text vault export";
const S_IFMT: u32 = 0o170000;
const S_IFLNK: u32 = 0o120000;

pub(crate) struct ZipEntryMeta {
    pub index: usize,
    pub name: String,
    pub is_dir: bool,
    pub declared_size: u64,
    pub symlink: bool,
}

/// What a `.zip` is, from its central directory. No file bytes are unpacked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZipImportClass {
    /// Upriv ciphertext (`vault.header` inside `store/`).
    Store,
    /// Readable files to wrap into a new `store/`.
    Files,
}

/// What a `.zip` is and what its `.upriv-meta/` offers the new vault.
#[derive(Debug, Clone, PartialEq)]
pub struct ImportZipProbe {
    pub class: ZipImportClass,
    /// Settings a `.zip` of files carries. One that cannot be read counts as
    /// missing.
    pub settings: CarriedSettings,
    /// It carries a file-manager layout.
    pub workspace: bool,
    /// The name a vault made from a plain-text export takes: the name its
    /// settings hold, or else its package's vault folder
    /// (`super::package::imported_vault_name`). `None` for a zip of
    /// documents, which its file's name names. A store zip's comes with its
    /// settings (`read_import_zip_settings`).
    pub vault_name: Option<String>,
}

/// What a files `.zip` brings into a new vault, in the archive's order.
#[derive(Debug)]
pub(crate) struct ZipPlan {
    pub(crate) entries: Vec<PlannedZipEntry>,
    /// Folders and files whose own name the vault made portable.
    pub(crate) renamed: usize,
}

#[derive(Debug)]
pub(crate) enum PlannedZipEntry {
    Directory(String),
    File {
        index: usize,
        /// Its path in the vault.
        logical: String,
        /// Its path from the vault's top as the archive names it.
        raw: String,
        /// The size its entry declares.
        size: u64,
    },
    /// `.upriv-meta/config.toml`.
    Settings {
        index: usize,
    },
    /// `.upriv-meta/export.json`, the unlock effort.
    Effort {
        index: usize,
    },
    /// `.upriv-meta/.upriv-workspace.json`.
    Workspace {
        index: usize,
        /// The size its entry declares.
        size: u64,
    },
}

fn archive_invalid(detail: impl Into<String>) -> UprivError {
    UprivError::ImportArchiveInvalid {
        detail: detail.into(),
    }
}

/// What a failure of the zip reader answers: the failure of the archive's own
/// file when that file failed below it (`source_failed`, [`NotedSource`]),
/// else the archive's fault.
fn map_zip_error(error: zip::result::ZipError, source_failed: &Cell<bool>) -> UprivError {
    use zip::result::ZipError;
    match error {
        ZipError::Io(io) if source_failed.get() => UprivError::Io(io),
        ZipError::UnsupportedArchive(ZipError::PASSWORD_REQUIRED) => {
            archive_invalid("a files .zip cannot use a zip password")
        }
        error => archive_invalid(error.to_string()),
    }
}

fn normalize_entry_name(name: &str) -> String {
    name.replace('\\', "/").trim_matches('/').to_string()
}

fn entry_parts(name: &str) -> Vec<&str> {
    name.split('/').filter(|part| !part.is_empty()).collect()
}

/// `store/header/vault.header` at the zip root or inside one folder: a zip of
/// a vault's ciphertext that cannot be imported as ordinary documents. A
/// document that is merely named `vault.header`, or a `store/` deeper in a
/// folder of documents, is not a vault.
fn is_upriv_store_entry(name: &str) -> bool {
    let parts = entry_parts(name);
    let n = parts.len();
    (3..=4).contains(&n)
        && parts[n - 3] == STORE_DIR_NAME
        && parts[n - 2] == HEADER_DIR_NAME
        && parts[n - 1] == HEADER_FILE_NAME
}

/// The package of a plain-text export: a two-folder export package
/// (`<outer>/<vault>/` + optional `<outer>/.upriv-meta/`) or a re-packed
/// single-folder package (`<vault>/` + `.upriv-meta/`), when the zip's
/// comment says it is one, or `.upriv-meta/` sits beside its vault folder
/// and holds no `upriv-backup.json`: a backup, or an export of one, carries
/// that folder too (`super::backup_meta`). Its vault folder is the vault's
/// root. A zip of documents a person packed has no such package, even when
/// it has the same shape.
fn plain_text_package(entries: &[ZipEntryMeta], exported: bool) -> Option<Package> {
    let members = || {
        entries
            .iter()
            .filter(|entry| !entry.symlink)
            .map(|entry| (entry.name.as_str(), entry.is_dir))
    };
    let check = |package: Package| {
        let meta_folder = package.beside(META_DIR);
        let backup_meta = package.beside(&backup_meta_path());
        let names = || {
            entries
                .iter()
                .map(|entry| normalize_entry_name(&entry.name))
        };
        let carries_meta = names().any(|name| name == meta_folder || package.meta(&name).is_some());
        let backup = names().any(|name| name == backup_meta);
        (exported || (carries_meta && !backup)).then_some(package)
    };
    if let Some(package) = Package::find_two_folder(members()).and_then(check) {
        return Some(package);
    }
    Package::find_one_folder(members()).and_then(check)
}

/// One shared top folder is removed when every entry lives under it, so a zip
/// that holds only that folder, or only empty folders inside it, has its root
/// there too. A file at the top means there is no shared folder.
fn shared_root<'a>(entries: &[(&ZipEntryMeta, &'a str)]) -> Option<&'a str> {
    let mut root: Option<&str> = None;
    for (entry, name) in entries {
        let top = match name.split_once('/') {
            Some((top, _)) => top,
            None if entry.is_dir => name,
            None => return None,
        };
        if top == META_DIR {
            return None;
        }
        match root {
            None => root = Some(top),
            Some(current) if current != top => return None,
            Some(_) => {}
        }
    }
    root
}

fn strip_root<'a>(name: &'a str, root: Option<&str>) -> Option<&'a str> {
    let Some(root) = root else {
        return Some(name);
    };
    let prefix = format!("{root}/");
    name.strip_prefix(&prefix).filter(|rest| !rest.is_empty())
}

/// A store zip when it holds a store envelope ([`StoreEnvelope`]) and is no
/// plain-text export ([`plain_text_package`]): a backup, an export of one,
/// and a vault's `-upriv.zip` all are. Otherwise a files zip, or an error.
pub(crate) fn classify_zip_entries(
    entries: &[ZipEntryMeta],
    source_len: u64,
    exported: bool,
) -> Result<ZipImportClass> {
    let store = !exported
        && plain_text_package(entries, exported).is_none()
        && StoreEnvelope::find_in(
            entries
                .iter()
                .filter(|entry| !entry.symlink)
                .map(|entry| entry.name.as_str()),
        )
        .is_some();
    if store {
        return Ok(ZipImportClass::Store);
    }
    plan_files_zip(entries, source_len, exported)?;
    Ok(ZipImportClass::Files)
}

fn probe_reader<R: Read + Seek>(reader: R, source_len: u64) -> Result<ImportZipProbe> {
    let source_failed = Cell::new(false);
    let zip_error = |error| map_zip_error(error, &source_failed);
    let mut archive =
        ZipArchive::new(NotedSource::new(reader, &source_failed)).map_err(zip_error)?;
    let entries = collect_entries(&mut archive, &source_failed)?;
    let exported = is_plain_text_export(&archive);
    let class = classify_zip_entries(&entries, source_len, exported)?;
    let mut probe = ImportZipProbe {
        class,
        settings: CarriedSettings::None,
        workspace: false,
        vault_name: None,
    };
    if class == ZipImportClass::Store {
        return Ok(probe);
    }
    let mut effort = None;
    for entry in plan_files_zip(&entries, source_len, exported)?.entries {
        match entry {
            // A damaged entry counts as missing, as an unparsable one does.
            PlannedZipEntry::Settings { index } => {
                let mut file = archive.by_index(index).map_err(zip_error)?;
                probe.settings = read_carried_settings(&mut file).unwrap_or_default();
            }
            PlannedZipEntry::Effort { index } => {
                let mut file = archive.by_index(index).map_err(zip_error)?;
                effort = read_carried_effort(&mut file).unwrap_or(None);
            }
            PlannedZipEntry::Workspace { .. } => probe.workspace = true,
            PlannedZipEntry::Directory(_) | PlannedZipEntry::File { .. } => {}
        }
    }
    probe.settings = probe.settings.with_effort(effort);
    let carried = probe
        .settings
        .read()
        .map(|settings| settings.config.vault.display_name.as_str());
    probe.vault_name = plain_text_package(&entries, exported)
        .map(|package| imported_vault_name(carried, &package));
    Ok(probe)
}

/// Examine a `.zip` from an absolute path. Reads the central directory, each
/// entry's local header, and a carried `config.toml`, not the other file bodies.
pub fn probe_import_zip_path(zip_path: &Path) -> Result<ImportZipProbe> {
    if !zip_path.is_absolute() || !zip_path.host_is_file() {
        return Err(UprivError::ImportArchiveNotFound(zip_path.to_path_buf()));
    }
    let file = crate::host_fs::File::open(zip_path)
        .map_err(|error| super::import::map_archive_open_error(zip_path, error))?;
    let len = file.metadata()?.len();
    probe_reader(buffered_zip_reader(file)?, len)
}

/// Examine a `.zip` already in memory.
pub fn probe_import_zip_bytes(zip_bytes: &[u8]) -> Result<ImportZipProbe> {
    probe_reader(Cursor::new(zip_bytes), zip_bytes.len() as u64)
}

fn is_plain_text_export<R: Read + Seek>(archive: &ZipArchive<R>) -> bool {
    archive.comment() == PLAIN_ZIP_COMMENT.as_bytes()
}

/// Decide vault paths before any vault is created. `exported` is a zip this
/// app wrote. A plain-text export's vault folder is the vault's top folder
/// ([`plain_text_package`]), and only its `.upriv-meta/` is read, for the
/// settings and layout it carries; a zip of documents loses one shared top
/// folder. Every name takes the one the vault
/// gives it ([`ImportNames`]), in the archive's order; an archive that names
/// one path twice is refused.
pub(crate) fn plan_files_zip(
    entries: &[ZipEntryMeta],
    source_len: u64,
    exported: bool,
) -> Result<ZipPlan> {
    let package = plain_text_package(entries, exported);
    let mut usable = Vec::new();
    for entry in entries {
        let name = normalize_entry_name(&entry.name);
        // A link is never followed or stored (e.g. `node_modules/.bin`); the
        // rest of the archive still imports.
        if name.is_empty() || is_os_junk(&name) || entry.symlink {
            continue;
        }
        if package.is_none() && is_upriv_store_entry(&name) {
            return Err(archive_invalid(
                "this .zip is a Upriv vault file, not a folder of documents",
            ));
        }
        usable.push((entry, name));
    }

    let named: Vec<(&ZipEntryMeta, &str)> = usable
        .iter()
        .map(|(entry, name)| (*entry, name.as_str()))
        .collect();
    let root = match package {
        Some(_) => None,
        None => shared_root(&named),
    };
    let limit = source_len.saturating_mul(FILES_ZIP_EXPAND_FACTOR);
    let mut declared = 0u64;
    let mut seen = HashSet::new();
    let mut names = ImportNames::new(true);
    let mut planned = Vec::new();
    for (entry, name) in &usable {
        let logical = match &package {
            Some(package) => {
                // What the export carries about the vault, beside its folder.
                if let Some(file) = package.meta(name) {
                    if !entry.is_dir {
                        match meta_member(file) {
                            MetaMember::Settings => {
                                planned.push(PlannedZipEntry::Settings { index: entry.index })
                            }
                            MetaMember::Effort => {
                                planned.push(PlannedZipEntry::Effort { index: entry.index })
                            }
                            MetaMember::Workspace => {
                                declare(&mut declared, entry.declared_size, limit)?;
                                planned.push(PlannedZipEntry::Workspace {
                                    index: entry.index,
                                    size: entry.declared_size,
                                })
                            }
                            MetaMember::Other => {}
                        }
                    }
                    continue;
                }
                package.inside(name)
            }
            None => strip_root(name, root),
        };
        let Some(raw) = logical else {
            continue;
        };
        if is_skipped_on_import(raw) {
            continue;
        }
        if !seen.insert(raw.to_string()) {
            return Err(archive_invalid("duplicate path in files .zip"));
        }
        if entry.is_dir {
            planned.push(PlannedZipEntry::Directory(names.folder(raw)));
            continue;
        }
        declare(&mut declared, entry.declared_size, limit)?;
        planned.push(PlannedZipEntry::File {
            index: entry.index,
            logical: names.file(raw),
            raw: raw.to_string(),
            size: entry.declared_size,
        });
    }
    Ok(ZipPlan {
        entries: planned,
        renamed: names.renamed(),
    })
}

/// Count `size` toward what the import reads, which may not pass `limit`.
fn declare(declared: &mut u64, size: u64, limit: u64) -> Result<()> {
    *declared = declared.saturating_add(size);
    if *declared > limit {
        return Err(archive_invalid("zip expands beyond the archive"));
    }
    Ok(())
}

fn collect_entries<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    source_failed: &Cell<bool>,
) -> Result<Vec<ZipEntryMeta>> {
    let mut entries = Vec::with_capacity(archive.len());
    for index in 0..archive.len() {
        let file = archive
            .by_index(index)
            .map_err(|error| map_zip_error(error, source_failed))?;
        let mode = file.unix_mode().unwrap_or(0);
        entries.push(ZipEntryMeta {
            index,
            name: file.name().to_string(),
            is_dir: file.is_dir(),
            declared_size: file.size(),
            symlink: mode & S_IFMT == S_IFLNK,
        });
    }
    Ok(entries)
}

/// The archive's own file, noting a read or a seek of it that fails: a
/// failure of the zip reader after it, in the directory, an entry's header,
/// or an entry's data, answers that failure, not damage. An interrupted read
/// is tried again by its caller, so it is no failure.
struct NotedSource<'n, R> {
    inner: R,
    failed: &'n Cell<bool>,
}

impl<'n, R> NotedSource<'n, R> {
    fn new(inner: R, failed: &'n Cell<bool>) -> Self {
        Self { inner, failed }
    }

    fn note<T>(&self, result: std::io::Result<T>) -> std::io::Result<T> {
        if result
            .as_ref()
            .is_err_and(|error| error.kind() != ErrorKind::Interrupted)
        {
            self.failed.set(true);
        }
        result
    }
}

impl<R: Read> Read for NotedSource<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let read = self.inner.read(buf);
        self.note(read)
    }
}

impl<R: Seek> Seek for NotedSource<'_, R> {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        let sought = self.inner.seek(pos);
        self.note(sought)
    }
}

/// An entry's bytes, held to the size it declares: one that holds more fails
/// the import, so the plan's bound and the room checked before the vault
/// existed hold. Its end is still read, so the zip reader checks the entry's
/// checksum.
struct SizedEntry<R> {
    inner: R,
    /// Bytes the entry still declares.
    left: u64,
    /// A read failed: the entry's data, or the archive's file below it, not
    /// where the bytes were going.
    failed: bool,
}

impl<R> SizedEntry<R> {
    fn new(inner: R, size: u64) -> Self {
        Self {
            inner,
            left: size,
            failed: false,
        }
    }
}

impl<R: Read> SizedEntry<R> {
    fn read_sized(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        if self.left == 0 {
            return match self.inner.read(&mut buf[..1])? {
                0 => Ok(0),
                _ => Err(std::io::Error::new(
                    ErrorKind::InvalidData,
                    "a zip entry holds more than its size",
                )),
            };
        }
        let max = buf
            .len()
            .min(usize::try_from(self.left).unwrap_or(usize::MAX));
        let n = self.inner.read(&mut buf[..max])?;
        self.left -= n as u64;
        Ok(n)
    }
}

impl<R: Read> Read for SizedEntry<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let read = self.read_sized(buf);
        self.failed |= read.is_err();
        read
    }
}

/// What the failed stream of an entry answers: damage when the entry's own
/// data failed, and the error as it is when the archive's file failed below
/// it.
fn entry_failure(error: UprivError, source_failed: &Cell<bool>) -> UprivError {
    match error {
        UprivError::Io(io) if !source_failed.get() => archive_invalid(io.to_string()),
        error => error,
    }
}

/// Stage every entry and return the carried layout when `keep_workspace` asks
/// for it. A full wave seals the index, and the tail is sealed once at the end.
/// A returned error or a stop of `job` ends the fill, and [`fill_new_vault`]
/// settles the new vault: it keeps the files that got in, and deletes it only
/// when none did.
fn ingest_planned<R: Read + Seek>(
    root: &DataFolder,
    vault_id: &str,
    archive: &mut ZipArchive<R>,
    planned: &[PlannedZipEntry],
    keep_workspace: bool,
    source_failed: &Cell<bool>,
    job: &Job,
) -> Result<Option<Zeroizing<Vec<u8>>>> {
    let zip_error = |error| map_zip_error(error, source_failed);
    let mut folders = HashSet::new();
    let mut layout = None;
    for entry in planned {
        job.ensure_running()?;
        match entry {
            PlannedZipEntry::Directory(logical) => {
                fs_ensure_folder_path_staged(root, vault_id, logical, &mut folders)?
            }
            PlannedZipEntry::File {
                index,
                logical,
                size,
                ..
            } => {
                if let Some((parent, _)) = logical.rsplit_once('/') {
                    fs_ensure_folder_path_staged(root, vault_id, parent, &mut folders)?;
                }
                let mut reader =
                    SizedEntry::new(archive.by_index(*index).map_err(zip_error)?, *size);
                let written =
                    fs_write_staged(root, vault_id, &format!("/{logical}"), &mut reader, *size);
                if reader.failed {
                    written.map_err(|error| entry_failure(error, source_failed))?;
                } else {
                    job.import_write(written)?;
                }
            }
            PlannedZipEntry::Workspace { index, size } if keep_workspace => {
                let mut reader =
                    SizedEntry::new(archive.by_index(*index).map_err(zip_error)?, *size);
                // The layout is a convenience: a damaged one must not stop the files.
                layout = read_carried_layout(&mut reader).unwrap_or(None);
            }
            PlannedZipEntry::Workspace { .. }
            | PlannedZipEntry::Settings { .. }
            | PlannedZipEntry::Effort { .. } => {}
        }
        job.import_write(fs_seal_staged_wave(root, vault_id))?;
    }
    job.import_write(fs_seal_staged_imports(root, vault_id))?;
    Ok(layout)
}

#[allow(clippy::too_many_arguments)]
fn import_reader<R: Read + Seek>(
    root: &DataFolder,
    config: VaultConfig,
    new_password: &[u8],
    cost: KdfCost,
    reader: R,
    source_len: u64,
    extras: ImportExtras<'_>,
    job: &Job,
) -> Result<ImportedVault> {
    if new_password.is_empty() {
        return Err(UprivError::WrongPassword);
    }
    extras.check()?;
    job.set_total(source_len);
    let source_failed = Cell::new(false);
    let source = job.progress_reader(NotedSource::new(reader, &source_failed));
    let mut archive =
        ZipArchive::new(source).map_err(|error| map_zip_error(error, &source_failed))?;
    let entries = collect_entries(&mut archive, &source_failed)?;
    let plan = plan_files_zip(&entries, source_len, is_plain_text_export(&archive))?;
    ensure_archive_fits(
        root,
        plan.entries.iter().filter_map(|entry| match entry {
            PlannedZipEntry::File { raw, size, .. } => Some((raw.as_str(), *size)),
            _ => None,
        }),
    )?;
    let links = entries.iter().filter(|entry| entry.symlink).count();
    if links > 0 {
        log_event(
            LogLevel::Info,
            "import_symlinks_skipped",
            &[("count", links.to_string().as_str())],
        );
    }
    let filled = fill_new_vault(root, config, new_password, cost, job, |id| {
        let layout = ingest_planned(
            root,
            id,
            &mut archive,
            &plan.entries,
            extras.keep_workspace,
            &source_failed,
            job,
        )?;
        extras.seal(root, id, layout)
    })?;
    log_renamed(plan.renamed);
    Ok(ImportedVault {
        renamed: plan.renamed,
        ..filled
    })
}

/// Create a new vault and stream documents from an in-memory files `.zip`, as
/// the job `job_id`.
pub fn import_logical_files_zip(
    root: &DataFolder,
    config: VaultConfig,
    new_password: &[u8],
    cost: KdfCost,
    zip_bytes: &[u8],
    extras: ImportExtras<'_>,
    job_id: &str,
) -> Result<ImportedVault> {
    let vault_id = config.vault.id.clone();
    Job::run(job_id, JobKind::VaultImport, Some(&vault_id), |job| {
        import_reader(
            root,
            config,
            new_password,
            cost,
            Cursor::new(zip_bytes),
            zip_bytes.len() as u64,
            extras,
            job,
        )
    })
}

/// Same import, reading the archive from an absolute path one entry at a time.
pub fn import_logical_files_zip_path(
    root: &DataFolder,
    config: VaultConfig,
    new_password: &[u8],
    cost: KdfCost,
    zip_path: &Path,
    extras: ImportExtras<'_>,
    job_id: &str,
) -> Result<ImportedVault> {
    if !zip_path.is_absolute() || !zip_path.host_is_file() {
        return Err(UprivError::ImportArchiveNotFound(zip_path.to_path_buf()));
    }
    let vault_id = config.vault.id.clone();
    Job::run(job_id, JobKind::VaultImport, Some(&vault_id), |job| {
        let file = crate::host_fs::File::open(zip_path)
            .map_err(|error| super::import::map_archive_open_error(zip_path, error))?;
        let len = file.metadata()?.len();
        import_reader(
            root,
            config,
            new_password,
            cost,
            buffered_zip_reader(file)?,
            len,
            extras,
            job,
        )
    })
}

#[cfg(test)]
mod tests {
    use crate::host_fs::HostFsQuery;
    use std::io::Write;

    use zip::write::FileOptions;
    use zip::{CompressionMethod, ZipWriter};

    use super::*;
    use crate::test_support::FAST_KDF;

    fn plan(entries: &[ZipEntryMeta], source_len: u64) -> Result<Vec<PlannedZipEntry>> {
        plan_files_zip(entries, source_len, false).map(|plan| plan.entries)
    }

    fn classify(entries: &[ZipEntryMeta], source_len: u64) -> Result<ZipImportClass> {
        classify_zip_entries(entries, source_len, false)
    }

    fn stored_options() -> FileOptions {
        FileOptions::default().compression_method(CompressionMethod::Stored)
    }

    fn zip_with(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        for (name, body) in files {
            zip.start_file(*name, stored_options()).unwrap();
            zip.write_all(body).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    fn meta(index: usize, name: &str, is_dir: bool, size: u64) -> ZipEntryMeta {
        ZipEntryMeta {
            index,
            name: name.to_string(),
            is_dir,
            declared_size: size,
            symlink: false,
        }
    }

    fn logicals(planned: &[PlannedZipEntry]) -> Vec<String> {
        planned
            .iter()
            .map(|entry| match entry {
                PlannedZipEntry::Directory(logical) | PlannedZipEntry::File { logical, .. } => {
                    logical.clone()
                }
                PlannedZipEntry::Settings { .. } => "<settings>".to_string(),
                PlannedZipEntry::Effort { .. } => "<effort>".to_string(),
                PlannedZipEntry::Workspace { .. } => "<workspace>".to_string(),
            })
            .collect()
    }

    #[test]
    fn strips_one_shared_folder_and_skips_os_junk() {
        let planned = plan(
            &[
                meta(0, "Notes/", true, 0),
                meta(1, "Notes/docs/hi.txt", false, 5),
                meta(2, "Notes/config.toml", false, 4),
                meta(3, "__MACOSX/Notes/._hi.txt", false, 8),
                meta(4, "Notes/.DS_Store", false, 3),
            ],
            100,
        )
        .unwrap();
        assert_eq!(
            logicals(&planned),
            vec!["docs/hi.txt".to_string(), "config.toml".to_string()]
        );
    }

    #[test]
    fn a_zip_of_only_folders_still_has_its_one_outer_folder_removed() {
        let empty_vault = plan(&[meta(0, "Notes/", true, 0)], 100).unwrap();
        assert!(logicals(&empty_vault).is_empty());
        let empty_folders = plan(
            &[
                meta(0, "Notes/", true, 0),
                meta(1, "Notes/docs/", true, 0),
                meta(2, "Notes/docs/blank/", true, 0),
            ],
            100,
        )
        .unwrap();
        assert_eq!(
            logicals(&empty_folders),
            vec!["docs".to_string(), "docs/blank".to_string()]
        );
    }

    #[test]
    fn the_meta_folder_is_read_only_beside_a_plain_text_exports_vault_folder() {
        let two_folder = plan(
            &[
                meta(0, "Notes-plain-text/.upriv-meta/", true, 0),
                meta(1, "Notes-plain-text/.upriv-meta/config.toml", false, 5),
                meta(
                    2,
                    "Notes-plain-text/.upriv-meta/.upriv-workspace.json",
                    false,
                    5,
                ),
                meta(3, "Notes-plain-text/.upriv-meta/README.md", false, 5),
                meta(4, "Notes-plain-text/.upriv-meta/unknown.txt", false, 5),
                // A vault never holds the name, so inside the vault folder it is skipped.
                meta(
                    5,
                    "Notes-plain-text/notes/.upriv-meta/config.toml",
                    false,
                    5,
                ),
                meta(
                    6,
                    "Notes-plain-text/notes/docs/.upriv-meta/config.toml",
                    false,
                    5,
                ),
                meta(7, "Notes-plain-text/notes/docs/hi.txt", false, 5),
            ],
            100,
        )
        .unwrap();
        assert_eq!(
            logicals(&two_folder),
            vec![
                "<settings>".to_string(),
                "<workspace>".to_string(),
                "docs/hi.txt".to_string()
            ]
        );
        // Re-packed without the outer folder: `.upriv-meta/` at root beside the vault folder.
        let one_folder = plan(
            &[
                meta(0, ".upriv-meta/", true, 0),
                meta(1, ".upriv-meta/config.toml", false, 5),
                meta(2, ".upriv-meta/.upriv-workspace.json", false, 5),
                meta(3, ".upriv-meta/README.md", false, 5),
                meta(4, "notes/.upriv-meta/config.toml", false, 5),
                meta(5, "notes/docs/hi.txt", false, 5),
            ],
            100,
        )
        .unwrap();
        assert_eq!(
            logicals(&one_folder),
            vec![
                "<settings>".to_string(),
                "<workspace>".to_string(),
                "docs/hi.txt".to_string()
            ]
        );
        // A zip of documents carries no settings: its `.upriv-meta/` stays out.
        let documents = plan(
            &[
                meta(0, "Notes/.upriv-meta/config.toml", false, 5),
                meta(1, "Notes/docs/hi.txt", false, 5),
                meta(2, "Notes/readme.txt", false, 5),
            ],
            100,
        )
        .unwrap();
        assert_eq!(
            logicals(&documents),
            vec!["docs/hi.txt".to_string(), "readme.txt".to_string()]
        );
    }

    #[test]
    fn a_plain_text_export_is_named_after_its_vault_folder() {
        let exported = [
            meta(0, "Notes-plain-text_2/", true, 0),
            meta(1, "Notes-plain-text_2/notes/", true, 0),
            meta(2, "Notes-plain-text_2/notes/docs/hi.txt", false, 5),
        ];
        assert_eq!(
            plain_text_package(&exported, true).map(|package| package.vault),
            Some("notes".to_string())
        );
        assert_eq!(
            logicals(&plan_files_zip(&exported, 100, true).unwrap().entries),
            vec!["docs/hi.txt".to_string()]
        );
        // The same shape a person packed is documents, with no name of its own.
        assert_eq!(plain_text_package(&exported, false), None);
        assert_eq!(
            logicals(&plan(&exported, 100).unwrap()),
            vec!["notes".to_string(), "notes/docs/hi.txt".to_string()]
        );
    }

    /// Settings a newer Upriv wrote are not used: the probe says so, and the
    /// vault takes the name of its package's vault folder.
    #[test]
    fn a_plain_text_export_with_newer_settings_carries_them_as_too_new() {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.set_comment(PLAIN_ZIP_COMMENT);
        let settings =
            b"format_version = 2\n[vault]\nid = \"notes\"\ndisplay_name = \"My notes\"\n";
        for (name, body) in [
            ("Notes-plain-text/.upriv-meta/config.toml", &settings[..]),
            ("Notes-plain-text/notes/hi.txt", b"hi"),
        ] {
            zip.start_file(name, stored_options()).unwrap();
            zip.write_all(body).unwrap();
        }
        let probe = probe_import_zip_bytes(&zip.finish().unwrap().into_inner()).unwrap();
        assert_eq!(probe.settings, CarriedSettings::TooNew);
        assert_eq!(probe.vault_name.as_deref(), Some("notes"));
    }

    #[test]
    fn a_vault_copy_inside_a_plain_text_export_is_a_document() {
        for entries in [
            [
                meta(0, "Notes-plain-text/.upriv-meta/README.md", false, 5),
                meta(
                    1,
                    "Notes-plain-text/notes/store/header/vault.header",
                    false,
                    5,
                ),
            ],
            [
                meta(0, ".upriv-meta/README.md", false, 5),
                meta(1, "notes/store/header/vault.header", false, 5),
            ],
        ] {
            assert_eq!(classify(&entries, 100).unwrap(), ZipImportClass::Files);
            assert_eq!(
                logicals(&plan(&entries, 100).unwrap()),
                vec!["store/header/vault.header".to_string()]
            );
        }
        // A store deeper in a folder of documents.
        let deeper = [
            meta(0, "Notes/backups/store/header/vault.header", false, 5),
            meta(1, "Notes/readme.txt", false, 5),
        ];
        assert_eq!(classify(&deeper, 100).unwrap(), ZipImportClass::Files);
    }

    #[test]
    fn keeps_a_flat_zip() {
        let planned = plan(
            &[meta(0, "a.txt", false, 1), meta(1, "docs/b.txt", false, 1)],
            100,
        )
        .unwrap();
        assert_eq!(
            logicals(&planned),
            vec!["a.txt".to_string(), "docs/b.txt".to_string()]
        );
    }

    #[test]
    fn classifies_a_store_zip_separately_from_documents() {
        // A store at the zip root sits in no vault folder, so it is no store
        // zip, and its ciphertext is no document either.
        assert!(matches!(
            classify(&[meta(0, "store/header/vault.header", false, 4)], 100),
            Err(UprivError::ImportArchiveInvalid { .. })
        ));
        assert_eq!(
            classify(&[meta(0, "Notes/docs/hi.txt", false, 4)], 100).unwrap(),
            ZipImportClass::Files
        );
        assert_eq!(
            classify(
                &[
                    meta(0, "README.md", false, 20),
                    meta(1, "config.toml", false, 20),
                    meta(2, "notes.txt", false, 4),
                ],
                100,
            )
            .unwrap(),
            ZipImportClass::Files
        );
        assert_eq!(
            classify(
                &[meta(
                    0,
                    "Notes-upriv/notes/store/header/vault.header",
                    false,
                    4
                )],
                100
            )
            .unwrap(),
            ZipImportClass::Store
        );
        assert_eq!(
            classify(&[meta(0, "notes/store/header/vault.header", false, 4)], 100).unwrap(),
            ZipImportClass::Store
        );
        // A stray file beside a single-folder store breaks the store package,
        // and is refused as ordinary documents too.
        assert!(classify(
            &[
                meta(0, "stray.txt", false, 4),
                meta(1, "notes/store/header/vault.header", false, 4),
            ],
            100
        )
        .is_err());
        assert_eq!(
            classify(&[meta(0, "notes/vault.header", false, 4)], 100).unwrap(),
            ZipImportClass::Files
        );
        assert_eq!(
            classify(&[meta(0, "header/vault.header", false, 4)], 100).unwrap(),
            ZipImportClass::Files
        );
    }

    #[test]
    fn refuses_a_upriv_store_zip() {
        let err = plan(&[meta(0, "store/header/vault.header", false, 4)], 100).unwrap_err();
        assert!(matches!(err, UprivError::ImportArchiveInvalid { .. }));
    }

    #[test]
    fn names_are_made_portable_and_upriv_s_own_take_a_number() {
        let plan = plan_files_zip(
            &[
                meta(0, "Notes/../secret.txt", false, 1),
                meta(1, "Notes/.upriv-workspace.json", false, 1),
                meta(2, "Notes/upriv-seed.txt", false, 1),
                meta(3, "Notes/docs/.upriv-workspace.json", false, 1),
                meta(4, "Notes/a:b.txt", false, 1),
                meta(5, "Notes/a_b.txt", false, 1),
                meta(6, "Notes/x:y/", true, 0),
                meta(7, "Notes/x_y/c.txt", false, 1),
            ],
            100,
            false,
        )
        .unwrap();
        assert_eq!(
            logicals(&plan.entries),
            vec![
                "_/secret.txt",
                ".upriv-workspace_2.json",
                "upriv-seed_2.txt",
                "docs/.upriv-workspace_2.json",
                "a_b.txt",
                "a_b_2.txt",
                "x_y",
                "x_y/c.txt",
            ]
        );
        // `..`, `a:b.txt`, and `x:y`; a number is not a change of name.
        assert_eq!(plan.renamed, 3);
    }

    #[test]
    fn refuses_a_path_named_twice_and_expansion() {
        let twice = [meta(0, "a.txt", false, 1), meta(1, "a.txt", false, 1)];
        assert!(plan(&twice, 100).is_err());
        assert!(plan(&[meta(0, "big.txt", false, 10_000)], 10).is_err());
    }

    #[test]
    fn import_streams_documents_into_a_new_vault() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let config: crate::config::VaultConfig = toml::from_str(
            r#"
[vault]
id = "notes"
display_name = "Notes"
order = 1
[storage]
mode = "encrypted"
"#,
        )
        .expect("config");
        let bytes = zip_with(&[
            ("Notes/docs/hi.txt", b"hello-files"),
            ("Notes/config.toml", b"user-config"),
            ("__MACOSX/._hi.txt", b"junk"),
        ]);
        let rejected = zip_with(&[("store/header/vault.header", b"header")]);
        let err = import_logical_files_zip(
            &root,
            config.clone(),
            b"pass-word-ok",
            FAST_KDF,
            &rejected,
            ImportExtras::default(),
            &crate::test_support::test_job_id(),
        )
        .unwrap_err();
        assert!(matches!(err, UprivError::ImportArchiveInvalid { .. }));
        assert!(!root.vault_dir("notes").unwrap().host_exists());

        import_logical_files_zip(
            &root,
            config,
            b"pass-word-ok",
            FAST_KDF,
            &bytes,
            ImportExtras::default(),
            &crate::test_support::test_job_id(),
        )
        .unwrap();
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let body = crate::vault::fs::fs_read_file(&root, "notes", "/docs/hi.txt").unwrap();
        assert_eq!(body, b"hello-files");
        let named = crate::vault::fs::fs_read_file(&root, "notes", "/config.toml").unwrap();
        assert_eq!(named, b"user-config");
        let listed = crate::vault::fs::fs_full_tree(&root, "notes").unwrap();
        let json = serde_json::to_string(&listed).unwrap();
        assert!(!json.contains("_hi.txt"), "{json}");
        assert!(!json.contains("MACOSX"), "{json}");
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn files_the_drive_cannot_hold_refuse_the_zip_before_a_vault_is_made() {
        use crate::vault::os_import::{with_file_limit, with_free_bytes};
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let config: VaultConfig = toml::from_str(
            r#"
[vault]
id = "notes"
display_name = "Notes"
order = 1
"#,
        )
        .expect("config");
        let bytes = zip_with(&[("Notes/a.txt", b"alpha"), ("Notes/docs/b.txt", b"beta")]);
        let import = || {
            import_logical_files_zip(
                &root,
                config.clone(),
                b"pass-word-ok",
                FAST_KDF,
                &bytes,
                ImportExtras::default(),
                &crate::test_support::test_job_id(),
            )
        };
        // The drive holds no file this large: the zip is refused whole.
        let too_large = with_file_limit(4096, import);
        assert!(
            matches!(&too_large, Err(UprivError::ImportBlocked { count: 2, items, whole: true })
                if items.iter().map(|item| item.path.as_str()).eq(["a.txt", "docs/b.txt"])),
            "{too_large:?}"
        );
        assert!(!root.vault_dir("notes").unwrap().host_exists());
        // The drive cannot hold them together.
        let needed = crate::store::stored_bytes(9, 2);
        let short = with_free_bytes(needed - 1, import);
        assert!(
            matches!(short, Err(UprivError::ImportSpaceShort { needed: asked, .. }) if asked == needed),
            "{short:?}"
        );
        assert!(!root.vault_dir("notes").unwrap().host_exists());
        with_free_bytes(needed, import).unwrap();
        assert!(root.vault_dir("notes").unwrap().host_exists());
    }

    /// `bytes` with each central directory entry declaring `size` bytes,
    /// whatever it holds.
    fn declaring(mut bytes: Vec<u8>, size: u32) -> Vec<u8> {
        let signature = 0x0201_4b50u32.to_le_bytes();
        let starts: Vec<usize> = bytes
            .windows(4)
            .enumerate()
            .filter(|(_, window)| *window == signature)
            .map(|(start, _)| start)
            .collect();
        for start in starts {
            bytes[start + 24..start + 28].copy_from_slice(&size.to_le_bytes());
        }
        bytes
    }

    /// The zip, failing every read that reaches `fence`: its own file fails,
    /// not its data.
    struct FencedZip {
        inner: Cursor<Vec<u8>>,
        fence: std::ops::Range<u64>,
    }

    impl Read for FencedZip {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let at = self.inner.position();
            if self.fence.contains(&at) {
                return Err(std::io::Error::other("read past the fence"));
            }
            let max = if at < self.fence.start {
                buf.len()
                    .min(usize::try_from(self.fence.start - at).unwrap_or(usize::MAX))
            } else {
                buf.len()
            };
            self.inner.read(&mut buf[..max])
        }
    }

    impl Seek for FencedZip {
        fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
            self.inner.seek(pos)
        }
    }

    #[test]
    fn a_read_of_the_zips_own_file_that_fails_answers_that_failure() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let config: VaultConfig =
            toml::from_str("[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\norder = 1\n")
                .expect("config");
        let body: &[u8] = b"the entry's data";
        let bytes = zip_with(&[("Notes/a.txt", body)]);
        let len = bytes.len() as u64;
        let data = bytes
            .windows(body.len())
            .position(|window| window == body)
            .expect("the entry's data") as u64;
        let fenced = |fence: std::ops::Range<u64>| FencedZip {
            inner: Cursor::new(bytes.clone()),
            fence,
        };
        // The end of the central directory, then the entry's data.
        for fence in [len - 22..len, data..data + 1] {
            let failed = Job::run(
                &crate::test_support::test_job_id(),
                JobKind::VaultImport,
                Some("notes"),
                |job| {
                    import_reader(
                        &root,
                        config.clone(),
                        b"pass-word-ok",
                        FAST_KDF,
                        fenced(fence.clone()),
                        len,
                        ImportExtras::default(),
                        job,
                    )
                },
            );
            assert!(matches!(failed, Err(UprivError::Io(_))), "{failed:?}");
            assert!(!root.vault_dir("notes").unwrap().host_exists());
        }
        let probed = probe_reader(fenced(len - 22..len), len);
        assert!(matches!(probed, Err(UprivError::Io(_))), "{probed:?}");
    }

    #[test]
    fn a_damaged_entry_fails_the_import_as_the_archives_fault() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let config: VaultConfig =
            toml::from_str("[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\norder = 1\n")
                .expect("config");
        let body: &[u8] = b"more than four bytes";
        let longer = declaring(zip_with(&[("Notes/a.txt", body)]), 4);
        let mut flipped = zip_with(&[("Notes/a.txt", body)]);
        let at = flipped
            .windows(body.len())
            .position(|window| window == body)
            .expect("the entry's data");
        flipped[at] ^= 0xff;
        for (bytes, why) in [
            (longer, "a zip entry holds more than its size"),
            (flipped, "Invalid checksum"),
        ] {
            let failed = import_logical_files_zip(
                &root,
                config.clone(),
                b"pass-word-ok",
                FAST_KDF,
                &bytes,
                ImportExtras::default(),
                &crate::test_support::test_job_id(),
            );
            assert!(
                matches!(&failed, Err(UprivError::ImportArchiveInvalid { detail }) if detail == why),
                "{failed:?}"
            );
            assert!(!root.vault_dir("notes").unwrap().host_exists());
        }
    }

    #[test]
    fn symlink_entries_are_skipped_and_the_rest_imports() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let config: VaultConfig = toml::from_str(
            "[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\norder = 1\n[storage]\nmode = \"encrypted\"\n",
        )
        .expect("config");
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file("app/index.js", stored_options()).unwrap();
        zip.write_all(b"console.log(1)").unwrap();
        zip.add_symlink(
            "app/node_modules/.bin/tsc",
            "../typescript/bin/tsc",
            stored_options(),
        )
        .unwrap();
        zip.add_symlink("app/escape", "/etc/passwd", stored_options())
            .unwrap();
        let bytes = zip.finish().unwrap().into_inner();

        assert_eq!(
            probe_import_zip_bytes(&bytes).unwrap().class,
            ZipImportClass::Files
        );
        import_logical_files_zip(
            &root,
            config,
            b"pass-word-ok",
            FAST_KDF,
            &bytes,
            ImportExtras::default(),
            &crate::test_support::test_job_id(),
        )
        .unwrap();
        crate::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs::fs_read_file(&root, "notes", "/index.js").unwrap(),
            b"console.log(1)"
        );
        let json = serde_json::to_string(&crate::vault::fs::fs_full_tree(&root, "notes").unwrap())
            .unwrap();
        assert!(!json.contains("tsc"), "{json}");
        assert!(!json.contains("escape"), "{json}");
        crate::close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn welcome_readme_is_added_only_when_the_root_has_none() {
        let (_tmp, root) = crate::test_support::data_folder_with(&[]);
        let config = |id: &str| -> VaultConfig {
            toml::from_str(&format!(
                "[vault]\nid = \"{id}\"\ndisplay_name = \"{id}\"\norder = 1\n[storage]\nmode = \"encrypted\"\n"
            ))
            .expect("config")
        };
        let welcome = crate::vault::VaultWelcome {
            readme: "# Welcome\n",
            workspace: "{\"format_version\":1}\n",
        };

        let docs = zip_with(&[("Notes/docs/hi.txt", b"hello")]);
        import_logical_files_zip(
            &root,
            config("plain"),
            b"pass-word-ok",
            FAST_KDF,
            &docs,
            ImportExtras {
                welcome: Some(welcome),
                keep_workspace: false,
            },
            &crate::test_support::test_job_id(),
        )
        .unwrap();
        crate::open_vault(&root, "plain", b"pass-word-ok").unwrap();
        let readme = crate::vault::fs::fs_read_file(&root, "plain", "/README.md").unwrap();
        assert_eq!(readme, b"# Welcome\n");
        let layout =
            crate::vault::fs::fs_read_file(&root, "plain", "/.upriv-workspace.json").unwrap();
        assert_eq!(layout, welcome.workspace.as_bytes());
        crate::close_vault(&root, "plain").unwrap();

        let has_readme = zip_with(&[("Notes/readme.md", b"mine")]);
        import_logical_files_zip(
            &root,
            config("own"),
            b"pass-word-ok",
            FAST_KDF,
            &has_readme,
            ImportExtras {
                welcome: Some(welcome),
                keep_workspace: false,
            },
            &crate::test_support::test_job_id(),
        )
        .unwrap();
        crate::open_vault(&root, "own", b"pass-word-ok").unwrap();
        let listed = crate::vault::fs::fs_full_tree(&root, "own").unwrap();
        let json = serde_json::to_string(&listed).unwrap();
        assert!(!json.contains("README.md"), "{json}");
        assert_eq!(
            crate::vault::fs::fs_read_file(&root, "own", "/readme.md").unwrap(),
            b"mine"
        );
        assert!(
            crate::vault::fs::fs_read_file(&root, "own", "/.upriv-workspace.json")
                .unwrap()
                .is_empty()
        );
        crate::close_vault(&root, "own").unwrap();
    }
}
