//! The reader of Upriv's own files with fields: the settings files
//! (`app_settings.toml`, `vault_settings.toml`, `vault_groups.toml`, the data folder list)
//! and the records (`state.json`, `persistence.json`).
//!
//! A read takes what it can out of a file and never writes it:
//! - no file, or one with no key at all, is [`FileRead::Missing`];
//! - a line of a TOML file that is not UTF-8 or breaks TOML is dropped, and a
//!   broken section title takes its whole section with it, so none of its
//!   keys lands in the section above;
//! - TOML of which nothing is left to read, JSON that does not parse, and a
//!   file that is not the shape of its file are [`FileRead::Unparsed`], which
//!   its caller quarantines ([`crate::paths::quarantine_corrupt_file`]);
//! - a `format_version` above the file's own is [`UprivError::FileTooNew`],
//!   and nothing more of the file is read; one no Upriv writes (zero, a
//!   fraction, text) reads as 1, as a missing one does;
//! - a value that does not read is left out, so it takes its default: a key
//!   the file does not know is ignored, a bad value of a setting takes the
//!   setting's default, and a record that does not read is left out whole.
//!   Each fix is logged once per run per file (`file_read_corrected`), with
//!   counts and Upriv's own field names, never a value, an unknown key, or a
//!   line dropped.
//!
//! On data folder entry a separate pass saves corrected TOML files.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::path::Path;
use std::sync::Mutex;

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_path_to_error::Segment;

use crate::error::{Result, UprivError};
use crate::host_fs::HostFsQuery;
use crate::logging::{log_event, LogLevel};
use crate::settings::file_notices::NoticeVault;

/// A file this reader serves, as the log, the notices, and the wire name it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FileKind {
    /// `.upriv/app_settings.toml`.
    AppSettings,
    /// A vault's `vault_settings.toml`.
    VaultSettings,
    /// `.upriv/vault_groups.toml`.
    Groups,
    /// The data folder list in the app home.
    DataFolderList,
    /// `.upriv/state.json`.
    State,
    /// A vault's `persistence.json`.
    Persistence,
    /// A header file of a vault's store, or of a store a file carries.
    Header,
    /// A blob's key copy, read where the header cannot say the store's
    /// number (a failed unlock's sample, the rebuild).
    Blob,
    /// A backup zip's `.upriv-meta/upriv-backup.json`.
    Backup,
    /// The `vault_settings.toml` a backup, a store zip, or `.upriv-meta/` carries.
    CarriedSettings,
    /// A plain-text folder's `.upriv-plain`.
    Marker,
    /// `.upriv-meta/export.json`.
    ExportMeta,
    /// The `.upriv-folder.toml` of a folder Upriv makes.
    UprivFolder,
}

impl FileKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AppSettings => "app_settings",
            Self::VaultSettings => "vault_settings",
            Self::Groups => "groups",
            Self::DataFolderList => "data_folder_list",
            Self::State => "state",
            Self::Persistence => "persistence",
            Self::Header => "header",
            Self::Blob => "blob",
            Self::Backup => "backup",
            Self::CarriedSettings => "carried_settings",
            Self::Marker => "marker",
            Self::ExportMeta => "export_meta",
            Self::UprivFolder => "upriv_folder",
        }
    }
}

/// What a read of a file found.
#[derive(Debug)]
pub enum FileRead<T> {
    /// No file, or one with no key at all.
    Missing,
    /// Nothing of it reads, or it is not the shape of its file. Holds the
    /// bytes read.
    Unparsed(Vec<u8>),
    Read(T),
}

impl<T> FileRead<T> {
    pub fn map<U>(self, change: impl FnOnce(T) -> U) -> FileRead<U> {
        match self {
            Self::Missing => FileRead::Missing,
            Self::Unparsed(bytes) => FileRead::Unparsed(bytes),
            Self::Read(value) => FileRead::Read(change(value)),
        }
    }
}

/// Read a TOML file of kind `T`, quarantining one that cannot be salvaged:
/// `None` for a file missing or quarantined, which the caller starts over.
pub fn read_toml_or_quarantine<T: FileShape>(
    path: &Path,
    vault: Option<NoticeVault<'_>>,
) -> Result<Option<T>> {
    let read = || read_toml_file::<T>(path, vault.map(|vault| vault.id));
    settle(read()?, path, T::FILE, vault, read)
}

/// How many times [`settle`] reads a file that keeps changing between its
/// read and its rename before it gives up.
const SETTLE_READS_MAX: usize = 3;

/// The value read from the file at `path`, with a file that does not
/// parse quarantined. The rename happens only while the file still holds the
/// bytes the read failed on: one a writer replaced meanwhile is read again,
/// never moved aside. One that cannot be moved aside (a link, a special file,
/// a rename that fails), or keeps changing, stays, and its read fails, so
/// nothing writes over it. One already gone (another read moved it aside
/// first) is missing.
pub fn settle<T>(
    first_read: FileRead<T>,
    path: &Path,
    file: FileKind,
    vault: Option<NoticeVault<'_>>,
    mut read_again: impl FnMut() -> Result<FileRead<T>>,
) -> Result<Option<T>> {
    use crate::paths::Quarantine;
    let mut read = first_read;
    let mut reads = 1;
    loop {
        let failed = match read {
            FileRead::Read(value) => return Ok(Some(value)),
            FileRead::Missing => return Ok(None),
            FileRead::Unparsed(bytes) => bytes,
        };
        match crate::paths::quarantine_corrupt_file(path, file, vault, &failed) {
            Quarantine::Moved | Quarantine::Gone => return Ok(None),
            Quarantine::Changed if reads < SETTLE_READS_MAX => {
                read = read_again()?;
                reads += 1;
            }
            Quarantine::Changed => return Err(unsettled(file, "kept changing while it was read")),
            Quarantine::Stays => {
                return Err(unsettled(
                    file,
                    "does not parse and could not be moved aside",
                ))
            }
        }
    }
}

/// The error of a file that does not parse and stays where it is.
fn unsettled(file: FileKind, why: &str) -> UprivError {
    UprivError::Io(std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        format!("{} {why}", file.as_str()),
    ))
}

/// How one kind of file is laid out, and what its read fixes.
pub trait FileShape: DeserializeOwned {
    const FILE: FileKind;
    /// The `format_version` this Upriv writes, and the highest it reads.
    const FORMAT_VERSION: u32;
    /// Tables whose keys are data (device IDs, vault IDs, references), as
    /// dotted paths from the top: the log writes their keys as `*`, and a
    /// bad entry there is dropped, not fixed.
    const DATA_MAPS: &'static [&'static str] = &[];
    /// Lists and tables whose every entry is a record: an entry with a value
    /// that does not read is left out whole, never fixed.
    const RECORDS: &'static [&'static str] = &[];

    /// Fixes on the TOML tree before the typed read.
    fn prepare(_tree: &mut toml::Table, _fixes: &mut Fixes) {}

    /// Fixes after the typed read.
    fn sanitize(&mut self, _fixes: &mut Fixes) {}

    /// Fixes after a read that dropped lines of the TOML `text`, the whole
    /// file as read (bytes that are not UTF-8 read lossily).
    fn after_dropped_lines(&mut self, _text: &str, _fixes: &mut Fixes) {}
}

/// What a read left out or changed, for its log line.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Fixes {
    unknown: u32,
    fixed: u32,
    dropped: u32,
    /// Lines of a TOML file dropped: not UTF-8, or breaking TOML.
    lines: u32,
    fields: BTreeSet<String>,
}

impl Fixes {
    /// A value that took its default or was corrected, at `field` (Upriv's
    /// own field path, with `*` for data keys and list indexes).
    pub fn fixed(&mut self, field: &str) {
        self.fixed += 1;
        self.note(field);
    }

    /// A row, group, or record left out, at `field`.
    pub fn dropped(&mut self, field: &str) {
        self.dropped += 1;
        self.note(field);
    }

    /// A key the file does not know, under `parent` (empty at the top). Its
    /// own name is never kept.
    pub fn unknown(&mut self, parent: &str) {
        self.unknown += 1;
        self.note(parent);
    }

    /// Count `other`'s fixes here too.
    pub fn absorb(&mut self, other: Fixes) {
        self.unknown += other.unknown;
        self.fixed += other.fixed;
        self.dropped += other.dropped;
        self.lines += other.lines;
        self.fields.extend(other.fields);
    }

    fn note(&mut self, field: &str) {
        if !field.is_empty() {
            self.fields.insert(field.to_string());
        }
    }

    pub fn is_empty(&self) -> bool {
        self.unknown == 0 && self.fixed == 0 && self.dropped == 0 && self.lines == 0
    }
}

/// The key every file with fields names its layout with.
pub const FORMAT_VERSION_KEY: &str = "format_version";

/// Read a TOML file of kind `T`. `vault` names the vault of a vault's file,
/// for the log. What it finds of the file's number is noted
/// ([`super::too_new`]).
pub fn read_toml_file<T: FileShape>(path: &Path, vault: Option<&str>) -> Result<FileRead<T>> {
    let read = match read_bytes(path)? {
        None => Ok(FileRead::Missing),
        Some(bytes) => parse_toml(&bytes, vault),
    };
    super::too_new::note(path, T::FILE, T::FORMAT_VERSION, read)
}

/// Read TOML text of kind `T` (no disk access).
pub fn parse_toml<T: FileShape>(bytes: &[u8], vault: Option<&str>) -> Result<FileRead<T>> {
    let (read, fixes) = parse_toml_fixes::<T>(bytes)?;
    if matches!(read, FileRead::Read(_)) {
        log_fixes(T::FILE, vault, &fixes);
    }
    Ok(read)
}

/// Read TOML text of kind `T` that a file carries (a backup's or an export's
/// copy of a vault's settings), as [`parse_toml`] reads it. Its fixes are not
/// logged: it is no file of this data folder.
pub fn parse_carried_toml<T: FileShape>(bytes: &[u8]) -> Result<FileRead<T>> {
    parse_toml_fixes::<T>(bytes).map(|(read, _)| read)
}

/// Strictly read-only TOML read: never writes, quarantines, logs, or updates
/// the active data folder's `too_new` table. Still returns
/// [`UprivError::FileTooNew`] when `format_version` exceeds `T::FORMAT_VERSION`.
pub(crate) fn read_toml_readonly<T: FileShape>(path: &Path) -> Result<FileRead<T>> {
    match read_bytes(path)? {
        None => Ok(FileRead::Missing),
        Some(bytes) => parse_carried_toml::<T>(&bytes),
    }
}

/// Strictly read-only JSON read for a `FileShape` record file: never writes,
/// quarantines, logs, or updates the active data folder's `too_new` table.
pub(crate) fn read_json_readonly<T: FileShape>(path: &Path) -> Result<FileRead<T>> {
    read_json_object_readonly(path, T::FILE, T::FORMAT_VERSION, |object, fixes| {
        let mut value = read_typed::<T, _>(serde_json::Value::Object(object), fixes)?;
        value.sanitize(fixes);
        Some(value)
    })
}

/// Strictly read-only JSON object read: never writes, quarantines, logs, or
/// updates the active data folder's `too_new` table.
pub(crate) fn read_json_object_readonly<T>(
    path: &Path,
    file: FileKind,
    format_version: u32,
    shape: impl FnOnce(serde_json::Map<String, serde_json::Value>, &mut Fixes) -> Option<T>,
) -> Result<FileRead<T>> {
    let mut fixes = Fixes::default();
    let Some(bytes) = read_bytes(path)? else {
        return Ok(FileRead::Missing);
    };
    Ok(
        match parse_json_object(&bytes, file, format_version, &mut fixes)? {
            FileRead::Read(object) => match shape(object, &mut fixes) {
                Some(value) => FileRead::Read(value),
                None => FileRead::Unparsed(bytes),
            },
            FileRead::Missing => FileRead::Missing,
            FileRead::Unparsed(raw) => FileRead::Unparsed(raw),
        },
    )
}

fn regular_file_bytes(path: &Path) -> Result<Option<Vec<u8>>> {
    match crate::host_fs::symlink_metadata(path) {
        Ok(meta) if !meta.file_type().is_symlink() && meta.host_is_file() => read_bytes(path),
        Ok(_) => Ok(None),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// Entry only, under the file's writer lock. Ordinary reads still own quarantine
/// and recovery. Never let one failed cleanup block the rest of the folder.
pub(crate) fn clean_toml<T: FileShape>(
    path: &Path,
    vault: Option<&str>,
    save: impl FnOnce(T, &[u8]) -> Result<()>,
) {
    let result = regular_file_bytes(path).and_then(|bytes| match bytes {
        Some(bytes) => clean_snapshot(path, vault, &bytes, save),
        None => Ok(()),
    });
    if let Err(error) = result {
        if !matches!(error, UprivError::FileTooNew { .. }) {
            log_event(
                LogLevel::Warn,
                "file_cleanup_failed",
                &[("file", T::FILE.as_str())],
            );
        }
    }
}

fn clean_snapshot<T: FileShape>(
    path: &Path,
    vault: Option<&str>,
    bytes: &[u8],
    save: impl FnOnce(T, &[u8]) -> Result<()>,
) -> Result<()> {
    let parsed = parse_toml_fixes::<T>(bytes);
    let (FileRead::Read(value), fixes) =
        super::too_new::note(path, T::FILE, T::FORMAT_VERSION, parsed)?
    else {
        return Ok(());
    };
    if !fixes.is_empty() {
        log_fixes(T::FILE, vault, &fixes);
        save(value, bytes)?;
    }
    Ok(())
}

const SALVAGE_PARSES_MAX: usize = 64;

struct Salvaged {
    table: toml::Table,
    lines: u32,
}

/// Lines that can start a key or table outside a multiline string.
/// Only damaged documents need this scan.
pub(crate) fn structural_lines(text: &str) -> impl Iterator<Item = &str> {
    let mut multiline = None;
    text.lines().filter(move |line| {
        let structural = multiline.is_none();
        let mut bytes = line.as_bytes();
        let mut single = None;
        while let Some((&ch, rest)) = bytes.split_first() {
            bytes = rest;
            match multiline.or(single) {
                Some(b'"') if ch == b'\\' => bytes = bytes.get(1..).unwrap_or_default(),
                Some(q) if q == ch && single.is_some() => single = None,
                Some(q) if q == ch && bytes.starts_with(&[q, q]) => {
                    multiline = None;
                    while bytes.first() == Some(&q) {
                        bytes = &bytes[1..];
                    }
                }
                Some(_) => {}
                None if ch == b'#' => break,
                None if matches!(ch, b'"' | b'\'') => {
                    if bytes.starts_with(&[ch, ch]) {
                        multiline = Some(ch);
                        bytes = &bytes[2..];
                    } else {
                        single = Some(ch);
                    }
                }
                None => {}
            }
        }
        structural
    })
}

fn checked_toml(bytes: &[u8], file: FileKind, highest: u32) -> Result<Option<Salvaged>> {
    let recovered = salvage_toml(bytes);
    if recovered.as_ref().is_some_and(|r| r.lines == 0) {
        return Ok(recovered);
    }
    // Recovery may discard the version line or exhaust its parse budget.
    let text = String::from_utf8_lossy(bytes);
    for line in structural_lines(&text) {
        if line.trim_start().starts_with('[') {
            break;
        }
        if !line.contains('=') {
            continue;
        }
        if let Ok(table) = toml::from_str::<toml::Table>(line) {
            if let Version::TooNew(format_version) =
                version_of(table.get(FORMAT_VERSION_KEY).map(TomlNumber), highest)
            {
                return Err(UprivError::FileTooNew {
                    file,
                    format_version,
                });
            }
        }
    }
    Ok(recovered)
}

/// Drop only the offending lines. A broken header takes its section with it
/// so its keys cannot become settings of the preceding section.
fn salvage_toml(bytes: &[u8]) -> Option<Salvaged> {
    if let Ok(text) = std::str::from_utf8(bytes) {
        if let Ok(table) = toml::from_str(text) {
            return Some(Salvaged { table, lines: 0 });
        }
    }
    let mut lines = Vec::new();
    let mut dropped = 0;
    let mut skip_section = false;
    for line in bytes.split(|&byte| byte == b'\n') {
        let header = line.trim_ascii_start().starts_with(b"[");
        if header {
            skip_section = false;
        }
        match std::str::from_utf8(line) {
            Ok(text) if !skip_section => lines.push(text),
            _ => {
                skip_section |= header;
                dropped += 1;
            }
        }
    }
    for _ in 0..SALVAGE_PARSES_MAX {
        let text = lines.join("\n");
        let error = match toml::from_str(&text) {
            Ok(table) => {
                return Some(Salvaged {
                    table,
                    lines: dropped,
                })
            }
            Err(error) => error,
        };
        let offset = error.span()?.start.min(text.len());
        // An unclosed multiline value reports EOF. Remove its opening line
        // instead of peeling off every setting that follows it.
        if offset == text.len() && error.message().contains("multiline") {
            if let Some(start) = lines.iter().rposition(|line| {
                let Some((_, value)) = line.split_once('=') else {
                    return false;
                };
                ["\"\"\"", "'''"].into_iter().any(|quote| {
                    value
                        .trim_start()
                        .strip_prefix(quote)
                        .is_some_and(|rest| !rest.contains(quote))
                })
            }) {
                lines.remove(start);
                dropped += 1;
                continue;
            }
        }
        let mut at = text.as_bytes()[..offset]
            .iter()
            .filter(|&&byte| byte == b'\n')
            .count()
            .min(lines.len().checked_sub(1)?);
        // An unterminated value can point at the end of the file.
        while at > 0 && lines[at].trim().is_empty() {
            at -= 1;
        }
        let mut end = at + 1;
        if lines[at].trim_start().starts_with('[') {
            while end < lines.len() && !lines[end].trim_start().starts_with('[') {
                end += 1;
            }
        }
        dropped += (end - at) as u32;
        lines.drain(at..end);
    }
    None
}

pub(crate) fn parse_toml_fixes<T: FileShape>(bytes: &[u8]) -> Result<(FileRead<T>, Fixes)> {
    let Some(Salvaged { mut table, lines }) = checked_toml(bytes, T::FILE, T::FORMAT_VERSION)?
    else {
        return Ok((FileRead::Unparsed(bytes.to_vec()), Fixes::default()));
    };
    let mut fixes = Fixes {
        lines,
        ..Fixes::default()
    };
    if table.is_empty() {
        let read = if lines == 0 {
            FileRead::Missing
        } else {
            FileRead::Unparsed(bytes.to_vec())
        };
        return Ok((read, fixes));
    }
    check_version(
        T::FILE,
        version_of(
            table.get(FORMAT_VERSION_KEY).map(TomlNumber),
            T::FORMAT_VERSION,
        ),
        &mut fixes,
    )?;
    table.remove(FORMAT_VERSION_KEY);
    T::prepare(&mut table, &mut fixes);
    let read = match read_typed::<T, _>(toml::Value::Table(table), &mut fixes) {
        Some(mut value) => {
            value.sanitize(&mut fixes);
            if lines > 0 {
                value.after_dropped_lines(&String::from_utf8_lossy(bytes), &mut fixes);
            }
            FileRead::Read(value)
        }
        None => FileRead::Unparsed(bytes.to_vec()),
    };
    Ok((read, fixes))
}

/// The lines of a proof in TOML that read: `None` when none does, or when its
/// `format_version` is one no Upriv writes.
pub(crate) fn proof_table(
    bytes: &[u8],
    file: FileKind,
    highest: u32,
) -> Result<Option<toml::Table>> {
    let Some(Salvaged { table, .. }) = checked_toml(bytes, file, highest)? else {
        return Ok(None);
    };
    match version_of(table.get(FORMAT_VERSION_KEY).map(TomlNumber), highest) {
        Version::Readable => Ok(Some(table)),
        Version::Unreadable => Ok(None),
        Version::TooNew(format_version) => Err(UprivError::FileTooNew {
            file,
            format_version,
        }),
    }
}

/// Before a save, check the version with the same recovery rules as a read.
pub fn refuse_newer_toml(path: &Path, file: FileKind, format_version: u32) -> Result<()> {
    toml_before_save(path, file, format_version).map(|_| ())
}

pub(crate) fn toml_before_save(
    path: &Path,
    file: FileKind,
    highest: u32,
) -> Result<Option<Vec<u8>>> {
    let read = (|| {
        let Some(bytes) = read_bytes(path)? else {
            return Ok(None);
        };
        if let Some(Salvaged { table, .. }) = checked_toml(&bytes, file, highest)? {
            check_version(
                file,
                version_of(table.get(FORMAT_VERSION_KEY).map(TomlNumber), highest),
                &mut Fixes::default(),
            )?;
        }
        Ok(Some(bytes))
    })();
    super::too_new::note(path, file, highest, read)
}

/// Read a JSON file of kind `T`. What it finds of the file's number is noted
/// ([`super::too_new`]).
pub fn read_json_file<T: FileShape>(path: &Path, vault: Option<&str>) -> Result<FileRead<T>> {
    let (read, fixes) = read_json_object(path, T::FILE, T::FORMAT_VERSION, |object, fixes| {
        let mut value = read_typed::<T, _>(serde_json::Value::Object(object), fixes)?;
        value.sanitize(fixes);
        Some(value)
    })?;
    if matches!(read, FileRead::Read(_)) {
        log_fixes(T::FILE, vault, &fixes);
    }
    Ok(read)
}

/// Read a JSON file as its top-level object, without its `format_version`,
/// for a record file whose entries its caller reads one by one. What it
/// finds of the file's number is noted ([`super::too_new`]).
pub fn read_json_object<T>(
    path: &Path,
    file: FileKind,
    format_version: u32,
    shape: impl FnOnce(serde_json::Map<String, serde_json::Value>, &mut Fixes) -> Option<T>,
) -> Result<(FileRead<T>, Fixes)> {
    let mut fixes = Fixes::default();
    let Some(bytes) = read_bytes(path)? else {
        return super::too_new::note(path, file, format_version, Ok((FileRead::Missing, fixes)));
    };
    let object = parse_json_object(&bytes, file, format_version, &mut fixes);
    let read = match super::too_new::note(path, file, format_version, object)? {
        FileRead::Missing => FileRead::Missing,
        FileRead::Unparsed(bytes) => FileRead::Unparsed(bytes),
        FileRead::Read(object) => match shape(object, &mut fixes) {
            Some(value) => FileRead::Read(value),
            None => FileRead::Unparsed(bytes),
        },
    };
    Ok((read, fixes))
}

/// The `format_version` of the JSON file at `path`, read as the reader reads
/// it: `Ok(true)` when this Upriv reads it, `Ok(false)` when the file is
/// missing or does not parse, [`UprivError::FileTooNew`] above.
pub fn json_version_readable(path: &Path, file: FileKind, format_version: u32) -> Result<bool> {
    Ok(matches!(
        read_json_object(path, file, format_version, |_, _| Some(()))?,
        (FileRead::Read(()), _)
    ))
}

pub(crate) fn parse_json_object(
    bytes: &[u8],
    file: FileKind,
    format_version: u32,
    fixes: &mut Fixes,
) -> Result<FileRead<serde_json::Map<String, serde_json::Value>>> {
    if bytes.trim_ascii().is_empty() {
        return Ok(FileRead::Missing);
    }
    let Ok(serde_json::Value::Object(mut object)) = serde_json::from_slice(bytes) else {
        return Ok(FileRead::Unparsed(bytes.to_vec()));
    };
    if object.is_empty() {
        return Ok(FileRead::Missing);
    }
    check_version(
        file,
        version_of(
            object.get(FORMAT_VERSION_KEY).map(JsonNumber),
            format_version,
        ),
        fixes,
    )?;
    object.remove(FORMAT_VERSION_KEY);
    Ok(FileRead::Read(object))
}

/// Settings and records treat a value no Upriv writes as a missing number.
fn check_version(file: FileKind, version: Version, fixes: &mut Fixes) -> Result<()> {
    match version {
        Version::Readable => {}
        Version::Unreadable => fixes.fixed(FORMAT_VERSION_KEY),
        Version::TooNew(format_version) => {
            return Err(UprivError::FileTooNew {
                file,
                format_version,
            })
        }
    }
    Ok(())
}

/// The original bytes for parsing and quarantine, or `None` for a missing file.
pub(crate) fn read_bytes(path: &Path) -> Result<Option<Vec<u8>>> {
    use std::io::Read;
    match crate::paths::open_nofollow(path, crate::paths::NofollowMode::Read) {
        Ok(mut file) => {
            let mut bytes = Vec::new();
            file.read_to_end(&mut bytes)?;
            Ok(Some(bytes))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// TOML text of a settings file: its title line, its warning, its
/// `format_version`, then `body`.
pub fn settings_file_text(title: &str, warning: &str, format_version: u32, body: &str) -> String {
    format!("{title}\n{warning}\n{FORMAT_VERSION_KEY} = {format_version}\n\n{body}")
}

/// The warning of a settings file that Upriv reads and saves in its place.
pub const SETTINGS_FILE_WARNING: &str = "\
# Written by Upriv. Edit only while Upriv is closed. At startup, on data
# folder selection or on save, Upriv removes unknown keys and broken lines.
# A broken section title removes its whole section. If nothing can be read,
# Upriv renames the file with .corrupt and starts over.";

/// The body of a settings file whose sections carry comments, written one
/// section at a time. A comment lands right above its section, and nothing
/// looks for a title in finished text, where a value can hold a line equal
/// to it.
#[derive(Default)]
pub struct SettingsBody(String);

impl SettingsBody {
    /// `section` as `[name]`, under `comment` when it has one.
    pub fn section<T: Serialize>(
        &mut self,
        name: &str,
        comment: Option<&str>,
        section: &T,
    ) -> std::result::Result<(), toml::ser::Error> {
        let text = toml::to_string_pretty(&BTreeMap::from([(name, section)]))?;
        if !self.0.is_empty() {
            self.0.push('\n');
        }
        if let Some(comment) = comment {
            self.0.push_str(comment);
            self.0.push('\n');
        }
        self.0.push_str(&text);
        Ok(())
    }

    pub fn into_text(self) -> String {
        self.0
    }
}

/// JSON text of a record file: its `format_version` first, then `record`'s
/// fields.
pub fn record_file_text<T: Serialize>(format_version: u32, record: &T) -> Result<String> {
    #[derive(Serialize)]
    struct Versioned<'a, T> {
        format_version: u32,
        #[serde(flatten)]
        record: &'a T,
    }
    serde_json::to_string_pretty(&Versioned {
        format_version,
        record,
    })
    .map_err(|error| UprivError::Io(std::io::Error::other(format!("serialize record: {error}"))))
}

/// What a `format_version` says to this Upriv.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Version {
    /// Missing (1), or one this Upriv reads.
    Readable,
    /// A whole number above this Upriv's: only a newer Upriv writes it.
    TooNew(u64),
    /// Zero, a fraction, text: no Upriv writes it.
    Unreadable,
}

impl Version {
    /// The `format_version` of a JSON file other than a settings or records
    /// file (a header file, a proof), read as every file reads it, from its
    /// parsed top-level `value`.
    pub(crate) fn of_json(value: &serde_json::Value, highest: u32) -> Self {
        version_of(value.get(FORMAT_VERSION_KEY).map(JsonNumber), highest)
    }

    /// The `format_version` a binary store file carries after its magic.
    pub(crate) fn of_binary(found: u32, highest: u32) -> Self {
        match found {
            0 => Self::Unreadable,
            found if found <= highest => Self::Readable,
            found => Self::TooNew(u64::from(found)),
        }
    }
}

/// A `format_version` value of either tree.
trait Number {
    fn whole(&self) -> Option<u64>;
}

struct TomlNumber<'a>(&'a toml::Value);

impl Number for TomlNumber<'_> {
    fn whole(&self) -> Option<u64> {
        self.0.as_integer().and_then(|n| u64::try_from(n).ok())
    }
}

struct JsonNumber<'a>(&'a serde_json::Value);

impl Number for JsonNumber<'_> {
    fn whole(&self) -> Option<u64> {
        self.0.as_u64()
    }
}

fn version_of(value: Option<impl Number>, highest: u32) -> Version {
    let Some(value) = value else {
        return Version::Readable;
    };
    match value.whole() {
        Some(0) | None => Version::Unreadable,
        Some(found) if found <= u64::from(highest) => Version::Readable,
        Some(found) => Version::TooNew(found),
    }
}

/// Ask the derived deserializer for its declared keys without maintaining
/// another schema. Maps and custom deserializers need the ordinary reader.
#[derive(Default)]
struct StructFields(Option<&'static [&'static str]>);

impl<'de> serde::Deserializer<'de> for &mut StructFields {
    type Error = serde::de::value::Error;

    fn deserialize_struct<V: serde::de::Visitor<'de>>(
        self,
        _: &'static str,
        fields: &'static [&'static str],
        visitor: V,
    ) -> std::result::Result<V::Value, Self::Error> {
        self.0 = Some(fields);
        self.deserialize_any(visitor)
    }

    fn deserialize_any<V: serde::de::Visitor<'de>>(
        self,
        _: V,
    ) -> std::result::Result<V::Value, Self::Error> {
        Err(serde::de::Error::custom("field names only"))
    }

    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string bytes
        byte_buf option unit unit_struct newtype_struct seq tuple tuple_struct map enum
        identifier ignored_any
    }
}

/// A parsed tree the typed read can leave a value out of.
trait Tree: Clone {
    type Error: fmt::Display;

    fn read<T: DeserializeOwned>(
        self,
    ) -> std::result::Result<T, serde_path_to_error::Error<Self::Error>>;

    fn retain_fields(&mut self, keep: impl FnMut(&str) -> bool);

    /// Remove the value at `path`. False when the path names nothing.
    fn remove(&mut self, path: &[Segment]) -> bool;
}

impl Tree for toml::Value {
    type Error = toml::de::Error;

    fn retain_fields(&mut self, mut keep: impl FnMut(&str) -> bool) {
        if let Some(map) = self.as_table_mut() {
            map.retain(|key, _| keep(key));
        }
    }

    fn read<T: DeserializeOwned>(
        self,
    ) -> std::result::Result<T, serde_path_to_error::Error<Self::Error>> {
        serde_path_to_error::deserialize(self)
    }

    fn remove(&mut self, path: &[Segment]) -> bool {
        let Some((last, parents)) = path.split_last() else {
            return false;
        };
        let mut node = self;
        for segment in parents {
            let next = match (segment, node) {
                (Segment::Map { key }, toml::Value::Table(table)) => table.get_mut(key),
                (Segment::Seq { index }, toml::Value::Array(array)) => array.get_mut(*index),
                _ => None,
            };
            let Some(next) = next else {
                return false;
            };
            node = next;
        }
        match (last, node) {
            (Segment::Map { key }, toml::Value::Table(table)) => table.remove(key).is_some(),
            (Segment::Seq { index }, toml::Value::Array(array)) if *index < array.len() => {
                array.remove(*index);
                true
            }
            _ => false,
        }
    }
}

impl Tree for serde_json::Value {
    type Error = serde_json::Error;

    fn retain_fields(&mut self, mut keep: impl FnMut(&str) -> bool) {
        if let Some(map) = self.as_object_mut() {
            map.retain(|key, _| keep(key));
        }
    }

    fn read<T: DeserializeOwned>(
        self,
    ) -> std::result::Result<T, serde_path_to_error::Error<Self::Error>> {
        serde_path_to_error::deserialize(self)
    }

    fn remove(&mut self, path: &[Segment]) -> bool {
        let Some((last, parents)) = path.split_last() else {
            return false;
        };
        let mut node = self;
        for segment in parents {
            let next = match (segment, node) {
                (Segment::Map { key }, serde_json::Value::Object(object)) => object.get_mut(key),
                (Segment::Seq { index }, serde_json::Value::Array(array)) => array.get_mut(*index),
                _ => None,
            };
            let Some(next) = next else {
                return false;
            };
            node = next;
        }
        match (last, node) {
            (Segment::Map { key }, serde_json::Value::Object(object)) => {
                object.remove(key).is_some()
            }
            (Segment::Seq { index }, serde_json::Value::Array(array)) if *index < array.len() => {
                array.remove(*index);
                true
            }
            _ => false,
        }
    }
}

/// serde's own wording for a key a struct does not know
/// (`serde::de::Error::unknown_field`).
fn is_unknown_key(error: &impl fmt::Display) -> bool {
    error.to_string().starts_with("unknown field `")
}

/// Where the typed read of a tree sits in its file, for the paths it logs.
struct Layout<'a> {
    /// The tree's own path in its file (empty for a whole file).
    at: &'a str,
    data_maps: &'a [&'a str],
    records: &'a [&'a str],
}

/// Read `T` from `tree`, leaving out each value that does not read until the
/// rest does. `None` when what does not read is the file itself. Each pass
/// removes one value, so the loop ends.
fn read_typed<T: FileShape, N: Tree>(tree: N, fixes: &mut Fixes) -> Option<T> {
    let layout = Layout {
        at: "",
        data_maps: T::DATA_MAPS,
        records: T::RECORDS,
    };
    read_tree(tree, &layout, fixes)
}

/// Read one record of a record file, at `at` in its file (`vaults.*`,
/// `unfinished_files.*`), as a file is read: a key it does not know is left
/// out and a value it can do without takes its default. `None` when a value
/// it needs does not read, or when it is no object.
pub fn read_record<T: DeserializeOwned>(
    value: serde_json::Value,
    at: &str,
    fixes: &mut Fixes,
) -> Option<T> {
    if !value.is_object() {
        return None;
    }
    let layout = Layout {
        at,
        data_maps: &[],
        records: &[],
    };
    read_tree(value, &layout, fixes)
}

fn read_tree<T: DeserializeOwned, N: Tree>(
    mut tree: N,
    layout: &Layout<'_>,
    fixes: &mut Fixes,
) -> Option<T> {
    loop {
        let error = match tree.clone().read::<T>() {
            Ok(value) => return Some(value),
            Err(error) => error,
        };
        let path: Vec<Segment> = error.path().iter().cloned().collect();
        let unknown = is_unknown_key(error.inner());
        // One failed read identifies a struct with extra fields. Remove all
        // unknown siblings at its root in one pass, never keys in data maps.
        if unknown && path.len() == 1 {
            let mut schema = StructFields::default();
            let _ = T::deserialize(&mut schema);
            if let Some(names) = schema.0 {
                let before = fixes.unknown;
                tree.retain_fields(|key| {
                    let known = names.contains(&key);
                    if !known {
                        fixes.unknown(layout.at);
                    }
                    known
                });
                if fixes.unknown != before {
                    continue;
                }
            }
        }
        let cut = if unknown {
            path.len()
        } else {
            record_end(layout, &path).unwrap_or(path.len())
        };
        let removed = &path[..cut];
        if !tree.remove(removed) {
            return None;
        }
        if unknown {
            fixes.unknown(&field_path(layout, &removed[..removed.len() - 1]));
            continue;
        }
        let field = field_path(layout, removed);
        if is_entry(layout, removed) {
            fixes.dropped(&field);
        } else {
            fixes.fixed(&field);
        }
    }
}

/// The length of the path up to and including the record entry it passes
/// through, when it passes through one.
fn record_end(layout: &Layout<'_>, path: &[Segment]) -> Option<usize> {
    (0..path.len()).find_map(|depth| {
        let container = local_path(layout, &path[..depth]);
        (layout.records.contains(&container.as_str()) && depth < path.len()).then_some(depth + 1)
    })
}

/// True when the value at `path` is an entry of a list or of a data table.
fn is_entry(layout: &Layout<'_>, path: &[Segment]) -> bool {
    match path.split_last() {
        Some((Segment::Seq { .. }, _)) => true,
        Some((Segment::Map { .. }, parents)) => layout
            .data_maps
            .contains(&local_path(layout, parents).as_str()),
        _ => false,
    }
}

/// `path` as Upriv's own field names from the top of the file, joined with
/// `.`: a list index and a key of a data table are written `*`.
fn field_path(layout: &Layout<'_>, path: &[Segment]) -> String {
    let local = local_path(layout, path);
    match (layout.at.is_empty(), local.is_empty()) {
        (true, _) => local,
        (false, true) => layout.at.to_string(),
        (false, false) => format!("{}.{local}", layout.at),
    }
}

/// `path` from the top of the tree read.
fn local_path(layout: &Layout<'_>, path: &[Segment]) -> String {
    let mut out = String::new();
    for segment in path {
        let part = match segment {
            Segment::Map { key } if !layout.data_maps.contains(&out.as_str()) => key.as_str(),
            Segment::Map { .. } | Segment::Seq { .. } => "*",
            Segment::Enum { variant } => variant.as_str(),
            Segment::Unknown => "?",
        };
        if !out.is_empty() {
            out.push('.');
        }
        out.push_str(part);
    }
    out
}

/// The files whose fixes this run already logged: one line per file per run.
static LOGGED: Mutex<BTreeSet<(FileKind, Option<String>)>> = Mutex::new(BTreeSet::new());

pub(crate) fn clear_logged() {
    crate::session::lock_table(&LOGGED).clear();
}

/// Log what a read of `file` fixed (`file_read_corrected`), once per run per
/// file. `vault` names the vault of a vault's file.
pub fn log_fixes(file: FileKind, vault: Option<&str>, fixes: &Fixes) {
    if fixes.is_empty() {
        return;
    }
    let key = (file, vault.map(str::to_string));
    if !crate::session::lock_table(&LOGGED).insert(key) {
        return;
    }
    let unknown = fixes.unknown.to_string();
    let fixed = fixes.fixed.to_string();
    let dropped = fixes.dropped.to_string();
    let lines = fixes.lines.to_string();
    let fields = fixes.fields.iter().cloned().collect::<Vec<_>>().join(",");
    let mut line = vec![("file", file.as_str())];
    if let Some(id) = vault {
        line.push(("id", id));
    }
    line.extend([
        ("unknown", unknown.as_str()),
        ("fixed", fixed.as_str()),
        ("dropped", dropped.as_str()),
        ("lines", lines.as_str()),
        ("fields", fields.as_str()),
    ]);
    log_event(LogLevel::Warn, "file_read_corrected", &line);
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use serde::Deserialize;

    use super::*;

    #[derive(Debug, Default, PartialEq, Deserialize)]
    #[serde(deny_unknown_fields, default)]
    struct Ui {
        locale: String,
        flag: bool,
    }

    #[derive(Debug, PartialEq, Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Row {
        #[serde(default)]
        number: u32,
        path: String,
    }

    #[derive(Debug, PartialEq, Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Group {
        system: String,
        #[serde(default)]
        rows: Vec<Row>,
    }

    /// A key of four characters stands for a device ID.
    #[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
    struct Key(String);

    impl<'de> Deserialize<'de> for Key {
        fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
            let text = String::deserialize(d)?;
            if text.len() == 4 {
                Ok(Self(text))
            } else {
                Err(serde::de::Error::custom("not a key"))
            }
        }
    }

    #[derive(Debug, Default, PartialEq, Deserialize)]
    #[serde(deny_unknown_fields, default)]
    struct Settings {
        ui: Ui,
        devices: BTreeMap<Key, Group>,
    }

    impl FileShape for Settings {
        const FILE: FileKind = FileKind::AppSettings;
        const FORMAT_VERSION: u32 = 1;
        const DATA_MAPS: &'static [&'static str] = &["devices"];
    }

    fn read(text: &str) -> (Option<Settings>, Fixes) {
        let mut table: toml::Table = toml::from_str(text).unwrap();
        table.remove(FORMAT_VERSION_KEY);
        let mut fixes = Fixes::default();
        let read = read_typed::<Settings, _>(toml::Value::Table(table), &mut fixes);
        (read, fixes)
    }

    fn fields(fixes: &Fixes) -> Vec<&str> {
        fixes.fields.iter().map(String::as_str).collect()
    }

    #[test]
    fn an_unknown_key_is_left_out_and_counted_under_its_parent_without_its_name() {
        let (read, fixes) = read(
            "[ui]\nlocale = \"es\"\nsecret_typo = 1\n\n\
             [devices.abcd]\nsystem = \"linux\"\nextra = 2\n\n\
             [[devices.abcd.rows]]\npath = \"/x\"\nalso = 3\n",
        );
        let read = read.unwrap();
        assert_eq!(read.ui.locale, "es");
        assert_eq!(read.devices.len(), 1);
        assert_eq!(fixes.unknown, 3);
        assert_eq!((fixes.fixed, fixes.dropped), (0, 0));
        assert_eq!(fields(&fixes), ["devices.*", "devices.*.rows.*", "ui"]);
    }

    #[test]
    fn a_large_set_of_extra_keys_preserves_groups_and_never_logs_dotted_names() {
        let mut text = (0..1000)
            .map(|i| format!("extra{i} = 1\n"))
            .collect::<String>();
        text.push_str("[ui]\nlocale = 'es'\n'private.key' = 1\n[devices.abcd]\nsystem = 'linux'\n");
        let (settings, fixes) = read(&text);
        let settings = settings.unwrap();
        assert_eq!(settings.devices.len(), 1);
        assert_eq!(settings.ui.locale, "es");
        assert_eq!(fixes.unknown, 1001);
        assert_eq!(fields(&fixes), ["ui"]);
    }

    #[test]
    fn a_value_that_does_not_read_takes_its_default_and_keeps_the_rest() {
        let (read, fixes) = read("[ui]\nlocale = \"es\"\nflag = \"x\"\n");
        assert_eq!(
            read.unwrap().ui,
            Ui {
                locale: "es".into(),
                flag: false
            }
        );
        assert_eq!((fixes.unknown, fixes.fixed, fixes.dropped), (0, 1, 0));
        assert_eq!(fields(&fixes), ["ui.flag"]);
    }

    #[test]
    fn a_row_or_a_group_that_cannot_be_read_is_dropped() {
        let (read, fixes) = read(
            "[devices.abcd]\nsystem = \"linux\"\nrows = [1, { number = 2 }, { path = \"/kept\" }]\n\n\
             [devices.toolong]\nsystem = \"linux\"\n\n\
             [devices.efgh]\nrows = []\n",
        );
        let read = read.unwrap();
        assert_eq!(read.devices.len(), 1);
        assert_eq!(
            read.devices[&Key("abcd".into())].rows,
            [Row {
                number: 0,
                path: "/kept".into()
            }]
        );
        assert_eq!((fixes.unknown, fixes.fixed, fixes.dropped), (0, 0, 4));
        assert_eq!(fields(&fixes), ["devices.*", "devices.*.rows.*"]);
    }

    #[test]
    fn a_table_where_a_value_belongs_takes_its_default() {
        let (read, fixes) = read("ui = 3\n");
        assert_eq!(read.unwrap(), Settings::default());
        assert_eq!(fields(&fixes), ["ui"]);
    }

    #[derive(Debug, PartialEq, Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Written {
        name: String,
        #[serde(default)]
        saved: bool,
    }

    #[derive(Debug, Default, PartialEq, Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Records {
        #[serde(default)]
        hash: Option<String>,
        #[serde(default)]
        written: Vec<Written>,
    }

    impl FileShape for Records {
        const FILE: FileKind = FileKind::Persistence;
        const FORMAT_VERSION: u32 = 1;
        const RECORDS: &'static [&'static str] = &["written"];
    }

    #[test]
    fn a_record_with_a_value_that_does_not_read_is_left_out_whole() {
        let value = serde_json::json!({
            "hash": 7,
            "written": [
                { "name": "a.zip", "saved": "yes" },
                { "name": "b.zip", "future": 1 },
                { "name": "c.zip" },
            ],
        });
        let mut fixes = Fixes::default();
        let read = read_typed::<Records, _>(value, &mut fixes).unwrap();
        assert_eq!(read.hash, None, "a value that does not read is none");
        assert_eq!(
            read.written,
            [
                Written {
                    name: "b.zip".into(),
                    saved: false
                },
                Written {
                    name: "c.zip".into(),
                    saved: false
                }
            ],
            "a record keeps its place when only an unknown key is left out"
        );
        assert_eq!((fixes.unknown, fixes.fixed, fixes.dropped), (1, 1, 1));
        assert_eq!(fields(&fixes), ["hash", "written.*"]);
    }

    #[derive(Debug, Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Required {
        #[allow(dead_code)]
        name: String,
    }

    impl FileShape for Required {
        const FILE: FileKind = FileKind::State;
        const FORMAT_VERSION: u32 = 1;
    }

    #[test]
    fn a_file_without_a_value_it_needs_is_unparsed() {
        let mut fixes = Fixes::default();
        let read = read_typed::<Required, _>(serde_json::json!({ "name": 3 }), &mut fixes);
        assert!(read.is_none());
    }

    #[test]
    fn only_successful_reads_log_fixes_and_switching_folders_resets_the_log() {
        let _turn = crate::session::lock_table(&crate::paths::ENV_LOCK);
        let tmp = tempfile::tempdir().unwrap();
        crate::vault::data_folder_entered(tmp.path());
        let vault = "correction-test";
        let key = (FileKind::State, Some(vault.to_string()));
        let logged = || crate::session::lock_table(&LOGGED).contains(&key);
        let failed = parse_toml::<Required>(b"format_version = 0\nname = 3", Some(vault));
        assert!(matches!(failed, Ok(FileRead::Unparsed(_))));
        assert!(!logged());
        let good = parse_toml::<Required>(b"format_version = 0\nname = 'n'", Some(vault));
        assert!(matches!(good, Ok(FileRead::Read(_))));
        crate::vault::data_folder_entered(tmp.path());
        assert!(logged());
        crate::vault::data_folder_entered(&tmp.path().join("other"));
        assert!(!logged());
        crate::vault::forget_data_folder_in_use();
    }

    #[test]
    fn format_version_missing_or_up_to_this_upriv_s_reads_and_above_is_too_new() {
        let parse = |text: &str| parse_toml::<Settings>(text.as_bytes(), None);
        assert!(matches!(
            parse("[ui]\nflag = true\n"),
            Ok(FileRead::Read(_))
        ));
        assert!(matches!(
            parse("format_version = 1\n[ui]\nflag = true\n"),
            Ok(FileRead::Read(_))
        ));
        assert!(matches!(
            parse("format_version = 2\n[ui]\nflag = true\n"),
            Err(UprivError::FileTooNew {
                file: FileKind::AppSettings,
                format_version: 2
            })
        ));
        for text in [
            "format_version = 0\n",
            "format_version = \"x\"\n",
            "format_version = 1.5\n",
            "format_version = -1\n",
        ] {
            let (read, fixes) = parse_toml_fixes::<Settings>(text.as_bytes()).unwrap();
            assert!(matches!(read, FileRead::Read(_)), "{text}");
            assert_eq!(fields(&fixes), ["format_version"]);
            assert_eq!(fixes.fixed, 1);
        }
    }

    #[test]
    fn unclosed_multiline_values_keep_the_settings_after_them() {
        for quote in ["\"\"\"", "'''"] {
            let text = format!("format_version = 1\nbad = {quote}oops\n[ui]\nflag = true\n");
            let (read, fixes) = parse_toml_fixes::<Settings>(text.as_bytes()).unwrap();
            assert!(matches!(read, FileRead::Read(settings) if settings.ui.flag));
            assert_eq!(fixes.lines, 1);
        }
    }

    #[test]
    fn cleanup_leaves_newer_unreadable_and_clean_files_alone_and_tolerates_write_failure() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("app_settings.toml");
        for text in ["format_version = 9\njunk", "junk", "[ui]\nflag = true"] {
            std::fs::write(&path, text).unwrap();
            clean_toml::<Settings>(&path, None, |_, _| panic!());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        }
        std::fs::write(&path, "junk\n[ui]\nflag = true").unwrap();
        let mut attempted = false;
        clean_toml::<Settings>(&path, None, |_, _| {
            attempted = true;
            Err(std::io::Error::other("write failed").into())
        });
        assert!(attempted);
        let read = read_toml_file::<Settings>(&path, None).unwrap();
        assert!(matches!(read, FileRead::Read(settings) if settings.ui.flag));
    }

    #[test]
    fn broken_lines_leave_the_other_settings_in_place() {
        let bytes = b"format_version = 1sd\n[ui]\nlocale = 'pt-BR'sdf\nbad\nflag = true\n# \xff";
        let (read, fixes) = parse_toml_fixes::<Settings>(bytes).unwrap();
        assert!(matches!(read, FileRead::Read(settings) if settings.ui.flag));
        assert_eq!(fixes.lines, 4);
        assert!(fields(&fixes).is_empty());
    }

    #[test]
    fn a_broken_header_never_moves_settings_to_the_section_above() {
        for header in [b"[backup]x".as_slice(), b"[backup]\xff"] {
            let bytes = [
                b"[auto_close]\n",
                header,
                b"\nenabled = true\n[ui]\nflag = true",
            ]
            .concat();
            let salvaged = salvage_toml(&bytes).unwrap();
            assert_eq!(salvaged.lines, 2);
            assert!(salvaged.table["auto_close"].get("enabled").is_none());
            assert_eq!(salvaged.table["ui"]["flag"].as_bool(), Some(true));
        }
    }

    #[test]
    fn a_newer_version_survives_salvage_on_read_and_before_save() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("app_settings.toml");
        let bytes = b"format_version = 2\n[ui]\nbad\n";
        crate::host_fs::write(&path, bytes).unwrap();
        assert!(matches!(
            read_toml_or_quarantine::<Settings>(&path, None),
            Err(UprivError::FileTooNew { .. })
        ));
        assert!(matches!(
            refuse_newer_toml(&path, FileKind::AppSettings, 1),
            Err(UprivError::FileTooNew { .. })
        ));
        assert_eq!(crate::host_fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn a_future_version_survives_exhausted_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app_settings.toml");
        for n in [63, 64, 65] {
            let text = format!("format_version = 2\n{}", "bad\n".repeat(n));
            crate::host_fs::write(&path, &text).unwrap();
            assert!(matches!(
                read_toml_or_quarantine::<Settings>(&path, None),
                Err(UprivError::FileTooNew { .. })
            ));
            assert!(matches!(
                refuse_newer_toml(&path, FileKind::AppSettings, 1),
                Err(UprivError::FileTooNew { .. })
            ));
            assert_eq!(crate::host_fs::read_to_string(&path).unwrap(), text);
        }
    }

    #[test]
    fn multiline_text_cannot_supply_work_marks_or_a_version() {
        for quote in ["\"\"\"", "'''"] {
            let text = format!("comment = {quote}\nformat_version = 2\n[deleting]\n[importing]\n{quote}\nbad\nformat_version = 1\n");
            let FileRead::Read(settings) =
                parse_carried_toml::<crate::settings::VaultSettings>(text.as_bytes()).unwrap()
            else {
                panic!()
            };
            assert!(settings.deleting.is_none() && settings.importing.is_none());
            let text = format!("{text}[deleting]\n");
            let FileRead::Read(settings) =
                parse_carried_toml::<crate::settings::VaultSettings>(text.as_bytes()).unwrap()
            else {
                panic!()
            };
            assert!(settings.deleting.is_some());
        }
    }

    #[test]
    fn empty_or_only_comments_is_missing() {
        for text in ["", "\n", "# only a comment\n"] {
            assert!(matches!(
                parse_toml::<Settings>(text.as_bytes(), None),
                Ok(FileRead::Missing)
            ));
        }
    }

    #[test]
    fn nothing_readable_or_too_many_bad_lines_keeps_the_failed_bytes() {
        for text in [
            "[ui\n".into(),
            "# comment\nbad\n".into(),
            "bad\n".repeat(64),
        ] {
            assert!(matches!(
                parse_toml::<Settings>(text.as_bytes(), None),
                Ok(FileRead::Unparsed(bytes)) if bytes == text.as_bytes()
            ));
        }
    }

    #[test]
    fn json_keeps_records_with_an_invalid_version_and_rejects_invalid_bytes() {
        let mut fixes = Fixes::default();
        let mut parse = |bytes: &[u8]| parse_json_object(bytes, FileKind::State, 1, &mut fixes);
        assert!(matches!(parse(b" {} "), Ok(FileRead::Missing)));
        assert!(matches!(parse(b"[]"), Ok(FileRead::Unparsed(_))));
        let invalid = b"{\"name\":\"\xff\"}";
        assert!(matches!(parse(invalid), Ok(FileRead::Unparsed(bytes)) if bytes == invalid));
        assert!(matches!(
            parse(b"{\"format_version\":3}"),
            Err(UprivError::FileTooNew {
                file: FileKind::State,
                format_version: 3
            })
        ));
        assert!(matches!(
            parse(br#"{"format_version":0,"hash":"saved"}"#),
            Ok(FileRead::Read(object)) if object["hash"] == "saved"
        ));
        assert_eq!(fields(&fixes), ["format_version"]);
    }

    #[test]
    fn a_read_leaves_the_file_as_it_was() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("app_settings.toml");
        let text = "[ui]\nflag = \"x\"\nunknown = 1\n";
        crate::host_fs::write(&path, text.as_bytes()).unwrap();
        let modified = crate::host_fs::metadata(&path).unwrap().modified().unwrap();
        assert!(matches!(
            read_toml_file::<Settings>(&path, None),
            Ok(FileRead::Read(_))
        ));
        assert_eq!(crate::host_fs::read(&path).unwrap(), text.as_bytes());
        assert_eq!(
            crate::host_fs::metadata(&path).unwrap().modified().unwrap(),
            modified
        );
        assert!(matches!(
            read_toml_file::<Settings>(&tmp.path().join("none.toml"), None),
            Ok(FileRead::Missing)
        ));
    }

    #[test]
    fn bytes_that_are_not_text_do_not_parse() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("app_settings.toml");
        crate::host_fs::write(&path, [0xff, 0xfe, b'[', 0x80]).unwrap();
        assert!(matches!(
            read_toml_file::<Settings>(&path, None),
            Ok(FileRead::Unparsed(_))
        ));
    }

    #[test]
    fn a_record_file_writes_its_format_version_first() {
        #[derive(Serialize)]
        struct Record {
            zeta: u32,
            alpha: u32,
        }
        let text = record_file_text(1, &Record { zeta: 1, alpha: 2 }).unwrap();
        assert!(
            text.starts_with("{\n  \"format_version\": 1,\n  \"zeta\": 1,"),
            "{text}"
        );
    }

    #[test]
    fn a_settings_file_starts_with_its_title_and_the_warning() {
        let text = settings_file_text("# Title.", "# Warning.", 1, "[ui]\nflag = true\n");
        assert_eq!(
            text,
            "# Title.\n# Warning.\nformat_version = 1\n\n[ui]\nflag = true\n"
        );
        let parsed: toml::Table = toml::from_str(&text).unwrap();
        assert_eq!(parsed["format_version"].as_integer(), Some(1));
    }

    #[test]
    fn a_comment_lands_above_its_section_whatever_the_values_above_hold() {
        #[derive(Serialize)]
        struct Above {
            text: &'static str,
        }
        #[derive(Serialize)]
        struct Below {
            rows: BTreeMap<&'static str, u32>,
        }
        let above = Above {
            text: "one\n[below]\nthree",
        };
        let below = Below {
            rows: BTreeMap::from([("a", 1)]),
        };
        let mut body = SettingsBody::default();
        body.section("above", None, &above).unwrap();
        body.section("below", Some("# Why."), &below).unwrap();
        let text = body.into_text();
        assert_eq!(
            text,
            "[above]\ntext = \"\"\"\none\n[below]\nthree\"\"\"\n\n# Why.\n[below.rows]\na = 1\n"
        );
        let parsed: toml::Table = toml::from_str(&text).unwrap();
        assert_eq!(parsed["above"]["text"].as_str(), Some(above.text));
        assert_eq!(parsed["below"]["rows"]["a"].as_integer(), Some(1));
    }

    #[test]
    fn a_file_another_read_moved_aside_first_is_missing_and_one_that_stays_fails() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("app_settings.toml");
        let unparsed = || FileRead::<Settings>::Unparsed("[ui\n".into());
        assert!(matches!(
            settle(unparsed(), &path, FileKind::AppSettings, None, || panic!()),
            Ok(None)
        ));

        crate::host_fs::create_dir_all(&path).unwrap();
        assert!(settle(unparsed(), &path, FileKind::AppSettings, None, || panic!()).is_err());
        assert!(path.is_dir(), "what cannot be moved aside stays");
    }

    #[test]
    fn settle_reads_a_replacement_and_leaves_it_in_place() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("app_settings.toml");
        let read = || read_toml_file::<Settings>(&path, None);
        crate::host_fs::write(&path, b"broken").unwrap();
        let first = read().unwrap();
        let good = b"[ui]\nflag = true";
        crate::host_fs::write(&path, good).unwrap();
        let settings = settle(first, &path, FileKind::AppSettings, None, read).unwrap();
        assert!(settings.unwrap().ui.flag);
        assert_eq!(crate::host_fs::read(&path).unwrap(), good);
    }

    #[test]
    fn settle_stops_after_three_reads_of_a_changing_file() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("app_settings.toml");
        crate::host_fs::write(&path, b"broken").unwrap();
        let mut reads = 0;
        let mut read = || {
            let result = read_toml_file::<Settings>(&path, None);
            reads += 1;
            crate::host_fs::write(&path, format!("broken{reads}")).unwrap();
            result
        };
        let error = settle(read().unwrap(), &path, FileKind::AppSettings, None, read).unwrap_err();
        assert!(error.to_string().contains("kept changing"));
        assert_eq!(reads, SETTLE_READS_MAX);
        assert_eq!(crate::host_fs::read(&path).unwrap(), b"broken3");
    }
}
