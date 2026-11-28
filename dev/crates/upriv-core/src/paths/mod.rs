//! Vault-root path contract (PRD §5 / SDD §3).
//!
//! - [`VaultRoot`] — paths under an opened root
//! - [`resolve_vault_root`] — launch discovery (explicit → this device's choice in the data folder list)
//! - [`initialize_vault_root`] — create default `.upriv/` layout
//!
//! App settings TOML (`.upriv/settings.toml`) lives in [`crate::config`]. The
//! data folder list (`.upriv-data-folder` in the app home) lives in
//! [`crate::folder_list::data_folder`].

#[allow(unused_imports)]
use crate::host_fs::HostFsQuery;
mod distribution;
pub(crate) mod fs_env;
mod init;
mod relocate;
pub(crate) mod reserved;
mod resolve;
mod slug_alloc;

pub use distribution::{
    default_vault_root_anchor, default_vault_root_anchor_for, detect_app_distribution,
    distribution_str, env_app_distribution, infer_app_distribution, init_app_distribution,
    suggested_vault_root, AppDistribution, ENV_DISTRIBUTION,
};
pub use fs_env::env_default_root_anchor;
pub use init::{
    initialize_vault_root, initialize_vault_root_with_bootstrap, inspect_vault_root_at,
    open_or_initialize_vault_root, rename_incomplete_upriv, validate_existing_vault_root,
    IncompleteReplacePolicy, OpenedVaultRoot, VaultRootBootstrapPrefs, VaultRootDirStatus,
};
#[cfg(test)]
#[allow(unused_imports)]
pub(crate) use init::{
    open_or_initialize_vault_root_with_options, open_or_initialize_vault_root_with_policy,
    open_or_initialize_vault_root_with_policy_and_bootstrap,
};
pub use relocate::{copy_data_folder_into, relocate_upriv_dir, UprivDirRelocate};
pub(crate) use reserved::is_content_uri;
pub use reserved::{is_absolute_address, is_inside_upriv_of, path_is_under_reserved_upriv_tree};
pub use resolve::{
    app_home_dir, data_folder_lost, discover_vault_root_upward, explicit_data_folder,
    resolve_vault_root, setup_default_root_anchor, ResolveVaultRoot, ResolveVaultRootOptions,
    VaultRootSource,
};
pub(crate) use resolve::{chosen_data_folder, data_folder_in_use, default_data_folder};
pub use slug_alloc::display_name_to_vault_id;

pub(crate) use resolve::resolve_user_data_app_home;

use std::path::{Path, PathBuf};

use crate::error::{Result, UprivError};

#[cfg(test)]
pub(crate) static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Restores env vars on drop (panic-safe) for path/distribution tests.
#[cfg(test)]
pub(crate) struct EnvGuard {
    keys: Vec<&'static str>,
    previous: Vec<(String, Option<std::ffi::OsString>)>,
}

#[cfg(test)]
impl EnvGuard {
    pub fn capture(keys: &[&'static str]) -> Self {
        let previous = keys
            .iter()
            .map(|k| ((*k).to_string(), std::env::var_os(k)))
            .collect();
        Self {
            keys: keys.to_vec(),
            previous,
        }
    }
}

#[cfg(test)]
impl Drop for EnvGuard {
    fn drop(&mut self) {
        for (key, value) in self.previous.drain(..) {
            match value {
                Some(v) => std::env::set_var(&key, v),
                None => std::env::remove_var(&key),
            }
        }
        let _ = &self.keys;
    }
}

/// Marker file that identifies a Upriv vault-root directory.
pub const VAULT_ROOT_SETTINGS_REL: &str = ".upriv/settings.toml";

const UPRIV_DIR_REL: &str = ".upriv";
const SETTINGS_REL: &str = VAULT_ROOT_SETTINGS_REL;
const VAULTS_DIR_REL: &str = ".upriv/vaults";
const STATE_FILE_REL: &str = ".upriv/state.json";
const LOGS_DIR_REL: &str = ".upriv/logs";
const RUNTIME_DIR_REL: &str = ".upriv/runtime";

/// On-disk vault body leaf: `vaults/<id>/store/` (`header/` + `index/` + `data/`).
pub const STORE_DIR_NAME: &str = "store";

/// Blobs no file of the tree names, beside `store/`: `vaults/<id>/held/`.
/// Backups and store zips leave it out.
pub const HELD_DIR_NAME: &str = "held";

/// The waiting folder, beside `store/`: `vaults/<id>/erasing/`, blobs the
/// vault let go of that wait to be overwritten in full. Backups and store
/// zips leave it out.
pub const ERASING_DIR_NAME: &str = "erasing";

/// Atomically write `bytes` to `path` (temp + `sync_all` + rename + parent fsync).
/// The destination is never truncated in place, on a storage-access folder
/// too: a drive pulled mid-write keeps the previous bytes.
/// On failure, best-effort removes the temp file.
/// After rename, fsync the parent directory on Unix and return that error.
///
/// Creates missing parent directories. Prefer
/// [`write_bytes_atomic_existing_parent`] for vault-root `settings.toml` so a
/// deleted `.upriv` is not silently recreated mid-session.
pub(crate) fn write_bytes_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    write_bytes_atomic_inner(path, bytes, true)
}

/// Flush one file to stable storage. One call per document, on every OS:
/// `fsync` on Linux and Android, `FlushFileBuffers` on Windows, `F_FULLFSYNC`
/// on Mac and iOS. Opened for write because Windows rejects `FlushFileBuffers`
/// on a read-only handle.
pub(crate) fn sync_file_durable(path: &Path) -> Result<()> {
    let file = open_nofollow(path, NofollowMode::ReadWrite)?;
    #[cfg(test)]
    if take_one(&FAILED_FILE_FLUSHES) {
        return Err(std::io::Error::other("test: file flush failed").into());
    }
    sync_handle(&file)
}

/// Open the final path component without following it.
#[derive(Clone, Copy)]
pub(crate) enum NofollowMode {
    Read,
    ReadWrite,
    CreateNew,
}

/// Open `path` without following a symlink or Windows reparse point at the
/// final component. Directory symlinks earlier in the path are still followed,
/// so a vault folder that is itself a link keeps working.
pub(crate) fn open_nofollow(
    path: &Path,
    mode: NofollowMode,
) -> std::io::Result<crate::host_fs::File> {
    use std::io::{Error, ErrorKind};

    if let Ok(kind) = crate::host_fs::entry_kind(path) {
        if kind == crate::host_fs::EntryKind::Symlink {
            return Err(Error::new(ErrorKind::InvalidInput, "refusing a symlink"));
        }
        if !matches!(mode, NofollowMode::CreateNew) && kind != crate::host_fs::EntryKind::File {
            return Err(Error::new(ErrorKind::InvalidInput, "refusing a non-file"));
        }
    }

    let mut opts = crate::host_fs::OpenOptions::new();
    match mode {
        NofollowMode::Read => {
            opts.read(true);
        }
        NofollowMode::ReadWrite => {
            opts.read(true).write(true);
        }
        NofollowMode::CreateNew => {
            opts.read(true).write(true).create_new(true);
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // A FIFO swapped in after the kind check would block a plain open.
        // Non-blocking has no effect on a regular file.
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = opts.open(path).map_err(|error| {
        if is_symlink_open_error(&error) {
            Error::new(ErrorKind::InvalidInput, "refusing a symlink")
        } else {
            error
        }
    })?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if file.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(Error::new(ErrorKind::InvalidInput, "refusing a symlink"));
        }
    }
    if !file.metadata()?.host_is_file() {
        return Err(Error::new(ErrorKind::InvalidInput, "refusing a non-file"));
    }
    Ok(file)
}

/// Why [`open_nofollow`] refused a path.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum NofollowReject {
    Symlink,
    NonFile,
}

/// `Some` when `error` is the refusal from [`open_nofollow`].
pub(crate) fn nofollow_reject(error: &std::io::Error) -> Option<NofollowReject> {
    if error.kind() != std::io::ErrorKind::InvalidInput {
        return None;
    }
    if error.to_string().contains("non-file") {
        Some(NofollowReject::NonFile)
    } else {
        Some(NofollowReject::Symlink)
    }
}

fn is_symlink_open_error(error: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        error.raw_os_error() == Some(libc::ELOOP)
    }
    #[cfg(not(unix))]
    {
        let _ = error;
        false
    }
}

/// Flush a directory so a new file name survives a crash. Unix only.
///
/// A storage-access directory cannot be fsynced. The provider rename already
/// returned, and opening the path would sync a local stand-in instead.
#[cfg(unix)]
pub(crate) fn sync_dir_durable(path: &Path) -> Result<()> {
    if crate::host_fs::is_bridge_path(path) {
        return Ok(());
    }
    let file = crate::host_fs::File::open(path)?;
    sync_handle(&file)
}

fn sync_handle(file: &crate::host_fs::File) -> Result<()> {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        let rc = unsafe { libc::fcntl(std::os::fd::AsRawFd::as_raw_fd(file), libc::F_FULLFSYNC) };
        if rc != 0 {
            file.sync_all()?;
        }
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    {
        file.sync_all()?;
        Ok(())
    }
}

/// Like [`write_bytes_atomic`], but fails if the parent directory is missing
/// (does **not** `create_dir_all`).
pub(crate) fn write_bytes_atomic_existing_parent(path: &Path, bytes: &[u8]) -> Result<()> {
    write_bytes_atomic_inner(path, bytes, false)
}

/// How far an atomic write got when it failed.
#[derive(Debug)]
pub(crate) enum AtomicWriteError {
    /// The previous file is still in place: nothing changed on disk.
    NotWritten(UprivError),
    /// The new file is in place, but its folder could not be flushed, so a
    /// power cut may still bring the previous file back. The flush is not
    /// tried again: after a failed `fsync` a second one can report success
    /// for data that never reached the disk. Writing the file again is the
    /// way back. Only Unix flushes a folder, so only Unix reports it.
    #[cfg_attr(not(any(unix, test)), allow(dead_code))]
    Unflushed(UprivError),
}

impl From<AtomicWriteError> for UprivError {
    fn from(error: AtomicWriteError) -> Self {
        match error {
            AtomicWriteError::NotWritten(error) | AtomicWriteError::Unflushed(error) => error,
        }
    }
}

/// [`write_bytes_atomic`], saying whether a failure left the new file in
/// place. For a write whose callers act on the file being there, such as the
/// sealed index.
pub(crate) fn write_bytes_atomic_reporting(
    path: &Path,
    bytes: &[u8],
) -> std::result::Result<(), AtomicWriteError> {
    write_bytes_atomic_staged(path, bytes, true)
}

fn write_bytes_atomic_inner(path: &Path, bytes: &[u8], create_parents: bool) -> Result<()> {
    write_bytes_atomic_staged(path, bytes, create_parents).map_err(UprivError::from)
}

fn write_bytes_atomic_staged(
    path: &Path,
    bytes: &[u8],
    create_parents: bool,
) -> std::result::Result<(), AtomicWriteError> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        if create_parents {
            crate::host_fs::create_dir_all(parent)
                .map_err(|error| AtomicWriteError::NotWritten(error.into()))?;
        } else if !parent.host_is_dir() {
            return Err(AtomicWriteError::NotWritten(UprivError::VaultRootNotFound(
                path.to_path_buf(),
            )));
        }
    }
    #[cfg(test)]
    observe_atomic_write();
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = path.with_extension(format!("tmp.{}.{}", std::process::id(), nonce));
    let placed = (|| -> Result<()> {
        let mut file = crate::host_fs::File::create(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        crate::host_fs::rename(&tmp, path)?;
        Ok(())
    })();
    if let Err(error) = placed {
        let _ = crate::host_fs::remove_file(&tmp);
        return Err(AtomicWriteError::NotWritten(error));
    }
    #[cfg(test)]
    observe_atomic_write();
    #[cfg(test)]
    if take_failed_folder_flush() {
        return Err(AtomicWriteError::Unflushed(
            std::io::Error::other("test: folder flush failed").into(),
        ));
    }
    // The file body is durable before the rename. The directory entry is not,
    // until the parent is synced, so a failure here is reported, not ignored.
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        sync_dir_durable(parent).map_err(AtomicWriteError::Unflushed)?;
    }
    Ok(())
}

#[cfg(test)]
thread_local! {
    /// Folder flushes still to fail on this thread, so a test can leave a
    /// file in place but not flushed. Tests run side by side on other threads.
    static FAILED_FOLDER_FLUSHES: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
    /// [`sync_file_durable`] calls still to fail on this thread.
    static FAILED_FILE_FLUSHES: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
    /// Called before and after each atomic write on this thread, so a test
    /// can copy the disk as a crash at that moment would leave it.
    static ATOMIC_WRITE_OBSERVER: std::cell::RefCell<Option<Box<dyn FnMut()>>> =
        const { std::cell::RefCell::new(None) };
}

/// Call `observer` before and after each atomic write on this thread, until
/// it is replaced; `None` stops it.
#[cfg(test)]
pub(crate) fn observe_atomic_writes(observer: Option<Box<dyn FnMut()>>) {
    ATOMIC_WRITE_OBSERVER.with(|slot| *slot.borrow_mut() = observer);
}

/// Run the observer of this thread, taken out of its slot meanwhile, so the
/// atomic writes it makes itself are not observed.
#[cfg(test)]
fn observe_atomic_write() {
    let taken = ATOMIC_WRITE_OBSERVER.with(|slot| slot.borrow_mut().take());
    if let Some(mut observer) = taken {
        observer();
        ATOMIC_WRITE_OBSERVER.with(|slot| {
            let mut slot = slot.borrow_mut();
            if slot.is_none() {
                *slot = Some(observer);
            }
        });
    }
}

#[cfg(all(test, unix))]
thread_local! {
    /// Flushes of the folders that name staged blobs still to fail on this
    /// thread. Only Unix flushes a folder.
    static FAILED_BLOB_FOLDER_FLUSHES: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

/// Make the next `count` atomic writes on this thread put their file in place
/// and then fail to flush its folder.
#[cfg(test)]
pub(crate) fn fail_folder_flushes(count: u32) {
    FAILED_FOLDER_FLUSHES.with(|left| left.set(count));
}

/// Make the next `count` file flushes on this thread fail.
#[cfg(test)]
pub(crate) fn fail_file_flushes(count: u32) {
    FAILED_FILE_FLUSHES.with(|left| left.set(count));
}

/// Make the next `count` flushes of folders that name staged blobs on this
/// thread fail.
#[cfg(all(test, unix))]
pub(crate) fn fail_blob_folder_flushes(count: u32) {
    FAILED_BLOB_FOLDER_FLUSHES.with(|left| left.set(count));
}

#[cfg(test)]
fn take_failed_folder_flush() -> bool {
    take_one(&FAILED_FOLDER_FLUSHES)
}

#[cfg(all(test, unix))]
pub(crate) fn take_failed_blob_folder_flush() -> bool {
    take_one(&FAILED_BLOB_FOLDER_FLUSHES)
}

#[cfg(test)]
fn take_one(counter: &'static std::thread::LocalKey<std::cell::Cell<u32>>) -> bool {
    counter.with(|left| {
        let count = left.get();
        if count > 0 {
            left.set(count - 1);
        }
        count > 0
    })
}

/// True when `path` contains the Upriv vault-root marker (`.upriv/settings.toml`).
pub fn is_vault_root_marker(path: impl AsRef<Path>) -> bool {
    path.as_ref().join(SETTINGS_REL).host_is_file()
}

/// Canonical paths under a vault-root directory.
#[derive(Debug, Clone)]
pub struct VaultRoot {
    root: PathBuf,
}

impl VaultRoot {
    /// Open an existing vault-root (must contain a **valid** `.upriv/settings.toml`).
    ///
    /// Uses the same rules as a launch: missing `.upriv` → NotFound;
    /// `.upriv` present but broken/empty → Incomplete (not NotFound).
    pub fn discover(path: impl AsRef<Path>) -> Result<Self> {
        let root = crate::host_fs::canonicalize(path.as_ref()).map_err(UprivError::from)?;
        crate::paths::validate_existing_vault_root(&root)?;
        Ok(Self { root })
    }

    /// Use a vault-root path without requiring the marker (unit tests).
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The data folder's `.upriv`: everything Upriv keeps there.
    pub fn upriv_dir(&self) -> PathBuf {
        self.root.join(UPRIV_DIR_REL)
    }

    pub fn settings_path(&self) -> PathBuf {
        self.root.join(SETTINGS_REL)
    }

    pub fn state_path(&self) -> PathBuf {
        self.root.join(STATE_FILE_REL)
    }

    pub fn logs_dir(&self) -> PathBuf {
        self.root.join(LOGS_DIR_REL)
    }

    pub fn vaults_dir(&self) -> PathBuf {
        self.root.join(VAULTS_DIR_REL)
    }

    pub fn vault_dir(&self, vault_id: &str) -> Result<PathBuf> {
        Ok(self.vaults_dir().join(vault_id_component(vault_id)?))
    }

    pub fn vault_config_path(&self, vault_id: &str) -> Result<PathBuf> {
        Ok(self.vault_dir(vault_id)?.join("config.toml"))
    }

    /// Vault body at rest: `vaults/<id>/store/` (`header/` + index + chunks).
    pub fn vault_store_dir(&self, vault_id: &str) -> Result<PathBuf> {
        Ok(self.vault_dir(vault_id)?.join(STORE_DIR_NAME))
    }

    pub fn runtime_lock_path(&self, vault_id: &str) -> Result<PathBuf> {
        Ok(self
            .root
            .join(RUNTIME_DIR_REL)
            .join(format!("{}.lock", vault_id_component(vault_id)?)))
    }
}

/// Reject `..`, empty, separators, Windows reserved names / illegal chars, and controls
/// so joins cannot escape the vault-root or create invalid OS paths.
pub(crate) fn vault_id_component(name: &str) -> Result<&str> {
    let trimmed = name.trim();
    if !slug_id_is_valid(trimmed) {
        return Err(UprivError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("invalid vault id path component: {trimmed}"),
        )));
    }
    Ok(trimmed)
}

/// Trim and collapse Unicode whitespace to a single ASCII space.
/// Persist this form for vault names and group titles only.
pub(crate) fn normalize_stored_name(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A vault's folder inside `upriv-unlocked`: its display name, or `_` when a
/// system cannot hold that name as a folder.
pub(crate) fn sanitize_display_leaf(name: &str) -> String {
    let normalized = normalize_stored_name(name);
    if normalized.is_empty()
        || normalized == "."
        || normalized == ".."
        || normalized.contains('/')
        || normalized.contains('\\')
        || normalized.contains('<')
        || normalized.contains('>')
        || normalized.contains(':')
        || normalized.contains('"')
        || normalized.contains('|')
        || normalized.contains('?')
        || normalized.contains('*')
        || normalized.chars().any(|c| c.is_control())
        || is_windows_reserved_device_name(&normalized)
    {
        "_".to_string()
    } else {
        normalized
    }
}

/// The vault's folder inside an archive package, and the start of its export
/// file name: the display name kept recognizable (`vaultFolderName` in
/// `@upriv/shared`).
pub(crate) fn vault_folder_name(display_name: &str) -> String {
    sanitize_filename_base(display_name)
}

/// Export filename base. Unlike `sanitize_path_component`, which guards path
/// joins and must fail closed, this keeps the user's name recognizable by
/// replacing illegal characters (`Notes: 2026` → `Notes_ 2026`).
fn sanitize_filename_base(display_name: &str) -> String {
    let replaced: String = normalize_stored_name(display_name)
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*') || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = normalize_stored_name(&replaced);
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || is_windows_reserved_device_name(&trimmed)
    {
        return "vault".to_string();
    }
    trimmed
}

/// Windows device names (`CON`, `NUL`, `COM1`, …) including `name.ext` forms.
pub(crate) fn is_windows_reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name);
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// Vault / group slug ids (TS `displayNameToVaultId`): `[a-z0-9-]+`, 1–64,
/// no leading/trailing hyphen, not a Windows reserved device name.
pub(crate) fn slug_id_is_valid(id: &str) -> bool {
    if id.is_empty() || id.len() > 64 {
        return false;
    }
    if id.starts_with('-') || id.ends_with('-') {
        return false;
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        return false;
    }
    !is_windows_reserved_device_name(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[allow(unused_imports)]
    use crate::host_fs::HostFsQuery;

    use crate::test_support::{vault_root_with, VaultSpec};

    #[test]
    fn discovers_minimal_vault_root() {
        let (_tmp, root) = vault_root_with(&[
            VaultSpec::upriv_plain("plain-folder-demo", "Plain Folder Demo", 3),
            VaultSpec::encrypted("my-encrypted-notes", "My Encrypted Notes", 4),
        ]);
        assert!(root.settings_path().host_is_file());
        assert!(root
            .vault_config_path("plain-folder-demo")
            .unwrap()
            .host_is_file());
        assert!(root
            .vault_config_path("my-encrypted-notes")
            .unwrap()
            .host_is_file());
        assert_eq!(
            root.vault_store_dir("my-encrypted-notes").unwrap(),
            root.vault_dir("my-encrypted-notes")
                .unwrap()
                .join(STORE_DIR_NAME)
        );
    }

    #[test]
    fn marker_false_without_settings() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!is_vault_root_marker(dir.path()));
        let err = VaultRoot::discover(dir.path()).unwrap_err();
        assert!(matches!(err, UprivError::VaultRootNotFound(_)));
    }

    #[test]
    fn discover_empty_upriv_dir_is_incomplete() {
        let dir = tempfile::tempdir().unwrap();
        crate::host_fs::create_dir_all(dir.path().join(".upriv")).unwrap();
        let err = VaultRoot::discover(dir.path()).unwrap_err();
        assert!(matches!(err, UprivError::VaultRootIncomplete { .. }));
    }

    #[test]
    fn sanitize_rejects_windows_reserved_and_illegal() {
        assert!(vault_id_component("CON").is_err());
        assert!(vault_id_component("nul.txt").is_err());
        assert!(vault_id_component("a:b").is_err());
        assert!(vault_id_component("a*b").is_err());
        assert_eq!(vault_id_component("ok-name").unwrap(), "ok-name");
        assert_eq!(sanitize_display_leaf("CON"), "_");
        assert_eq!(sanitize_display_leaf("A    B"), "A B");
        assert_eq!(
            normalize_stored_name("  TEST    ASDF   ASD  "),
            "TEST ASDF ASD"
        );
    }

    #[test]
    fn the_vault_folder_keeps_the_name_a_system_can_hold() {
        assert_eq!(vault_folder_name("My notes"), "My notes");
        assert_eq!(vault_folder_name("a/b:c"), "a_b_c");
        assert_eq!(vault_folder_name("Notes: 2026"), "Notes_ 2026");
        assert_eq!(vault_folder_name("a\u{7f}b"), "a_b");
        assert_eq!(vault_folder_name("  "), "vault");
        assert_eq!(vault_folder_name("CON"), "vault");
        assert_eq!(vault_folder_name("NUL"), "vault");
        assert_eq!(vault_folder_name("My    notes"), "My notes");
    }

    #[test]
    fn slug_id_matches_vault_and_group_rules() {
        assert!(slug_id_is_valid("work"));
        assert!(slug_id_is_valid("my-encrypted-notes"));
        assert!(!slug_id_is_valid(""));
        assert!(!slug_id_is_valid("Foo Bar"));
        assert!(!slug_id_is_valid("-work"));
        assert!(!slug_id_is_valid("CON"));
        assert!(!slug_id_is_valid("aux"));
    }
}
