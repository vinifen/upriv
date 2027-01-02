//! Filesystem gate for vault I/O.
//!
//! Desktop paths use `std::fs`. On Android a user-chosen data folder is a
//! storage-access tree (`content://`), which is not a path `std::fs` can open.
//! While that folder is mounted, every path under [`SAF_DATA_FOLDER`] is sent to
//! the bridge. The logical path is never created on disk. Every other tree
//! the person picks (a row of a folder list, an export's folder) is reached
//! the same way at its own root under [`SAF_TREE_PREFIX`] ([`tree_root`]).

use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs::OpenOptions as StdOpenOptions;
use std::io::{self, Read, Seek, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

pub use std::fs::{FileType, Metadata, Permissions};

/// Logical path of the data folder while it is a storage-access tree.
/// Not a directory on disk. Bytes live in the mounted bridge.
pub const SAF_DATA_FOLDER: &str = "/upriv-saf-root";

/// Where the other storage-access trees are reached: `/upriv-saf-tree/<key>`,
/// one per tree ([`tree_root`]). Not a directory on disk.
pub const SAF_TREE_PREFIX: &str = "/upriv-saf-tree";

/// Android (or a test) implementation of a mounted storage-access tree: the
/// data folder, a row of a folder list, or the folder an export writes into.
pub trait SafBridge: Send + Sync {
    /// `op` is `stat`, `mkdir`, `remove_file`, `remove_dir`, `remove_dir_all`,
    /// `rename`, `list`, `open`, or `space` (the free bytes of the tree's
    /// storage as `free`, left out when the provider does not say).
    /// `payload` and the returned text are JSON.
    /// Failures are `{"ok":false,"err":"...","message":"..."}` with `err` one of
    /// `not_found`, `already_exists`, `is_a_directory`, `not_a_directory`,
    /// `not_empty`, `permission_denied`, `invalid_input`, `unavailable`, `other`.
    /// `unavailable` means the tree itself cannot be reached (a removed drive),
    /// so a lookup miss is not evidence that a file is gone.
    ///
    /// `rename` onto an existing file replaces it. The previous document stays
    /// under another name until the new one holds the destination name.
    fn dispatch(&self, op: &str, payload: &str) -> io::Result<String>;
}

enum Mounted {
    Bridge(Arc<dyn SafBridge>),
}

static MOUNT: Mutex<Option<Mounted>> = Mutex::new(None);

fn mount_lock() -> std::sync::MutexGuard<'static, Option<Mounted>> {
    MOUNT
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Send later vault I/O under [`SAF_DATA_FOLDER`] to `bridge`.
pub fn mount_bridge(bridge: Arc<dyn SafBridge>) {
    *mount_lock() = Some(Mounted::Bridge(bridge));
}

/// Drop the mounted data folder. Later I/O under [`SAF_DATA_FOLDER`] fails.
pub fn unmount() {
    *mount_lock() = None;
}

/// Whether a storage-access tree is currently attached at [`SAF_DATA_FOLDER`].
pub fn is_saf_mounted() -> bool {
    mount_lock().is_some()
}

/// A mounted tree other than the data folder, and the `content://` URI it serves.
struct TreeMount {
    bridge: Arc<dyn SafBridge>,
    tree_uri: String,
}

static TREE_MOUNTS: Mutex<BTreeMap<String, TreeMount>> = Mutex::new(BTreeMap::new());

fn tree_mounts() -> std::sync::MutexGuard<'static, BTreeMap<String, TreeMount>> {
    TREE_MOUNTS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The key a tree is reached by: the first 16 bytes of SHA-256 of its
/// trimmed URI, in hex.
pub fn tree_key(tree_uri: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(tree_uri.trim().as_bytes());
    digest[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Where `tree_uri` is reached while it is mounted.
pub fn tree_root(tree_uri: &str) -> PathBuf {
    Path::new(SAF_TREE_PREFIX).join(tree_key(tree_uri))
}

/// Whether `path` is the [`tree_root`] of some tree, mounted or not.
pub(crate) fn is_tree_root(path: &Path) -> bool {
    path.parent() == Some(Path::new(SAF_TREE_PREFIX))
}

/// Serve later I/O under [`tree_root`] of `tree_uri` with `bridge`. A mount
/// only registers the bridge: it does no I/O.
pub fn mount_tree(tree_uri: &str, bridge: Arc<dyn SafBridge>) -> PathBuf {
    let tree_uri = tree_uri.trim().to_owned();
    let key = tree_key(&tree_uri);
    let root = Path::new(SAF_TREE_PREFIX).join(&key);
    tree_mounts().insert(key, TreeMount { bridge, tree_uri });
    root
}

/// Drop the tree `tree_uri`. Later I/O under its root fails.
pub fn unmount_tree(tree_uri: &str) {
    tree_mounts().remove(&tree_key(tree_uri));
}

/// The URIs of the trees mounted now.
pub fn mounted_trees() -> Vec<String> {
    tree_mounts()
        .values()
        .map(|mount| mount.tree_uri.clone())
        .collect()
}

/// The `content://` tree behind `path` when it is inside a mounted tree, so a
/// folder inside a `.upriv` can be refused by its address.
pub fn tree_uri_of(path: &Path) -> Option<String> {
    match classify_saf(path) {
        Ok(SafPath::Inside(SafRoot::Tree(key), _)) => {
            tree_mounts().get(&key).map(|mount| mount.tree_uri.clone())
        }
        _ => None,
    }
}

/// `path` is the phone's data folder and no tree is mounted there yet.
///
/// That path is not a disk folder. Opening it before the mount is not a
/// failed read of the data folder.
pub fn is_unmounted_saf_root(path: &Path) -> bool {
    path == Path::new(SAF_DATA_FOLDER) && !is_saf_mounted()
}

/// Create, write, and exclusive-lock one file on the mounted data folder, then delete it.
///
/// A folder that fails this cannot host a vault. The lock is the same `flock` the
/// open-vault lockfile uses.
pub fn probe_mounted() -> io::Result<()> {
    let path = Path::new(SAF_DATA_FOLDER).join(".upriv-write-probe");
    let _ = remove_file(&path);
    let mut file = File::create(&path)?;
    let result = probe_file(&mut file);
    drop(file);
    let _ = remove_file(&path);
    result
}

fn probe_file(file: &mut File) -> io::Result<()> {
    file.write_all(&[0])?;
    file.sync_all()?;
    exclusive_lock(file)
}

/// `flock` / `fsync` on a storage-access fd often returns these when the
/// provider hands out a descriptor that cannot sync or lock (a pipe).
pub(crate) fn unsupported_fs_op(error: &io::Error) -> bool {
    #[cfg(unix)]
    {
        matches!(
            error.raw_os_error(),
            Some(libc::EINVAL | libc::EOPNOTSUPP | libc::ENOSYS)
        )
    }
    #[cfg(not(unix))]
    {
        let _ = error;
        false
    }
}

/// `ftruncate` on a storage-access fd. The bytes already written stay; the
/// provider persists them when the fd is closed. These errnos mean the fd
/// cannot be resized, not that the write failed.
fn bridge_truncate_unsupported(error: &io::Error) -> bool {
    if unsupported_fs_op(error) {
        return true;
    }
    #[cfg(unix)]
    {
        matches!(
            error.raw_os_error(),
            Some(
                libc::EPERM
                    | libc::EACCES
                    | libc::EBADF
                    | libc::ENOTTY
                    | libc::ESPIPE
                    | libc::EROFS
            )
        )
    }
    #[cfg(not(unix))]
    {
        false
    }
}

#[cfg(unix)]
fn exclusive_lock(file: &File) -> io::Result<()> {
    let fd = std::os::fd::AsRawFd::as_raw_fd(file);
    let locked = unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) };
    if locked != 0 {
        let error = io::Error::last_os_error();
        return if unsupported_fs_op(&error) {
            Ok(())
        } else {
            Err(error)
        };
    }
    let unlocked = unsafe { libc::flock(fd, libc::LOCK_UN) };
    if unlocked != 0 {
        let error = io::Error::last_os_error();
        if unsupported_fs_op(&error) {
            return Ok(());
        }
        return Err(error);
    }
    Ok(())
}

#[cfg(not(unix))]
fn exclusive_lock(_file: &File) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "storage-access probe is only available on Android",
    ))
}

pub trait HostFsQuery {
    fn host_is_dir(&self) -> bool;
    fn host_is_file(&self) -> bool;
    fn host_exists(&self) -> bool;
}

impl HostFsQuery for Path {
    fn host_is_dir(&self) -> bool {
        is_dir(self)
    }

    fn host_is_file(&self) -> bool {
        is_file(self)
    }

    fn host_exists(&self) -> bool {
        exists(self)
    }
}

impl HostFsQuery for PathBuf {
    fn host_is_dir(&self) -> bool {
        is_dir(self)
    }

    fn host_is_file(&self) -> bool {
        is_file(self)
    }

    fn host_exists(&self) -> bool {
        exists(self)
    }
}

impl HostFsQuery for Metadata {
    fn host_is_dir(&self) -> bool {
        Metadata::is_dir(self)
    }

    fn host_is_file(&self) -> bool {
        Metadata::is_file(self)
    }

    fn host_exists(&self) -> bool {
        true
    }
}

impl HostFsQuery for FileType {
    fn host_is_dir(&self) -> bool {
        FileType::is_dir(self)
    }

    fn host_is_file(&self) -> bool {
        FileType::is_file(self)
    }

    fn host_exists(&self) -> bool {
        true
    }
}

/// Kind of one directory entry. Listed bridge rows do not need a `FileType`
/// loaded from a temporary file.
#[derive(Clone, Copy)]
pub struct EntryFileType {
    kind: EntryFileKind,
}

#[derive(Clone, Copy)]
enum EntryFileKind {
    Disk(FileType),
    Listed { dir: bool },
}

impl EntryFileType {
    fn from_disk(file_type: FileType) -> Self {
        Self {
            kind: EntryFileKind::Disk(file_type),
        }
    }

    fn listed(dir: bool) -> Self {
        Self {
            kind: EntryFileKind::Listed { dir },
        }
    }

    pub fn is_symlink(&self) -> bool {
        match self.kind {
            EntryFileKind::Disk(file_type) => file_type.is_symlink(),
            // A storage-access listing has no symlink nodes.
            EntryFileKind::Listed { .. } => false,
        }
    }
}

impl HostFsQuery for EntryFileType {
    fn host_is_dir(&self) -> bool {
        match self.kind {
            EntryFileKind::Disk(file_type) => file_type.is_dir(),
            EntryFileKind::Listed { dir } => dir,
        }
    }

    fn host_is_file(&self) -> bool {
        match self.kind {
            EntryFileKind::Disk(file_type) => file_type.is_file(),
            EntryFileKind::Listed { dir } => !dir,
        }
    }

    fn host_exists(&self) -> bool {
        true
    }
}

/// A mounted tree as a route reaches it.
#[derive(Clone)]
struct Bridged {
    bridge: Arc<dyn SafBridge>,
    /// A data folder that stops answering is the data folder that cannot be
    /// reached. Any other tree that stops answering is a folder that went away.
    data_folder: bool,
}

impl AsRef<Bridged> for Bridged {
    fn as_ref(&self) -> &Bridged {
        self
    }
}

enum Route {
    Local,
    Bridge {
        rel: String,
        bridge: Bridged,
        logical: PathBuf,
        root: SafRoot,
    },
}

fn route(path: &Path) -> io::Result<Route> {
    crate::calls::still_wanted()?;
    let (root, logical) = match classify_saf(path)? {
        SafPath::Outside => return Ok(Route::Local),
        SafPath::Inside(root, logical) => (root, logical),
    };
    let mounted = match &root {
        SafRoot::Data => mount_lock()
            .as_ref()
            .map(|Mounted::Bridge(bridge)| Bridged {
                bridge: bridge.clone(),
                data_folder: true,
            }),
        SafRoot::Tree(key) => tree_mounts().get(key).map(|mount| Bridged {
            bridge: mount.bridge.clone(),
            data_folder: false,
        }),
    };
    match (mounted, &root) {
        (Some(bridge), _) => Ok(Route::Bridge {
            rel: rel_of(&root, &logical)?,
            bridge,
            logical,
            root,
        }),
        (None, SafRoot::Data) => Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "storage-access data folder is not mounted",
        )),
        (None, SafRoot::Tree(_)) => Err(io::Error::new(
            io::ErrorKind::NotConnected,
            "storage-access folder is not mounted",
        )),
    }
}

/// A logical folder a bridge serves.
#[derive(Clone, Debug, PartialEq, Eq)]
enum SafRoot {
    /// [`SAF_DATA_FOLDER`], the data folder.
    Data,
    /// [`tree_root`] of another tree, by its key.
    Tree(String),
}

const DATA_ROOT_NAME: &str = "upriv-saf-root";
const TREE_PREFIX_NAME: &str = "upriv-saf-tree";

impl SafRoot {
    /// How many leading names of a path the root takes: the data folder is
    /// one name, a tree two (the prefix and its key).
    fn depth_of(first: &OsStr) -> Option<usize> {
        if first == DATA_ROOT_NAME {
            Some(1)
        } else if first == TREE_PREFIX_NAME {
            Some(2)
        } else {
            None
        }
    }

    fn path(&self) -> PathBuf {
        match self {
            Self::Data => PathBuf::from(SAF_DATA_FOLDER),
            Self::Tree(key) => Path::new(SAF_TREE_PREFIX).join(key),
        }
    }
}

enum SafPath {
    /// Not under a logical root. Desktop paths use the real disk.
    Outside,
    /// Normalizes to `root` or a child of it.
    Inside(SafRoot, PathBuf),
}

/// A path that names a logical root and then climbs out of it is rejected.
/// Falling through to `std::fs` would create that file on the real disk.
fn classify_saf(path: &Path) -> io::Result<SafPath> {
    if !path.is_absolute() {
        return Ok(SafPath::Outside);
    }
    // A normal absolute path is let through from its first name. `..` can
    // still climb into a logical root, so that form is normalized below.
    let mut climbed = false;
    let mut first_normal = None;
    for component in path.components() {
        match component {
            Component::Prefix(_) => return Ok(SafPath::Outside),
            Component::ParentDir => climbed = true,
            Component::Normal(part) if first_normal.is_none() => first_normal = Some(part),
            Component::RootDir | Component::CurDir | Component::Normal(_) => {}
        }
    }
    if !climbed && first_normal.and_then(SafRoot::depth_of).is_none() {
        return Ok(SafPath::Outside);
    }

    let mut parts: Vec<std::ffi::OsString> = Vec::new();
    let mut escaped = false;
    for component in path.components() {
        match component {
            Component::RootDir | Component::CurDir => {}
            Component::ParentDir => {
                let depth = parts.first().and_then(|first| SafRoot::depth_of(first));
                if depth.is_some_and(|depth| parts.len() <= depth) {
                    escaped = true;
                }
                parts.pop();
            }
            Component::Normal(part) => {
                if parts.is_empty() && SafRoot::depth_of(part).is_some() {
                    escaped = false;
                }
                parts.push(part.to_os_string());
            }
            Component::Prefix(_) => return Ok(SafPath::Outside),
        }
    }
    if escaped {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "path is outside the data folder",
        ));
    }
    let root = match parts.first().and_then(|first| SafRoot::depth_of(first)) {
        None => return Ok(SafPath::Outside),
        Some(1) => SafRoot::Data,
        Some(_) => {
            let key = parts
                .get(1)
                .and_then(|key| key.to_str())
                .filter(|key| !key.is_empty())
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidInput, "no storage-access tree named")
                })?;
            SafRoot::Tree(key.to_owned())
        }
    };
    let mut out = PathBuf::from("/");
    for part in parts {
        out.push(part);
    }
    Ok(SafPath::Inside(root, out))
}

fn rel_of(root: &SafRoot, logical: &Path) -> io::Result<String> {
    let root = root.path();
    if logical == root {
        return Ok(String::new());
    }
    let rel = logical.strip_prefix(&root).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "path is outside the data folder",
        )
    })?;
    let mut parts = Vec::new();
    for component in rel.components() {
        match component {
            Component::Normal(part) => {
                let text = part.to_str().ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidInput, "data folder path is not utf-8")
                })?;
                if text.is_empty() || text == "." || text == ".." || text.contains('\0') {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "data folder path is invalid",
                    ));
                }
                parts.push(text);
            }
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "data folder path is invalid",
                ));
            }
        }
    }
    Ok(parts.join("/"))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum NodeKind {
    Missing,
    File,
    Dir,
}

/// Only ephemeral selections made by the overwrite picker accept these calls.
#[cfg(target_os = "android")]
pub(crate) fn overwrite_call(
    path: &Path,
    op: &str,
    fd: Option<i32>,
) -> io::Result<serde_json::Value> {
    let Route::Bridge { bridge, rel, .. } = route(path)? else {
        return Err(io::ErrorKind::PermissionDenied.into());
    };
    bridge_call(&bridge, op, serde_json::json!({"rel":rel, "fd":fd}))
}

fn bridge_call(
    bridge: &Bridged,
    op: &str,
    payload: serde_json::Value,
) -> io::Result<serde_json::Value> {
    let text = bridge.bridge.dispatch(op, &payload.to_string())?;
    let value: serde_json::Value = serde_json::from_str(&text)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    if value.get("ok").and_then(|flag| flag.as_bool()) != Some(true) {
        return Err(bridge_error(&value, bridge.data_folder));
    }
    Ok(value)
}

fn bridge_error(value: &serde_json::Value, data_folder: bool) -> io::Error {
    let code = value
        .get("err")
        .and_then(|item| item.as_str())
        .unwrap_or("other");
    let message = value
        .get("message")
        .and_then(|item| item.as_str())
        .unwrap_or(code);
    let kind = match code {
        "not_found" => io::ErrorKind::NotFound,
        "already_exists" => io::ErrorKind::AlreadyExists,
        "is_a_directory" => io::ErrorKind::IsADirectory,
        "not_a_directory" => io::ErrorKind::NotADirectory,
        "not_empty" => io::ErrorKind::DirectoryNotEmpty,
        "permission_denied" => io::ErrorKind::PermissionDenied,
        "invalid_input" => io::ErrorKind::InvalidInput,
        "unavailable" if data_folder => {
            return io::Error::new(
                io::ErrorKind::NotConnected,
                DataFolderUnreachable(message.to_owned()),
            )
        }
        "unavailable" => io::ErrorKind::NotConnected,
        _ => io::ErrorKind::Other,
    };
    io::Error::new(kind, message)
}

/// Payload of the bridge `unavailable` error.
#[derive(Debug)]
struct DataFolderUnreachable(String);

impl std::fmt::Display for DataFolderUnreachable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for DataFolderUnreachable {}

/// The mounted data folder could not be reached (a removed drive), as opposed
/// to a path that is missing inside a reachable folder.
pub fn is_unreachable(error: &io::Error) -> bool {
    error
        .get_ref()
        .is_some_and(|inner| inner.is::<DataFolderUnreachable>())
}

/// Another program holds the file and shares it with nobody (Windows):
/// `ERROR_SHARING_VIOLATION`, `ERROR_LOCK_VIOLATION`. No other system does.
pub fn is_held(error: &io::Error) -> bool {
    cfg!(windows) && matches!(error.raw_os_error(), Some(32 | 33))
}

/// Identity of the directory being confirmed. A SAF directory has a document
/// URI, while its local metadata would describe the app's stand-in directory.
pub(crate) fn directory_identity(path: &Path) -> io::Result<Vec<u8>> {
    if let Route::Bridge { bridge, rel, .. } = route(path)? {
        let value = bridge_call(
            &bridge,
            "stat",
            serde_json::json!({"rel":rel, "identity":true}),
        )?;
        return value
            .get("identity")
            .and_then(|v| v.as_str())
            .filter(|id| !id.is_empty())
            .map(|id| id.as_bytes().to_vec())
            .ok_or_else(|| io::Error::other("missing directory identity"));
    }
    #[cfg(unix)]
    {
        Ok(metadata_identity(&std::fs::metadata(path)?))
    }
    #[cfg(windows)]
    {
        opened_identity(&windows_open_attributes(&std::fs::canonicalize(path)?)?)
    }
}

/// [`directory_identity`] of a local folder that is open.
pub(crate) fn opened_identity(folder: &std::fs::File) -> io::Result<Vec<u8>> {
    #[cfg(unix)]
    {
        Ok(metadata_identity(&folder.metadata()?))
    }
    #[cfg(windows)]
    {
        let info = windows_file_info(folder)?;
        Ok([
            u64::from(info.volume_serial).to_le_bytes(),
            info.index.to_le_bytes(),
        ]
        .concat())
    }
}

/// [`opened_identity`] of what `meta` was read from, a link itself too.
#[cfg(unix)]
pub(crate) fn metadata_identity(meta: &std::fs::Metadata) -> Vec<u8> {
    use std::os::unix::fs::MetadataExt;
    unix_identity(meta.dev(), meta.ino())
}

#[cfg(unix)]
pub(crate) fn unix_identity(device: u64, inode: u64) -> Vec<u8> {
    [device.to_le_bytes(), inode.to_le_bytes()].concat()
}

/// The address a storage-access folder is known by: its document's URI, a
/// folder inside its picked tree reached through that tree's grant.
pub(crate) fn document_address(path: &Path) -> io::Result<String> {
    if !is_bridge_path(path) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a storage-access folder",
        ));
    }
    String::from_utf8(directory_identity(path)?)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

/// What tells the folder at `path` from any other, whichever way leads to it.
/// Two picked trees reach one storage-access folder at two addresses, which
/// end in the same document.
pub(crate) fn folder_identity(path: &Path) -> io::Result<Vec<u8>> {
    let mut identity = directory_identity(path)?;
    if is_bridge_path(path) {
        const DOCUMENT: &[u8] = b"/document/";
        let mut parts = identity.windows(DOCUMENT.len());
        if let Some(at) = parts.rposition(|part| part == DOCUMENT) {
            identity.drain(..at + DOCUMENT.len());
        }
    }
    Ok(identity)
}

/// Serve [`SAF_DATA_FOLDER`] from the folder at `address` from now on: the
/// bridge of the data folder binds itself to it. A phone's apply binds the
/// data folder to the Upriv folder it landed on inside the picked tree.
pub(crate) fn rebind_data_folder(address: &str) -> io::Result<()> {
    if crate::vault::saf_cleanup_pending(None) {
        return Err(io::ErrorKind::WouldBlock.into());
    }
    let bridge = mount_lock()
        .as_ref()
        .map(|Mounted::Bridge(bridge)| Bridged {
            bridge: bridge.clone(),
            data_folder: true,
        })
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::PermissionDenied,
                "storage-access data folder is not mounted",
            )
        })?;
    bridge_call(&bridge, "rebind", serde_json::json!({ "uri": address }))?;
    Ok(())
}

/// What is at `rel`. The bridge may answer from an earlier lookup, so this
/// costs no question to the provider for a path seen before.
fn kind_of(bridge: &Bridged, rel: &str) -> io::Result<NodeKind> {
    bridge_call(bridge, "stat", serde_json::json!({ "rel": rel })).map(|value| node_kind(&value))
}

fn node_kind(value: &serde_json::Value) -> NodeKind {
    match value.get("kind").and_then(|item| item.as_str()) {
        Some("file") => NodeKind::File,
        Some("dir") => NodeKind::Dir,
        _ => NodeKind::Missing,
    }
}

/// Kind, length, and last change the storage-access provider reports now for
/// one entry, without opening it. `None` fields were not reported.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ListedStat {
    pub dir: bool,
    pub len: Option<u64>,
    /// Milliseconds since the Unix epoch.
    pub modified_ms: Option<i64>,
}

/// `None` for a local path. Otherwise the provider's answer for `path`:
/// `Ok(None)` when nothing is there.
pub fn bridge_stat(path: &Path) -> Option<io::Result<Option<ListedStat>>> {
    let (rel, bridge) = match route(path) {
        Ok(Route::Local) => return None,
        Ok(Route::Bridge { rel, bridge, .. }) => (rel, bridge),
        Err(error) => return Some(Err(error)),
    };
    let payload = serde_json::json!({ "rel": rel, "details": true });
    Some(bridge_call(bridge.as_ref(), "stat", payload).map(|value| {
        let kind = node_kind(&value);
        (kind != NodeKind::Missing).then(|| ListedStat {
            dir: kind == NodeKind::Dir,
            len: value.get("len").and_then(|item| item.as_u64()),
            modified_ms: value.get("mtime").and_then(|item| item.as_i64()),
        })
    }))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EntryKind {
    File,
    Dir,
    Symlink,
}

/// Kind of `path` without opening a storage-access file.
/// A bridge file's `Metadata` would otherwise open a second descriptor.
pub fn entry_kind(path: &Path) -> io::Result<EntryKind> {
    match route(path)? {
        Route::Local => {
            let meta = std::fs::symlink_metadata(path)?;
            let file_type = meta.file_type();
            if file_type.is_symlink() {
                Ok(EntryKind::Symlink)
            } else if file_type.is_file() {
                Ok(EntryKind::File)
            } else {
                Ok(EntryKind::Dir)
            }
        }
        Route::Bridge { rel, bridge, .. } => match kind_of(bridge.as_ref(), &rel)? {
            NodeKind::Missing => Err(io::Error::new(
                io::ErrorKind::NotFound,
                "no such file or directory",
            )),
            NodeKind::File => Ok(EntryKind::File),
            NodeKind::Dir => Ok(EntryKind::Dir),
        },
    }
}

fn metadata_of(path: &Path, follow: bool) -> io::Result<Metadata> {
    match route(path)? {
        Route::Local => {
            if follow {
                std::fs::metadata(path)
            } else {
                std::fs::symlink_metadata(path)
            }
        }
        Route::Bridge { rel, bridge, .. } => match kind_of(bridge.as_ref(), &rel)? {
            NodeKind::Missing => Err(io::Error::new(
                io::ErrorKind::NotFound,
                "no such file or directory",
            )),
            NodeKind::Dir => dir_template_metadata(),
            NodeKind::File => {
                let file = open_bridge_file(bridge.as_ref(), &rel, &OpenFlags::read_only())?;
                file.metadata()
            }
        },
    }
}

fn dir_template_metadata() -> io::Result<Metadata> {
    let path = dir_template_path()?;
    std::fs::metadata(path)
}

/// A real folder whose metadata and read handle stand for a storage-access
/// folder's: the app home, which the platform module makes before any call
/// (`UPRIV_DEFAULT_DATA_FOLDER_ANCHOR`), or the system's temporary folder with no
/// app home set. Android's fallback temporary folder is one an app cannot
/// reach, so a phone never depends on it.
fn dir_template_path() -> io::Result<&'static Path> {
    static DIR: OnceLock<PathBuf> = OnceLock::new();
    let path = DIR.get_or_init(|| {
        crate::paths::env_default_data_folder_anchor().unwrap_or_else(std::env::temp_dir)
    });
    if !path.is_dir() {
        std::fs::create_dir_all(path)?;
    }
    Ok(path)
}

pub fn metadata<P: AsRef<Path>>(path: P) -> io::Result<Metadata> {
    metadata_of(path.as_ref(), true)
}

pub fn symlink_metadata<P: AsRef<Path>>(path: P) -> io::Result<Metadata> {
    metadata_of(path.as_ref(), false)
}

pub fn exists(path: &Path) -> bool {
    match bridge_kind(path) {
        Some(kind) => matches!(kind, Ok(NodeKind::File | NodeKind::Dir)),
        None => metadata_of(path, true).is_ok(),
    }
}

pub fn is_dir(path: &Path) -> bool {
    match bridge_kind(path) {
        Some(kind) => matches!(kind, Ok(NodeKind::Dir)),
        None => metadata_of(path, true).is_ok_and(|meta| meta.is_dir()),
    }
}

pub fn is_file(path: &Path) -> bool {
    match bridge_kind(path) {
        Some(kind) => matches!(kind, Ok(NodeKind::File)),
        None => metadata_of(path, true).is_ok_and(|meta| meta.is_file()),
    }
}

/// `Some` when `path` is the mounted data folder. Kind comes from the provider
/// query, so a file check does not open a descriptor.
fn bridge_kind(path: &Path) -> Option<io::Result<NodeKind>> {
    match route(path) {
        Ok(Route::Local) => None,
        Ok(Route::Bridge { rel, bridge, .. }) => Some(kind_of(bridge.as_ref(), &rel)),
        Err(error) => Some(Err(error)),
    }
}

/// True when `path` is served by a mounted storage-access bridge.
pub fn is_bridge_path(path: &Path) -> bool {
    matches!(route(path), Ok(Route::Bridge { .. }))
}

pub fn read<P: AsRef<Path>>(path: P) -> io::Result<Vec<u8>> {
    let mut file = File::open(path)?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    Ok(bytes)
}

pub fn read_to_string<P: AsRef<Path>>(path: P) -> io::Result<String> {
    let bytes = read(path)?;
    String::from_utf8(bytes).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

pub fn write<P: AsRef<Path>>(path: P, contents: impl AsRef<[u8]>) -> io::Result<()> {
    let mut file = File::create(path)?;
    file.write_all(contents.as_ref())?;
    Ok(())
}

pub fn create_dir<P: AsRef<Path>>(path: P) -> io::Result<()> {
    let path = path.as_ref();
    match route(path)? {
        Route::Local => std::fs::create_dir(path),
        Route::Bridge { rel, bridge, .. } => {
            if rel.is_empty() {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    "data folder already exists",
                ));
            }
            bridge_call(bridge.as_ref(), "mkdir", serde_json::json!({ "rel": rel })).map(|_| ())
        }
    }
}

pub fn create_dir_all<P: AsRef<Path>>(path: P) -> io::Result<()> {
    let path = path.as_ref();
    match route(path)? {
        Route::Local => std::fs::create_dir_all(path),
        Route::Bridge { rel, bridge, .. } => {
            if rel.is_empty() {
                return match kind_of(bridge.as_ref(), "")? {
                    NodeKind::Dir => Ok(()),
                    NodeKind::Missing => Err(io::Error::new(
                        io::ErrorKind::NotFound,
                        "data folder is not mounted",
                    )),
                    NodeKind::File => Err(io::Error::new(
                        io::ErrorKind::AlreadyExists,
                        "data folder is a file",
                    )),
                };
            }
            let mut acc = String::new();
            for part in rel.split('/') {
                if !acc.is_empty() {
                    acc.push('/');
                }
                acc.push_str(part);
                match kind_of(bridge.as_ref(), &acc)? {
                    NodeKind::Dir => {}
                    NodeKind::Missing => {
                        // Several import workers make folders at once: one
                        // another made since the stat is as good as made here.
                        let made = bridge_call(
                            bridge.as_ref(),
                            "mkdir",
                            serde_json::json!({ "rel": acc }),
                        );
                        if let Err(error) = made {
                            if kind_of(bridge.as_ref(), &acc)? != NodeKind::Dir {
                                return Err(error);
                            }
                        }
                    }
                    NodeKind::File => {
                        return Err(io::Error::new(
                            io::ErrorKind::NotADirectory,
                            "a parent of the data folder path is a file",
                        ));
                    }
                }
            }
            Ok(())
        }
    }
}

/// [`create_dir`] for a folder only its owner may enter: mode `0o700` on
/// Unix. A folder of a storage-access tree, which has no modes, and a folder
/// on other systems are made as [`create_dir`] makes them.
pub fn create_dir_private<P: AsRef<Path>>(path: P) -> io::Result<()> {
    let path = path.as_ref();
    match route(path)? {
        Route::Local => private_dir_builder().create(path),
        Route::Bridge { .. } => create_dir(path),
    }
}

/// [`create_dir_private`] for a folder that may be there already. The folder
/// above it is never made: a store that is gone from its path is not begun
/// again there.
pub(crate) fn ensure_dir_private(path: &Path) -> io::Result<()> {
    match create_dir_private(path) {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists && path.host_is_dir() => Ok(()),
        made => made,
    }
}

/// [`create_dir_all`], with each folder it makes owner-only as
/// [`create_dir_private`] makes one. A folder already there keeps its mode.
pub fn create_dir_all_private<P: AsRef<Path>>(path: P) -> io::Result<()> {
    let path = path.as_ref();
    match route(path)? {
        Route::Local => private_dir_builder().recursive(true).create(path),
        Route::Bridge { .. } => create_dir_all(path),
    }
}

fn private_dir_builder() -> std::fs::DirBuilder {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
}

pub fn remove_file<P: AsRef<Path>>(path: P) -> io::Result<()> {
    let path = path.as_ref();
    match route(path)? {
        Route::Local => std::fs::remove_file(path),
        Route::Bridge { rel, bridge, .. } => bridge_call(
            bridge.as_ref(),
            "remove_file",
            serde_json::json!({ "rel": rel }),
        )
        .map(|_| ()),
    }
}

pub fn remove_dir<P: AsRef<Path>>(path: P) -> io::Result<()> {
    let path = path.as_ref();
    match route(path)? {
        Route::Local => std::fs::remove_dir(path),
        Route::Bridge { rel, bridge, .. } => bridge_call(
            bridge.as_ref(),
            "remove_dir",
            serde_json::json!({ "rel": rel }),
        )
        .map(|_| ()),
    }
}

pub fn remove_dir_all<P: AsRef<Path>>(path: P) -> io::Result<()> {
    let path = path.as_ref();
    match route(path)? {
        Route::Local => std::fs::remove_dir_all(path),
        Route::Bridge { rel, bridge, .. } => bridge_call(
            bridge.as_ref(),
            "remove_dir_all",
            serde_json::json!({ "rel": rel }),
        )
        .map(|_| ()),
    }
}

/// What a rename does with a file that already has the new name.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Taken {
    Fails,
    Replaced,
}

/// Rename `from` to `to`, in place of a file `to` names. The new name may not
/// survive a power cut: [`crate::renames`] is for one that must.
pub fn replace_unflushed<P: AsRef<Path>, Q: AsRef<Path>>(from: P, to: Q) -> io::Result<()> {
    move_name(from.as_ref(), to.as_ref(), Taken::Replaced, false)
}

/// Rename `from` to `to` only while `to` does not exist: `AlreadyExists`
/// otherwise, including a name the filesystem treats as the same one
/// (`README.txt` and `readme.txt` on a case-insensitive volume). A
/// storage-access folder, the app's own storage on Android, and a folder that
/// offers neither an exclusive rename nor a hard link check the name and then
/// rename. The new name may not survive a power cut: [`crate::renames`] is
/// for one that must.
pub fn rename_unflushed<P: AsRef<Path>, Q: AsRef<Path>>(from: P, to: Q) -> io::Result<()> {
    move_name(from.as_ref(), to.as_ref(), Taken::Fails, false)
}

/// [`replace_unflushed`], back once Windows has the new name on the drive. The
/// caller flushes what the other systems still hold.
pub(crate) fn replace_through(from: &Path, to: &Path) -> io::Result<()> {
    move_name(from, to, Taken::Replaced, true)
}

/// [`rename_unflushed`], back once Windows has the new name on the drive. The
/// caller flushes what the other systems still hold.
pub(crate) fn rename_through(from: &Path, to: &Path) -> io::Result<()> {
    move_name(from, to, Taken::Fails, true)
}

fn move_name(from: &Path, to: &Path, taken: Taken, through: bool) -> io::Result<()> {
    match (route(from)?, route(to)?) {
        (Route::Local, Route::Local) => move_local(from, to, taken, through),
        (
            Route::Bridge {
                rel: from_rel,
                bridge,
                root: from_root,
                ..
            },
            Route::Bridge {
                rel: to_rel,
                root: to_root,
                ..
            },
        ) if from_root == to_root => {
            let no_replace = taken == Taken::Fails;
            if no_replace && kind_of(bridge.as_ref(), &to_rel)? != NodeKind::Missing {
                return Err(io::Error::from(io::ErrorKind::AlreadyExists));
            }
            bridge_call(
                bridge.as_ref(),
                "rename",
                serde_json::json!({ "from": from_rel, "to": to_rel, "no_replace": no_replace }),
            )
            .map(|_| ())
        }
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "cannot rename across the data folder boundary",
        )),
    }
}

#[cfg(not(windows))]
fn move_local(from: &Path, to: &Path, taken: Taken, _through: bool) -> io::Result<()> {
    match taken {
        Taken::Replaced => std::fs::rename(from, to),
        Taken::Fails => rename_local_no_replace(from, to),
    }
}

#[cfg(windows)]
fn move_local(from: &Path, to: &Path, taken: Taken, through: bool) -> io::Result<()> {
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    const ERROR_ACCESS_DENIED: i32 = 5;
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(existing: *const u16, new: *const u16, flags: u32) -> i32;
    }
    let mut flags = 0;
    if through {
        flags |= MOVEFILE_WRITE_THROUGH;
    }
    // Without the flag a taken name fails with ERROR_ALREADY_EXISTS.
    if taken == Taken::Replaced {
        flags |= MOVEFILE_REPLACE_EXISTING;
    }
    let from_w = windows_verbatim_wide(from);
    let to_w = windows_verbatim_wide(to);
    if unsafe { MoveFileExW(from_w.as_ptr(), to_w.as_ptr(), flags) } != 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    if taken == Taken::Fails || error.raw_os_error() != Some(ERROR_ACCESS_DENIED) {
        return Err(error);
    }
    // The standard library also replaces a file another program has open.
    let error = match std::fs::rename(from, to) {
        Ok(()) => return Ok(()),
        Err(error) => error,
    };
    // A read-only file refuses this for good: no other program holds it.
    if std::fs::symlink_metadata(to).is_ok_and(|meta| meta.permissions().readonly()) {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, error));
    }
    Err(error)
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn rename_local_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(test)]
    if PLAIN_RENAME_ONLY.with(std::cell::Cell::get) {
        return link_then_unlink(from, to);
    }
    let from_c = unix_cstring(from)?;
    let to_c = unix_cstring(to)?;
    let rc = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            from_c.as_ptr(),
            libc::AT_FDCWD,
            to_c.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if rc == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    // Some filesystems (older FUSE, network mounts) have no exclusive rename.
    if matches!(error.raw_os_error(), Some(libc::EINVAL | libc::ENOSYS)) {
        return link_then_unlink(from, to);
    }
    Err(error)
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn rename_local_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    let from_c = unix_cstring(from)?;
    let to_c = unix_cstring(to)?;
    let rc = unsafe { libc::renamex_np(from_c.as_ptr(), to_c.as_ptr(), libc::RENAME_EXCL) };
    if rc == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    if matches!(error.raw_os_error(), Some(libc::ENOTSUP | libc::EINVAL)) {
        return link_then_unlink(from, to);
    }
    Err(error)
}

/// Android lets an app make no hard link (SELinux), and the files Rust opens
/// there directly are the app's own, which no other program writes.
#[cfg(target_os = "android")]
fn rename_local_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    check_then_rename(from, to)
}

#[cfg(all(
    unix,
    not(any(
        all(target_os = "linux", target_env = "gnu"),
        target_os = "macos",
        target_os = "ios",
        target_os = "android"
    ))
))]
fn rename_local_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    link_then_unlink(from, to)
}

#[cfg(any(
    all(target_os = "linux", target_env = "gnu"),
    target_os = "macos",
    target_os = "ios"
))]
fn unix_cstring(path: &Path) -> io::Result<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path has a NUL byte"))
}

/// `link` on a folder, or on a drive with no hard links. macOS has two numbers
/// for "not supported", and FAT there answers the other one.
#[cfg(all(unix, not(target_os = "android")))]
fn offers_no_links(error: &io::Error) -> bool {
    error.raw_os_error().is_some_and(|code| {
        [libc::EPERM, libc::ENOSYS, libc::EOPNOTSUPP, libc::ENOTSUP].contains(&code)
    })
}

/// A new hard link fails when the name is taken, so it is the exclusive step.
/// A folder has no hard link, and some filesystems offer none.
#[cfg(all(unix, not(target_os = "android")))]
fn link_then_unlink(from: &Path, to: &Path) -> io::Result<()> {
    match new_link(from, to) {
        Ok(()) => {}
        Err(error) if offers_no_links(&error) => return check_then_rename(from, to),
        Err(error) => return Err(error),
    }
    if let Err(error) = std::fs::remove_file(from) {
        // Not moved: the file keeps its one name.
        let _ = std::fs::remove_file(to);
        return Err(error);
    }
    Ok(())
}

#[cfg(all(unix, not(target_os = "android")))]
fn new_link(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(all(test, target_os = "linux"))]
    if PLAIN_RENAME_ONLY.with(std::cell::Cell::get) {
        return Err(io::Error::from_raw_os_error(libc::EPERM));
    }
    std::fs::hard_link(from, to)
}

/// The rename of a folder with no exclusive step: it replaces nothing that is
/// there when it looks.
#[cfg(unix)]
fn check_then_rename(from: &Path, to: &Path) -> io::Result<()> {
    match std::fs::symlink_metadata(to) {
        Ok(_) => Err(io::Error::from(io::ErrorKind::AlreadyExists)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => std::fs::rename(from, to),
        Err(error) => Err(error),
    }
}

#[cfg(all(test, target_os = "linux"))]
thread_local! {
    /// The folders of this thread offer neither an exclusive rename nor a
    /// hard link.
    static PLAIN_RENAME_ONLY: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Run `work` as on a filesystem that offers neither an exclusive rename nor
/// a hard link.
#[cfg(all(test, target_os = "linux"))]
pub(crate) fn with_plain_renames_only<T>(work: impl FnOnce() -> T) -> T {
    PLAIN_RENAME_ONLY.with(|only| only.set(true));
    let done = work();
    PLAIN_RENAME_ONLY.with(|only| only.set(false));
    done
}

/// Bytes the current user may still write on the filesystem that holds
/// `path`, or its nearest existing parent. `None` when the system does not
/// say, including a storage-access provider that does not report it.
pub(crate) fn free_bytes(path: &Path) -> Option<u64> {
    match route(path) {
        Ok(Route::Local) => free_bytes_local(&nearest_existing(path)),
        Ok(Route::Bridge { bridge, .. }) => bridge_call(&bridge, "space", serde_json::json!({}))
            .ok()?
            .get("free")
            .and_then(|free| free.as_u64()),
        Err(_) => None,
    }
}

/// `path`, or its nearest parent that exists.
pub(crate) fn nearest_existing(path: &Path) -> PathBuf {
    let mut current = path.to_path_buf();
    while !current.host_exists() {
        if !current.pop() {
            break;
        }
    }
    current
}

#[cfg(unix)]
fn free_bytes_local(path: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c_path.as_ptr(), &mut st) } != 0 {
        return None;
    }
    #[allow(clippy::unnecessary_cast)]
    let (available, fragment) = (st.f_bavail as u64, st.f_frsize as u64);
    Some(available.saturating_mul(fragment))
}

#[cfg(windows)]
fn free_bytes_local(path: &Path) -> Option<u64> {
    drive_space(path).map(|drive| drive.free)
}

/// What the drive that holds a path says of its space, in bytes.
#[cfg(windows)]
#[derive(Clone, Copy)]
pub(crate) struct DriveSpace {
    /// Free to the current user.
    pub(crate) free: u64,
    pub(crate) total: u64,
}

#[cfg(windows)]
pub(crate) fn drive_space(path: &Path) -> Option<DriveSpace> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetDiskFreeSpaceExW(
            dir: *const u16,
            free_to_caller: *mut u64,
            total: *mut u64,
            total_free: *mut u64,
        ) -> i32;
    }
    let wide = windows_verbatim_wide(path);
    let mut drive = DriveSpace { free: 0, total: 0 };
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut drive.free,
            &mut drive.total,
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(drive)
}

#[cfg(not(any(unix, windows)))]
fn free_bytes_local(_path: &Path) -> Option<u64> {
    None
}

/// `path` the way Windows takes every name in it as it is, with the `\\?\`
/// prefix: without it Windows drops the dot or the spaces a name ends in, so
/// what is asked of `notes.` reaches `notes`, or nothing. Other programs make
/// such names, so the folders whose files Upriv lists are held this way. A
/// relative path stays as it is, and so does every path on another system.
/// [`path_text`] is the same path as text.
#[cfg(not(windows))]
pub(crate) fn exact_path(path: &Path) -> PathBuf {
    path.to_path_buf()
}

/// Under the prefix Windows takes `/`, `.`, and `..` for names, so each is
/// worked out here as Windows does without it: by the text alone.
#[cfg(windows)]
pub(crate) fn exact_path(path: &Path) -> PathBuf {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::path::{Component, Prefix};
    let units = path.as_os_str().encode_wide();
    let units: Vec<u16> = units
        .map(|unit| match unit {
            0x2F => 0x5C,
            other => other,
        })
        .collect();
    let path = PathBuf::from(OsString::from_wide(&units));
    let mut parts = path.components();
    let Some(Component::Prefix(drive)) = parts.next() else {
        return path;
    };
    let mut exact = OsString::from(r"\\?\");
    match drive.kind() {
        Prefix::Disk(_) => exact.push(drive.as_os_str()),
        Prefix::UNC(server, share) => {
            exact.push(r"UNC\");
            exact.push(server);
            exact.push(r"\");
            exact.push(share);
        }
        _ => return path,
    }
    if !path.is_absolute() {
        return path;
    }
    exact.push(r"\");
    let mut exact = PathBuf::from(exact);
    for part in parts {
        match part {
            Component::Normal(name) => exact.push(name),
            Component::ParentDir => {
                exact.pop();
            }
            _ => {}
        }
    }
    exact
}

/// `path` as the person, the app, and Upriv's files spell it: without the
/// `\\?\` prefix [`exact_path`] adds on Windows, where Explorer and a
/// terminal take no path that has it.
pub fn path_text(path: &Path) -> String {
    let text = path.to_string_lossy();
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        let prefix = path.components().next();
        if let Some(Component::Prefix(prefix)) = prefix {
            match prefix.kind() {
                Prefix::VerbatimDisk(_) => return text[r"\\?\".len()..].to_string(),
                Prefix::VerbatimUNC(..) => return format!(r"\\{}", &text[r"\\?\UNC\".len()..]),
                _ => {}
            }
        }
    }
    text.into_owned()
}

/// A path in an answer to the app, as [`path_text`] spells it.
pub(crate) fn serialize_path<S: serde::Serializer>(
    path: &Path,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&path_text(path))
}

/// [`exact_path`] as the NUL-terminated wide text the system's own calls
/// take, so a path past `MAX_PATH` still works the way it does through
/// `std::fs`.
#[cfg(windows)]
pub(crate) fn windows_verbatim_wide(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    let exact = exact_path(path);
    exact.as_os_str().encode_wide().chain(Some(0)).collect()
}

/// Named streams of `path` as `(name, length)`, without the main stream.
/// None on a file system that keeps no streams, such as FAT32 and exFAT.
#[cfg(windows)]
pub(crate) fn named_streams(path: &Path) -> io::Result<Vec<(String, u64)>> {
    const MAX_STREAM_NAME: usize = 260 + 36;
    const ERROR_INVALID_FUNCTION: i32 = 1;
    const ERROR_HANDLE_EOF: i32 = 38;
    const ERROR_NOT_SUPPORTED: i32 = 50;
    const ERROR_INVALID_PARAMETER: i32 = 87;
    #[repr(C)]
    struct FindStreamData {
        size: i64,
        name: [u16; MAX_STREAM_NAME],
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn FindFirstStreamW(
            file: *const u16,
            level: i32,
            data: *mut FindStreamData,
            flags: u32,
        ) -> *mut core::ffi::c_void;
        fn FindNextStreamW(find: *mut core::ffi::c_void, data: *mut FindStreamData) -> i32;
        fn FindClose(find: *mut core::ffi::c_void) -> i32;
    }
    let wide = crate::host_fs::windows_verbatim_wide(path);
    let mut data = FindStreamData {
        size: 0,
        name: [0; MAX_STREAM_NAME],
    };
    let find = unsafe { FindFirstStreamW(wide.as_ptr(), 0, &mut data, 0) };
    if find as isize == -1 {
        let error = io::Error::last_os_error();
        return match error.raw_os_error() {
            Some(
                ERROR_HANDLE_EOF
                | ERROR_INVALID_PARAMETER
                | ERROR_NOT_SUPPORTED
                | ERROR_INVALID_FUNCTION,
            ) => Ok(Vec::new()),
            _ => Err(error),
        };
    }
    let mut streams = Vec::new();
    loop {
        let end = data
            .name
            .iter()
            .position(|&unit| unit == 0)
            .unwrap_or(MAX_STREAM_NAME);
        let Ok(full) = String::from_utf16(&data.name[..end]) else {
            unsafe { FindClose(find) };
            return Err(io::ErrorKind::InvalidData.into());
        };
        // `:name:$DATA`; the main stream is `::$DATA`.
        if let Some(name) = full
            .strip_prefix(':')
            .and_then(|rest| rest.strip_suffix(":$DATA"))
            .filter(|name| !name.is_empty())
        {
            streams.push((name.to_string(), data.size.max(0) as u64));
        }
        if unsafe { FindNextStreamW(find, &mut data) } == 0 {
            let error = io::Error::last_os_error();
            unsafe { FindClose(find) };
            if error.raw_os_error() != Some(ERROR_HANDLE_EOF) {
                return Err(error);
            }
            break;
        }
    }
    streams.sort_unstable();
    Ok(streams)
}

/// What Windows reports for one open file or folder.
#[cfg(windows)]
#[derive(Debug, Clone, Copy)]
pub(crate) struct WindowsFileInfo {
    pub attributes: u32,
    pub volume_serial: u32,
    pub links: u32,
    pub len: u64,
    pub index: u64,
    /// When it was made (FILETIME ticks).
    pub created: i64,
    /// Last content write (FILETIME ticks).
    pub last_write: i64,
    /// Last change to the content or the attributes (FILETIME ticks). No app
    /// can set it back the way it can set the write time.
    pub change: i64,
}

#[cfg(windows)]
pub(crate) const WINDOWS_FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
#[cfg(windows)]
pub(crate) const WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;

#[cfg(windows)]
pub(crate) fn windows_file_info(
    file: &impl std::os::windows::io::AsRawHandle,
) -> io::Result<WindowsFileInfo> {
    // FILETIME is two DWORDs (4-byte aligned), not a u64.
    #[repr(C)]
    #[derive(Default)]
    struct ByHandleFileInformation {
        file_attributes: u32,
        _creation_time: [u32; 2],
        _last_access_time: [u32; 2],
        _last_write_time: [u32; 2],
        volume_serial: u32,
        size_high: u32,
        size_low: u32,
        number_of_links: u32,
        index_high: u32,
        index_low: u32,
    }
    /// `FILE_BASIC_INFO`: LARGE_INTEGER times, 8-byte aligned.
    #[repr(C)]
    #[derive(Default)]
    struct FileBasicInfo {
        creation_time: i64,
        _last_access_time: i64,
        last_write_time: i64,
        change_time: i64,
        _file_attributes: u32,
    }
    const FILE_BASIC_INFO_CLASS: i32 = 0;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandle(
            file: *mut core::ffi::c_void,
            info: *mut ByHandleFileInformation,
        ) -> i32;
        fn GetFileInformationByHandleEx(
            file: *mut core::ffi::c_void,
            class: i32,
            info: *mut core::ffi::c_void,
            size: u32,
        ) -> i32;
    }
    let handle = file.as_raw_handle();
    let mut info = ByHandleFileInformation::default();
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut basic = FileBasicInfo::default();
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FILE_BASIC_INFO_CLASS,
            (&mut basic as *mut FileBasicInfo).cast(),
            std::mem::size_of::<FileBasicInfo>() as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(WindowsFileInfo {
        attributes: info.file_attributes,
        volume_serial: info.volume_serial,
        links: info.number_of_links,
        len: (u64::from(info.size_high) << 32) | u64::from(info.size_low),
        index: (u64::from(info.index_high) << 32) | u64::from(info.index_low),
        created: basic.creation_time,
        last_write: basic.last_write_time,
        change: basic.change_time,
    })
}

/// `path` itself, opened to read its attributes: a link or junction is not
/// followed, and no other app's sharing mode can refuse it.
#[cfg(windows)]
pub(crate) fn windows_open_attributes(path: &Path) -> io::Result<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_READ_ATTRIBUTES: u32 = 0x80;
    const FILE_SHARE_ALL: u32 = 0x1 | 0x2 | 0x4;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    std::fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_ALL)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

pub fn copy<P: AsRef<Path>, Q: AsRef<Path>>(from: P, to: Q) -> io::Result<u64> {
    let mut input = File::open(from)?;
    let mut output = File::create(to)?;
    io::copy(&mut input, &mut output)
}

pub fn set_permissions<P: AsRef<Path>>(path: P, perm: Permissions) -> io::Result<()> {
    let path = path.as_ref();
    match route(path)? {
        Route::Local => std::fs::set_permissions(path, perm),
        // Storage-access documents have no Unix mode bits. Vault durability
        // does not depend on them.
        Route::Bridge { .. } => Ok(()),
    }
}

pub fn canonicalize<P: AsRef<Path>>(path: P) -> io::Result<PathBuf> {
    let path = path.as_ref();
    match route(path)? {
        Route::Local => std::fs::canonicalize(path),
        Route::Bridge {
            logical,
            bridge,
            rel,
            ..
        } => match kind_of(bridge.as_ref(), &rel)? {
            NodeKind::Missing => Err(io::Error::new(
                io::ErrorKind::NotFound,
                "no such file or directory",
            )),
            NodeKind::File | NodeKind::Dir => Ok(logical),
        },
    }
}

/// `path` with every link in the part of it that exists resolved: where it
/// really is, or will be. Itself where the system resolves none of it, and on
/// a phone's tree, which has no links.
pub(crate) fn real_place(path: &Path) -> PathBuf {
    if is_bridge_path(path) {
        return path.to_path_buf();
    }
    path.ancestors()
        .find_map(|existing| {
            let real = std::fs::canonicalize(existing).ok()?;
            let rest = path.strip_prefix(existing).ok()?;
            Some(rest.components().fold(real, |place, part| place.join(part)))
        })
        .unwrap_or_else(|| path.to_path_buf())
}

pub struct ReadDir {
    inner: ReadDirInner,
}

/// `std` listings and entries are boxed: on Windows and macOS each one holds
/// the whole OS record (hundreds of bytes), and every entry is moved by value.
enum ReadDirInner {
    Std(Box<std::fs::ReadDir>),
    Listed(std::vec::IntoIter<DirEntry>),
}

impl Iterator for ReadDir {
    type Item = io::Result<DirEntry>;

    fn next(&mut self) -> Option<Self::Item> {
        match &mut self.inner {
            ReadDirInner::Std(read_dir) => {
                read_dir.next().map(|entry| entry.map(DirEntry::from_disk))
            }
            ReadDirInner::Listed(entries) => entries.next().map(Ok),
        }
    }
}

pub struct DirEntry {
    kind: DirEntryKind,
}

enum ListedKind {
    File,
    Dir,
}

enum DirEntryKind {
    Disk(Box<std::fs::DirEntry>),
    /// Kind and length came from the directory listing, so `file_type` does not
    /// open the document.
    Named {
        path: PathBuf,
        name: std::ffi::OsString,
        listed: ListedKind,
        /// `None` when the provider did not report a length. `Some(0)` is an
        /// empty file, not an unknown size.
        len: Option<u64>,
        /// Milliseconds since the Unix epoch, when the provider reported it.
        modified_ms: Option<i64>,
    },
}

impl DirEntry {
    fn from_disk(entry: std::fs::DirEntry) -> Self {
        Self {
            kind: DirEntryKind::Disk(Box::new(entry)),
        }
    }

    pub fn path(&self) -> PathBuf {
        match &self.kind {
            DirEntryKind::Disk(entry) => entry.path(),
            DirEntryKind::Named { path, .. } => path.clone(),
        }
    }

    pub fn file_name(&self) -> std::ffi::OsString {
        match &self.kind {
            DirEntryKind::Disk(entry) => entry.file_name(),
            DirEntryKind::Named { name, .. } => name.clone(),
        }
    }

    /// Length from the listing. `None` for a local entry, or when the provider
    /// omitted the size. `Some(0)` is a reported empty file.
    pub fn known_len(&self) -> Option<u64> {
        match &self.kind {
            DirEntryKind::Named { len, .. } => *len,
            DirEntryKind::Disk(_) => None,
        }
    }

    /// Last change from the listing, in milliseconds since the Unix epoch.
    /// `None` for a local entry, or when the provider omitted it.
    pub fn known_modified_ms(&self) -> Option<i64> {
        match &self.kind {
            DirEntryKind::Named { modified_ms, .. } => *modified_ms,
            DirEntryKind::Disk(_) => None,
        }
    }

    /// When the entry last changed: from the disk, or from the listing.
    /// `None` when neither says.
    pub fn modified(&self) -> Option<std::time::SystemTime> {
        match &self.kind {
            DirEntryKind::Disk(entry) => entry.metadata().and_then(|meta| meta.modified()).ok(),
            DirEntryKind::Named { modified_ms, .. } => u64::try_from((*modified_ms)?)
                .ok()
                .map(|ms| std::time::UNIX_EPOCH + std::time::Duration::from_millis(ms)),
        }
    }

    pub fn file_type(&self) -> io::Result<EntryFileType> {
        match &self.kind {
            DirEntryKind::Disk(entry) => Ok(EntryFileType::from_disk(entry.file_type()?)),
            DirEntryKind::Named { listed, .. } => {
                Ok(EntryFileType::listed(matches!(listed, ListedKind::Dir)))
            }
        }
    }

    pub fn metadata(&self) -> io::Result<Metadata> {
        match &self.kind {
            DirEntryKind::Disk(entry) => entry.metadata(),
            DirEntryKind::Named { path, .. } => metadata(path),
        }
    }
}

pub fn read_dir<P: AsRef<Path>>(path: P) -> io::Result<ReadDir> {
    let path = path.as_ref();
    match route(path)? {
        Route::Local => Ok(ReadDir {
            inner: ReadDirInner::Std(Box::new(std::fs::read_dir(path)?)),
        }),
        Route::Bridge {
            rel,
            bridge,
            logical,
            ..
        } => {
            let value = bridge_call(bridge.as_ref(), "list", serde_json::json!({ "rel": rel }))?;
            let entries = value
                .get("entries")
                .and_then(|item| item.as_array())
                .cloned()
                .unwrap_or_default();
            let mut listed = Vec::with_capacity(entries.len());
            for entry in entries {
                let Some(name) = entry.get("name").and_then(|item| item.as_str()) else {
                    continue;
                };
                if name.is_empty()
                    || name == "."
                    || name == ".."
                    || name.contains('/')
                    || name.contains('\0')
                {
                    continue;
                }
                let listed_kind = match entry.get("kind").and_then(|item| item.as_str()) {
                    Some("dir") => ListedKind::Dir,
                    Some("file") => ListedKind::File,
                    _ => continue,
                };
                // Missing or negative: the provider did not report a size.
                // Zero stays `Some(0)` so an empty file is not opened again.
                let len = entry.get("len").and_then(|item| item.as_u64());
                let modified_ms = entry.get("mtime").and_then(|item| item.as_i64());
                listed.push(DirEntry {
                    kind: DirEntryKind::Named {
                        path: logical.join(name),
                        name: std::ffi::OsString::from(name),
                        listed: listed_kind,
                        len,
                        modified_ms,
                    },
                });
            }
            Ok(ReadDir {
                inner: ReadDirInner::Listed(listed.into_iter()),
            })
        }
    }
}

#[derive(Clone, Debug)]
struct OpenFlags {
    read: bool,
    write: bool,
    append: bool,
    truncate: bool,
    create: bool,
    create_new: bool,
}

impl OpenFlags {
    fn read_only() -> Self {
        Self {
            read: true,
            write: false,
            append: false,
            truncate: false,
            create: false,
            create_new: false,
        }
    }

    fn wants_write(&self) -> bool {
        self.write || self.append || self.create || self.create_new || self.truncate
    }
}

fn open_bridge_file(bridge: &Bridged, rel: &str, flags: &OpenFlags) -> io::Result<std::fs::File> {
    let value = bridge_call(
        bridge,
        "open",
        serde_json::json!({
            "rel": rel,
            "read": flags.read || flags.append,
            "write": flags.wants_write(),
            "append": flags.append,
            "truncate": flags.truncate,
            "create": flags.create || flags.append,
            "create_new": flags.create_new,
        }),
    )?;
    detached_file(&value)
}

pub(crate) fn detached_file(value: &serde_json::Value) -> io::Result<std::fs::File> {
    let fd = value
        .get("fd")
        .and_then(|item| item.as_i64())
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "data folder open did not return a file",
            )
        })?;
    if fd < 0 || fd > i64::from(i32::MAX) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "data folder open returned a bad file descriptor",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::fd::FromRawFd;
        // The bridge detached this fd and transferred ownership to us.
        let raw = i32::try_from(fd).map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "data folder open returned a bad file descriptor",
            )
        })?;
        Ok(unsafe { std::fs::File::from_raw_fd(raw) })
    }
    #[cfg(not(unix))]
    {
        let _ = fd;
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "storage-access files are only available on Android",
        ))
    }
}

/// The mode of a new file on Unix unless its opener names another: only its
/// owner reads or writes it. Every file Upriv keeps is made so.
#[cfg(unix)]
const OWNER_ONLY_FILE_MODE: u32 = 0o600;

/// The mode the system gives a new file before its umask: a file the person
/// takes out of Upriv ([`OpenOptions::shared`]).
#[cfg(unix)]
const SYSTEM_DEFAULT_FILE_MODE: u32 = 0o666;

/// Open `path` as `flags` say. A file made on Unix takes `unix_mode`, or
/// [`OWNER_ONLY_FILE_MODE`] when none is named; a file of a storage-access
/// tree, and a file on another system, has no mode.
fn open_routed(
    path: &Path,
    flags: &OpenFlags,
    #[cfg(unix)] unix_mode: Option<u32>,
    #[cfg(unix)] unix_custom: Option<i32>,
    #[cfg(windows)] windows_custom: Option<u32>,
) -> io::Result<File> {
    match route(path)? {
        Route::Local => {
            let mut opts = StdOpenOptions::new();
            opts.read(flags.read)
                .write(flags.write || flags.append)
                .append(flags.append)
                .truncate(flags.truncate)
                .create(flags.create)
                .create_new(flags.create_new);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(unix_mode.unwrap_or(OWNER_ONLY_FILE_MODE));
                if let Some(custom) = unix_custom {
                    opts.custom_flags(custom);
                }
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                if let Some(custom) = windows_custom {
                    opts.custom_flags(custom);
                }
            }
            opts.open(path).map(File::local)
        }
        Route::Bridge { rel, bridge, .. } => {
            if !flags.wants_write() {
                if let NodeKind::Dir = kind_of(bridge.as_ref(), &rel)? {
                    return std::fs::File::open(dir_template_path()?).map(File::local);
                }
            }
            let mut file = open_bridge_file(bridge.as_ref(), &rel, flags)?;
            if flags.append {
                file.seek(io::SeekFrom::End(0))?;
            }
            if flags.truncate {
                // Providers that reject a truncating open still return a writable fd.
                // Shrink here. A filesystem with no truncate still accepts the write.
                // Growing a file may ignore the same errnos (`place_reserved` checks
                // the length). A swallowed truncate that still reports bytes must not.
                if let Err(error) = file.set_len(0) {
                    if !bridge_truncate_unsupported(&error) {
                        return Err(error);
                    }
                    if file.metadata().is_ok_and(|meta| meta.len() > 0) {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidInput,
                            "truncate left the previous bytes",
                        ));
                    }
                }
            }
            Ok(File::bridge(file))
        }
    }
}

#[derive(Debug)]
pub struct File {
    inner: std::fs::File,
    /// Opened through the storage-access bridge. `fsync` / `ftruncate` may be
    /// unsupported on that descriptor.
    bridge: bool,
}

impl File {
    fn local(inner: std::fs::File) -> Self {
        Self {
            inner,
            bridge: false,
        }
    }

    fn bridge(inner: std::fs::File) -> Self {
        Self {
            inner,
            bridge: true,
        }
    }

    fn ignore_bridge_unsupported(&self, error: io::Error) -> io::Result<()> {
        if self.bridge && unsupported_fs_op(&error) {
            Ok(())
        } else {
            Err(error)
        }
    }

    pub fn open<P: AsRef<Path>>(path: P) -> io::Result<Self> {
        OpenOptions::new().read(true).open(path)
    }

    /// Create or truncate `path` for writing. A file made on Unix is
    /// owner-only, as every file Upriv keeps.
    pub fn create<P: AsRef<Path>>(path: P) -> io::Result<Self> {
        OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(path)
    }

    #[cfg(windows)]
    pub(crate) fn windows_info(&self) -> io::Result<WindowsFileInfo> {
        windows_file_info(&self.inner)
    }

    pub fn metadata(&self) -> io::Result<Metadata> {
        self.inner.metadata()
    }

    /// Number of directory entries pointing at this open file, or `None` when
    /// opened through the storage-access bridge (which has no hard links).
    pub(crate) fn link_count(&self) -> io::Result<Option<u64>> {
        if self.bridge {
            return Ok(None);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Ok(Some(self.inner.metadata()?.nlink()))
        }
        #[cfg(windows)]
        {
            Ok(Some(u64::from(windows_file_info(&self.inner)?.links)))
        }
        #[cfg(not(any(unix, windows)))]
        {
            Ok(None)
        }
    }

    /// Whether another directory entry shares this file (`nlink > 1`). Used
    /// before in-place overwrite-before-unlink so an attacker-planted hard link
    /// cannot turn a wipe into corruption of an unrelated victim file.
    pub(crate) fn has_other_links(&self) -> io::Result<bool> {
        Ok(self.link_count()?.is_some_and(|n| n > 1))
    }

    /// The file itself, for a call that takes several local files at once;
    /// `None` for one opened through the storage-access bridge.
    pub(crate) fn as_local(&self) -> Option<&std::fs::File> {
        (!self.bridge).then_some(&self.inner)
    }

    pub fn set_len(&self, size: u64) -> io::Result<()> {
        self.inner.set_len(size).or_else(|error| {
            if self.bridge && bridge_truncate_unsupported(&error) {
                Ok(())
            } else {
                Err(error)
            }
        })
    }

    /// A removable drive behind the bridge drops unflushed bytes when it is
    /// pulled, so this syncs like a local file. Callers sync once per commit
    /// point, not per chunk.
    pub fn sync_all(&self) -> io::Result<()> {
        self.inner
            .sync_all()
            .or_else(|error| self.ignore_bridge_unsupported(error))
    }

    pub fn sync_data(&self) -> io::Result<()> {
        self.inner
            .sync_data()
            .or_else(|error| self.ignore_bridge_unsupported(error))
    }

    pub fn set_permissions(&self, perm: Permissions) -> io::Result<()> {
        self.inner
            .set_permissions(perm)
            .or_else(|error| self.ignore_bridge_unsupported(error))
    }

    pub fn try_clone(&self) -> io::Result<Self> {
        self.inner.try_clone().map(|inner| Self {
            inner,
            bridge: self.bridge,
        })
    }
}

impl Read for File {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        #[cfg(all(test, unix))]
        let buf = {
            let readable = test_bad_sectors::readable(&self.inner, buf.len())?;
            &mut buf[..readable]
        };
        self.inner.read(buf)
    }
}

impl Write for File {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.inner.write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

impl Seek for File {
    fn seek(&mut self, pos: io::SeekFrom) -> io::Result<u64> {
        self.inner.seek(pos)
    }
}

#[cfg(unix)]
impl std::os::fd::AsRawFd for File {
    fn as_raw_fd(&self) -> std::os::fd::RawFd {
        self.inner.as_raw_fd()
    }
}

#[cfg(unix)]
impl std::os::fd::AsFd for File {
    fn as_fd(&self) -> std::os::fd::BorrowedFd<'_> {
        self.inner.as_fd()
    }
}

#[cfg(windows)]
impl std::os::windows::io::AsRawHandle for File {
    fn as_raw_handle(&self) -> std::os::windows::io::RawHandle {
        self.inner.as_raw_handle()
    }
}

#[derive(Clone, Debug)]
pub struct OpenOptions {
    flags: OpenFlags,
    #[cfg(unix)]
    mode: Option<u32>,
    #[cfg(unix)]
    custom_flags: Option<i32>,
    #[cfg(windows)]
    custom_flags: Option<u32>,
}

impl OpenOptions {
    pub fn new() -> Self {
        Self {
            flags: OpenFlags {
                read: false,
                write: false,
                append: false,
                truncate: false,
                create: false,
                create_new: false,
            },
            #[cfg(unix)]
            mode: None,
            #[cfg(unix)]
            custom_flags: None,
            #[cfg(windows)]
            custom_flags: None,
        }
    }

    pub fn read(&mut self, read: bool) -> &mut Self {
        self.flags.read = read;
        self
    }

    pub fn write(&mut self, write: bool) -> &mut Self {
        self.flags.write = write;
        self
    }

    pub fn append(&mut self, append: bool) -> &mut Self {
        self.flags.append = append;
        self
    }

    pub fn truncate(&mut self, truncate: bool) -> &mut Self {
        self.flags.truncate = truncate;
        self
    }

    pub fn create(&mut self, create: bool) -> &mut Self {
        self.flags.create = create;
        self
    }

    pub fn create_new(&mut self, create_new: bool) -> &mut Self {
        self.flags.create_new = create_new;
        self
    }

    /// A file this makes takes the mode the system gives a new file, not
    /// the owner-only mode of every file Upriv keeps: for a file the person
    /// takes out, such as an export. Only Unix has modes.
    pub fn shared(&mut self) -> &mut Self {
        #[cfg(unix)]
        {
            self.mode = Some(SYSTEM_DEFAULT_FILE_MODE);
        }
        self
    }

    /// Stable stand-in for `OpenOptionsExt::custom_flags`. Rust 1.94's Windows
    /// trait also requires unstable `freeze_last_*` methods, so this wrapper
    /// cannot implement the trait.
    #[cfg(windows)]
    pub(crate) fn custom_flags(&mut self, flags: u32) -> &mut Self {
        self.custom_flags = Some(flags);
        self
    }

    pub fn open<P: AsRef<Path>>(&self, path: P) -> io::Result<File> {
        #[cfg(unix)]
        {
            open_routed(path.as_ref(), &self.flags, self.mode, self.custom_flags)
        }
        #[cfg(windows)]
        {
            open_routed(path.as_ref(), &self.flags, self.custom_flags)
        }
        #[cfg(not(any(unix, windows)))]
        {
            open_routed(path.as_ref(), &self.flags)
        }
    }
}

impl Default for OpenOptions {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(unix)]
impl std::os::unix::fs::OpenOptionsExt for OpenOptions {
    fn mode(&mut self, mode: u32) -> &mut Self {
        self.mode = Some(mode);
        self
    }

    fn custom_flags(&mut self, flags: i32) -> &mut Self {
        self.custom_flags = Some(flags);
        self
    }
}

/// Sectors the disk does not read, for a test: a read that reaches one fails
/// as the system's does, and one before it stops at its start.
#[cfg(all(test, unix))]
pub(crate) mod test_bad_sectors {
    use std::io::{self, Seek};
    use std::os::unix::fs::MetadataExt;
    use std::path::Path;
    use std::sync::Mutex;

    const SECTOR: u64 = 4096;

    /// `(device, inode, where the sector starts)`.
    type Sector = (u64, u64, u64);

    static BAD: Mutex<Vec<Sector>> = Mutex::new(Vec::new());

    /// The sector reads again once this goes.
    pub(crate) struct BadSector(Sector);

    impl Drop for BadSector {
        fn drop(&mut self) {
            crate::session::lock_table(&BAD).retain(|bad| *bad != self.0);
        }
    }

    /// The sector of the file at `path` that holds the byte `at` goes bad.
    pub(crate) fn bad_sector(path: &Path, at: u64) -> BadSector {
        let meta = std::fs::metadata(path).unwrap();
        let sector = (meta.dev(), meta.ino(), at / SECTOR * SECTOR);
        crate::session::lock_table(&BAD).push(sector);
        BadSector(sector)
    }

    pub(super) fn readable(mut file: &std::fs::File, len: usize) -> io::Result<usize> {
        let bad = crate::session::lock_table(&BAD).clone();
        if bad.is_empty() || len == 0 {
            return Ok(len);
        }
        let meta = file.metadata()?;
        let at = file.stream_position()?;
        let mut end = at + len as u64;
        for (_, _, start) in bad
            .into_iter()
            .filter(|(device, inode, _)| (*device, *inode) == (meta.dev(), meta.ino()))
        {
            if (start..start + SECTOR).contains(&at) && at < meta.len() {
                return Err(io::Error::from_raw_os_error(libc::EIO));
            }
            if start > at {
                end = end.min(start);
            }
        }
        Ok((end - at) as usize)
    }
}

/// A stand-in for the phone's storage-access bridge, over a folder of the
/// disk, for tests here and in the modules that reach a phone's trees.
#[cfg(test)]
pub(crate) mod test_bridge {
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};

    use super::SafBridge;

    /// Held by every test that mounts a bridge as the data folder, which is
    /// one for the whole process.
    pub(crate) static MOUNT_LOCK: Mutex<()> = Mutex::new(());

    /// Local stand-in for `SafFs`. Rename replaces an existing file, as the
    /// Android bridge does.
    pub(crate) struct TempBridge {
        /// The folder every address names a place in: `content://test/<path
        /// in base>`, the same for every bridge over it.
        base: PathBuf,
        /// The folder `rel` starts from; `rebind` moves it.
        root: Mutex<PathBuf>,
        /// Every op answers `unavailable`, like a pulled drive.
        pub(crate) unreachable: AtomicBool,
        /// A read-only open shows the same bytes under another file identity
        /// than a read-write one, as a phone's provider can.
        pub(crate) read_only_apart: AtomicBool,
        /// The provider reports no date, as some may.
        pub(crate) undated: AtomicBool,
        /// At most this many bytes are free on its drive.
        pub(crate) free_at_most: AtomicU64,
        pub(crate) stats: AtomicU32,
        pub(crate) opens: AtomicU32,
        /// Truncating opens of a file that already existed.
        pub(crate) truncated_in_place: AtomicU32,
    }

    impl TempBridge {
        pub(crate) fn new(root: &Path) -> Self {
            Self::at(root, "")
        }

        /// A bridge of the folder `content://test/<rel>` in `base`.
        pub(crate) fn at(base: &Path, rel: &str) -> Self {
            Self {
                base: base.to_path_buf(),
                root: Mutex::new(address_path(base, rel)),
                unreachable: AtomicBool::new(false),
                read_only_apart: AtomicBool::new(false),
                undated: AtomicBool::new(false),
                free_at_most: AtomicU64::new(u64::MAX),
                stats: AtomicU32::new(0),
                opens: AtomicU32::new(0),
                truncated_in_place: AtomicU32::new(0),
            }
        }

        pub(crate) fn path(&self, rel: &str) -> PathBuf {
            let root = self.root.lock().unwrap().clone();
            if rel.is_empty() {
                root
            } else {
                root.join(rel)
            }
        }

        /// A file's size and last change, as a provider answers them.
        fn add_details(&self, entry: &mut serde_json::Value, meta: &std::fs::Metadata) {
            entry["len"] = serde_json::json!(meta.len());
            if self.undated.load(Ordering::Relaxed) {
                return;
            }
            let modified = meta.modified().unwrap();
            let since = modified.duration_since(std::time::UNIX_EPOCH).unwrap();
            entry["mtime"] = serde_json::json!(since.as_millis() as u64);
        }

        /// The address of what `path` names.
        fn address(&self, path: &Path) -> String {
            let rel = path.strip_prefix(&self.base).unwrap_or(path);
            format!("content://test/{}", rel.display())
        }
    }

    /// A picked tree mounted at its own root, dropped with the value. Its
    /// read-only opens show another file identity, as a phone's can.
    pub(crate) struct TreeMounted {
        pub(crate) dir: tempfile::TempDir,
        pub(crate) bridge: Arc<TempBridge>,
        uri: String,
        pub(crate) root: PathBuf,
    }

    impl TreeMounted {
        pub(crate) fn new(tree_uri: &str) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let bridge = Arc::new(TempBridge::new(dir.path()));
            bridge.read_only_apart.store(true, Ordering::Relaxed);
            let root = super::mount_tree(tree_uri, bridge.clone());
            Self {
                dir,
                bridge,
                uri: tree_uri.to_string(),
                root,
            }
        }

        pub(crate) fn names(&self) -> Vec<String> {
            let mut names: Vec<_> = std::fs::read_dir(self.dir.path())
                .unwrap()
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            names.sort();
            names
        }
    }

    impl Drop for TreeMounted {
        fn drop(&mut self) {
            super::unmount_tree(&self.uri);
        }
    }

    /// The folder of `base` that `content://test/<rel>` names.
    fn address_path(base: &Path, rel: &str) -> PathBuf {
        let rel = rel.trim_matches('/');
        if rel.is_empty() {
            base.to_path_buf()
        } else {
            base.join(rel)
        }
    }

    /// The bytes of `path` in a file of their own.
    fn copy_apart(path: &Path) -> std::io::Result<std::fs::File> {
        use std::io::Seek;
        let mut apart = tempfile::tempfile()?;
        std::io::copy(&mut std::fs::File::open(path)?, &mut apart)?;
        apart.rewind()?;
        Ok(apart)
    }

    impl SafBridge for TempBridge {
        fn dispatch(&self, op: &str, payload: &str) -> std::io::Result<String> {
            let value: serde_json::Value = serde_json::from_str(payload)
                .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
            let rel = value
                .get("rel")
                .and_then(|item| item.as_str())
                .unwrap_or("");
            let path = self.path(rel);
            let ok = |body: serde_json::Value| {
                let mut out = body;
                out["ok"] = serde_json::json!(true);
                Ok(out.to_string())
            };
            let err = |code: &str| {
                Ok(serde_json::json!({ "ok": false, "err": code, "message": code }).to_string())
            };
            if self.unreachable.load(Ordering::Relaxed) {
                return err("unavailable");
            }
            match op {
                "stat" => {
                    self.stats.fetch_add(1, Ordering::Relaxed);
                    let meta = match std::fs::symlink_metadata(&path) {
                        Ok(meta) => meta,
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                            return ok(serde_json::json!({ "kind": "missing" }))
                        }
                        Err(error) => return Err(error),
                    };
                    let kind = if meta.is_dir() { "dir" } else { "file" };
                    let mut body = serde_json::json!({ "kind": kind });
                    // As the phone's bridge: a file's size and date, and the
                    // document's URI, only when asked.
                    if value["details"] == true && meta.is_file() {
                        self.add_details(&mut body, &meta);
                    }
                    if value["identity"] == true {
                        body["identity"] = serde_json::json!(self.address(&path));
                    }
                    ok(body)
                }
                "mkdir" => match std::fs::create_dir(&path) {
                    Ok(()) => ok(serde_json::json!({})),
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                        err("already_exists")
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => err("not_found"),
                    Err(error) => Err(error),
                },
                "remove_file" => match std::fs::remove_file(&path) {
                    Ok(()) => ok(serde_json::json!({})),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => err("not_found"),
                    Err(error) => Err(error),
                },
                "remove_dir" => match std::fs::remove_dir(&path) {
                    Ok(()) => ok(serde_json::json!({})),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => err("not_found"),
                    Err(error) if error.kind() == std::io::ErrorKind::DirectoryNotEmpty => {
                        err("not_empty")
                    }
                    Err(error) => Err(error),
                },
                "remove_dir_all" => match std::fs::remove_dir_all(&path) {
                    Ok(()) => ok(serde_json::json!({})),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => err("not_found"),
                    Err(error) => Err(error),
                },
                "rename" => {
                    let from = self.path(
                        value
                            .get("from")
                            .and_then(|item| item.as_str())
                            .unwrap_or(""),
                    );
                    let to =
                        self.path(value.get("to").and_then(|item| item.as_str()).unwrap_or(""));
                    match std::fs::rename(&from, &to) {
                        Ok(()) => ok(serde_json::json!({})),
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                            err("not_found")
                        }
                        Err(error) => Err(error),
                    }
                }
                "space" => {
                    let most = self.free_at_most.load(Ordering::Relaxed);
                    let free = super::free_bytes(&self.base).map(|free| free.min(most));
                    ok(serde_json::json!({ "free": free }))
                }
                "rebind" => {
                    let uri = value["uri"].as_str().unwrap_or("");
                    let Some(rel) = uri.strip_prefix("content://test/") else {
                        return err("invalid_input");
                    };
                    *self.root.lock().unwrap() = address_path(&self.base, rel);
                    ok(serde_json::json!({}))
                }
                "list" => {
                    let mut entries = Vec::new();
                    for entry in std::fs::read_dir(&path)? {
                        let entry = entry?;
                        let name = entry.file_name();
                        let Some(name) = name.to_str() else {
                            continue;
                        };
                        let kind = entry.file_type()?;
                        let node = if kind.is_dir() {
                            "dir"
                        } else if kind.is_symlink() {
                            continue;
                        } else {
                            "file"
                        };
                        let mut listed = serde_json::json!({ "name": name, "kind": node });
                        if node == "file" {
                            self.add_details(&mut listed, &entry.metadata()?);
                        }
                        entries.push(listed);
                    }
                    ok(serde_json::json!({ "entries": entries }))
                }
                "open" => {
                    self.opens.fetch_add(1, Ordering::Relaxed);
                    let mut opts = std::fs::OpenOptions::new();
                    let read = value
                        .get("read")
                        .and_then(|item| item.as_bool())
                        .unwrap_or(false);
                    let write = value
                        .get("write")
                        .and_then(|item| item.as_bool())
                        .unwrap_or(false);
                    let truncate = value
                        .get("truncate")
                        .and_then(|item| item.as_bool())
                        .unwrap_or(false);
                    let create = value
                        .get("create")
                        .and_then(|item| item.as_bool())
                        .unwrap_or(false);
                    let create_new = value
                        .get("create_new")
                        .and_then(|item| item.as_bool())
                        .unwrap_or(false);
                    if truncate && path.is_file() {
                        self.truncated_in_place.fetch_add(1, Ordering::Relaxed);
                    }
                    opts.read(read || write)
                        .write(write)
                        .truncate(truncate)
                        .create(create)
                        .create_new(create_new);
                    let opened = if !write && self.read_only_apart.load(Ordering::Relaxed) {
                        copy_apart(&path)
                    } else {
                        opts.open(&path)
                    };
                    match opened {
                        Ok(file) => {
                            #[cfg(unix)]
                            let fd = {
                                use std::os::fd::IntoRawFd;
                                file.into_raw_fd() as isize
                            };
                            #[cfg(windows)]
                            let fd = {
                                use std::os::windows::io::IntoRawHandle;
                                file.into_raw_handle() as isize
                            };
                            #[cfg(not(any(unix, windows)))]
                            let fd = {
                                drop(file);
                                0isize
                            };
                            ok(serde_json::json!({ "fd": fd }))
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                            err("not_found")
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                            err("already_exists")
                        }
                        Err(error) => Err(error),
                    }
                }
                _ => err("other"),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::atomic::Ordering;
    use std::sync::{Arc, Mutex};

    use super::test_bridge::{TempBridge, TreeMounted, MOUNT_LOCK as TEST_MOUNT};
    use super::{free_bytes, mount_bridge, tree_key, unmount, SafBridge, SAF_DATA_FOLDER};

    #[cfg(windows)]
    #[test]
    fn a_windows_path_takes_either_separator() {
        let wide = |path: &str| {
            let units = super::windows_verbatim_wide(Path::new(path));
            String::from_utf16(&units).unwrap()
        };
        assert_eq!(
            wide(r"C:\Upriv\.upriv/vaults"),
            "\\\\?\\C:\\Upriv\\.upriv\\vaults\0"
        );
        assert_eq!(wide(r"\\?\C:\Upriv/a"), "\\\\?\\C:\\Upriv\\a\0");
        assert_eq!(wide(r"\\nas\share/a"), "\\\\?\\UNC\\nas\\share\\a\0");
        assert_eq!(wide("a/b"), "a\\b\0");

        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join(".upriv/vaults");
        std::fs::create_dir_all(&folder).unwrap();
        assert!(free_bytes(&folder).is_some());
    }

    #[cfg(windows)]
    #[test]
    fn a_path_is_held_exact_and_told_without_the_prefix() {
        use super::{exact_path, path_text};
        for (path, exact, text) in [
            (r"C:\", r"\\?\C:\", r"C:\"),
            (r"C:\Notes\", r"\\?\C:\Notes", r"C:\Notes"),
            (r"c:/a//b/.\c. ", r"\\?\c:\a\b\c. ", r"c:\a\b\c. "),
            (r"\\nas\share", r"\\?\UNC\nas\share\", r"\\nas\share\"),
            (r"\\nas\share\a", r"\\?\UNC\nas\share\a", r"\\nas\share\a"),
            (r"\\?\C:\a", r"\\?\C:\a", r"C:\a"),
            // No drive letter: the prefix is part of the only name it has.
            (
                r"\\?\Volume{b75e2c83-0000-0000-0000-602f00000000}\a",
                r"\\?\Volume{b75e2c83-0000-0000-0000-602f00000000}\a",
                r"\\?\Volume{b75e2c83-0000-0000-0000-602f00000000}\a",
            ),
            (r"C:\a\..\b", r"\\?\C:\b", r"C:\b"),
            (r"C:\..\..\b", r"\\?\C:\b", r"C:\b"),
            (r"C:a", r"C:a", r"C:a"),
            (r"a\b", r"a\b", r"a\b"),
        ] {
            let held = exact_path(Path::new(path));
            assert_eq!(held.to_str(), Some(exact), "{path}");
            assert_eq!(path_text(&held), text, "{path}");
            assert_eq!(exact_path(Path::new(&path_text(&held))), held, "{path}");
        }

        // Each file is the one its name says.
        let tmp = tempfile::tempdir().unwrap();
        let folder = exact_path(tmp.path());
        for name in ["notes", "notes.", "notes "] {
            std::fs::write(folder.join(name), name).unwrap();
        }
        for name in ["notes", "notes.", "notes "] {
            assert_eq!(std::fs::read_to_string(folder.join(name)).unwrap(), name);
        }
    }

    /// A tree is reached at the folder its key names, and `state.json` keeps
    /// such paths across launches (an unfinished export's file), so the key
    /// is pinned to a value computed apart from this code.
    #[test]
    fn a_tree_key_is_the_start_of_sha256_of_its_trimmed_uri() {
        let uri = "content://com.android.externalstorage.documents/tree/primary%3ADocuments";
        assert_eq!(tree_key(uri), "8794949a00b779d72d48b1b1d78ad769");
        assert_eq!(tree_key(&format!(" {uri}\n")), tree_key(uri));
    }

    #[test]
    fn free_bytes_reports_a_number_for_a_missing_leaf() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(free_bytes(&tmp.path().join("missing/leaf")).is_some_and(|bytes| bytes > 0));
    }

    struct Mounted {
        dir: tempfile::TempDir,
        bridge: Arc<TempBridge>,
    }

    impl Mounted {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let bridge = Arc::new(TempBridge::new(dir.path()));
            mount_bridge(bridge.clone());
            Self { dir, bridge }
        }

        fn root(&self) -> &Path {
            self.dir.path()
        }
    }

    impl Drop for Mounted {
        fn drop(&mut self) {
            unmount();
        }
    }

    /// A bridge whose `mkdir` finds the folder another worker made since its
    /// stat said missing, or whose `mkdir` fails outright.
    struct RacingMkdir {
        inner: TempBridge,
        fails: bool,
    }

    impl SafBridge for RacingMkdir {
        fn dispatch(&self, op: &str, payload: &str) -> std::io::Result<String> {
            if op == "mkdir" {
                if self.fails {
                    return Ok(
                        serde_json::json!({ "ok": false, "err": "denied", "message": "denied" })
                            .to_string(),
                    );
                }
                let value: serde_json::Value = serde_json::from_str(payload).unwrap();
                let rel = value["rel"].as_str().unwrap();
                std::fs::create_dir(self.inner.path(rel)).unwrap();
            }
            self.inner.dispatch(op, payload)
        }
    }

    #[test]
    fn making_folders_takes_one_another_worker_made_and_reports_a_real_failure() {
        let _guard = TEST_MOUNT.lock().unwrap();
        for fails in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            mount_bridge(Arc::new(RacingMkdir {
                inner: TempBridge::new(dir.path()),
                fails,
            }));
            let made = super::create_dir_all(Path::new(SAF_DATA_FOLDER).join("store/data/ab"));
            unmount();
            if fails {
                assert!(made.is_err(), "a folder that is not there is not made");
                assert!(!dir.path().join("store").exists());
            } else {
                made.unwrap();
                assert!(dir.path().join("store/data/ab").is_dir());
            }
        }
    }

    #[test]
    fn unmounted_saf_root_is_not_created_on_disk() {
        let _guard = TEST_MOUNT.lock().unwrap();
        unmount();
        let error = super::create_dir_all(SAF_DATA_FOLDER).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
        let error = super::probe_mounted().unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
        assert!(!Path::new(SAF_DATA_FOLDER).exists());
    }

    #[test]
    fn a_storage_access_folder_is_known_by_its_document() {
        let _guard = TEST_MOUNT.lock().unwrap();
        let data = Mounted::new();
        std::fs::create_dir(data.root().join(".upriv")).unwrap();
        let upriv = Path::new(SAF_DATA_FOLDER).join(".upriv");
        assert_eq!(
            super::directory_identity(&upriv).unwrap(),
            b"content://test/.upriv".to_vec()
        );
        assert!(super::directory_identity(&Path::new(SAF_DATA_FOLDER).join("gone")).is_err());
    }

    /// Two picked trees lead to one folder by the address of each tree, with
    /// the folder's document at its end.
    #[cfg(unix)]
    #[test]
    fn a_folder_two_trees_lead_to_is_one_folder() {
        let dir = tempfile::tempdir().unwrap();
        for folder in ["shared/notes", "shared/other", "tree/a", "tree/b"] {
            std::fs::create_dir_all(dir.path().join(folder)).unwrap();
        }
        let roots = ["a", "b"].map(|tree| {
            let document = dir.path().join("tree").join(tree).join("document");
            std::os::unix::fs::symlink(dir.path().join("shared"), document).unwrap();
            let bridge = TempBridge::at(dir.path(), &format!("tree/{tree}/document"));
            super::mount_tree(
                &format!("content://test/one-folder/{tree}"),
                Arc::new(bridge),
            )
        });
        let [by_a, by_b] = roots.each_ref().map(|root| root.join("notes"));
        assert_ne!(
            super::directory_identity(&by_a).unwrap(),
            super::directory_identity(&by_b).unwrap()
        );
        let notes = super::folder_identity(&by_a).unwrap();
        assert_eq!(notes, super::folder_identity(&by_b).unwrap());
        assert_ne!(
            notes,
            super::folder_identity(&roots[1].join("other")).unwrap()
        );
        for tree in ["a", "b"] {
            super::unmount_tree(&format!("content://test/one-folder/{tree}"));
        }
    }

    #[cfg(unix)]
    fn mode_of(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[cfg(unix)]
    #[test]
    fn a_private_folder_is_its_owner_s_alone() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("folder");
        super::create_dir_private(&folder).unwrap();
        assert_eq!(mode_of(&folder), 0o700);
        let error = super::create_dir_private(&folder).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
    }

    #[cfg(unix)]
    #[test]
    fn private_folders_along_a_path_are_owner_only_and_one_already_there_keeps_its_mode() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let shared = dir.path().join("shared");
        std::fs::create_dir(&shared).unwrap();
        std::fs::set_permissions(&shared, std::fs::Permissions::from_mode(0o755)).unwrap();
        let leaf = shared.join("one/two");
        super::create_dir_all_private(&leaf).unwrap();
        assert_eq!(mode_of(&shared), 0o755);
        assert_eq!(mode_of(&shared.join("one")), 0o700);
        assert_eq!(mode_of(&leaf), 0o700);
        super::create_dir_all_private(&leaf).unwrap();
    }

    #[test]
    fn bridge_partial_identity_reopens_without_truncating_and_rejects_replacement() {
        use crate::paths::{open_nofollow, NofollowMode};
        use crate::runtime_state::PartialIdentity;

        let _guard = TEST_MOUNT.lock().unwrap();
        let mounted = Mounted::new();
        let path = Path::new(SAF_DATA_FOLDER).join("backup.zip.partial");
        let local = mounted.root().join("backup.zip.partial");
        assert!(matches!(
            PartialIdentity::identity_mode(&local),
            NofollowMode::Read
        ));
        assert!(matches!(
            PartialIdentity::identity_mode(&path),
            NofollowMode::ReadWrite
        ));
        let file = open_nofollow(&path, NofollowMode::CreateNew).unwrap();
        let proof = PartialIdentity::capture(&path, &file).unwrap();
        drop(file);
        std::fs::write(&local, b"original").unwrap();
        assert!(proof.matches(&path));
        assert_eq!(std::fs::read(&local).unwrap(), b"original");
        std::fs::rename(&local, mounted.root().join("aside")).unwrap();
        std::fs::write(&local, b"replaced").unwrap();
        assert!(!proof.matches(&path));
    }

    #[test]
    fn private_folders_in_a_tree_are_made_through_its_bridge() {
        let _guard = TEST_MOUNT.lock().unwrap();
        let mounted = Mounted::new();
        let root = Path::new(SAF_DATA_FOLDER);
        super::create_dir_all_private(root.join(".upriv/vaults")).unwrap();
        super::create_dir_private(root.join(".upriv/logs")).unwrap();
        assert!(mounted.root().join(".upriv/vaults").is_dir());
        assert!(mounted.root().join(".upriv/logs").is_dir());
        drop(mounted);
        let error = super::create_dir_private(root.join(".upriv")).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
        let error = super::create_dir_all_private(root.join(".upriv")).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
        assert!(!root.exists());
    }

    #[test]
    fn a_phone_row_whose_tree_is_not_mounted_fails_and_is_found_once_mounted() {
        use crate::folder_list::data_folder::{save_data_folder_list, DataFolderList};
        use crate::folder_list::{Choice, DeviceGroup, Row};
        use crate::paths::{resolve_data_folder, ResolveDataFolder, ResolveDataFolderOptions};

        let _env = crate::paths::ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _guard = TEST_MOUNT.lock().unwrap();
        let _vars =
            crate::paths::EnvGuard::capture(&["APPIMAGE", "UPRIV_DEFAULT_DATA_FOLDER_ANCHOR"]);
        unmount();
        let home = tempfile::tempdir().unwrap();
        std::env::remove_var("APPIMAGE");
        std::env::set_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR", home.path());
        let device = crate::device::this_device();
        let mut list = DataFolderList::default();
        list.devices.0.insert(
            device.id.clone().expect("tests need this device's ID"),
            DeviceGroup {
                membership: None,
                rows: vec![Row {
                    number: 1,
                    name: String::new(),
                    path: "content://com.android.externalstorage.documents/tree/1234-5678%3AUpriv"
                        .into(),
                    id: None,
                }],
                order: vec![Choice::Row(1)],
                first: None,
                next_number: 2,
                system: crate::device::DeviceSystem::Android,
            },
        );
        save_data_folder_list(home.path(), &list).unwrap();

        assert!(crate::paths::chosen_data_folder().unwrap().is_none());
        assert!(matches!(
            resolve_data_folder(ResolveDataFolderOptions::default()).unwrap(),
            ResolveDataFolder::ChoiceFailed { .. }
        ));

        let _mounted = Mounted::new();
        let logical = Path::new(SAF_DATA_FOLDER);
        crate::paths::initialize_data_folder(logical).unwrap();
        let found = crate::paths::chosen_data_folder().unwrap().unwrap();
        assert_eq!(found.root(), logical);
        std::env::remove_var("UPRIV_DEFAULT_DATA_FOLDER_ANCHOR");
    }

    /// A pulled drive keeps the old bytes only if the live document is never
    /// truncated: every rewrite goes to a new document that replaces it.
    #[test]
    fn bridge_rewrite_never_truncates_the_live_file() {
        let _guard = TEST_MOUNT.lock().unwrap();
        let mounted = Mounted::new();
        let logical = Path::new(SAF_DATA_FOLDER).join(".upriv/app_settings.toml");
        crate::paths::write_bytes_atomic(&logical, b"theme = \"dark\"\nlocale = \"en\"\n").unwrap();
        crate::paths::write_bytes_atomic(&logical, b"theme = \"light\"\n").unwrap();
        assert_eq!(super::read(&logical).unwrap(), b"theme = \"light\"\n");
        assert_eq!(mounted.bridge.truncated_in_place.load(Ordering::Relaxed), 0);
        let names: Vec<_> = std::fs::read_dir(mounted.root().join(".upriv"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["app_settings.toml".to_string()]);
    }

    /// A removed drive is an I/O failure of the data folder, not a deleted `.upriv`.
    #[test]
    fn unreachable_bridge_is_not_a_missing_data_folder() {
        let _guard = TEST_MOUNT.lock().unwrap();
        let mounted = Mounted::new();
        let logical = Path::new(SAF_DATA_FOLDER);
        crate::paths::initialize_data_folder(logical).unwrap();
        mounted.bridge.unreachable.store(true, Ordering::Relaxed);

        match crate::paths::validate_data_folder(logical) {
            Err(crate::UprivError::Io(error)) => assert!(super::is_unreachable(&error)),
            other => panic!("expected an unreachable I/O error, got {other:?}"),
        }
        assert_eq!(
            crate::paths::inspect_data_folder_at(logical),
            crate::paths::DataFolderContent::Unreadable
        );
        match crate::paths::DataFolder::discover(logical) {
            Err(crate::UprivError::Io(error)) => assert!(super::is_unreachable(&error)),
            other => panic!("expected an unreachable I/O error, got {other:?}"),
        }

        mounted.bridge.unreachable.store(false, Ordering::Relaxed);
        assert_eq!(
            crate::paths::inspect_data_folder_at(logical),
            crate::paths::DataFolderContent::Valid
        );
    }

    /// Like the phone's bridge: a stat of a kind answers what an earlier one
    /// found, until an operation misses, which makes every later one ask again.
    struct RemembersFound {
        inner: TempBridge,
        found: Mutex<std::collections::HashMap<String, String>>,
    }

    impl SafBridge for RemembersFound {
        fn dispatch(&self, op: &str, payload: &str) -> std::io::Result<String> {
            let value: serde_json::Value = serde_json::from_str(payload).unwrap_or_default();
            let rel = value["rel"].as_str().unwrap_or("").to_string();
            let kind_only = op == "stat" && value["details"] != true;
            if kind_only {
                if let Some(answer) = self.found.lock().unwrap().get(&rel) {
                    return Ok(answer.clone());
                }
            }
            let answer = self.inner.dispatch(op, payload)?;
            let parsed: serde_json::Value = serde_json::from_str(&answer).unwrap_or_default();
            if parsed["err"] == "not_found" {
                self.found.lock().unwrap().clear();
            } else if kind_only && parsed["kind"] != "missing" {
                self.found.lock().unwrap().insert(rel, answer.clone());
            }
            Ok(answer)
        }
    }

    /// A vault folder or a whole `.upriv` removed outside Upriv reads as gone
    /// (cases C and B), also when the stat before the read still found it.
    #[test]
    fn a_folder_removed_after_its_stat_reads_as_gone() {
        let _guard = TEST_MOUNT.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        mount_bridge(Arc::new(RemembersFound {
            inner: TempBridge::new(dir.path()),
            found: Mutex::default(),
        }));
        struct Unmount;
        impl Drop for Unmount {
            fn drop(&mut self) {
                unmount();
            }
        }
        let _unmount = Unmount;
        let logical = Path::new(SAF_DATA_FOLDER);
        crate::paths::initialize_data_folder(logical).unwrap();
        let vault = logical.join(".upriv/vaults/notes");
        super::create_dir_all(&vault).unwrap();
        let settings = crate::settings::vault_settings::default_recovered_settings(
            "notes".into(),
            "Notes".into(),
        );
        crate::settings::save_vault_settings(&vault, &settings).unwrap();
        crate::settings::load_vault_settings(&vault).unwrap();

        std::fs::remove_dir_all(dir.path().join(".upriv/vaults/notes")).unwrap();
        match crate::settings::load_vault_settings(&vault) {
            Err(crate::UprivError::VaultSettingsInvalid { detail, .. }) => {
                assert_eq!(detail, "missing vault_settings.toml");
            }
            other => panic!("expected a missing vault_settings.toml, got {other:?}"),
        }

        crate::paths::validate_data_folder(logical).unwrap();
        std::fs::remove_dir_all(dir.path().join(".upriv")).unwrap();
        match crate::paths::validate_data_folder(logical) {
            Err(crate::UprivError::DataFolderNotFound(_)) => {}
            other => panic!("expected a data folder that is gone, got {other:?}"),
        }
    }

    #[test]
    fn unreachable_marker_is_specific_to_the_bridge() {
        let stale_mount = std::io::Error::from(std::io::ErrorKind::NotConnected);
        assert!(!super::is_unreachable(&stale_mount));
        let bridge = super::bridge_error(
            &serde_json::json!({
                "ok": false,
                "err": "unavailable",
                "message": "data folder is not reachable",
            }),
            true,
        );
        assert!(super::is_unreachable(&bridge));
        assert_eq!(bridge.to_string(), "data folder is not reachable");
    }

    #[test]
    fn mounted_root_stores_vault_bytes_off_the_logical_path() {
        // Vault create logs through the process env. Hold the same lock the
        // logging tests use so those runs do not see this vault's lines.
        let _env = crate::paths::ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _guard = TEST_MOUNT.lock().unwrap();
        let mounted = Mounted::new();
        super::probe_mounted().unwrap();
        let logical = Path::new(SAF_DATA_FOLDER);
        super::create_dir_all(logical.join(".upriv/vaults")).unwrap();
        super::write(logical.join(".upriv/vaults/note.txt"), b"cipher").unwrap();
        assert_eq!(
            super::read(logical.join(".upriv/vaults/note.txt")).unwrap(),
            b"cipher"
        );
        assert!(mounted.root().join(".upriv/vaults/note.txt").is_file());
        assert!(!logical.exists());

        let root = crate::paths::initialize_data_folder(logical).unwrap();
        assert_eq!(root.root(), logical);
        let settings: crate::settings::VaultSettings = toml::from_str(
            r#"
[vault]
id = "notes"
display_name = "Notes"
order = 1
[storage]
mode = "encrypted"
"#,
        )
        .unwrap();
        crate::vault::create_vault(
            &root,
            settings,
            b"pass-word-ok",
            crate::test_support::FAST_KDF,
        )
        .unwrap();
        let listed = crate::vault::list_vaults(&root).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "notes");
        let vault_dir = root.vault_dir("notes").unwrap();
        assert!(
            !vault_dir.is_dir(),
            "the logical vault path is not a real directory"
        );
        assert!(crate::host_fs::is_dir(&vault_dir));
        crate::settings::load_vault_settings(&vault_dir).unwrap();
        let store = root.vault_store_dir("notes").unwrap();
        let opened = crate::store::open_store(&store, b"pass-word-ok").unwrap();
        let expected = crate::store::seed_plaintext(opened.header.content_identity);
        let got = crate::store::read_logical_file(
            &store,
            &opened.keys,
            &opened.index,
            crate::store::SEED_LOGICAL_PATH,
        )
        .unwrap();
        assert_eq!(got, expected);
        crate::vault::open_vault(&root, "notes", b"pass-word-ok").unwrap();
        crate::vault::fs_write_file(&root, "notes", "hello.txt", b"hello").unwrap();
        crate::vault::close_vault(&root, "notes").unwrap();
        assert!(mounted
            .root()
            .join(".upriv/vaults/notes/vault_settings.toml")
            .is_file());
        assert!(!logical.exists());
        let _ = mounted;
    }

    /// Records the path of every call that reaches the bridge.
    struct RecordsCalls {
        inner: TempBridge,
        calls: Mutex<Vec<String>>,
    }

    impl SafBridge for RecordsCalls {
        fn dispatch(&self, op: &str, payload: &str) -> std::io::Result<String> {
            let value: serde_json::Value = serde_json::from_str(payload).unwrap_or_default();
            let rel = value["rel"]
                .as_str()
                .or(value["from"].as_str())
                .unwrap_or("");
            self.calls.lock().unwrap().push(rel.to_string());
            self.inner.dispatch(op, payload)
        }
    }

    /// On a phone each call is a provider query, and each miss one more for
    /// the tree's reach. An open looks once for an `unclaimed/` that is not there,
    /// and a close once for a waiting folder that is not there.
    #[test]
    fn an_open_and_a_close_look_once_for_folders_that_are_not_there() {
        const PASSWORD: &[u8] = b"pass-word-ok";
        let _env = crate::paths::ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _guard = TEST_MOUNT.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let bridge = Arc::new(RecordsCalls {
            inner: TempBridge::new(dir.path()),
            calls: Mutex::default(),
        });
        mount_bridge(bridge.clone());
        struct Unmount;
        impl Drop for Unmount {
            fn drop(&mut self) {
                unmount();
            }
        }
        let _unmount = Unmount;
        let root = crate::paths::initialize_data_folder(Path::new(SAF_DATA_FOLDER)).unwrap();
        let settings = crate::settings::vault_settings::default_recovered_settings(
            "notes".into(),
            "Notes".into(),
        );
        crate::vault::create_vault(&root, settings, PASSWORD, crate::test_support::FAST_KDF)
            .unwrap();
        let looks = |folder: &str| {
            let folder = format!(".upriv/vaults/notes/{folder}");
            let mut calls = bridge.calls.lock().unwrap();
            let count = calls.iter().filter(|rel| rel.starts_with(&folder)).count();
            calls.clear();
            count
        };
        looks("");

        crate::vault::open_vault(&root, "notes", PASSWORD).unwrap();
        assert_eq!(looks(crate::paths::UNCLAIMED_DIR_NAME), 1);
        crate::vault::close_vault(&root, "notes").unwrap();
        assert_eq!(looks(crate::paths::ERASING_DIR_NAME), 1);
    }

    #[test]
    fn file_check_does_not_open_and_parent_dir_still_reaches_the_root() {
        let _guard = TEST_MOUNT.lock().unwrap();
        let mounted = Mounted::new();
        let bridge = &mounted.bridge;

        let logical = Path::new(SAF_DATA_FOLDER).join("note.txt");
        super::write(&logical, b"hi").unwrap();
        bridge.opens.store(0, Ordering::Relaxed);
        bridge.stats.store(0, Ordering::Relaxed);

        assert!(super::is_file(&logical));
        assert!(super::exists(&logical));
        assert!(!super::is_dir(&logical));
        assert_eq!(bridge.opens.load(Ordering::Relaxed), 0);
        assert!(bridge.stats.load(Ordering::Relaxed) >= 1);
        assert!(!super::is_bridge_path(Path::new(
            "/tmp/ordinary-vault-path"
        )));
        assert!(!super::is_bridge_path(Path::new(
            "/upriv-saf-root/../tmp/left-the-root"
        )));

        let climbed = Path::new("/var/../upriv-saf-root/note.txt");
        assert_eq!(super::read(climbed).unwrap(), b"hi");
    }

    #[test]
    fn climbing_out_of_the_logical_root_does_not_touch_the_disk() {
        let _guard = TEST_MOUNT.lock().unwrap();
        let mounted = Mounted::new();

        let spilled = mounted.root().join("left-the-root");
        let mut escaped_logical = PathBuf::from(SAF_DATA_FOLDER);
        escaped_logical.push("..");
        for component in spilled.components() {
            if matches!(
                component,
                std::path::Component::RootDir | std::path::Component::Prefix(_)
            ) {
                continue;
            }
            escaped_logical.push(component);
        }
        let error = super::write(&escaped_logical, b"no").unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
        assert!(!spilled.exists());
        assert!(!super::is_bridge_path(&escaped_logical));
    }

    const DOWNLOAD_TREE: &str =
        "content://com.android.externalstorage.documents/tree/primary%3ADownload";

    #[test]
    fn an_unmounted_tree_is_not_created_on_disk() {
        let _guard = TEST_MOUNT.lock().unwrap();
        let _data = Mounted::new();
        let root = super::tree_root(DOWNLOAD_TREE);
        let error = super::create_dir_all(&root).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::NotConnected);
        let error = super::write(root.join("a.zip"), b"no").unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::NotConnected);
        assert!(!root.exists());
        assert!(super::tree_uri_of(&root).is_none());
        assert!(super::create_dir_all(super::SAF_TREE_PREFIX).is_err());
    }

    /// A phone's apply binds the data folder to the Upriv folder it landed
    /// on, which it names by its document's address.
    #[test]
    fn the_data_folder_binds_to_a_folder_inside_its_tree_by_address() {
        let _guard = TEST_MOUNT.lock().unwrap();
        let mounted = Mounted::new();
        std::fs::create_dir(mounted.root().join("Upriv")).unwrap();
        std::fs::write(mounted.root().join("Upriv/inside.txt"), b"in").unwrap();
        let landed = Path::new(SAF_DATA_FOLDER).join("Upriv");
        let address = super::document_address(&landed).unwrap();
        assert_eq!(address, "content://test/Upriv");
        super::rebind_data_folder(&address).unwrap();
        assert_eq!(
            super::read(Path::new(SAF_DATA_FOLDER).join("inside.txt")).unwrap(),
            b"in"
        );
        assert!(super::document_address(Path::new("/home")).is_err());
    }

    #[test]
    fn a_tree_is_reached_at_a_root_named_by_its_uri() {
        let root = super::tree_root(DOWNLOAD_TREE);
        assert_eq!(root, super::tree_root(&format!("  {DOWNLOAD_TREE} ")));
        assert_ne!(
            root,
            super::tree_root(
                "content://com.android.externalstorage.documents/tree/primary%3AMusic"
            )
        );
        let key = root.file_name().unwrap().to_str().unwrap();
        assert_eq!(key.len(), 32);
        assert!(root.starts_with(super::SAF_TREE_PREFIX));
    }

    #[test]
    fn a_tree_reports_the_free_space_of_its_storage() {
        let _guard = TEST_MOUNT.lock().unwrap();
        let tree = TreeMounted::new(DOWNLOAD_TREE);
        let reported = free_bytes(&tree.root.join("x")).expect("the tree reports its free space");
        let storage = free_bytes(tree.dir.path()).expect("the folder reports its free space");
        assert!(reported > 0);
        // Tests running beside this one write to the same disk between the two reads.
        assert!(
            reported.abs_diff(storage) <= 64 * 1024 * 1024,
            "{reported} vs {storage}"
        );
    }

    #[test]
    fn a_tree_that_stops_answering_is_not_the_data_folder() {
        let _guard = TEST_MOUNT.lock().unwrap();
        let _data = Mounted::new();
        let dir = tempfile::tempdir().unwrap();
        let bridge = Arc::new(TempBridge::new(dir.path()));
        bridge.unreachable.store(true, Ordering::Relaxed);
        let root = super::mount_tree(DOWNLOAD_TREE, bridge);
        let error = super::read(root.join("a.txt")).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::NotConnected);
        assert!(!super::is_unreachable(&error));
        super::unmount_tree(DOWNLOAD_TREE);
    }

    #[test]
    fn a_tree_is_its_own_folder() {
        let _guard = TEST_MOUNT.lock().unwrap();
        let data = Mounted::new();
        let export = TreeMounted::new(DOWNLOAD_TREE);
        let in_data = Path::new(SAF_DATA_FOLDER).join("note.txt");
        let in_export = export.root.join("note.txt");
        super::write(&in_data, b"data").unwrap();
        super::write(&in_export, b"export").unwrap();
        assert_eq!(
            std::fs::read(data.root().join("note.txt")).unwrap(),
            b"data"
        );
        assert_eq!(
            std::fs::read(export.dir.path().join("note.txt")).unwrap(),
            b"export"
        );
        assert!(super::is_dir(&export.root));
        assert_eq!(
            super::tree_uri_of(&export.root).as_deref(),
            Some(DOWNLOAD_TREE)
        );
        assert!(super::tree_uri_of(Path::new(SAF_DATA_FOLDER)).is_none());

        // One tree's provider cannot move a document into the other tree.
        let error = super::replace_unflushed(&in_data, export.root.join("moved.txt")).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
        let error =
            super::rename_unflushed(&in_export, Path::new(SAF_DATA_FOLDER).join("moved.txt"))
                .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
        assert!(data.root().join("note.txt").is_file());
        assert_eq!(export.names(), vec!["note.txt".to_string()]);

        // Unmounting the data folder leaves the other tree mounted.
        drop(data);
        assert_eq!(super::read(&in_export).unwrap(), b"export");
    }

    #[test]
    fn data_folder_zip_lands_in_the_picked_tree() {
        let _env = crate::paths::ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _guard = TEST_MOUNT.lock().unwrap();
        let _job_slot = crate::test_support::data_folder_job_lock();
        let data = Mounted::new();
        let root = crate::paths::initialize_data_folder(Path::new(SAF_DATA_FOLDER)).unwrap();
        let job = crate::test_support::test_job_id();
        let export = TreeMounted::new(DOWNLOAD_TREE);

        let written = crate::vault::export_data_folder_at(
            &root,
            false,
            &export.root,
            "phone-copy",
            crate::vault::DataFolderExportInclude {
                backups: crate::BackupScope::InUse,
                logs: false,
            },
            &job,
        )
        .unwrap();
        let name = "phone-copy.zip";
        assert_eq!(written.path, export.root.join(name));
        assert_eq!(export.names(), vec![name.to_string()]);
        let zip_path = export.dir.path().join(name);
        assert_eq!(written.size, std::fs::metadata(&zip_path).unwrap().len());
        let archive = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();
        // A phone's data folder has no path: inside the zip it is `Upriv`.
        assert!(archive
            .file_names()
            .any(|entry| entry == "phone-copy/Upriv/.upriv/app_settings.toml"));
        // Nothing was written beside the data folder.
        assert!(!data.root().join(name).exists());
        assert!(!export.root.exists());
    }

    #[test]
    fn a_name_already_in_the_picked_tree_is_refused() {
        let _env = crate::paths::ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _guard = TEST_MOUNT.lock().unwrap();
        let _job_slot = crate::test_support::data_folder_job_lock();
        let _data = Mounted::new();
        let root = crate::paths::initialize_data_folder(Path::new(SAF_DATA_FOLDER)).unwrap();
        let job = crate::test_support::test_job_id();
        let export = TreeMounted::new(DOWNLOAD_TREE);
        std::fs::write(export.dir.path().join("phone-copy.zip"), b"kept").unwrap();

        assert!(matches!(
            crate::vault::export_data_folder_at(
                &root,
                false,
                &export.root,
                "phone-copy",
                crate::vault::DataFolderExportInclude {
                    backups: crate::BackupScope::InUse,
                    logs: false,
                },
                &job,
            ),
            Err(crate::UprivError::DataFolderExportNameTaken(_))
        ));
        assert_eq!(
            std::fs::read(export.dir.path().join("phone-copy.zip")).unwrap(),
            b"kept"
        );
        assert_eq!(export.names(), vec!["phone-copy.zip".to_string()]);
    }

    #[test]
    fn a_picked_tree_inside_a_upriv_is_refused() {
        let _env = crate::paths::ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _guard = TEST_MOUNT.lock().unwrap();
        let _job_slot = crate::test_support::data_folder_job_lock();
        let _data = Mounted::new();
        let root = crate::paths::initialize_data_folder(Path::new(SAF_DATA_FOLDER)).unwrap();
        let job = crate::test_support::test_job_id();
        let export = TreeMounted::new(
            "content://com.android.externalstorage.documents/tree/primary%3ADocuments%2FUpriv%2F.upriv",
        );
        assert!(matches!(
            crate::vault::export_data_folder_at(
                &root,
                false,
                &export.root,
                "phone-copy",
                crate::vault::DataFolderExportInclude {
                    backups: crate::BackupScope::InUse,
                    logs: false,
                },
                &job,
            ),
            Err(crate::UprivError::ExportDestinationReserved(_))
        ));
        assert!(export.names().is_empty());
    }

    /// A pulled card under the export folder fails the export. It must not
    /// send the person to reconnect a data folder that still answers.
    #[test]
    fn an_unreachable_export_folder_is_not_an_unreachable_data_folder() {
        let _env = crate::paths::ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _guard = TEST_MOUNT.lock().unwrap();
        let _job_slot = crate::test_support::data_folder_job_lock();
        let _data = Mounted::new();
        let root = crate::paths::initialize_data_folder(Path::new(SAF_DATA_FOLDER)).unwrap();
        let job = crate::test_support::test_job_id();

        /// Answers until the zip is created, then stops answering.
        struct GoneOnOpen(TempBridge);
        impl SafBridge for GoneOnOpen {
            fn dispatch(&self, op: &str, payload: &str) -> std::io::Result<String> {
                if op == "open" {
                    return Ok(r#"{"ok":false,"err":"unavailable","message":"gone"}"#.into());
                }
                self.0.dispatch(op, payload)
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let tree = super::mount_tree(
            DOWNLOAD_TREE,
            Arc::new(GoneOnOpen(TempBridge::new(dir.path()))),
        );
        struct Unmount;
        impl Drop for Unmount {
            fn drop(&mut self) {
                super::unmount_tree(DOWNLOAD_TREE);
            }
        }
        let _unmount = Unmount;

        match crate::vault::export_data_folder_at(
            &root,
            false,
            &tree,
            "phone-copy",
            crate::vault::DataFolderExportInclude {
                backups: crate::BackupScope::InUse,
                logs: false,
            },
            &job,
        ) {
            Err(crate::UprivError::Io(error)) => {
                assert_eq!(error.to_string(), "gone");
                assert!(!super::is_unreachable(&error));
            }
            other => panic!("expected an I/O error, got {other:?}"),
        }
        assert!(crate::job_status(&job).is_none());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    struct DotDotList;

    impl SafBridge for DotDotList {
        fn dispatch(&self, op: &str, _payload: &str) -> std::io::Result<String> {
            if op != "list" {
                return Err(std::io::Error::other(op));
            }
            Ok(r#"{"ok":true,"entries":[{"name":".","kind":"dir"},{"name":"..","kind":"dir"},{"name":"note.txt","kind":"file","len":1}]}"#.into())
        }
    }

    #[test]
    fn listing_skips_dot_and_dot_dot() {
        let _guard = TEST_MOUNT.lock().unwrap();
        mount_bridge(Arc::new(DotDotList));
        struct Unmount;
        impl Drop for Unmount {
            fn drop(&mut self) {
                unmount();
            }
        }
        let _unmount = Unmount;
        let names: Vec<_> = super::read_dir(SAF_DATA_FOLDER)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        assert_eq!(names, vec!["note.txt".to_string()]);
    }
}
