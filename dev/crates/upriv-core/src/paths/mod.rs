//! Data folder path contract (PRD §5 / SDD §3).
//!
//! - [`DataFolder`] — paths under an opened root
//! - [`resolve_data_folder`] — launch discovery (explicit → the first choice of
//!   this device's data folder list)
//! - [`initialize_data_folder`] — create default `.upriv/` layout
//!
//! App settings TOML (`.upriv/app_settings.toml`) lives in [`crate::settings`]. The
//! data folder list (`.upriv-data-folders.toml` in the app home) lives in
//! [`crate::folder_list::data_folder`].

use crate::host_fs::{rename_through, replace_through, EntryKind, HostFsQuery};
mod distribution;
pub(crate) mod fs_env;
mod init;
mod landing;
pub(crate) mod opened;
mod readme;
pub(crate) mod reserved;
mod resolve;
mod slug_alloc;
pub mod stored;

pub use distribution::{
    default_data_folder_anchor, default_data_folder_anchor_for, detect_app_distribution,
    distribution_str, env_app_distribution, infer_app_distribution, init_app_distribution,
    suggested_data_folder, AppDistribution, ENV_DISTRIBUTION,
};
pub use fs_env::env_default_data_folder_anchor;
pub(crate) use init::{content_of, take_back_new_data_folder};
pub use init::{
    initialize_data_folder, initialize_data_folder_with, inspect_data_folder_at,
    open_or_initialize_data_folder, validate_data_folder, DataFolderContent, InitialAppSettings,
    OpenedDataFolder,
};
pub use landing::{folder_name, is_upriv_name, land, LandError, LandMode, Landing, UPRIV_FOLDER};
pub(crate) use readme::{DATA_FOLDER_README, README_NAME, ROTATING_README};
pub use reserved::is_content_uri;
pub use reserved::{is_absolute_address, is_inside_upriv_of, path_is_under_reserved_upriv_tree};
pub use resolve::{
    app_home_dir, chosen_data_folder, data_folder_lost, discover_data_folder_upward,
    explicit_data_folder, resolve_data_folder, setup_default_data_folder_anchor, DataFolderSource,
    ResolveDataFolder, ResolveDataFolderOptions,
};
pub(crate) use resolve::{choice_folder, data_folder_of_row, default_data_folder};
pub use slug_alloc::display_name_to_vault_id;

pub(crate) use resolve::resolve_user_data_app_home;

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, PoisonError};

use crate::error::{Result, UprivError};
use crate::folder_list::SHARED_BACKUPS_CONTAINER;
use crate::renames::{flush_moved_file, Patience, Renames};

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

/// The app settings file, from the folder that holds `.upriv`.
pub const APP_SETTINGS_REL: &str = ".upriv/app_settings.toml";

/// The folder that makes the folder holding it a data folder.
pub(crate) const UPRIV_DIR_NAME: &str = ".upriv";
const VAULTS_DIR_REL: &str = ".upriv/vaults";
const VAULTS_DIR_NAME: &str = "vaults";
const STATE_FILE_REL: &str = ".upriv/state.json";
const LOGS_DIR_REL: &str = ".upriv/logs";
const RUNTIME_DIR_REL: &str = ".upriv/runtime";

/// On-disk vault body leaf: `vaults/<id>/store/` (`header/` + `index/` + `data/`).
pub const STORE_DIR_NAME: &str = "store";

/// Blobs no file of the tree names, beside `store/`: `vaults/<id>/unclaimed/`.
/// Backups and store zips leave it out.
pub const UNCLAIMED_DIR_NAME: &str = "unclaimed";

/// The waiting folder, beside `store/`: `vaults/<id>/erasing/`, blobs the
/// vault let go of that wait to be overwritten in full. Backups and store
/// zips leave it out.
pub const ERASING_DIR_NAME: &str = "erasing";

/// The positions list, in `store/`: where the pieces of each blob of the
/// tree its last close sealed sit, readable with no password
/// (`vault::positions`). Backups and store zips carry it.
pub const POSITIONS_FILE_NAME: &str = "positions.json";

/// Atomically write `bytes` to `path` (temp + `sync_all` + rename + parent fsync).
/// The destination is never truncated in place, on a storage-access folder
/// too: a drive pulled mid-write keeps the previous bytes.
/// On failure, best-effort removes the temp file.
/// After rename, fsync the parent directory on Unix and return that error.
///
/// Creates missing parent directories. Prefer
/// [`write_bytes_atomic_existing_parent`] for data folder `app_settings.toml` so a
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
    if take_failed_file_flush() {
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
    open_nofollow_with_metadata(path, mode).map(|(file, _)| file)
}

/// Return the same handle metadata used to enforce the regular-file check.
pub(crate) fn open_nofollow_with_metadata(
    path: &Path,
    mode: NofollowMode,
) -> std::io::Result<(crate::host_fs::File, std::fs::Metadata)> {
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
    let metadata = file.metadata()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(Error::new(ErrorKind::InvalidInput, "refusing a symlink"));
        }
    }
    if !metadata.host_is_file() {
        return Err(Error::new(ErrorKind::InvalidInput, "refusing a non-file"));
    }
    Ok((file, metadata))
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

/// Flush a folder, so the names in it survive a power cut. Only Unix flushes
/// one. A storage-access folder has none to flush: its provider's rename
/// already returned, and opening the path would flush a local stand-in. A file
/// system that offers no folder flush has nothing more to do.
pub(crate) fn sync_dir(path: &Path) -> Result<()> {
    #[cfg(unix)]
    if !crate::host_fs::is_bridge_path(path) {
        let folder = crate::host_fs::File::open(path)?;
        return match sync_handle(&folder) {
            Err(UprivError::Io(error)) if crate::folder_probe::flush_is_unsupported(&error) => {
                Ok(())
            }
            flushed => flushed,
        };
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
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
    /// The new file is in place, but its new name could not be flushed, so a
    /// power cut may still bring the previous file back. The flush is not
    /// tried again: after a failed `fsync` a second one can report success
    /// for data that never reached the disk. Writing the file again is the
    /// way back.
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

/// The file a write put new bytes in place of, kept so that what it held does
/// not stay readable in free space ([`write_bytes_atomic_keeping`]).
pub(crate) enum Replaced {
    /// A handle on its bytes, opened before the rename: Unix.
    Handle(crate::host_fs::File),
    /// The file itself under another name beside the new one
    /// (`<name>.old.<pid>.<nonce>`): Windows and storage-access folders.
    Aside(PathBuf),
}

/// What an aside file's name adds to the name of the file it replaced.
pub(crate) const ASIDE_MARK: &str = ".old.";

/// [`write_bytes_atomic_reporting`] that keeps the file the write replaces
/// ([`Replaced`]) for the caller to erase, with every aside file a crash left
/// beside `path`.
///
/// On Unix the replaced file is opened before the rename, and its handle
/// comes back only once the folder flush shows the new name on the disk:
/// before that, a power cut could bring the old name back over bytes already
/// erased. A folder that does not flush drops the handle, and the error says
/// so. On Windows and in a storage-access folder no handle is kept across
/// the rename: the replaced file is renamed aside first, the new one goes
/// in, and the aside file comes back. An error before the new file is in
/// renames it back. Neither has a folder flush.
///
/// The temporary files another process left beside `path` ([`temps_left`])
/// come back as [`Replaced::Aside`] too: each holds a whole new copy of the
/// file that never went in.
pub(crate) fn write_bytes_atomic_keeping(
    path: &Path,
    bytes: &[u8],
) -> std::result::Result<Vec<Replaced>, AtomicWriteError> {
    let mut replaced: Vec<Replaced> = temps_left(path).into_iter().map(Replaced::Aside).collect();
    if !writes_aside(path) {
        let previous = open_nofollow(path, NofollowMode::ReadWrite).ok();
        write_bytes_atomic_placing(path, bytes, true, replace_through)?;
        replaced.extend(previous.map(Replaced::Handle));
        return Ok(replaced);
    }
    replaced.extend(asides_left(path).into_iter().map(Replaced::Aside));
    let aside = aside_path(path);
    let mut moved = false;
    write_bytes_atomic_placing(path, bytes, true, |tmp, path| {
        match rename_through(path, &aside) {
            Ok(()) => {
                moved = true;
                known_asides().left.insert(aside.clone());
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        let placed = place_beside_aside(tmp, path);
        if placed.is_err() && moved {
            // The new file is not in: the replaced one goes back. One that
            // cannot stays aside, for the next save to erase.
            if rename_through(&aside, path).is_ok() {
                aside_gone(&aside);
                moved = false;
            }
        }
        placed
    })?;
    if moved {
        replaced.push(Replaced::Aside(aside));
    }
    Ok(replaced)
}

/// The aside files this run knows of: those it made and has not removed
/// yet, and the paths whose folder it has looked in for the ones a crash
/// left. A crash leaves an aside file only in an earlier run, so one listing
/// per file per run finds every one of those, and each save after it lists
/// nothing: on a phone each listing is a call through the storage-access
/// bridge.
#[derive(Default)]
struct KnownAsides {
    left: HashSet<PathBuf>,
    swept: HashSet<PathBuf>,
    /// The files whose folder this run looked in for the temporary files
    /// another process left ([`temps_left`]).
    temps_swept: HashSet<PathBuf>,
}

fn known_asides() -> std::sync::MutexGuard<'static, KnownAsides> {
    static KNOWN: LazyLock<Mutex<KnownAsides>> = LazyLock::new(Mutex::default);
    KNOWN.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The aside file `aside` is gone: removed once erased, or found missing.
pub(crate) fn aside_gone(aside: &Path) {
    known_asides().left.remove(aside);
}

/// Forget which files this run looked beside, as the next launch starts: a
/// test puts an aside file there as a crash of an earlier run leaves it.
#[cfg(test)]
pub(crate) fn new_run() {
    let mut known = known_asides();
    known.swept.clear();
    known.temps_swept.clear();
}

/// The new file of an aside write goes in, the replaced one being aside.
fn place_beside_aside(tmp: &Path, path: &Path) -> std::io::Result<()> {
    #[cfg(test)]
    if take_failed_aside_place() {
        return Err(std::io::Error::other("test: the new file did not go in"));
    }
    replace_through(tmp, path)
}

/// The replaced file goes aside under another name before the new one goes
/// in where no handle is kept across the rename: on Windows, and in a
/// storage-access folder.
fn writes_aside(path: &Path) -> bool {
    #[cfg(test)]
    if ASIDE_WRITES.with(std::cell::Cell::get) {
        return true;
    }
    cfg!(windows) || crate::host_fs::is_bridge_path(path)
}

/// A new name beside `path` for the file it names, which no other write
/// takes.
fn aside_path(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    path.with_file_name(format!("{name}{ASIDE_MARK}{}.{nonce}", std::process::id()))
}

/// The aside files of `path` still on the disk before their erase: those
/// this run made and has not removed, and, at the first save of `path` this
/// run, those a crash left (regular files beside it whose name starts with
/// its name and [`ASIDE_MARK`]). A folder that cannot be listed is listed
/// again at the next save.
fn asides_left(path: &Path) -> Vec<PathBuf> {
    let (Some(folder), Some(name)) = (path.parent(), path.file_name()) else {
        return Vec::new();
    };
    let prefix = format!("{}{ASIDE_MARK}", name.to_string_lossy());
    let named = |name: &std::ffi::OsStr| name.to_string_lossy().starts_with(&prefix);
    let (mut found, swept) = {
        let known = known_asides();
        let found: Vec<PathBuf> = known
            .left
            .iter()
            .filter(|aside| aside.parent() == Some(folder) && aside.file_name().is_some_and(named))
            .cloned()
            .collect();
        (found, known.swept.contains(path))
    };
    if swept {
        return found;
    }
    let Ok(entries) = crate::host_fs::read_dir(folder) else {
        return found;
    };
    let listed: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| named(&entry.file_name()))
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.host_is_file()))
        .map(|entry| entry.path())
        .collect();
    let mut known = known_asides();
    for aside in listed {
        if !found.contains(&aside) {
            known.left.insert(aside.clone());
            found.push(aside);
        }
    }
    known.swept.insert(path.to_path_buf());
    found
}

/// What a temporary file's name adds to the name of the file it is written
/// for: `<name>.tmp.<pid>.<nonce>`.
pub(crate) const TEMP_MARK: &str = ".tmp.";

/// A new temporary file beside `path`, for one atomic write of it.
fn temp_path(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    path.with_file_name(format!("{name}{TEMP_MARK}{}.{nonce}", std::process::id()))
}

/// The name of the file a temporary file is written for, and the process id
/// that wrote it, when `name` is a temporary file's: `<file>.tmp.<pid>.<nonce>`,
/// both numbers in digits.
fn temp_name_parts(name: &str) -> Option<(&str, u32)> {
    numbered_name(name, TEMP_MARK)
}

pub(crate) fn is_aside_file_name(name: &str) -> bool {
    numbered_name(name, ASIDE_MARK).is_some()
}

fn numbered_name<'a>(name: &'a str, mark: &str) -> Option<(&'a str, u32)> {
    let at = name.rfind(mark)?;
    let (pid, nonce) = name[at + mark.len()..].split_once('.')?;
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    if at == 0 || !digits(pid) || !digits(nonce) {
        return None;
    }
    Some((&name[..at], pid.parse().ok()?))
}

/// Whether `name` is a temporary file's name (`<file>.tmp.<pid>.<nonce>`):
/// one write of a file that did not finish, never part of the data folder.
pub(crate) fn is_temp_file_name(name: &str) -> bool {
    temp_name_parts(name).is_some()
}

/// The temporary files of `path` another process left (a crash, a quit in
/// the middle of a write), listed at the first write of `path` this run:
/// regular files beside it named `<name>.tmp.<pid>.<nonce>` whose pid is not
/// this process's. A folder that cannot be listed is listed again at the
/// next write.
fn temps_left(path: &Path) -> Vec<PathBuf> {
    let (Some(folder), Some(name)) = (path.parent(), path.file_name()) else {
        return Vec::new();
    };
    if known_asides().temps_swept.contains(path) {
        return Vec::new();
    }
    let Ok(entries) = crate::host_fs::read_dir(folder) else {
        return Vec::new();
    };
    let name = name.to_string_lossy();
    let here = std::process::id();
    let left = entries
        .flatten()
        .filter(|entry| {
            let entry_name = entry.file_name();
            temp_name_parts(&entry_name.to_string_lossy())
                .is_some_and(|(file, pid)| file == name && pid != here)
        })
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.host_is_file()))
        .map(|entry| entry.path())
        .collect();
    known_asides().temps_swept.insert(path.to_path_buf());
    left
}

fn write_bytes_atomic_inner(path: &Path, bytes: &[u8], create_parents: bool) -> Result<()> {
    write_bytes_atomic_staged(path, bytes, create_parents).map_err(UprivError::from)
}

// Quarantine and cleanup compare bytes under the same lock as the final rename.
// Never hold it during serialization, staging, logging or directory sync.
static FILE_COMMIT: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn check_original(path: &Path, original: &[u8]) -> std::io::Result<()> {
    let meta = crate::host_fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink()
        || !meta.host_is_file()
        || crate::host_fs::read(path)? != original
    {
        return Err(std::io::Error::other("file changed before replacement"));
    }
    Ok(())
}

pub(crate) fn remove_corrected(path: &Path, original: &[u8]) -> Result<()> {
    let _guard = crate::session::lock_table(&FILE_COMMIT);
    check_original(path, original)?;
    Ok(crate::host_fs::remove_file(path)?)
}

pub(crate) fn write_corrected(path: &Path, original: &[u8], text: &str) -> Result<()> {
    write_if_unchanged(path, Some(original), text)
}

/// A missing destination must still be absent when the staged file is installed.
pub(crate) fn write_if_unchanged(path: &Path, original: Option<&[u8]>, text: &str) -> Result<()> {
    for left in temps_left(path) {
        let _ = crate::host_fs::remove_file(&left);
    }
    write_bytes_atomic_placing(path, text.as_bytes(), false, |tmp, path| {
        let _guard = crate::session::lock_table(&FILE_COMMIT);
        if let Some(bytes) = original {
            check_original(path, bytes)?;
            replace_through(tmp, path)
        } else {
            rename_through(tmp, path)
        }
    })
    .map_err(UprivError::from)
}

/// The atomic write of a file whose earlier copies hold nothing to erase,
/// which first removes the temporary files another process left beside it
/// ([`temps_left`]).
fn write_bytes_atomic_staged(
    path: &Path,
    bytes: &[u8],
    create_parents: bool,
) -> std::result::Result<(), AtomicWriteError> {
    for left in temps_left(path) {
        let _ = crate::host_fs::remove_file(&left);
    }
    write_bytes_atomic_placing(path, bytes, create_parents, |tmp, path| {
        let _guard = crate::session::lock_table(&FILE_COMMIT);
        replace_through(tmp, path)
    })
}

/// The atomic write, whose new file goes from its temp file to `path` by
/// `place`. An error of `place` leaves `path` as it was; while another program
/// holds the file, `place` runs again ([`Patience`]).
fn write_bytes_atomic_placing(
    path: &Path,
    bytes: &[u8],
    create_parents: bool,
    mut place: impl FnMut(&Path, &Path) -> std::io::Result<()>,
) -> std::result::Result<(), AtomicWriteError> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        if create_parents {
            crate::host_fs::create_dir_all_private(parent)
                .map_err(|error| AtomicWriteError::NotWritten(error.into()))?;
        } else if !parent.host_is_dir() {
            return Err(AtomicWriteError::NotWritten(
                UprivError::DataFolderNotFound(path.to_path_buf()),
            ));
        }
    }
    #[cfg(test)]
    observe_atomic_write();
    let tmp = temp_path(path);
    let mut patience = Patience::default();
    let placed = (|| -> Result<()> {
        let mut file = crate::host_fs::File::create(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        patience
            .wait(|| place(&tmp, path))
            .map_err(crate::renames::refused)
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
    // The bytes are on the disk before the rename, and the name only after
    // these, so a failure here is reported, not ignored.
    flush_moved_file(path, &mut patience).map_err(AtomicWriteError::Unflushed)?;
    path.parent()
        .map_or(Ok(()), sync_dir)
        .map_err(AtomicWriteError::Unflushed)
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
    /// [`write_bytes_atomic_keeping`] on this thread puts the replaced file
    /// aside, as Windows and storage-access folders do.
    static ASIDE_WRITES: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// Aside writes on this thread still to go through before one fails once
    /// the replaced file is aside, before the new one goes in: `None` while
    /// none is to fail.
    static FAILED_ASIDE_PLACE: std::cell::Cell<Option<u32>> = const { std::cell::Cell::new(None) };
}

/// Make [`write_bytes_atomic_keeping`] on this thread put the replaced file
/// aside, as on Windows and in a storage-access folder.
#[cfg(all(test, unix))]
pub(crate) fn write_aside(on: bool) {
    ASIDE_WRITES.with(|aside| aside.set(on));
}

/// Make the aside write that follows the next `through` on this thread fail
/// with the replaced file aside and the new one not in yet.
#[cfg(all(test, unix))]
pub(crate) fn fail_aside_place_after(through: u32) {
    FAILED_ASIDE_PLACE.with(|left| left.set(Some(through)));
}

#[cfg(test)]
fn take_failed_aside_place() -> bool {
    FAILED_ASIDE_PLACE.with(|left| match left.get() {
        Some(0) => {
            left.set(None);
            true
        }
        Some(through) => {
            left.set(Some(through - 1));
            false
        }
        None => false,
    })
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
    /// Flushes of folders that name staged blobs or renamed files still to
    /// fail on this thread. Only Unix flushes a folder.
    static FAILED_NAME_FLUSHES: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
    /// Each such folder this thread tried to flush, in order, since the last
    /// [`take_name_flushes`].
    static NAME_FLUSHES: std::cell::RefCell<Vec<PathBuf>> =
        const { std::cell::RefCell::new(Vec::new()) };
    /// The folder whose next such flush on this thread fails.
    static FAILED_NAME_FLUSH_OF: std::cell::RefCell<Option<PathBuf>> =
        const { std::cell::RefCell::new(None) };
}

/// Make the next flush of the names in `folder` fail on this thread.
#[cfg(all(test, unix))]
pub(crate) fn fail_next_name_flush_of(folder: &Path) {
    FAILED_NAME_FLUSH_OF.with(|failed| *failed.borrow_mut() = Some(folder.to_path_buf()));
}

/// This thread is about to flush `folder`, which names staged blobs or renamed
/// files. An error stands for a flush a test made fail.
#[cfg(all(test, unix))]
pub(crate) fn check_name_flush(folder: &Path) -> Result<()> {
    NAME_FLUSHES.with(|flushes| flushes.borrow_mut().push(folder.to_path_buf()));
    let this_one = FAILED_NAME_FLUSH_OF.with(|failed| {
        failed
            .borrow_mut()
            .take_if(|failed| failed == folder)
            .is_some()
    });
    if this_one || take_one(&FAILED_NAME_FLUSHES) {
        return Err(std::io::Error::other("test: folder flush failed").into());
    }
    Ok(())
}

/// The folders this thread tried to flush for the names in them since the
/// last call, in order.
#[cfg(all(test, unix))]
pub(crate) fn take_name_flushes() -> Vec<PathBuf> {
    NAME_FLUSHES.with(|flushes| std::mem::take(&mut *flushes.borrow_mut()))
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

/// True when the file flush about to run is one [`fail_file_flushes`] made
/// fail.
#[cfg(test)]
pub(crate) fn take_failed_file_flush() -> bool {
    take_one(&FAILED_FILE_FLUSHES)
}

/// Make the next `count` flushes of folders that name staged blobs or renamed
/// files on this thread fail.
#[cfg(all(test, unix))]
pub(crate) fn fail_name_flushes(count: u32) {
    FAILED_NAME_FLUSHES.with(|left| left.set(count));
}

#[cfg(test)]
fn take_failed_folder_flush() -> bool {
    take_one(&FAILED_FOLDER_FLUSHES)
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

/// True when `path` holds a data folder: its `.upriv` is a folder, or a link
/// to one.
pub fn is_data_folder_marker(path: impl AsRef<Path>) -> bool {
    path.as_ref().join(".upriv").host_is_dir()
}

/// Canonical paths under a data folder.
#[derive(Debug, Clone)]
pub struct DataFolder {
    root: PathBuf,
}

impl DataFolder {
    /// Open an existing data folder: its `.upriv` is a folder. Missing, or an
    /// entry of that name that is not a folder, is `DataFolderNotFound`.
    pub fn discover(path: impl AsRef<Path>) -> Result<Self> {
        let root = crate::host_fs::canonicalize(path.as_ref()).map_err(UprivError::from)?;
        crate::paths::validate_data_folder(&root)?;
        Ok(Self { root })
    }

    /// Use a data folder path without requiring the marker (unit tests).
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The data folder's `.upriv`: everything Upriv keeps there.
    pub fn upriv_dir(&self) -> PathBuf {
        self.root.join(UPRIV_DIR_NAME)
    }

    pub fn app_settings_path(&self) -> PathBuf {
        self.root.join(APP_SETTINGS_REL)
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

    pub fn vault_settings_path(&self, vault_id: &str) -> Result<PathBuf> {
        Ok(self
            .vault_dir(vault_id)?
            .join(crate::settings::VAULT_SETTINGS_FILE_NAME))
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

    /// `upriv-backups/` beside `.upriv`: one folder per vault, made with its
    /// first zip.
    pub fn backups_container(&self) -> PathBuf {
        self.root.join(SHARED_BACKUPS_CONTAINER)
    }

    /// `upriv-backups/<id>/`: where the vault's backups go at the default
    /// path, in its `rotating/` and `saves/`.
    pub fn backups_dir(&self, vault_id: &str) -> Result<PathBuf> {
        Ok(self.backups_container().join(vault_id_component(vault_id)?))
    }
}

/// [`DataFolder::backups_dir`] of the vault whose folder is `vault_dir`, for
/// code that holds only that folder: `<data folder>/upriv-backups/<id>/` for
/// `<data folder>/.upriv/vaults/<id>/`. A folder outside that layout keeps
/// them beside itself, so nothing reaches above it.
pub fn default_backup_path(vault_dir: &Path) -> PathBuf {
    let id = vault_dir.file_name().unwrap_or_default();
    let vaults = vault_dir.parent();
    let upriv = vaults
        .filter(|vaults| vaults.file_name() == Some(std::ffi::OsStr::new(VAULTS_DIR_NAME)))
        .and_then(Path::parent)
        .filter(|upriv| upriv.file_name() == Some(std::ffi::OsStr::new(UPRIV_DIR_NAME)));
    let root = match upriv.and_then(Path::parent) {
        Some(root) => root,
        None => vaults.unwrap_or(vault_dir),
    };
    root.join(SHARED_BACKUPS_CONTAINER).join(id)
}

/// Reject `..`, empty, separators, Windows reserved names / illegal chars, and controls
/// so joins cannot escape the data folder or create invalid OS paths.
pub(crate) fn vault_id_component(name: &str) -> Result<&str> {
    let trimmed = name.trim();
    if trimmed == crate::folder_list::SHARED_BACKUPS_CONTAINER || !slug_id_is_valid(trimmed) {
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

/// Shared length of a display name and of the vault or group id made from it.
/// The name is counted in UTF-16 code units, the same count the field uses.
/// The id is ASCII, so its byte length is the same limit.
pub(crate) const VAULT_NAME_MAX_LEN: usize = 64;

/// True when `name` is past [`VAULT_NAME_MAX_LEN`] UTF-16 code units.
pub(crate) fn display_name_exceeds_limit(name: &str) -> bool {
    name.encode_utf16().count() > VAULT_NAME_MAX_LEN
}

/// Vault / group slug ids (TS `displayNameToVaultId`): `[a-z0-9-]+`,
/// 1–[`VAULT_NAME_MAX_LEN`], no leading/trailing hyphen, not a Windows reserved device name.
pub(crate) fn slug_id_is_valid(id: &str) -> bool {
    if id.is_empty() || id.len() > VAULT_NAME_MAX_LEN {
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

/// What a quarantined file's name adds to the name it had:
/// `<name>.corrupt.<stamp>`.
pub(crate) const QUARANTINE_MARK: &str = ".corrupt.";

/// The names of the regular files in `dir` that [`quarantine_corrupt_file`]
/// renamed aside: `<name>.corrupt.<stamp>`, with `<name>` equal to `file`
/// when one is given. One listing of `dir`; no file is read.
pub(crate) fn quarantined_in(dir: &Path, file: Option<&str>) -> Result<Vec<String>> {
    let mut names = Vec::new();
    for entry in crate::host_fs::read_dir(dir)? {
        let entry = entry?;
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let Some(at) = name.find(QUARANTINE_MARK) else {
            continue;
        };
        let named = match file {
            Some(file) => &name[..at] == file,
            None => at > 0,
        };
        if named && name.len() > at + QUARANTINE_MARK.len() && entry.file_type()?.host_is_file() {
            names.push(name);
        }
    }
    names.sort();
    Ok(names)
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Quarantine {
    Moved,
    Gone,
    Changed,
    Stays,
}

impl Quarantine {
    fn failed(error: std::io::Error) -> Self {
        if error.kind() == std::io::ErrorKind::NotFound {
            Self::Gone
        } else {
            Self::Stays
        }
    }
}

/// Rename an unreadable file of Upriv's to `<name>.corrupt.<stamp>`
/// (`_2`, `_3`, … while taken), so nothing is lost and no earlier one is
/// replaced, then flush its folder. Only a regular file moves: a link or a
/// special file stays as it is. Logs `file_quarantined` and leaves the
/// notice the UI shows. Check the failed bytes again before each rename.
pub(crate) fn quarantine_corrupt_file(
    path: &Path,
    file: crate::settings::tolerant::FileKind,
    vault: Option<crate::settings::file_notices::NoticeVault<'_>>,
    failed: &[u8],
) -> Quarantine {
    let renamed = rename_to_corrupt(path, &|| {
        if crate::host_fs::entry_kind(path)? != EntryKind::File {
            return Ok(Some(Quarantine::Stays));
        }
        if crate::host_fs::read(path)? != failed {
            return Ok(Some(Quarantine::Changed));
        }
        Ok(None)
    });
    let name = match renamed {
        Ok(name) => name,
        Err(stays) => return stays,
    };
    let mut line = vec![("file", file.as_str())];
    if let Some(vault) = vault {
        line.push(("id", vault.id));
    }
    crate::logging::log_event(crate::logging::LogLevel::Warn, "file_quarantined", &line);
    crate::settings::file_notices::note_quarantined(file, vault, name);
    Quarantine::Moved
}

/// Rename what has the place of the file `path` and is no file (a folder, a
/// link, a special file) to `<name>.corrupt.<stamp>`. True when it moved. One
/// that cannot move fails the write that follows, with the system's reason.
pub(crate) fn move_intruder_aside(path: &Path) -> bool {
    if matches!(
        crate::host_fs::entry_kind(path),
        Ok(EntryKind::File) | Err(_)
    ) {
        return false;
    }
    let is_file = || match crate::host_fs::entry_kind(path)? {
        EntryKind::File => Ok(Some(Quarantine::Changed)),
        EntryKind::Dir | EntryKind::Symlink => Ok(None),
    };
    rename_to_corrupt(path, &is_file).is_ok()
}

/// Rename `path` to `<name>.corrupt.<stamp>` (`_2`, `_3`, … while taken), then
/// flush its folder, and answer the new name. `stays`, asked right before each
/// rename, says why `path` keeps its name.
fn rename_to_corrupt(
    path: &Path,
    stays: &dyn Fn() -> std::io::Result<Option<Quarantine>>,
) -> std::result::Result<String, Quarantine> {
    let (Some(parent), Some(file_name)) =
        (path.parent(), path.file_name().and_then(|n| n.to_str()))
    else {
        return Err(Quarantine::Stays);
    };
    let stamp = crate::time::utc_filename_stamp();
    let mut patience = Patience::default();
    for attempt in 1..=1000u32 {
        let name = if attempt == 1 {
            format!("{file_name}{QUARANTINE_MARK}{stamp}")
        } else {
            format!("{file_name}{QUARANTINE_MARK}{stamp}_{attempt}")
        };
        let target = parent.join(&name);
        let moved = patience.wait(|| {
            let _guard = crate::session::lock_table(&FILE_COMMIT);
            match stays()? {
                None => rename_through(path, &target).map(|()| None),
                reason => Ok(reason),
            }
        });
        match moved {
            Ok(Some(reason)) => return Err(reason),
            Ok(None) => {
                // Nothing reads it, and it is out of the way: a flush that
                // fails changes nothing.
                let mut renames = Renames::default();
                renames.note(path, &target);
                let _ = renames.flush();
                return Ok(name);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(Quarantine::failed(error)),
        }
    }
    Err(Quarantine::Stays)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;

    /// The file goes to the drive again under its new name there: a rename
    /// alone leaves the folder entry describing the file it replaced.
    #[test]
    #[cfg(target_os = "linux")]
    fn a_write_on_fat_flushes_the_file_again_after_its_rename() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app_settings.toml");
        write_bytes_atomic(&path, b"first").unwrap();

        fail_file_flushes(1);
        write_bytes_atomic_reporting(&path, b"second").unwrap();
        assert!(take_failed_file_flush(), "no other drive needs that flush");

        fail_file_flushes(1);
        let written =
            crate::folder_probe::as_on_fat(|| write_bytes_atomic_reporting(&path, b"third"));
        assert!(matches!(written, Err(AtomicWriteError::Unflushed(_))));
        assert_eq!(std::fs::read(&path).unwrap(), b"third");
        crate::folder_probe::as_on_fat(|| write_bytes_atomic(&path, b"fourth")).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"fourth");
    }

    use crate::test_support::{data_folder_with, VaultSpec};

    /// A run finds the aside files of a file a crash left by looking beside it
    /// once, at its first save; it keeps knowing each one until it is gone,
    /// and lists the folder again only in the next run.
    #[cfg(unix)]
    #[test]
    fn a_run_looks_beside_a_file_once_for_the_asides_a_crash_left() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("root.idx.enc");
        let left = tmp.path().join(format!("root.idx.enc{ASIDE_MARK}1.2"));
        let twin = tmp.path().join(format!("root.idx.enc.copy{ASIDE_MARK}1.2"));
        crate::host_fs::write(&left, b"old").unwrap();
        crate::host_fs::write(&twin, b"old").unwrap();

        assert_eq!(
            asides_left(&file),
            [left.as_path()],
            "the twin's are its own"
        );
        assert_eq!(
            asides_left(&file),
            [left.as_path()],
            "still there, still known"
        );
        aside_gone(&left);
        assert!(asides_left(&file).is_empty(), "this run lists it once");
        assert_eq!(
            asides_left(&tmp.path().join("root.idx.enc.copy")),
            [twin],
            "each file is listed once"
        );
        new_run();
        assert_eq!(asides_left(&file), [left], "the next run looks again");
    }

    #[test]
    fn a_newer_edit_during_staging_survives_cleanup() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("app_settings.toml");
        std::fs::write(&path, "broken").unwrap();
        let edited = path.clone();
        observe_atomic_writes(Some(Box::new(move || {
            std::fs::write(&edited, "format_version = 2").unwrap();
        })));
        let result = write_corrected(&path, b"broken", "format_version = 1");
        observe_atomic_writes(None);
        assert!(result.is_err());
        assert_eq!(std::fs::read_to_string(path).unwrap(), "format_version = 2");
    }

    #[test]
    fn a_new_file_during_staging_survives_a_first_save() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("state.json");
        let edited = path.clone();
        observe_atomic_writes(Some(Box::new(move || {
            std::fs::write(&edited, r#"{"format_version":2}"#).unwrap();
        })));
        let result = write_if_unchanged(&path, None, "{}");
        observe_atomic_writes(None);
        assert!(result.is_err());
        assert_eq!(
            std::fs::read_to_string(path).unwrap(),
            r#"{"format_version":2}"#
        );
    }

    #[test]
    fn a_temp_file_is_named_after_the_whole_name_of_its_file() {
        let tmp = temp_path(Path::new("/data/.upriv/app_settings.toml"));
        let name = tmp.file_name().unwrap().to_string_lossy().into_owned();
        let prefix = format!("app_settings.toml{TEMP_MARK}{}.", std::process::id());
        assert!(name.starts_with(&prefix), "{name}");
        assert_eq!(
            temp_name_parts(&name),
            Some(("app_settings.toml", std::process::id()))
        );
        assert_eq!(
            temp_name_parts("root.idx.enc.copy.tmp.41.7"),
            Some(("root.idx.enc.copy", 41))
        );
        for not_temp in [
            "app_settings.toml",
            "app_settings.toml.tmp",
            "app_settings.toml.tmp.41",
            "app_settings.toml.tmp.41.",
            "app_settings.toml.tmp.x.7",
            "app_settings.toml.tmp.41.7x",
            ".tmp.41.7",
        ] {
            assert!(!is_temp_file_name(not_temp), "{not_temp}");
        }
    }

    /// The first write of a file in a run removes the temporary files of it
    /// another process left, and keeps this process's and other files'.
    #[test]
    fn the_first_write_of_a_file_removes_its_temp_files_another_process_left() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("app_settings.toml");
        let other = std::process::id().wrapping_add(1);
        let left = dir.path().join(format!("app_settings.toml.tmp.{other}.7"));
        let own = dir
            .path()
            .join(format!("app_settings.toml.tmp.{}.7", std::process::id()));
        let twin = dir
            .path()
            .join(format!("app_settings.toml.copy.tmp.{other}.7"));
        for path in [&left, &own, &twin] {
            crate::host_fs::write(path, b"half").unwrap();
        }
        new_run();
        write_bytes_atomic(&file, b"settings").unwrap();
        assert!(!left.host_exists());
        assert!(
            own.host_exists(),
            "a write of this process may be under way"
        );
        assert!(twin.host_exists(), "another file's are its own");

        crate::host_fs::write(&left, b"half").unwrap();
        write_bytes_atomic(&file, b"settings").unwrap();
        assert!(left.host_exists(), "a run looks once per file");
    }

    #[test]
    fn discovers_minimal_data_folder() {
        let (_tmp, root) = data_folder_with(&[
            VaultSpec::plain_text("plain-folder-demo", "Plain Folder Demo", 3),
            VaultSpec::encrypted("my-encrypted-notes", "My Encrypted Notes", 4),
        ]);
        assert!(root.app_settings_path().host_is_file());
        assert!(root
            .vault_settings_path("plain-folder-demo")
            .unwrap()
            .host_is_file());
        assert!(root
            .vault_settings_path("my-encrypted-notes")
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
    fn a_folder_without_an_upriv_folder_is_no_data_folder() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!is_data_folder_marker(dir.path()));
        let err = DataFolder::discover(dir.path()).unwrap_err();
        assert!(matches!(err, UprivError::DataFolderNotFound(_)));

        crate::host_fs::write(dir.path().join(".upriv"), b"").unwrap();
        assert!(!is_data_folder_marker(dir.path()));
        assert!(matches!(
            DataFolder::discover(dir.path()),
            Err(UprivError::DataFolderNotFound(_))
        ));
    }

    #[test]
    fn an_empty_upriv_folder_is_a_data_folder() {
        let dir = tempfile::tempdir().unwrap();
        crate::host_fs::create_dir_all(dir.path().join(".upriv")).unwrap();
        assert!(is_data_folder_marker(dir.path()));
        DataFolder::discover(dir.path()).unwrap();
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
