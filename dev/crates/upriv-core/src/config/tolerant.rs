//! The reader of Upriv's own files with fields: the settings files
//! (`settings.toml`, `config.toml`, `vault_groups.toml`, the data folder list)
//! and the records (`state.json`, `persistence.json`).
//!
//! A read takes what it can out of a file and never writes it:
//! - no file, or one with no key at all, is [`FileRead::Missing`];
//! - text that is not TOML or JSON, or not the shape of its file, is
//!   [`FileRead::Unparsed`], which its caller quarantines
//!   ([`crate::paths::quarantine_corrupt_file`]);
//! - a `format_version` above the file's own is [`UprivError::FileTooNew`],
//!   and nothing more of the file is read;
//! - a value that does not read is left out, so it takes its default: a key
//!   the file does not know is ignored, a bad value of a setting takes the
//!   setting's default, and a record that does not read is left out whole.
//!   Each fix is logged once per run per file (`file_read_corrected`), with
//!   counts and Upriv's own field names, never a value or an unknown key.
//!
//! The next save writes only what was read, so what was left out goes then.

use std::collections::BTreeSet;
use std::fmt;
use std::path::Path;
use std::sync::Mutex;

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_path_to_error::Segment;

use crate::config::file_notices::NoticeVault;
use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};

/// A file this reader serves, as the log, the notices, and the wire name it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FileKind {
    /// `.upriv/settings.toml`.
    Settings,
    /// A vault's `config.toml`.
    Config,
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
    /// A backup zip's `.upriv-meta/backup.json`.
    Backup,
    /// The `config.toml` a backup, a store zip, or `.upriv-meta/` carries.
    CarriedConfig,
    /// A plain-text folder's `.upriv-plain`.
    Marker,
    /// `.upriv-meta/export.json`.
    ExportMeta,
}

impl FileKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Settings => "settings",
            Self::Config => "config",
            Self::Groups => "groups",
            Self::DataFolderList => "data_folder_list",
            Self::State => "state",
            Self::Persistence => "persistence",
            Self::Header => "header",
            Self::Blob => "blob",
            Self::Backup => "backup",
            Self::CarriedConfig => "carried_config",
            Self::Marker => "marker",
            Self::ExportMeta => "export_meta",
        }
    }
}

/// What a read of a file found.
#[derive(Debug)]
pub enum FileRead<T> {
    /// No file, or one with no key at all.
    Missing,
    /// Not text of its format, not the shape of its file, or a
    /// `format_version` no Upriv writes. Holds the file's text, read lossily.
    Unparsed(String),
    Read(T),
}

impl<T> FileRead<T> {
    pub fn map<U>(self, change: impl FnOnce(T) -> U) -> FileRead<U> {
        match self {
            Self::Missing => FileRead::Missing,
            Self::Unparsed(text) => FileRead::Unparsed(text),
            Self::Read(value) => FileRead::Read(change(value)),
        }
    }
}

/// Read a TOML file of kind `T`, quarantining one that does not parse:
/// `None` for a file missing or quarantined, which the caller starts over.
pub fn read_toml_or_quarantine<T: FileShape>(
    path: &Path,
    vault: Option<NoticeVault<'_>>,
) -> Result<Option<T>> {
    let read = read_toml_file::<T>(path, vault.map(|vault| vault.id))?;
    settle(read, path, T::FILE, vault)
}

/// Read a JSON file of kind `T`, quarantining one that does not parse:
/// `None` for a file missing or quarantined, which the caller starts over.
pub fn read_json_or_quarantine<T: FileShape>(
    path: &Path,
    vault: Option<NoticeVault<'_>>,
) -> Result<Option<T>> {
    let read = read_json_file::<T>(path, vault.map(|vault| vault.id))?;
    settle(read, path, T::FILE, vault)
}

/// A read's value, with a file that does not parse quarantined. One that
/// cannot be moved aside (a link, a special file, a rename that fails)
/// stays, and its read fails, so nothing writes over it. One already gone
/// (another read moved it aside first) is missing.
pub fn settle<T>(
    read: FileRead<T>,
    path: &Path,
    file: FileKind,
    vault: Option<NoticeVault<'_>>,
) -> Result<Option<T>> {
    match read {
        FileRead::Read(value) => Ok(Some(value)),
        FileRead::Missing => Ok(None),
        FileRead::Unparsed(_) => match crate::paths::quarantine_corrupt_file(path, file, vault) {
            Some(_) => Ok(None),
            None if crate::host_fs::symlink_metadata(path)
                .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound) =>
            {
                Ok(None)
            }
            None => Err(UprivError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!(
                    "{} does not parse and could not be moved aside",
                    file.as_str()
                ),
            ))),
        },
    }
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
}

/// What a read left out or changed, for its log line.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Fixes {
    unknown: u32,
    fixed: u32,
    dropped: u32,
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
        self.fields.extend(other.fields);
    }

    fn note(&mut self, field: &str) {
        if !field.is_empty() {
            self.fields.insert(field.to_string());
        }
    }

    pub fn is_empty(&self) -> bool {
        self.unknown == 0 && self.fixed == 0 && self.dropped == 0
    }
}

/// The key every file with fields names its layout with.
pub const FORMAT_VERSION_KEY: &str = "format_version";

/// Read a TOML file of kind `T`. `vault` names the vault of a vault's file,
/// for the log. What it finds of the file's number is noted
/// ([`super::too_new`]).
pub fn read_toml_file<T: FileShape>(path: &Path, vault: Option<&str>) -> Result<FileRead<T>> {
    let read = match read_text(path)? {
        None => Ok(FileRead::Missing),
        Some(text) => parse_toml(&text, vault),
    };
    super::too_new::note(path, T::FILE, T::FORMAT_VERSION, read)
}

/// Read TOML text of kind `T` (no disk access).
pub fn parse_toml<T: FileShape>(text: &str, vault: Option<&str>) -> Result<FileRead<T>> {
    let (read, fixes) = parse_toml_fixes::<T>(text)?;
    log_fixes(T::FILE, vault, &fixes);
    Ok(read)
}

/// Read TOML text of kind `T` that a file carries (a backup's or an export's
/// copy of a vault's settings), as [`parse_toml`] reads it. Its fixes are not
/// logged: it is no file of this data folder.
pub fn parse_carried_toml<T: FileShape>(text: &str) -> Result<FileRead<T>> {
    parse_toml_fixes::<T>(text).map(|(read, _)| read)
}

fn parse_toml_fixes<T: FileShape>(text: &str) -> Result<(FileRead<T>, Fixes)> {
    let mut fixes = Fixes::default();
    let Ok(mut table) = toml::from_str::<toml::Table>(text) else {
        return Ok((FileRead::Unparsed(text.to_string()), fixes));
    };
    if table.is_empty() {
        return Ok((FileRead::Missing, fixes));
    }
    match version_of(
        table.get(FORMAT_VERSION_KEY).map(TomlNumber),
        T::FORMAT_VERSION,
    ) {
        Version::Readable => {}
        Version::TooNew(format_version) => {
            return Err(UprivError::FileTooNew {
                file: T::FILE,
                format_version,
            })
        }
        Version::Unreadable => return Ok((FileRead::Unparsed(text.to_string()), fixes)),
    }
    table.remove(FORMAT_VERSION_KEY);
    T::prepare(&mut table, &mut fixes);
    let read = match read_typed::<T, _>(toml::Value::Table(table), &mut fixes) {
        Some(mut value) => {
            value.sanitize(&mut fixes);
            FileRead::Read(value)
        }
        None => FileRead::Unparsed(text.to_string()),
    };
    Ok((read, fixes))
}

/// [`UprivError::FileTooNew`] when the TOML file at `path` is one a newer
/// Upriv wrote; nothing else of it is read. A save calls this before it
/// writes the file: no file, or one that does not parse, is written over.
pub fn refuse_newer_toml(path: &Path, file: FileKind, format_version: u32) -> Result<()> {
    let Some(text) = read_text(path)? else {
        return super::too_new::note(path, file, format_version, Ok(()));
    };
    let found = match toml::from_str::<toml::Table>(&text) {
        Ok(table) => version_of(
            table.get(FORMAT_VERSION_KEY).map(TomlNumber),
            format_version,
        ),
        Err(_) => Version::Unreadable,
    };
    let read = match found {
        Version::TooNew(found) => Err(UprivError::FileTooNew {
            file,
            format_version: found,
        }),
        Version::Readable | Version::Unreadable => Ok(()),
    };
    super::too_new::note(path, file, format_version, read)
}

/// Read a JSON file of kind `T`. What it finds of the file's number is noted
/// ([`super::too_new`]).
pub fn read_json_file<T: FileShape>(path: &Path, vault: Option<&str>) -> Result<FileRead<T>> {
    let Some(text) = read_text(path)? else {
        return super::too_new::note(path, T::FILE, T::FORMAT_VERSION, Ok(FileRead::Missing));
    };
    let object = super::too_new::note(
        path,
        T::FILE,
        T::FORMAT_VERSION,
        parse_json_object(&text, T::FILE, T::FORMAT_VERSION),
    )?;
    match object {
        FileRead::Missing => Ok(FileRead::Missing),
        FileRead::Unparsed(text) => Ok(FileRead::Unparsed(text)),
        FileRead::Read(object) => {
            let mut fixes = Fixes::default();
            match read_typed::<T, _>(serde_json::Value::Object(object), &mut fixes) {
                Some(mut value) => {
                    value.sanitize(&mut fixes);
                    log_fixes(T::FILE, vault, &fixes);
                    Ok(FileRead::Read(value))
                }
                None => Ok(FileRead::Unparsed(text)),
            }
        }
    }
}

/// Read a JSON file as its top-level object, without its `format_version`,
/// for a record file whose entries its caller reads one by one. What it
/// finds of the file's number is noted ([`super::too_new`]).
pub fn read_json_object(
    path: &Path,
    file: FileKind,
    format_version: u32,
) -> Result<FileRead<serde_json::Map<String, serde_json::Value>>> {
    let read = match read_text(path)? {
        None => Ok(FileRead::Missing),
        Some(text) => parse_json_object(&text, file, format_version),
    };
    super::too_new::note(path, file, format_version, read)
}

/// The `format_version` of the JSON file at `path`, read as the reader reads
/// it: `Ok(true)` when this Upriv reads it, `Ok(false)` when the file is
/// missing or does not parse, [`UprivError::FileTooNew`] above.
pub fn json_version_readable(path: &Path, file: FileKind, format_version: u32) -> Result<bool> {
    Ok(matches!(
        read_json_object(path, file, format_version)?,
        FileRead::Read(_)
    ))
}

fn parse_json_object(
    text: &str,
    file: FileKind,
    format_version: u32,
) -> Result<FileRead<serde_json::Map<String, serde_json::Value>>> {
    if text.trim().is_empty() {
        return Ok(FileRead::Missing);
    }
    let Ok(serde_json::Value::Object(mut object)) = serde_json::from_str(text) else {
        return Ok(FileRead::Unparsed(text.to_string()));
    };
    if object.is_empty() {
        return Ok(FileRead::Missing);
    }
    match version_of(
        object.get(FORMAT_VERSION_KEY).map(JsonNumber),
        format_version,
    ) {
        Version::Readable => {}
        Version::TooNew(found) => {
            return Err(UprivError::FileTooNew {
                file,
                format_version: found,
            })
        }
        Version::Unreadable => return Ok(FileRead::Unparsed(text.to_string())),
    }
    object.remove(FORMAT_VERSION_KEY);
    Ok(FileRead::Read(object))
}

/// The file's text: `None` when there is no file. Bytes that are not UTF-8
/// are read lossily, so they count as text that does not parse.
fn read_text(path: &Path) -> Result<Option<String>> {
    match crate::host_fs::read(path) {
        Ok(bytes) => Ok(Some(String::from_utf8(bytes).unwrap_or_else(|error| {
            String::from_utf8_lossy(error.as_bytes()).into_owned()
        }))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// TOML text of a settings file: its title line, the warning every settings
/// file carries, its `format_version`, then `body`.
pub fn settings_file_text(title: &str, format_version: u32, body: &str) -> String {
    format!("{title}\n{SETTINGS_FILE_WARNING}\n{FORMAT_VERSION_KEY} = {format_version}\n\n{body}")
}

/// The warning at the top of every settings file.
pub const SETTINGS_FILE_WARNING: &str = "\
# Written by Upriv. Edit only while Upriv is closed: anything Upriv does not
# know is removed for good the next time it saves this file, and a file that
# no longer reads as TOML is renamed with .corrupt and started over.";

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

/// A parsed tree the typed read can leave a value out of.
trait Tree: Clone {
    type Error: fmt::Display;

    fn read<T: DeserializeOwned>(
        self,
    ) -> std::result::Result<T, serde_path_to_error::Error<Self::Error>>;

    /// Remove the value at `path`. False when the path names nothing.
    fn remove(&mut self, path: &[Segment]) -> bool;
}

impl Tree for toml::Value {
    type Error = toml::de::Error;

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
        let cut = if unknown {
            path.len()
        } else {
            record_end(layout, &path).unwrap_or(path.len())
        };
        let removed = &path[..cut];
        if !tree.remove(removed) {
            return None;
        }
        let field = field_path(layout, removed);
        if unknown {
            fixes.unknown(parent_path(&field));
        } else if is_entry(layout, removed) {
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

fn parent_path(field: &str) -> &str {
    field.rsplit_once('.').map_or("", |(parent, _)| parent)
}

/// The files whose fixes this run already logged: one line per file per run.
static LOGGED: Mutex<BTreeSet<(FileKind, Option<String>)>> = Mutex::new(BTreeSet::new());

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
    let fields = fixes.fields.iter().cloned().collect::<Vec<_>>().join(",");
    let mut line = vec![("file", file.as_str())];
    if let Some(id) = vault {
        line.push(("id", id));
    }
    line.extend([
        ("unknown", unknown.as_str()),
        ("fixed", fixed.as_str()),
        ("dropped", dropped.as_str()),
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
        const FILE: FileKind = FileKind::Settings;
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
    fn format_version_missing_or_up_to_this_upriv_s_reads_and_above_is_too_new() {
        let parse = |text: &str| parse_toml::<Settings>(text, None);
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
                file: FileKind::Settings,
                format_version: 2
            })
        ));
        for text in [
            "format_version = 0\n",
            "format_version = \"x\"\n",
            "format_version = 1.5\n",
            "format_version = -1\n",
        ] {
            assert!(matches!(parse(text), Ok(FileRead::Unparsed(_))), "{text}");
        }
    }

    #[test]
    fn empty_or_only_comments_is_missing_and_broken_text_is_unparsed() {
        for text in ["", "\n", "# only a comment\n"] {
            assert!(matches!(
                parse_toml::<Settings>(text, None),
                Ok(FileRead::Missing)
            ));
        }
        assert!(matches!(
            parse_toml::<Settings>("[ui\n", None),
            Ok(FileRead::Unparsed(_))
        ));
        assert!(matches!(
            parse_json_object(" {} ", FileKind::State, 1),
            Ok(FileRead::Missing)
        ));
        assert!(matches!(
            parse_json_object("[]", FileKind::State, 1),
            Ok(FileRead::Unparsed(_))
        ));
        assert!(matches!(
            parse_json_object("{\"format_version\":3}", FileKind::State, 1),
            Err(UprivError::FileTooNew {
                file: FileKind::State,
                format_version: 3
            })
        ));
    }

    #[test]
    fn a_read_leaves_the_file_as_it_was() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("settings.toml");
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
        let path = tmp.path().join("settings.toml");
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
        let text = settings_file_text("# Title.", 1, "[ui]\nflag = true\n");
        assert!(text.starts_with("# Title.\n# Written by Upriv."), "{text}");
        assert!(text.contains("\nformat_version = 1\n\n[ui]\n"), "{text}");
        let parsed: toml::Table = toml::from_str(&text).unwrap();
        assert_eq!(parsed["format_version"].as_integer(), Some(1));
    }

    #[test]
    fn a_file_another_read_moved_aside_first_is_missing_and_one_that_stays_fails() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("settings.toml");
        let unparsed = || FileRead::<Settings>::Unparsed("[ui\n".into());
        assert!(matches!(
            settle(unparsed(), &path, FileKind::Settings, None),
            Ok(None)
        ));

        crate::host_fs::create_dir_all(&path).unwrap();
        assert!(settle(unparsed(), &path, FileKind::Settings, None).is_err());
        assert!(path.is_dir(), "what cannot be moved aside stays");
    }
}
