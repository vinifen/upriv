//! `.upriv/state.json` — volatile open-session records (never `persistence.json`).
//!
//! Plaintext records are the durable part. A folder's record stays until the
//! folder is wiped, so a crash or a failed wipe keeps the vault in recovery.
//! An export's record stays until its unfinished file is gone, and a create's
//! until the new vault is complete or removed, so a later launch can clear what
//! a crash left (`vault::sweep_unfinished`).
//!
//! Each record is read on its own, so one that does not read stops only what
//! it names: a plain-text record that does not read is kept as the file holds
//! it, and its vault does not unlock until the person forgets it; any other
//! record that does not read is never acted on and leaves at the next write.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Mutex;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::calls::CallLock;
use crate::device::{this_device, DeviceSystem};
use crate::error::{Result, UprivError};
use crate::folder_list::folder_file::folder_id;
use crate::lockfile::VaultLock;
use crate::paths::{self, DataFolder};
use crate::settings::tolerant::{
    log_fixes, read_json_object, read_record, record_file_text, settle, FileKind, FileRead, Fixes,
};

/// The layout of `state.json` this Upriv writes, and the highest it reads.
pub(crate) const STATE_FORMAT_VERSION: u32 = 1;

#[derive(Debug, Clone, Default, Serialize)]
pub struct RuntimeState {
    pub vaults: BTreeMap<String, RuntimeVaultEntry>,
    /// Files a job writes outside the vault, not known to have ended.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unfinished_files: Vec<UnfinishedFileRecord>,
    /// New vaults whose create or store copy has not finished.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unfinished_creates: Vec<UnfinishedCreateRecord>,
}

/// A vault's session as `state.json` last recorded it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordedSession {
    /// Open, or recorded as open and never closed: Upriv ended without
    /// locking the vault. A session that does not read counts as open.
    #[default]
    Open,
    Closed,
}

#[derive(Debug, Clone, Default)]
pub struct RuntimeVaultEntry {
    pub session: RecordedSession,
    pub mount_point: Option<String>,
    /// The device that recorded `mount_point` ([`crate::device::ThisDevice::record_key`]).
    pub mount_device: Option<String>,
    pub mount_folder_id: Option<String>,
    /// Plaintext folders this vault wrote, at most one per computer.
    pub plain: Vec<PlainRecord>,
    /// Plain-text records that do not read, as the file holds them. They stay
    /// until the person forgets them, and the vault does not unlock meanwhile:
    /// nothing tells where their folders are.
    pub unreadable_plain: Vec<Value>,
}

impl RuntimeState {
    /// True while a record names the plain-text folder of the session `token`.
    pub(crate) fn records_plain(&self, token: &str) -> bool {
        let mut records = self.vaults.values().flat_map(|entry| &entry.plain);
        records.any(|record| record.token == token)
    }
}

impl RuntimeVaultEntry {
    fn with_session(session: RecordedSession) -> Self {
        Self {
            session,
            ..Self::default()
        }
    }

    /// True while a plain-text record, read or not, keeps the entry.
    fn holds_plain(&self) -> bool {
        !self.plain.is_empty() || !self.unreadable_plain.is_empty()
    }
}

impl Serialize for RuntimeVaultEntry {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        struct Entry<'a> {
            session: RecordedSession,
            #[serde(skip_serializing_if = "Option::is_none")]
            mount_point: Option<&'a String>,
            #[serde(skip_serializing_if = "Option::is_none")]
            mount_device: Option<&'a String>,
            #[serde(skip_serializing_if = "Option::is_none")]
            mount_folder_id: Option<&'a String>,
            #[serde(skip_serializing_if = "Vec::is_empty")]
            plain: Vec<Value>,
        }
        let mut plain = Vec::with_capacity(self.plain.len() + self.unreadable_plain.len());
        for record in &self.plain {
            plain.push(serde_json::to_value(record).map_err(serde::ser::Error::custom)?);
        }
        plain.extend(self.unreadable_plain.iter().cloned());
        Entry {
            session: self.session,
            mount_point: self.mount_point.as_ref(),
            mount_device: self.mount_device.as_ref(),
            mount_folder_id: self.mount_folder_id.as_ref(),
            plain,
        }
        .serialize(serializer)
    }
}

/// A plaintext folder a vault wrote on some device.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PlainRecord {
    /// The device that wrote the folder ([`crate::device::ThisDevice::record_key`]).
    pub device: String,
    /// That device's system, so a message can name the device (its system and
    /// the start of its ID) after its folder lists are gone. One that does not
    /// read is this device's.
    #[serde(default = "DeviceSystem::current")]
    pub system: DeviceSystem,
    /// Relative to the data folder (`/` separators) when [`Self::in_data_folder`],
    /// so a data folder on a removable drive still finds it under another mount.
    pub path: String,
    pub in_data_folder: bool,
    /// The ID in the `.upriv-folder.toml` of the `upriv-unlocked` the
    /// folder is in: it proves which drive the folder is on.
    pub folder_id: String,
    /// Also in the folder's marker. A folder without this token is never wiped.
    pub token: String,
    /// UTC time the folder was made (RFC 3339). Empty when it does not read.
    #[serde(default)]
    pub created_at: String,
}

/// The job that writes an unfinished file.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum UnfinishedWork {
    /// A `.zip` of `store/` or a `.7z` with a password.
    VaultExport,
    /// A plain-text `.zip` or a `.7z` with no password: readable vault files,
    /// overwritten before removal.
    PlainExport,
    BackupExport,
    DataFolderExport,
}

/// What the file system says of an open file and of the folder it is in, as
/// `[device, index, created]` each, kept to tell that file later from another
/// at the same path ([`same_object`]). A file in a storage-access folder has
/// no folder numbers.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PartialIdentity {
    file: [u64; 3],
    parent: [u64; 3],
}

impl PartialIdentity {
    fn created(meta: &std::fs::Metadata) -> u64 {
        meta.created()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |t| t.as_nanos() as u64)
    }
    #[cfg(unix)]
    fn local(meta: &std::fs::Metadata) -> [u64; 3] {
        use std::os::unix::fs::MetadataExt;
        [meta.dev(), meta.ino(), Self::created(meta)]
    }
    pub(crate) fn parent_of(path: &Path) -> std::io::Result<[u64; 3]> {
        use std::io::ErrorKind;
        let parent = path.parent().ok_or(ErrorKind::InvalidInput)?;
        if crate::host_fs::is_bridge_path(path) {
            return Ok([0; 3]);
        }
        let meta = std::fs::symlink_metadata(parent)?;
        if !meta.is_dir() {
            return Err(ErrorKind::InvalidInput.into());
        }
        #[cfg(unix)]
        {
            Ok(Self::local(&meta))
        }
        #[cfg(windows)]
        {
            let directory = crate::host_fs::windows_open_attributes(parent)?;
            let dir = crate::host_fs::windows_file_info(&directory)?;
            Ok([
                dir.volume_serial.into(),
                dir.index,
                Self::created(&directory.metadata()?),
            ])
        }
    }

    pub(crate) fn capture(path: &Path, file: &crate::host_fs::File) -> std::io::Result<Self> {
        Self::in_parent(Self::parent_of(path)?, file)
    }

    pub(crate) fn in_parent(
        parent: [u64; 3],
        file: &crate::host_fs::File,
    ) -> std::io::Result<Self> {
        let meta = file.metadata()?;
        if file.has_other_links()? || !meta.is_file() {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        #[cfg(unix)]
        let identity = Self::local(&meta);
        #[cfg(windows)]
        let identity = {
            let info = file.windows_info()?;
            [info.volume_serial.into(), info.index, Self::created(&meta)]
        };
        Ok(Self {
            file: identity,
            parent,
        })
    }

    /// The file is gone: its folder is the one it was written in, and holds
    /// nothing at `path`. Only a folder's creation time proves it: the top of
    /// every FAT drive has none and the same index, so another drive at that
    /// path would read as the folder the file was never in.
    pub(crate) fn absent(&self, path: &Path) -> bool {
        let created = |folder: [u64; 3]| folder[2];
        let same_folder = || {
            created(self.parent) != 0
                && Self::parent_of(path).is_ok_and(|parent| created(parent) == created(self.parent))
        };
        same_folder()
            && std::fs::symlink_metadata(path)
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
            && same_folder()
    }

    // Android SAF can expose different device IDs for read-only and read-write
    // descriptors of the same document. Match the mode used by CreateNew.
    pub(crate) fn identity_mode(path: &Path) -> paths::NofollowMode {
        if crate::host_fs::is_bridge_path(path) {
            paths::NofollowMode::ReadWrite
        } else {
            paths::NofollowMode::Read
        }
    }

    /// The file at `path` is still this one.
    pub(crate) fn matches(&self, path: &Path) -> bool {
        paths::open_nofollow(path, Self::identity_mode(path))
            .is_ok_and(|file| self.is_of(path, &file))
    }

    /// `file`, open at `path`, is this one, in the folder it was written in:
    /// two files made in the same instant have one creation time, and so has a
    /// copy that kept it. A folder with no numbers of its own tells nothing: a
    /// storage-access one, or the top of a drive on some systems.
    fn is_of(&self, path: &Path, file: &crate::host_fs::File) -> bool {
        let [_, index, created] = self.parent;
        Self::capture(path, file).is_ok_and(|found| {
            same_object(found.file, self.file)
                && ((index, created) == (0, 0) || same_folder(found.parent, self.parent))
        })
    }
}

/// Two readings of `[device, index, created]` at one path name the same file
/// or folder. When it was created decides: a drive connected again gets
/// another device number, and FAT and exFAT number a file anew whenever the
/// system reads it from the drive again. Where the file system keeps no
/// creation time, the index does, which such a file system keeps for good.
///
/// Windows gives a file made under a name that was free for only some seconds
/// the creation time of the one that had it. On NTFS the index, which never
/// changes, tells the two apart.
fn same_object(a: [u64; 3], b: [u64; 3]) -> bool {
    /// How often its place was used is in the last two bytes of an NTFS index,
    /// from 1 on. The indexes of FAT and exFAT stay below.
    const NTFS_INDEX: u64 = 1 << 48;
    let ([_, a_index, a_created], [_, b_index, b_created]) = (a, b);
    if cfg!(windows) && a_index.min(b_index) >= NTFS_INDEX && a_index != b_index {
        false
    } else if a_created != 0 && b_created != 0 {
        a_created == b_created
    } else {
        a_index == b_index && a_index != 0
    }
}

/// Two readings of `[device, index, created]` of a file's folder name the same
/// one when either number says so: on Linux, exFAT gives a folder another
/// creation time whenever a file in it is renamed, and another index whenever
/// its drive is connected.
fn same_folder(a: [u64; 3], b: [u64; 3]) -> bool {
    let equal = |i: usize| a[i] == b[i] && a[i] != 0;
    equal(1) || equal(2)
}

/// A file a job writes outside the vault, recorded before its first byte.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct UnfinishedFileRecord {
    pub work: UnfinishedWork,
    pub operation: String,
    pub identity: Option<PartialIdentity>,
    /// The device that wrote the file ([`crate::device::ThisDevice::record_key`]).
    pub device: String,
    /// The `.upriv-part` file.
    pub path: String,
    /// The `content://` tree the file went through on a phone, where `path`
    /// exists only while that tree is mounted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tree: Option<String>,
    /// The job writing it. A record whose job still runs is not a leftover.
    pub job: String,
}

/// A vault whose create or store copy has not finished.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct UnfinishedCreateRecord {
    pub vault_id: String,
    /// The device that started the create or store copy
    /// ([`crate::device::ThisDevice::record_key`]).
    pub device: String,
    /// Also written to the vault folder's creating marker. A vault without a
    /// matching marker is never deleted by the launch sweep.
    pub token: String,
}

/// A record that reads only when every value it acts on holds something.
trait Record: DeserializeOwned {
    fn holds_what_it_needs(&self) -> bool;
}

impl Record for PlainRecord {
    fn holds_what_it_needs(&self) -> bool {
        [&self.device, &self.path, &self.folder_id, &self.token]
            .iter()
            .all(|value| !value.is_empty())
    }
}

impl Record for UnfinishedFileRecord {
    fn holds_what_it_needs(&self) -> bool {
        [&self.device, &self.path, &self.job, &self.operation]
            .iter()
            .all(|value| !value.is_empty())
    }
}

impl Record for UnfinishedCreateRecord {
    fn holds_what_it_needs(&self) -> bool {
        [&self.vault_id, &self.device, &self.token]
            .iter()
            .all(|value| !value.is_empty())
    }
}

/// `value` read as one record at `at`, its fixes counted only when it reads.
fn read_one<T: Record>(value: Value, at: &str, fixes: &mut Fixes) -> Option<T> {
    let mut own = Fixes::default();
    let record = read_record::<T>(value, at, &mut own).filter(T::holds_what_it_needs)?;
    fixes.absorb(own);
    Some(record)
}

/// A vault entry's own values, without its plain-text records.
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct EntryValues {
    session: RecordedSession,
    mount_point: Option<String>,
    mount_device: Option<String>,
    mount_folder_id: Option<String>,
}

/// One `vaults.<id>` entry. One that is no object, or whose `plain` is no
/// list, counts as one plain-text record that does not read.
fn read_entry(value: Value, fixes: &mut Fixes) -> RuntimeVaultEntry {
    let Value::Object(mut object) = value else {
        return RuntimeVaultEntry {
            unreadable_plain: vec![value],
            ..RuntimeVaultEntry::default()
        };
    };
    let plain = object.remove("plain");
    let values: EntryValues =
        read_record(Value::Object(object), "vaults.*", fixes).unwrap_or_default();
    let mut entry = RuntimeVaultEntry {
        session: values.session,
        mount_point: values.mount_point,
        mount_device: values.mount_device,
        mount_folder_id: values.mount_folder_id,
        ..RuntimeVaultEntry::default()
    };
    match plain {
        None => {}
        Some(Value::Array(records)) => {
            for value in records {
                match read_one::<PlainRecord>(value.clone(), "vaults.*.plain.*", fixes) {
                    Some(record) => entry.plain.push(record),
                    None => entry.unreadable_plain.push(value),
                }
            }
        }
        Some(other) => entry.unreadable_plain.push(other),
    }
    entry
}

/// The records of a list that read. Those that do not are left out, logged,
/// and said once: nothing acts on them, and the next write drops them.
fn read_list<T: Record>(
    value: Option<Value>,
    at: &str,
    kind: &'static str,
    fixes: &mut Fixes,
) -> Option<Vec<T>> {
    let items = match value {
        None => return Some(Vec::new()),
        Some(Value::Array(items)) => items,
        Some(_) => return None,
    };
    let mut records = Vec::with_capacity(items.len());
    for item in items {
        match read_one::<T>(item, at, fixes) {
            Some(record) => records.push(record),
            None => note_unreadable_record(kind),
        }
    }
    Some(records)
}

static LOGGED: Mutex<BTreeSet<&'static str>> = Mutex::new(BTreeSet::new());

pub(crate) fn clear_logged() {
    crate::session::lock_table(&LOGGED).clear();
}

/// A record of unfinished work that does not read: logged once per run for
/// each kind, and said once in the UI.
fn note_unreadable_record(kind: &'static str) {
    if crate::session::lock_table(&LOGGED).insert(kind) {
        crate::logging::log_event(
            crate::logging::LogLevel::Warn,
            "state_record_unreadable",
            &[("kind", kind)],
        );
    }
    crate::settings::file_notices::note_record_unreadable();
}

/// The state `object` holds. `None` when it is not the shape of `state.json`:
/// `vaults` no object, or a list of records no list.
fn state_from(
    mut object: serde_json::Map<String, Value>,
    fixes: &mut Fixes,
) -> Option<RuntimeState> {
    let vaults = match object.remove("vaults") {
        None => BTreeMap::new(),
        Some(Value::Object(vaults)) => vaults
            .into_iter()
            .map(|(id, value)| (id, read_entry(value, fixes)))
            .collect(),
        Some(_) => return None,
    };
    let unfinished_files = read_list(
        object.remove("unfinished_files"),
        "unfinished_files.*",
        "files",
        fixes,
    )?;
    let unfinished_creates = read_list(
        object.remove("unfinished_creates"),
        "unfinished_creates.*",
        "creates",
        fixes,
    )?;
    for _ in object.keys() {
        fixes.unknown("");
    }
    Some(RuntimeState {
        vaults,
        unfinished_files,
        unfinished_creates,
    })
}

impl PlainRecord {
    /// The record of a folder this device writes now, at `path` (relative to
    /// the data folder when `in_data_folder`).
    pub(crate) fn written_here(
        path: String,
        in_data_folder: bool,
        token: String,
        folder_id: String,
    ) -> Self {
        let device = this_device();
        Self {
            device: device.record_key(),
            system: device.system,
            path,
            in_data_folder,
            folder_id,
            token,
            created_at: crate::time::utc_timestamp_iso_millis(),
        }
    }

    /// A folder inside the data folder is reachable from any device that has
    /// the data folder. Any other folder only from the device that wrote it.
    pub fn reachable_here(&self) -> bool {
        self.in_data_folder || self.device == this_device().record_key()
    }

    pub fn folder(&self, root: &DataFolder) -> Option<std::path::PathBuf> {
        if self.in_data_folder {
            if self
                .path
                .split('/')
                .any(|s| matches!(s, "" | "." | "..") || s.contains(['\\', ':']))
            {
                return None;
            }
            return Some(root.root().join(&self.path));
        }
        if paths::stored::marker(self.system, &self.path).is_some()
            && (!self.reachable_here() || self.system != DeviceSystem::current())
        {
            return None;
        }
        let path = if self.reachable_here() {
            paths::stored::expand_here(&self.path)?
        } else {
            self.path.clone()
        };
        let path = Path::new(&path);
        (path.is_absolute()
            && !path
                .components()
                .any(|c| c == std::path::Component::ParentDir))
        .then(|| crate::host_fs::exact_path(path))
    }

    pub(crate) fn shown(&self, root: &DataFolder) -> String {
        self.folder(root)
            .map_or_else(|| self.path.clone(), |p| crate::host_fs::path_text(&p))
    }
}

impl UnfinishedFileRecord {
    pub(crate) fn matches_file(&self, path: &Path, file: &crate::host_fs::File) -> bool {
        self.identity
            .as_ref()
            .is_some_and(|id| id.is_of(path, file))
    }
    /// A picked folder only proves ownership during this export.
    pub(crate) fn plain_tree_export(&self) -> bool {
        self.work == UnfinishedWork::PlainExport && self.tree.is_some()
    }

    pub(crate) fn owns(&self, path: &Path) -> bool {
        self.identity.as_ref().is_some_and(|id| id.matches(path))
    }

    /// The record of a file this device starts writing now.
    pub(crate) fn written_here(
        work: UnfinishedWork,
        path: String,
        tree: Option<String>,
        job: String,
    ) -> Self {
        Self {
            operation: uuid::Uuid::new_v4().simple().to_string(),
            identity: None,
            work,
            device: this_device().record_key(),
            path,
            tree,
            job,
        }
    }
}

/// Read without invoking quarantine or repair. A malformed source must
/// stop a copy before reservation would change the live recovery records.
pub(crate) fn export_snapshot(root: &DataFolder) -> Result<Option<Vec<u8>>> {
    use crate::settings::tolerant::{parse_json_object, read_bytes};
    with_state_lock(|| {
        let path = root.state_path();
        let Some(bytes) = read_bytes(&path)? else {
            return Ok(None);
        };
        let mut fixes = Fixes::default();
        let parsed = parse_json_object(&bytes, FileKind::State, STATE_FORMAT_VERSION, &mut fixes);
        match crate::settings::too_new::note(&path, FileKind::State, STATE_FORMAT_VERSION, parsed)?
        {
            FileRead::Missing => Ok(None),
            FileRead::Read(object) => {
                if state_from(object, &mut fixes).is_none() || !fixes.is_empty() {
                    return Err(UprivError::DataFolderExportInvalidRecord);
                }
                Ok(Some(bytes))
            }
            FileRead::Unparsed(_) => Err(UprivError::DataFolderExportInvalidRecord),
        }
    })
}

/// Strictly read-only read of `.upriv/state.json`. Never quarantines, writes,
/// logs, or updates `too_new`. Returns `Err(FileTooNew)` when a newer Upriv
/// wrote it.
pub(crate) fn load_runtime_state_readonly(root: &DataFolder) -> Result<Option<RuntimeState>> {
    let path = root.state_path();
    match crate::settings::tolerant::read_json_object_readonly(
        &path,
        FileKind::State,
        STATE_FORMAT_VERSION,
        state_from,
    )? {
        FileRead::Read(state) => Ok(Some(state)),
        FileRead::Missing | FileRead::Unparsed(_) => Ok(None),
    }
}

/// `state.json` as this Upriv reads it. No file, or an empty one (a write
/// torn by a pulled drive), holds no record: the records are volatile. A file
/// that does not parse, or is not the shape of `state.json`, is quarantined
/// and read as empty; one that cannot be moved aside fails the read, so
/// nothing writes over its records.
pub fn load_runtime_state(root: &DataFolder) -> Result<RuntimeState> {
    with_state_lock(|| load_runtime_state_locked(root))
}

fn load_runtime_state_locked(root: &DataFolder) -> Result<RuntimeState> {
    let path = root.state_path();
    let read = || -> Result<_> {
        let (read, fixes) =
            read_json_object(&path, FileKind::State, STATE_FORMAT_VERSION, state_from)?;
        if matches!(read, FileRead::Read(_)) {
            log_fixes(FileKind::State, None, &fixes);
        }
        Ok(read)
    };
    Ok(settle(read()?, &path, FileKind::State, None, read)?.unwrap_or_default())
}

pub(crate) fn save_runtime_state(root: &DataFolder, state: &RuntimeState) -> Result<()> {
    let path = root.state_path();
    if let Some(parent) = path.parent() {
        crate::host_fs::create_dir_all_private(parent)?;
    }
    let mut stored = state.clone();
    let device = this_device().record_key();
    for entry in stored.vaults.values_mut() {
        if entry.mount_device.as_ref() == Some(&device) {
            if let Some(path) = entry.mount_point.as_mut() {
                *path = paths::stored::stored_here(path)?
            }
        }
        for record in &mut entry.plain {
            if !record.in_data_folder
                && record.device == device
                && record.system == DeviceSystem::current()
            {
                record.path = paths::stored::stored_here(&record.path)?;
            }
        }
    }
    for file in &mut stored.unfinished_files {
        if file.device == device {
            file.path = paths::stored::stored_here(&file.path)?
        }
    }
    let body = record_file_text(STATE_FORMAT_VERSION, &stored)?;
    let original = crate::settings::tolerant::read_bytes(&path)?;
    if let Some(bytes) = &original {
        let parsed = crate::settings::tolerant::parse_json_object(
            bytes,
            FileKind::State,
            STATE_FORMAT_VERSION,
            &mut Fixes::default(),
        );
        if matches!(
            crate::settings::too_new::note(&path, FileKind::State, STATE_FORMAT_VERSION, parsed)?,
            FileRead::Unparsed(_)
        ) {
            return Err(std::io::Error::from(std::io::ErrorKind::InvalidData).into());
        }
    }
    paths::write_if_unchanged(&path, original.as_deref(), &body)
}

/// One read-modify-write of `state.json` at a time in this process. The file
/// is replaced whole, so a writer that panicked left it whole too.
fn with_state_lock<T>(f: impl FnOnce() -> Result<T>) -> Result<T> {
    static STATE_IO: CallLock = CallLock::new();
    let _guard = STATE_IO.lock();
    f()
}

/// Record the session of `vault_id` as open, and its mount once it has one.
/// The caller holds the vault, so a mount already on record is of a session
/// that is over: it gives way, unless it is still mounted here
/// ([`UprivError::VaultBusy`]), since its record is what lets it go.
pub fn mark_session_open(
    root: &DataFolder,
    vault_id: &str,
    mount_point: Option<String>,
) -> Result<()> {
    with_state_lock(|| mark_session_open_locked(root, vault_id, mount_point))
}

fn mark_session_open_locked(
    root: &DataFolder,
    vault_id: &str,
    mount_point: Option<String>,
) -> Result<()> {
    let mut state = load_runtime_state_locked(root)?;
    let mut entry = state.vaults.remove(vault_id).unwrap_or_default();
    entry.session = RecordedSession::Open;
    if mount_point.is_some() {
        if mounted_on_this_device(&entry) {
            return Err(UprivError::VaultBusy);
        }
        entry.mount_folder_id = mount_point
            .as_deref()
            .map(|p| crate::host_fs::exact_path(Path::new(p)))
            .and_then(|point| point.parent().map(Path::to_path_buf))
            .map(|upriv_folder| match folder_id(&upriv_folder) {
                Err(UprivError::FileTooNew { .. }) => Ok(None),
                read => read,
            })
            .transpose()?
            .flatten();
        entry.mount_device = mount_point.as_ref().map(|_| this_device().record_key());
        entry.mount_point = mount_point;
    }
    state.vaults.insert(vault_id.to_string(), entry);
    save_runtime_state(root, &state)
}

/// Record the session of `vault_id` as closed: its close sealed the store, its
/// unlock did not finish, or a change of the closed vault sealed what an
/// earlier session left. Its plaintext records and a mount still to release
/// stay.
pub fn mark_session_closed(root: &DataFolder, vault_id: &str) -> Result<()> {
    with_state_lock(|| mark_session_closed_locked(root, vault_id))
}

/// True while the mount `entry` records is still mounted on this device.
fn mounted_on_this_device(entry: &RuntimeVaultEntry) -> bool {
    entry.mount_device.as_deref() == Some(this_device().record_key().as_str())
        && entry
            .mount_point
            .as_deref()
            .and_then(paths::stored::expand_here)
            .is_some_and(|point| crate::mount::is_mounted(Path::new(&point)))
}

/// Return `entry.mount_point` only when it belongs to this device and sits
/// directly inside an `upriv-unlocked` that carries a valid folder ID file, so
/// a synced or tampered `state.json` cannot point `force_unmount` /
/// `remove_dir` at an arbitrary directory.
///
/// Never calls `stat` on the leaf path itself: a dead FUSE mount returns
/// `ENOTCONN` from `stat`.
fn mount_leaf_on_this_device(entry: &RuntimeVaultEntry) -> Option<std::path::PathBuf> {
    let mount = entry.mount_point.as_deref()?;
    if entry.mount_device.as_deref() != Some(this_device().record_key().as_str()) {
        return None;
    }
    let path = crate::host_fs::exact_path(Path::new(&paths::stored::expand_here(mount)?));
    if !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
        || !matches!(
            path.components().next_back(),
            Some(std::path::Component::Normal(_))
        )
    {
        return None;
    }
    let parent = path.parent()?;
    if !crate::folder_list::names_folder(parent, crate::folder_list::UNLOCKED_FOLDER_NAME) {
        return None;
    }
    if !crate::host_fs::symlink_metadata(parent)
        .is_ok_and(|meta| !meta.file_type().is_symlink() && meta.is_dir())
    {
        return None;
    }
    if folder_id(parent).ok()?? != *entry.mount_folder_id.as_ref()? {
        return None;
    }
    Some(path)
}

/// Unmount and remove the mount directory recorded for `vault_id`.
///
/// Keep the record until the original `upriv-unlocked` has been identified and
/// detach succeeded. Another session may use the file manager meanwhile.
pub fn release_recorded_mount(root: &DataFolder, vault_id: &str) {
    if let Ok(state) = load_runtime_state(root) {
        if let Some(entry) = state.vaults.get(vault_id) {
            let _ = release_mount(root, vault_id, entry);
        }
    }
}

fn release_mount(root: &DataFolder, id: &str, record: &RuntimeVaultEntry) -> Result<bool> {
    let Some(path) = mount_leaf_on_this_device(record) else {
        return Ok(false);
    };
    // While another Upriv shows a vault there, this one's mount is gone, and
    // the folder is that vault's.
    if !crate::mount::is_served(&path) {
        if crate::mount::force_unmount(&path).is_err() {
            return Ok(false);
        }
        crate::mount::purge_folder_thumbnails(&path);
        crate::vault::purge_recent_async(&path);
        if let Err(e) = crate::host_fs::remove_dir(&path) {
            if e.kind() != std::io::ErrorKind::NotFound {
                return Ok(false);
            }
        }
    }
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        let Some(entry) = state.vaults.get_mut(id) else {
            return Ok(false);
        };
        if entry.mount_point != record.mount_point
            || entry.mount_device != record.mount_device
            || entry.mount_folder_id != record.mount_folder_id
        {
            return Ok(false);
        }
        entry.mount_point = None;
        entry.mount_device = None;
        entry.mount_folder_id = None;
        if entry.session == RecordedSession::Closed && !entry.holds_plain() {
            state.vaults.remove(id);
        }
        save_runtime_state(root, &state)?;
        Ok(true)
    })
}

fn mark_session_closed_locked(root: &DataFolder, vault_id: &str) -> Result<()> {
    let mut state = load_runtime_state_locked(root)?;
    match state.vaults.get_mut(vault_id) {
        None => return Ok(()),
        Some(entry) if entry.holds_plain() || entry.mount_point.is_some() => {
            entry.session = RecordedSession::Closed;
        }
        Some(_) => {
            state.vaults.remove(vault_id);
        }
    }
    save_runtime_state(root, &state)
}

/// Record a plaintext folder before any of it is written. The vault's session
/// must already be recorded as open.
pub(crate) fn add_plain_record(
    root: &DataFolder,
    vault_id: &str,
    record: PlainRecord,
) -> Result<()> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        let entry = state
            .vaults
            .get_mut(vault_id)
            .ok_or_else(|| UprivError::VaultNotOpen(vault_id.to_string()))?;
        entry.plain.retain(|item| item.token != record.token);
        entry.plain.push(record);
        save_runtime_state(root, &state)
    })
}

/// Record a plaintext folder found on disk without a record, for a vault
/// that is not open. Its entry is made when missing. False, and nothing
/// changes, when a vault already has that folder on record.
pub(crate) fn adopt_plain_record(
    root: &DataFolder,
    vault_id: &str,
    record: PlainRecord,
) -> Result<bool> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        if state.records_plain(&record.token) {
            return Ok(false);
        }
        let entry = state
            .vaults
            .entry(vault_id.to_string())
            .or_insert_with(|| RuntimeVaultEntry::with_session(RecordedSession::Closed));
        entry.plain.push(record);
        save_runtime_state(root, &state)?;
        Ok(true)
    })
}

/// Forget one plaintext folder after it was wiped. An entry with no session
/// and no other folder goes away.
pub(crate) fn remove_plain_record(root: &DataFolder, vault_id: &str, token: &str) -> Result<()> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        let Some(entry) = state.vaults.get_mut(vault_id) else {
            return Ok(());
        };
        entry.plain.retain(|item| item.token != token);
        if !entry.holds_plain()
            && entry.mount_point.is_none()
            && entry.session != RecordedSession::Open
        {
            state.vaults.remove(vault_id);
        }
        save_runtime_state(root, &state)
    })
}

/// Forget every plain-text record of `vault_id` that does not read. Those
/// that read stay. An entry with no session and no other folder goes away.
pub(crate) fn remove_unreadable_plain_records(root: &DataFolder, vault_id: &str) -> Result<()> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        let Some(entry) = state.vaults.get_mut(vault_id) else {
            return Ok(());
        };
        if entry.unreadable_plain.is_empty() {
            return Ok(());
        }
        entry.unreadable_plain.clear();
        if !entry.holds_plain()
            && entry.mount_point.is_none()
            && entry.session != RecordedSession::Open
        {
            state.vaults.remove(vault_id);
        }
        save_runtime_state(root, &state)
    })
}

/// True while `vault_id` has a plain-text record that does not read.
pub(crate) fn has_unreadable_plain_record(root: &DataFolder, vault_id: &str) -> Result<bool> {
    Ok(load_runtime_state(root)?
        .vaults
        .get(vault_id)
        .is_some_and(|entry| !entry.unreadable_plain.is_empty()))
}

/// [`UprivError::PlainRecordUnreadable`] while `vault_id` has a plain-text
/// record that does not read: no device can tell where that folder is.
pub(crate) fn refuse_unreadable_plain_record(root: &DataFolder, vault_id: &str) -> Result<()> {
    if has_unreadable_plain_record(root, vault_id)? {
        return Err(UprivError::PlainRecordUnreadable(vault_id.to_string()));
    }
    Ok(())
}

/// The record `token` of `vault_id` becomes this device's: its folder was
/// found here with its marker.
pub(crate) fn follow_plain_record(root: &DataFolder, vault_id: &str, token: &str) -> Result<()> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        let Some(entry) = state.vaults.get_mut(vault_id) else {
            return Ok(());
        };
        let device = this_device();
        for record in entry
            .plain
            .iter_mut()
            .filter(|record| record.token == token)
        {
            record.device = device.record_key();
            record.system = device.system;
        }
        save_runtime_state(root, &state)
    })
}

/// Plaintext folders recorded for `vault_id`, from every computer.
pub(crate) fn plain_records(root: &DataFolder, vault_id: &str) -> Result<Vec<PlainRecord>> {
    Ok(load_runtime_state(root)?
        .vaults
        .remove(vault_id)
        .map(|entry| entry.plain)
        .unwrap_or_default())
}

/// The plaintext folder this device can reach, if one is recorded.
pub(crate) fn reachable_plain_record(
    root: &DataFolder,
    vault_id: &str,
) -> Result<Option<PlainRecord>> {
    Ok(plain_records(root, vault_id)?
        .into_iter()
        .find(PlainRecord::reachable_here))
}

/// Record a file before any of it is written.
pub(crate) fn add_unfinished_file(root: &DataFolder, record: UnfinishedFileRecord) -> Result<()> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        state.unfinished_files.push(record);
        save_runtime_state(root, &state)
    })
}

/// Forget a file once it is gone or complete.
pub(crate) fn remove_unfinished_file(
    root: &DataFolder,
    record: &UnfinishedFileRecord,
) -> Result<()> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        let before = state.unfinished_files.len();
        state
            .unfinished_files
            .retain(|item| item.device != record.device || item.operation != record.operation);
        if state.unfinished_files.len() != before {
            save_runtime_state(root, &state)?;
        }
        Ok(())
    })
}

/// Unfinished files this device recorded.
pub(crate) fn unfinished_files_here(root: &DataFolder) -> Result<Vec<UnfinishedFileRecord>> {
    let here = this_device().record_key();
    let mut records = load_runtime_state(root)?.unfinished_files;
    records.retain(|record| record.device == here);
    Ok(records)
}

/// Record a new vault before a create or store copy fills its folder.
pub(crate) fn add_unfinished_create(root: &DataFolder, vault_id: &str, token: &str) -> Result<()> {
    let record = UnfinishedCreateRecord {
        vault_id: vault_id.to_string(),
        device: this_device().record_key(),
        token: token.to_string(),
    };
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        state
            .unfinished_creates
            .retain(|existing| existing.vault_id != vault_id);
        state.unfinished_creates.push(record.clone());
        save_runtime_state(root, &state)
    })
}

/// Forget a create once its vault is complete or removed.
pub(crate) fn remove_unfinished_create(root: &DataFolder, vault_id: &str) -> Result<()> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        let before = state.unfinished_creates.len();
        state
            .unfinished_creates
            .retain(|record| record.vault_id != vault_id);
        if state.unfinished_creates.len() != before {
            save_runtime_state(root, &state)?;
        }
        Ok(())
    })
}

/// Unfinished creates and store copies this device recorded.
pub(crate) fn unfinished_creates_here(root: &DataFolder) -> Result<Vec<UnfinishedCreateRecord>> {
    let here = this_device().record_key();
    let mut records = load_runtime_state(root)?.unfinished_creates;
    records.retain(|record| record.device == here);
    Ok(records)
}

/// The creating token recorded for `vault_id`, when a create or store copy has
/// not finished. A `state.json` that does not read holds no record.
pub(crate) fn unfinished_create_token(root: &DataFolder, vault_id: &str) -> Option<String> {
    load_runtime_state(root).ok().and_then(|state| {
        state
            .unfinished_creates
            .into_iter()
            .find(|record| record.vault_id == vault_id)
            .map(|record| record.token)
    })
}

/// Drop every record of a deleted vault.
pub(crate) fn forget_vault(root: &DataFolder, vault_id: &str) -> Result<()> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        if state.vaults.remove(vault_id).is_some() {
            save_runtime_state(root, &state)?;
        }
        Ok(())
    })
}

/// Carry the entry of the vault `from` over to `to`, the id its folder took:
/// how its last session ended, its mount, and the readable files it left. The
/// readable files on record under `to`, of a vault that is gone from the data
/// folder, stay on record there too. Returns what an undo needs, `None` when
/// `from` had no entry. After an error both entries are as they were.
pub(crate) fn move_vault_records(
    root: &DataFolder,
    from: &str,
    to: &str,
) -> Result<Option<MovedRecords>> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        let prior = state.clone();
        let Some(mut entry) = state.vaults.remove(from) else {
            return Ok(None);
        };
        let there = state.vaults.remove(to);
        let moved = MovedRecords([
            (from.to_string(), Some(entry.clone())),
            (to.to_string(), there.clone()),
        ]);
        if let Some(there) = there {
            entry.plain.extend(there.plain);
            entry.unreadable_plain.extend(there.unreadable_plain);
        }
        state.vaults.insert(to.to_string(), entry);
        save_runtime_state(root, &state).inspect_err(|_| {
            // A write whose flush failed is in place: the entries go back.
            let _ = save_runtime_state(root, &prior);
        })?;
        Ok(Some(moved))
    })
}

/// The entries of the two ids of a [`move_vault_records`], as they were.
pub(crate) struct MovedRecords([(String, Option<RuntimeVaultEntry>); 2]);

impl MovedRecords {
    pub(crate) fn undo(self, root: &DataFolder) -> Result<()> {
        with_state_lock(|| {
            let mut state = load_runtime_state_locked(root)?;
            for (id, entry) in self.0 {
                match entry {
                    Some(entry) => state.vaults.insert(id, entry),
                    None => state.vaults.remove(&id),
                };
            }
            save_runtime_state(root, &state)
        })
    }
}

/// True when this process holds the session or a live lock still owns the vault.
pub(crate) fn vault_is_live(root: &DataFolder, id: &str) -> bool {
    if let Ok(dir) = root.vault_dir(id) {
        if crate::session::is_vault_open_at(&dir) {
            return true;
        }
    }
    match root.runtime_lock_path(id) {
        Ok(lock_path) => crate::lockfile::lock_held_by_live_process(&lock_path),
        Err(_) => false,
    }
}

/// True while another process holds the lock of the vault `id`: with one
/// Upriv running, the core of an app that went away, still closing that
/// vault. An id with no lock path has no holder.
pub(crate) fn vault_held_elsewhere(root: &DataFolder, id: &str) -> bool {
    root.runtime_lock_path(id)
        .is_ok_and(|lock_path| crate::lockfile::lock_held_elsewhere(&lock_path))
}

/// Hold the lock of the vault `id` while work on its folder runs, so another
/// Upriv neither opens it nor works on it before the work ends
/// ([`crate::lockfile::hold_vault_lock`]). [`UprivError::VaultOpenElsewhere`]
/// while one has it: the previous app may still be closing it.
pub(crate) fn hold_vault(root: &DataFolder, id: &str) -> Result<Option<VaultLock>> {
    crate::lockfile::hold_vault_lock(root.runtime_lock_path(id)?)
}

pub fn sweep_stale_mount_leaves(root: &DataFolder) -> Result<Vec<String>> {
    let state = load_runtime_state(root)?;
    let mut swept = Vec::new();
    for (id, entry) in &state.vaults {
        if entry.mount_point.is_some()
            && !vault_is_live(root, id)
            && release_mount(root, id, entry)?
        {
            swept.push(id.clone());
        }
    }
    Ok(swept)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;
    use crate::test_support::data_folder_with;
    use crate::test_support::FAST_KDF;
    use crate::vault::{close_vault, create_vault, open_vault};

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

    /// A drive connected again gets another device number, and exFAT numbers
    /// its files anew; a file system with no creation time keeps its index.
    #[test]
    fn a_file_is_known_by_its_creation_time_or_else_by_its_index() {
        assert!(same_object([1, 10, 500], [2, 77, 500]));
        assert!(!same_object([1, 10, 500], [1, 10, 501]));
        assert!(same_object([1, 10, 0], [2, 10, 0]));
        assert!(same_object([1, 10, 0], [2, 10, 500]));
        assert!(!same_object([1, 10, 0], [1, 11, 0]));
        assert!(!same_object([1, 0, 0], [1, 0, 0]));
        let (first, second) = (0x0005_0000_0000_0721, 0x0001_0000_0000_0722);
        let of_one_name = same_object([1, first, 500], [1, second, 500]);
        assert_eq!(of_one_name, !cfg!(windows));
    }

    /// A rename in it changes the creation time of a folder on exFAT, and a
    /// drive connected again numbers its folders anew.
    #[test]
    fn a_folder_is_known_by_its_creation_time_or_by_its_index() {
        assert!(same_folder([1, 10, 500], [1, 10, 501]));
        assert!(same_folder([1, 10, 500], [2, 77, 500]));
        assert!(!same_folder([1, 10, 500], [1, 11, 501]));
        assert!(!same_folder([1, 0, 0], [1, 0, 0]));
    }

    /// The top of a FAT drive has no creation time and always the same index,
    /// so another drive at that path says nothing about the file.
    #[test]
    fn a_file_is_gone_only_from_a_folder_its_creation_time_proves() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("Notes.zip.upriv-part");
        let file = crate::host_fs::File::create(&path).unwrap();
        let mut proof = PartialIdentity::capture(&path, &file).unwrap();
        assert!(!proof.absent(&path));
        std::fs::remove_file(&path).unwrap();
        assert!(proof.absent(&path));
        proof.parent[2] = 0;
        assert!(!proof.absent(&path));
    }

    /// Files made in the same instant share a creation time: the folder tells
    /// a file of the same name in another folder apart.
    #[test]
    fn a_file_of_another_folder_is_never_the_one_reserved() {
        let tmp = tempfile::tempdir().unwrap();
        let made = |folder: &str| {
            let dir = tmp.path().join(folder);
            std::fs::create_dir(&dir).unwrap();
            let path = dir.join("Notes.zip.partial");
            let file = crate::host_fs::File::create(&path).unwrap();
            (PartialIdentity::capture(&path, &file).unwrap(), path)
        };
        let ((mut reserved, own), (other, other_path)) = (made("rotating"), made("saves"));
        assert!(reserved.matches(&own));
        reserved.file = other.file;
        reserved.parent[2] = other.parent[2] + 1;
        assert!(!reserved.matches(&other_path));
        reserved.parent[1] = other.parent[1];
        assert!(reserved.matches(&other_path));
        reserved.parent = [reserved.parent[0], 0, 0];
        assert!(reserved.matches(&other_path));
    }

    #[test]
    fn sweep_leaves_mount_dir_while_session_is_open() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let mount = root.root().join("live-mount");
        crate::host_fs::create_dir(&mount).unwrap();
        mark_session_open(&root, "notes", Some(mount.display().to_string())).unwrap();
        let swept = sweep_stale_mount_leaves(&root).unwrap();
        assert!(swept.is_empty());
        assert!(mount.host_is_dir());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn empty_state_file_reads_as_no_open_sessions() {
        let (_tmp, root) = data_folder_with(&[]);
        crate::host_fs::write(root.state_path(), b"").unwrap();
        assert!(load_runtime_state(&root).unwrap().vaults.is_empty());
        mark_session_open(&root, "notes", None).unwrap();
        assert!(load_runtime_state(&root)
            .unwrap()
            .vaults
            .contains_key("notes"));
    }

    #[test]
    fn corrupt_state_file_is_quarantined_and_does_not_block_vault_open() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        crate::host_fs::write(root.state_path(), b"{not json").unwrap();

        assert!(load_runtime_state(&root).unwrap().vaults.is_empty());
        let quarantined: Vec<_> = std::fs::read_dir(root.upriv_dir())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|n| n.starts_with("state.json.corrupt."))
            })
            .collect();
        assert_eq!(quarantined.len(), 1);
        assert_eq!(std::fs::read(quarantined[0].path()).unwrap(), b"{not json");

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn switching_folders_clears_the_unreadable_record_log() {
        let _turn = crate::session::lock_table(&crate::paths::ENV_LOCK);
        let tmp = tempfile::tempdir().unwrap();
        crate::vault::data_folder_entered(tmp.path());
        note_unreadable_record("test-kind");
        assert!(crate::session::lock_table(&LOGGED).contains("test-kind"));
        crate::vault::data_folder_entered(&tmp.path().join("other"));
        assert!(!crate::session::lock_table(&LOGGED).contains("test-kind"));
        crate::vault::forget_data_folder_in_use();
    }

    #[test]
    fn a_missing_or_invalid_version_reads_as_one_and_a_higher_one_is_too_new() {
        let (_tmp, root) = data_folder_with(&[]);
        crate::host_fs::write(
            root.state_path(),
            br#"{"vaults":{"notes":{"session":"closed"}}}"#,
        )
        .unwrap();
        assert!(load_runtime_state(&root)
            .unwrap()
            .vaults
            .contains_key("notes"));

        let newer = br#"{"format_version":2,"vaults":{}}"#;
        crate::host_fs::write(root.state_path(), newer).unwrap();
        assert!(matches!(
            load_runtime_state(&root),
            Err(UprivError::FileTooNew {
                file: FileKind::State,
                format_version: 2
            })
        ));
        assert!(matches!(
            save_runtime_state(&root, &RuntimeState::default()),
            Err(UprivError::FileTooNew { .. })
        ));
        assert_eq!(crate::host_fs::read(root.state_path()).unwrap(), newer);

        let text = br#"{"format_version":"x","vaults":{"notes":{"session":"closed"}}}"#;
        crate::host_fs::write(root.state_path(), text).unwrap();
        assert!(load_runtime_state(&root)
            .unwrap()
            .vaults
            .contains_key("notes"));
        assert_eq!(crate::host_fs::read(root.state_path()).unwrap(), text);
    }

    #[test]
    fn a_state_file_with_the_wrong_shape_is_quarantined() {
        let (_tmp, root) = data_folder_with(&[]);
        for body in [r#"{"vaults":[]}"#, r#"{"unfinished_files":{}}"#, "[1]"] {
            crate::host_fs::write(root.state_path(), body.as_bytes()).unwrap();
            assert!(
                load_runtime_state(&root).unwrap().vaults.is_empty(),
                "{body}"
            );
            assert!(!root.state_path().host_exists(), "{body}");
        }
    }

    #[test]
    fn a_state_file_round_trips_with_its_format_version_first() {
        let (_tmp, root) = data_folder_with(&[]);
        let record = PlainRecord::written_here(
            "upriv-unlocked/Notes".into(),
            true,
            "t1".into(),
            "f".repeat(32),
        );
        let mut state = RuntimeState::default();
        state.vaults.insert(
            "notes".into(),
            RuntimeVaultEntry {
                plain: vec![record.clone()],
                ..RuntimeVaultEntry::with_session(RecordedSession::Closed)
            },
        );
        state
            .unfinished_files
            .push(UnfinishedFileRecord::written_here(
                UnfinishedWork::PlainExport,
                "/x/Notes-plain-text.zip.upriv-part".into(),
                None,
                "job-1".into(),
            ));
        save_runtime_state(&root, &state).unwrap();
        let text = crate::host_fs::read_to_string(root.state_path()).unwrap();
        assert!(text.starts_with("{\n  \"format_version\": 1,"), "{text}");
        assert!(text.contains("\"created_at\""), "{text}");
        assert!(text.contains("\"folder_id\""), "{text}");

        let read = load_runtime_state(&root).unwrap();
        let entry = &read.vaults["notes"];
        assert_eq!(entry.session, RecordedSession::Closed);
        assert_eq!(entry.plain, [record]);
        assert!(entry.unreadable_plain.is_empty());
        assert_eq!(read.unfinished_files, state.unfinished_files);
    }

    #[test]
    fn each_record_reads_on_its_own_and_one_that_does_not_read_is_never_acted_on() {
        let (_tmp, root) = data_folder_with(&[]);
        let good = PlainRecord::written_here("/p".into(), false, "t1".into(), "f".repeat(32));
        let body = serde_json::json!({
            "format_version": 1,
            "later": true,
            "vaults": {
                "notes": {
                    "session": "half-open",
                    "mount_point": 7,
                    "future": 1,
                    "plain": [
                        serde_json::to_value(&good).unwrap(),
                        { "device": "d", "path": "/q", "in_data_folder": false, "token": "t2" },
                    ],
                },
                "taxes": 3,
                "photos": { "session": "closed", "plain": "here" },
            },
            "unfinished_files": [
                { "work": "plain_export", "device": "d", "path": "/x.upriv-part", "job": "j", "operation":"op", "extra": 1 },
                { "work": "a_new_work", "device": "d", "path": "/y.upriv-part", "job": "j" },
                { "work": "plain_export", "device": "d", "path": "", "job": "j" },
            ],
            "unfinished_creates": [
                { "vault_id": "new", "device": "d" },
            ],
        });
        crate::host_fs::write(root.state_path(), body.to_string().as_bytes()).unwrap();
        let before = crate::host_fs::read(root.state_path()).unwrap();

        let state = load_runtime_state(&root).unwrap();
        assert_eq!(
            crate::host_fs::read(root.state_path()).unwrap(),
            before,
            "a read writes nothing"
        );
        let notes = &state.vaults["notes"];
        assert_eq!(
            notes.session,
            RecordedSession::Open,
            "a session that does not read is open"
        );
        assert_eq!(notes.mount_point, None);
        assert_eq!(notes.plain, std::slice::from_ref(&good));
        assert_eq!(
            notes.unreadable_plain.len(),
            1,
            "the record without folder_id"
        );
        assert_eq!(
            state.vaults["taxes"].unreadable_plain,
            [serde_json::json!(3)]
        );
        assert_eq!(
            state.vaults["photos"].unreadable_plain,
            [serde_json::json!("here")]
        );
        assert_eq!(state.unfinished_files.len(), 1);
        assert_eq!(state.unfinished_files[0].path, "/x.upriv-part");
        assert!(state.unfinished_creates.is_empty());
        assert!(has_unreadable_plain_record(&root, "notes").unwrap());
        assert!(matches!(
            refuse_unreadable_plain_record(&root, "taxes"),
            Err(UprivError::PlainRecordUnreadable(_))
        ));

        // A write keeps every plain-text record, read or not, and drops the
        // other records that did not read.
        mark_session_closed(&root, "notes").unwrap();
        let after = load_runtime_state(&root).unwrap();
        assert_eq!(after.vaults["notes"].plain, [good]);
        assert_eq!(after.vaults["notes"].unreadable_plain.len(), 1);
        assert_eq!(
            after.vaults["taxes"].unreadable_plain,
            [serde_json::json!(3)]
        );
        assert_eq!(after.unfinished_files.len(), 1);
        let text = crate::host_fs::read_to_string(root.state_path()).unwrap();
        assert!(!text.contains("a_new_work"), "{text}");
        assert!(!text.contains("later"), "{text}");

        remove_unreadable_plain_records(&root, "notes").unwrap();
        remove_unreadable_plain_records(&root, "taxes").unwrap();
        let forgotten = load_runtime_state(&root).unwrap();
        assert_eq!(
            forgotten.vaults["notes"].plain.len(),
            1,
            "the record that reads stays"
        );
        assert!(forgotten.vaults["notes"].unreadable_plain.is_empty());
        let taxes = &forgotten.vaults["taxes"];
        assert!(!taxes.holds_plain());
        assert_eq!(
            taxes.session,
            RecordedSession::Open,
            "an entry that did not read was never closed"
        );
    }

    #[test]
    fn sweep_removes_mount_dir_when_session_and_lock_are_gone() {
        let (_tmp, root) = data_folder_with(&[]);
        let upriv_folder = root.root().join(crate::folder_list::UNLOCKED_FOLDER_NAME);
        crate::test_support::made_upriv_unlocked(&upriv_folder);
        let mount = upriv_folder.join("stale-mount");
        crate::host_fs::create_dir(&mount).unwrap();
        mark_session_open(&root, "notes", Some(mount.display().to_string())).unwrap();
        let swept = sweep_stale_mount_leaves(&root).unwrap();
        assert_eq!(swept, ["notes"]);
        assert!(!mount.host_exists());
    }

    #[test]
    fn sweep_refuses_a_folder_outside_an_upriv_unlocked() {
        let (_tmp, root) = data_folder_with(&[]);
        let victim = root.root().join("arbitrary-dir");
        crate::host_fs::create_dir(&victim).unwrap();
        mark_session_open(&root, "notes", Some(victim.display().to_string())).unwrap();
        let swept = sweep_stale_mount_leaves(&root).unwrap();
        assert!(swept.is_empty());
        assert!(victim.host_is_dir());

        // Even a folder named `upriv-unlocked` without its folder file is
        // refused.
        let fake_folder = root.root().join(crate::folder_list::UNLOCKED_FOLDER_NAME);
        crate::host_fs::create_dir(&fake_folder).unwrap();
        let fake_leaf = fake_folder.join("notes");
        crate::host_fs::create_dir(&fake_leaf).unwrap();
        mark_session_open(&root, "notes", None).unwrap();
        mark_session_closed(&root, "notes").unwrap();
        mark_session_open(&root, "other", Some(fake_leaf.display().to_string())).unwrap();
        let swept = sweep_stale_mount_leaves(&root).unwrap();
        assert!(swept.is_empty());
        assert!(fake_leaf.host_is_dir());
    }

    /// The caller holds the vault, so a mount on record is of a session that
    /// is over. One that is not mounted any more, or is another device's,
    /// gives way to the new one.
    #[test]
    fn a_new_mount_takes_the_place_of_one_that_is_gone() {
        let (tmp, root) = data_folder_with(&[]);
        let point = |upriv_folder: &str| {
            let upriv_folder = tmp.path().join(upriv_folder).join("upriv-unlocked");
            crate::host_fs::create_dir_all(upriv_folder.parent().unwrap()).unwrap();
            crate::test_support::made_upriv_unlocked(&upriv_folder);
            upriv_folder.join("notes")
        };
        let gone = point("gone").display().to_string();
        mark_session_open(&root, "notes", Some(gone)).unwrap();
        std::fs::remove_dir_all(tmp.path().join("gone")).unwrap();
        release_recorded_mount(&root, "notes");
        let here = point("here").display().to_string();
        mark_session_open(&root, "notes", Some(here.clone())).unwrap();
        let recorded = || load_runtime_state(&root).unwrap().vaults["notes"].clone();
        assert_eq!(
            recorded()
                .mount_point
                .and_then(|at| paths::stored::expand_here(&at)),
            Some(here.clone())
        );

        let mut state = load_runtime_state(&root).unwrap();
        let entry = state.vaults.get_mut("notes").unwrap();
        entry.mount_device = Some("other-device-id".into());
        entry.mount_point = Some("/media/usb/upriv-unlocked/Notes".into());
        save_runtime_state(&root, &state).unwrap();
        mark_session_open(&root, "notes", Some(here)).unwrap();
        assert_eq!(recorded().mount_device, Some(this_device().record_key()));
    }

    #[test]
    fn sweep_refuses_mount_recorded_by_another_device() {
        let (_tmp, root) = data_folder_with(&[]);
        let upriv_folder = root.root().join(crate::folder_list::UNLOCKED_FOLDER_NAME);
        crate::test_support::made_upriv_unlocked(&upriv_folder);
        let mount = upriv_folder.join("other-device-mount");
        crate::host_fs::create_dir(&mount).unwrap();

        let mut state = load_runtime_state(&root).unwrap();
        state.vaults.insert(
            "notes".into(),
            RuntimeVaultEntry {
                mount_point: Some(mount.display().to_string()),
                mount_device: Some("other-device-id".into()),
                ..RuntimeVaultEntry::with_session(RecordedSession::Open)
            },
        );
        save_runtime_state(&root, &state).unwrap();

        let swept = sweep_stale_mount_leaves(&root).unwrap();
        assert!(swept.is_empty());
        assert!(mount.host_is_dir());
    }
}
