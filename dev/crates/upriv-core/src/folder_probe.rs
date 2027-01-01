//! Time-limited checks of the folders in the lists: whether a folder answers,
//! can be written, and has room.
//!
//! A folder can be a drive that is unplugged, full, read-only, or a network
//! share that stopped answering. A check tells these apart without holding
//! up its caller for long: each runs on a thread of its own, and a folder
//! that stopped answering costs that one thread however many callers ask.

use std::any::Any;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, LazyLock, Mutex, PoisonError};
use std::time::{Duration, Instant, SystemTime};

use serde::Serialize;

use crate::error::UprivError;
use crate::failure::{classify_write_failure, io_is_disk_full, io_is_permission};
use crate::session::lock_table;

/// How long the check behind a row's status may take. Only the check: the
/// work that follows has no limit.
pub const FOLDER_STATUS_CHECK_LIMIT: Duration = Duration::from_secs(5);
/// How long a check that decides a switch may take: a slow drive gets more
/// time before Upriv leaves it.
pub const FOLDER_SWITCH_CHECK_LIMIT: Duration = Duration::from_secs(30);

const PROBE_FILE_BYTES: usize = 4096;
/// Prefix of the file a check writes and removes again.
pub const PROBE_FILE_PREFIX: &str = ".upriv-check-";
/// A check's file older than this is a leftover: the check that wrote it
/// ended before it could remove it (a crash, a drive pulled mid-check). A
/// check takes seconds (and its longest wait limit is 30s), so none still
/// running, on this device or another that shares the folder, is this old.
const PROBE_LEFTOVER_AGE: Duration = Duration::from_secs(2 * 60);

/// What a folder can do right now. Every state but `Ok` is a failure of the
/// folder itself, the kind that moves Upriv on to the list's next choice.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FolderState {
    Ok,
    /// The folder is gone, or the drive it is on is away.
    Missing,
    /// The row's folder answers, and the folder Upriv made in it is gone: its
    /// drive is away and left its empty mount point, or somebody deleted the
    /// folder. Upriv makes none in its place until the person says so.
    UprivFolderGone,
    NotResponding,
    NoPermission,
    NoRoom,
    /// What Upriv writes is larger than this file system allows for one file.
    FileTooLarge,
    /// This file system cannot hold what Upriv puts there (an encrypted
    /// vault's unlocked folder on exFAT or FAT under Windows).
    Unsupported,
    /// Names this file system cannot hold: the vault's folder's, or some of
    /// its files'.
    NamesUnsupported,
    /// A path the list's rules refuse.
    Refused,
    /// The data folder holds a `.upriv/deleting.json` mark from an
    /// unfinished delete.
    Deleting,
    /// The folder answers, and what Upriv needs to read in it does not read.
    Unreadable,
    Other,
}

impl FolderState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Missing => "missing",
            Self::UprivFolderGone => "upriv_folder_gone",
            Self::NotResponding => "not_responding",
            Self::NoPermission => "no_permission",
            Self::NoRoom => "no_room",
            Self::FileTooLarge => "file_too_large",
            Self::Unsupported => "unsupported",
            Self::NamesUnsupported => "names_unsupported",
            Self::Refused => "refused",
            Self::Deleting => "deleting",
            Self::Unreadable => "unreadable",
            Self::Other => "other",
        }
    }

    pub fn is_ok(self) -> bool {
        self == Self::Ok
    }

    /// The folder does not answer, so nothing says what it holds: its drive
    /// is away, or stuck.
    pub(crate) fn is_away(self) -> bool {
        matches!(
            self,
            Self::Missing | Self::UprivFolderGone | Self::NotResponding
        )
    }

    /// Why a write into the folder failed.
    pub fn of_failure(error: &UprivError) -> Self {
        match error {
            UprivError::Io(io) => Self::of_io(io),
            UprivError::PlainSpaceShort { .. } => Self::NoRoom,
            UprivError::PlainNamesUnsupported { .. } => Self::NamesUnsupported,
            UprivError::MountUnsupported(_) => Self::Unsupported,
            UprivError::FolderPathRefused { .. } => Self::Refused,
            other => {
                let class = classify_write_failure(other);
                match class.reason {
                    "disk_full" => Self::NoRoom,
                    "permission" => Self::NoPermission,
                    _ if class.os.is_some_and(is_file_too_large_code) => Self::FileTooLarge,
                    _ => Self::Other,
                }
            }
        }
    }

    /// Why a folder Upriv only had to read did not read: a permission it
    /// lacks is about reading there, never about writing.
    pub(crate) fn of_read(error: &std::io::Error) -> Self {
        match Self::of_io(error) {
            Self::Missing => Self::Missing,
            _ => Self::Unreadable,
        }
    }

    pub fn of_io(error: &std::io::Error) -> Self {
        if io_is_disk_full(error) {
            Self::NoRoom
        } else if io_is_permission(error) {
            Self::NoPermission
        } else if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotConnected) {
            Self::Missing
        } else if error.kind() == ErrorKind::InvalidFilename {
            Self::NamesUnsupported
        } else if error.raw_os_error().is_some_and(is_file_too_large_code) {
            Self::FileTooLarge
        } else {
            Self::Other
        }
    }
}

#[cfg(unix)]
fn is_file_too_large_code(code: i32) -> bool {
    code == libc::EFBIG
}

/// `ERROR_FILE_TOO_LARGE`.
#[cfg(windows)]
fn is_file_too_large_code(code: i32) -> bool {
    code == 223
}

#[cfg(not(any(unix, windows)))]
fn is_file_too_large_code(_code: i32) -> bool {
    false
}

/// A flush this file system does not offer: it is as flushed as it gets there.
pub(crate) fn flush_is_unsupported(error: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        matches!(
            error.raw_os_error(),
            Some(libc::ENOSYS | libc::EINVAL | libc::ENOTSUP)
        )
    }
    #[cfg(not(unix))]
    {
        let _ = error;
        false
    }
}

/// Whether `dir` is a folder that answers, or a link to one.
pub(crate) fn folder_answers(dir: &Path) -> FolderState {
    if crate::host_fs::is_unmounted_saf_root(dir) {
        return FolderState::Missing;
    }
    match crate::host_fs::metadata(dir) {
        Ok(meta) if meta.is_dir() => FolderState::Ok,
        Ok(_) => FolderState::Missing,
        Err(error) => FolderState::of_io(&error),
    }
}

/// Whether `dir` is a folder that takes a write. A permission check alone is
/// not enough: this makes, writes, flushes, renames, and deletes a small
/// file, the steps Upriv's own writes take.
pub fn probe_writable(dir: &Path) -> FolderState {
    let answer = folder_answers(dir);
    if !answer.is_ok() {
        return answer;
    }
    match write_probe_file(dir) {
        Ok(()) => {
            clear_leftovers_once(dir);
            FolderState::Ok
        }
        Err(error) => FolderState::of_io(&error),
    }
}

/// Probe files this process is currently writing or removing, so shutdown can
/// wait briefly for them to unlink and leftover sweeps never touch live files.
struct ActiveProbes {
    paths: HashSet<PathBuf>,
    count: usize,
}

static ACTIVE_PROBES: LazyLock<(Mutex<ActiveProbes>, Condvar)> = LazyLock::new(|| {
    (
        Mutex::new(ActiveProbes {
            paths: HashSet::new(),
            count: 0,
        }),
        Condvar::new(),
    )
});

/// Keeps an in-flight probe's paths registered until both files are unlinked
/// (including on panic or early error).
struct ActiveProbeGuard {
    probe: PathBuf,
    renamed: PathBuf,
}

impl ActiveProbeGuard {
    fn enter(probe: PathBuf, renamed: PathBuf) -> Self {
        let mut active = lock_table(&ACTIVE_PROBES.0);
        active.count += 1;
        active.paths.insert(probe.clone());
        active.paths.insert(renamed.clone());
        Self { probe, renamed }
    }
}

impl Drop for ActiveProbeGuard {
    fn drop(&mut self) {
        let _ = crate::host_fs::remove_file(&self.probe);
        let _ = crate::host_fs::remove_file(&self.renamed);
        let mut active = lock_table(&ACTIVE_PROBES.0);
        active.paths.remove(&self.probe);
        active.paths.remove(&self.renamed);
        active.count = active.count.saturating_sub(1);
        if active.count == 0 {
            ACTIVE_PROBES.1.notify_all();
        }
    }
}

/// Wait up to `limit` for in-flight probe writes to remove their temporary
/// files before the process exits. A healthy drive finishes in milliseconds; a
/// dead drive stops at `limit`.
pub fn wait_for_active_probes(limit: Duration) {
    let deadline = Instant::now() + limit;
    let mut active = lock_table(&ACTIVE_PROBES.0);
    while active.count > 0 {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        if remaining.is_zero() {
            break;
        }
        let (guard, timeout) = ACTIVE_PROBES
            .1
            .wait_timeout(active, remaining)
            .unwrap_or_else(PoisonError::into_inner);
        active = guard;
        if timeout.timed_out() {
            break;
        }
    }
}

/// Whether the file system of the folder `dir` can hold a folder called
/// `name`. One mounted without some letters gives it back under another name,
/// and one with shorter names refuses to look for it.
pub(crate) fn can_hold_name(dir: &Path, name: &str) -> bool {
    let too_long = crate::host_fs::symlink_metadata(dir.join(name))
        .is_err_and(|error| error.kind() == ErrorKind::InvalidFilename);
    !too_long && (name.is_ascii() || !crate::volumes::loses_letters(dir))
}

fn write_probe_file(dir: &Path) -> std::io::Result<()> {
    let unique: u64 = rand::random();
    let probe = dir.join(format!("{PROBE_FILE_PREFIX}{unique:016x}"));
    let renamed = dir.join(format!("{PROBE_FILE_PREFIX}{unique:016x}.done"));
    let _guard = ActiveProbeGuard::enter(probe.clone(), renamed.clone());
    let written = (|| {
        let mut file = crate::host_fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&probe)?;
        file.write_all(&[0u8; PROBE_FILE_BYTES])?;
        match file.sync_all() {
            Err(error) if !flush_is_unsupported(&error) => return Err(error),
            _ => {}
        }
        drop(file);
        // Unflushed: the probe goes next.
        crate::host_fs::replace_unflushed(&probe, &renamed)
    })();
    let _ = crate::host_fs::remove_file(&probe);
    let removed = crate::host_fs::remove_file(&renamed);
    written?;
    removed
}

static CLEARED_LEFTOVERS: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());

/// After the first check of `dir` this run that passed, remove what earlier
/// checks left there ([`remove_probe_leftovers`]) on a thread of its own: a
/// folder may hold many entries, and listing them never holds up a check or
/// counts against its limit. When any check file was still too young to remove,
/// `dir` is cleared from the done set so a later check removes it once it ages.
/// True when this call started a sweep.
fn clear_leftovers_once(dir: &Path) -> bool {
    if !lock_table(&CLEARED_LEFTOVERS).insert(dir.to_path_buf()) {
        return false;
    }
    let sweep_dir = dir.to_path_buf();
    let started = std::thread::Builder::new()
        .name("upriv-check-leftovers".into())
        .spawn(move || {
            let had_young = remove_probe_leftovers(&sweep_dir);
            if had_young {
                lock_table(&CLEARED_LEFTOVERS).remove(&sweep_dir);
            }
        })
        .is_ok();
    if !started {
        lock_table(&CLEARED_LEFTOVERS).remove(dir);
    }
    started
}

/// Remove the check files in `dir` older than [`PROBE_LEFTOVER_AGE`], skipping
/// any path this process is actively probing. Only those names are looked at
/// further: no other entry is read or touched. Returns `true` when at least one
/// non-active check file was still younger than [`PROBE_LEFTOVER_AGE`].
fn remove_probe_leftovers(dir: &Path) -> bool {
    let Ok(entries) = crate::host_fs::read_dir(dir) else {
        return false;
    };
    let now = SystemTime::now();
    let mut had_young = false;
    for entry in entries.flatten() {
        let probe = entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with(PROBE_FILE_PREFIX));
        if !probe {
            continue;
        }
        let path = entry.path();
        if lock_table(&ACTIVE_PROBES.0).paths.contains(&path) {
            continue;
        }
        let old = entry
            .modified()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age >= PROBE_LEFTOVER_AGE);
        if old {
            let _ = crate::host_fs::remove_file(path);
        } else {
            had_young = true;
        }
    }
    had_young
}

/// Whether a file of `bytes` fits in `dir` now: free space, and the largest
/// file its file system holds.
pub fn room_for(dir: &Path, bytes: u64) -> FolderState {
    if crate::host_fs::free_bytes(dir).is_some_and(|free| free < bytes) {
        return FolderState::NoRoom;
    }
    if file_size_limit(dir).is_some_and(|limit| bytes > limit) {
        return FolderState::FileTooLarge;
    }
    FolderState::Ok
}

/// FAT32 holds no file of 4 GiB or more. `None` when this file system has no
/// such limit, or its type cannot be read; a write past a limit still fails
/// with the same reason.
pub(crate) fn file_size_limit(path: &Path) -> Option<u64> {
    is_fat32(path).then_some(u64::from(u32::MAX))
}

/// `MSDOS_SUPER_MAGIC`, the number of FAT.
#[cfg(any(target_os = "linux", target_os = "android"))]
const FAT_MAGIC: i64 = 0x4d44;

#[cfg(any(target_os = "linux", target_os = "android"))]
fn is_fat32(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    if crate::host_fs::is_bridge_path(path) {
        return false;
    }
    let Ok(c_path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: the path ends in a NUL and outlives the call, which writes `st`.
    file_system_magic(|st| unsafe { libc::statfs(c_path.as_ptr(), st) }) == Some(FAT_MAGIC)
}

/// Whether `file` is on FAT or exFAT.
#[cfg(target_os = "linux")]
pub(crate) fn is_on_fat(file: &std::fs::File) -> bool {
    use std::os::fd::AsRawFd;
    /// `EXFAT_SUPER_MAGIC`.
    const EXFAT_MAGIC: i64 = 0x2011_bab0;
    #[cfg(test)]
    if ON_FAT.with(std::cell::Cell::get) {
        return true;
    }
    // SAFETY: the descriptor is open for the life of `file`, and the call
    // writes `st`.
    let magic = file_system_magic(|st| unsafe { libc::fstatfs(file.as_raw_fd(), st) });
    matches!(magic, Some(FAT_MAGIC | EXFAT_MAGIC))
}

#[cfg(all(test, target_os = "linux"))]
thread_local! {
    /// [`is_on_fat`] answers yes on this thread.
    static ON_FAT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Run `work` with every file of this thread's taken as on FAT.
#[cfg(all(test, target_os = "linux"))]
pub(crate) fn as_on_fat<T>(work: impl FnOnce() -> T) -> T {
    ON_FAT.with(|on| on.set(true));
    let done = work();
    ON_FAT.with(|on| on.set(false));
    done
}

/// The number of the file system that `ask` asks about, by `statfs` or
/// `fstatfs`. `None` when it does not answer.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn file_system_magic(ask: impl FnOnce(&mut libc::statfs) -> libc::c_int) -> Option<i64> {
    let mut st: libc::statfs = unsafe { std::mem::zeroed() };
    let answered = ask(&mut st) == 0;
    #[allow(clippy::unnecessary_cast)]
    answered.then_some(st.f_type as i64)
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn is_fat32(path: &Path) -> bool {
    use std::ffi::CStr;
    use std::os::unix::ffi::OsStrExt;
    let Ok(c_path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    let mut st: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statfs(c_path.as_ptr(), &mut st) } != 0 {
        return false;
    }
    unsafe { CStr::from_ptr(st.f_fstypename.as_ptr()) }.to_bytes() == b"msdos"
}

#[cfg(windows)]
fn is_fat32(path: &Path) -> bool {
    file_system_name(path).is_some_and(|name| name == "FAT32" || name == "FAT")
}

/// The file system of the volume that holds `path` (`NTFS`, `exFAT`, …).
#[cfg(windows)]
pub(crate) fn file_system_name(path: &Path) -> Option<String> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetVolumePathNameW(file: *const u16, buffer: *mut u16, size: u32) -> i32;
        fn GetVolumeInformationW(
            root: *const u16,
            volume_name: *mut u16,
            volume_name_size: u32,
            serial: *mut u32,
            max_component: *mut u32,
            flags: *mut u32,
            fs_name: *mut u16,
            fs_name_size: u32,
        ) -> i32;
    }
    let wide = crate::host_fs::windows_verbatim_wide(path);
    let mut root = [0u16; 260];
    if unsafe { GetVolumePathNameW(wide.as_ptr(), root.as_mut_ptr(), root.len() as u32) } == 0 {
        return None;
    }
    let mut fs_name = [0u16; 32];
    if unsafe {
        GetVolumeInformationW(
            root.as_ptr(),
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            fs_name.as_mut_ptr(),
            fs_name.len() as u32,
        )
    } == 0
    {
        return None;
    }
    let end = fs_name
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(fs_name.len());
    Some(String::from_utf16_lossy(&fs_name[..end]))
}

#[cfg(not(any(
    target_os = "linux",
    target_os = "android",
    target_os = "macos",
    target_os = "ios",
    windows
)))]
fn is_fat32(_path: &Path) -> bool {
    false
}

/// Whether an encrypted vault's unlocked folder can live on the file system
/// of `path`. Only Windows refuses some: exFAT and FAT hold no directory
/// junction, which WinFsp mounts as.
pub fn holds_unlocked_mount(path: &Path) -> bool {
    #[cfg(windows)]
    {
        !file_system_name(path)
            .is_some_and(|name| name.eq_ignore_ascii_case("exFAT") || name.starts_with("FAT"))
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        true
    }
}

/// What a check asks about a folder: `what` it looks at, always with the same
/// answer type, and `of`, the part of the folder it is about when callers can
/// mean different ones. Only the same question shares an answer.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CheckKind {
    what: &'static str,
    of: String,
}

impl CheckKind {
    pub(crate) fn of(what: &'static str, of: impl Into<String>) -> Self {
        Self {
            what,
            of: of.into(),
        }
    }
}

impl From<&'static str> for CheckKind {
    fn from(what: &'static str) -> Self {
        Self::of(what, "")
    }
}

/// One check in flight, shared by everyone asking the same about a folder.
struct Probe {
    started: Instant,
    answer: Mutex<ProbeAnswer>,
    done: Condvar,
}

enum ProbeAnswer {
    Waited,
    Given(Arc<dyn Any + Send + Sync>),
    /// The check panicked, or its thread never started.
    Broken,
}

type ProbeKey = (PathBuf, CheckKind);

/// How often a wait asks whether the person stopped it.
const STOP_CHECK_INTERVAL: Duration = Duration::from_millis(100);

static PROBES: LazyLock<Mutex<HashMap<ProbeKey, Arc<Probe>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Ends a check once it goes, also when the check panicked: it leaves the
/// table, and then everyone who waits for it hears how it ended.
struct ProbeSlot {
    key: ProbeKey,
    probe: Arc<Probe>,
    answer: Option<Arc<dyn Any + Send + Sync>>,
}

impl ProbeSlot {
    fn end(mut self, answer: Arc<dyn Any + Send + Sync>) {
        self.answer = Some(answer);
    }
}

impl Drop for ProbeSlot {
    fn drop(&mut self) {
        lock_table(&PROBES).remove(&self.key);
        *lock_table(&self.probe.answer) = match self.answer.take() {
            Some(answer) => ProbeAnswer::Given(answer),
            None => ProbeAnswer::Broken,
        };
        self.probe.done.notify_all();
    }
}

/// Run `work` on a thread of its own and wait at most `limit`; `None` when
/// the folder did not answer in time, or the check broke.
///
/// `kind` names what `work` checks ([`CheckKind`]). A second caller asking the
/// same about the same folder joins the check already running. A folder with
/// any check stuck past `limit` gets no new thread: a folder that stopped
/// answering holds one thread, not one per question. With no `limit` nobody
/// waits, and a check counts as stuck past [`FOLDER_STATUS_CHECK_LIMIT`].
pub fn within_limit<T>(
    folder: &Path,
    kind: impl Into<CheckKind>,
    limit: Duration,
    work: impl FnOnce() -> T + Send + 'static,
) -> Option<T>
where
    T: Clone + Send + Sync + 'static,
{
    within_limit_unless(folder, kind, limit, &|| false, work)
}

/// [`within_limit`] for work the person can stop: the wait also ends, with
/// `None`, soon after `stopped` says so.
pub(crate) fn within_limit_unless<T>(
    folder: &Path,
    kind: impl Into<CheckKind>,
    limit: Duration,
    stopped: &dyn Fn() -> bool,
    work: impl FnOnce() -> T + Send + 'static,
) -> Option<T>
where
    T: Clone + Send + Sync + 'static,
{
    let stuck_after = if limit.is_zero() {
        FOLDER_STATUS_CHECK_LIMIT
    } else {
        limit
    };
    let key = (folder.to_path_buf(), kind.into());
    let (probe, is_first) = {
        let mut probes = lock_table(&PROBES);
        if let Some(running) = probes.get(&key) {
            (Arc::clone(running), false)
        } else {
            let stuck = probes
                .iter()
                .any(|((path, _), probe)| path == folder && probe.started.elapsed() >= stuck_after);
            if stuck {
                return None;
            }
            let started = Arc::new(Probe {
                started: Instant::now(),
                answer: Mutex::new(ProbeAnswer::Waited),
                done: Condvar::new(),
            });
            probes.insert(key.clone(), Arc::clone(&started));
            (started, true)
        }
    };
    if is_first {
        let name = format!("upriv-check-{}", key.1.what);
        let slot = ProbeSlot {
            key,
            probe: Arc::clone(&probe),
            answer: None,
        };
        // A thread that cannot start drops its slot, which ends the check.
        let _ = std::thread::Builder::new()
            .name(name)
            .spawn(move || slot.end(Arc::new(work())));
    }
    let mut answer = lock_table(&probe.answer);
    loop {
        let remaining = limit.saturating_sub(probe.started.elapsed());
        match &*answer {
            ProbeAnswer::Given(value) => return value.downcast_ref::<T>().cloned(),
            ProbeAnswer::Broken => return None,
            ProbeAnswer::Waited if remaining.is_zero() || stopped() => return None,
            ProbeAnswer::Waited => {}
        }
        (answer, _) = probe
            .done
            .wait_timeout_while(answer, remaining.min(STOP_CHECK_INTERVAL), |answer| {
                matches!(answer, ProbeAnswer::Waited)
            })
            .unwrap_or_else(PoisonError::into_inner);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// A file in `dir` last changed `age` ago.
    fn aged_file(dir: &Path, name: &str, age: Duration) -> PathBuf {
        let path = dir.join(name);
        let written = std::fs::File::create(&path).unwrap();
        written.set_modified(SystemTime::now() - age).unwrap();
        path
    }

    #[cfg(unix)]
    #[test]
    fn a_name_longer_than_the_drive_takes_is_one_it_cannot_hold() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(can_hold_name(tmp.path(), &"n".repeat(255)));
        assert!(!can_hold_name(tmp.path(), &"n".repeat(256)));
        let error = std::fs::create_dir(tmp.path().join("n".repeat(256))).unwrap_err();
        assert_eq!(FolderState::of_io(&error), FolderState::NamesUnsupported);
    }

    #[test]
    fn only_check_files_older_than_the_leftover_age_are_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let old = PROBE_LEFTOVER_AGE * 2;
        let left = aged_file(tmp.path(), ".upriv-check-0123456789abcdef", old);
        let renamed = aged_file(tmp.path(), ".upriv-check-fedcba9876543210.done", old);
        // A check that may still be running, here or on another device.
        let running = aged_file(
            tmp.path(),
            ".upriv-check-00000000000000aa",
            Duration::from_secs(5),
        );
        let mine = aged_file(tmp.path(), "notes.txt", PROBE_LEFTOVER_AGE * 24);

        assert!(remove_probe_leftovers(tmp.path()));
        assert!(!left.exists());
        assert!(!renamed.exists());
        assert!(running.exists());
        assert!(mine.exists());

        std::fs::remove_file(&running).unwrap();
        assert!(!remove_probe_leftovers(tmp.path()));
    }

    #[test]
    fn a_passing_check_rearms_leftover_sweep_when_young_check_files_remain() {
        let tmp = tempfile::tempdir().unwrap();
        let young = aged_file(
            tmp.path(),
            ".upriv-check-00000000000000bb",
            Duration::from_secs(5),
        );
        assert_eq!(probe_writable(tmp.path()), FolderState::Ok);
        // Wait for the background sweep to observe the young file and re-arm `tmp`.
        let started = Instant::now();
        while lock_table(&CLEARED_LEFTOVERS).contains(tmp.path())
            && started.elapsed() < Duration::from_secs(5)
        {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!lock_table(&CLEARED_LEFTOVERS).contains(tmp.path()));
        assert!(young.exists());

        // Once the file ages past the threshold, the next check clears it.
        std::fs::OpenOptions::new()
            .write(true)
            .open(&young)
            .unwrap()
            .set_modified(SystemTime::now() - PROBE_LEFTOVER_AGE * 2)
            .unwrap();
        assert_eq!(probe_writable(tmp.path()), FolderState::Ok);
        let started = Instant::now();
        while young.exists() && started.elapsed() < Duration::from_secs(5) {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!young.exists());
    }

    #[test]
    fn active_probe_guard_unlinks_and_notifies_waiters() {
        let tmp = tempfile::tempdir().unwrap();
        let probe = tmp.path().join(".upriv-check-1111222233334444");
        let renamed = tmp.path().join(".upriv-check-1111222233334444.done");
        std::fs::write(&probe, b"probe").unwrap();
        let guard = ActiveProbeGuard::enter(probe.clone(), renamed);

        let waiter = std::thread::spawn(|| {
            wait_for_active_probes(Duration::from_secs(5));
        });
        std::thread::sleep(Duration::from_millis(30));
        drop(guard);
        waiter.join().unwrap();
        assert!(!probe.exists());
    }

    #[test]
    fn a_passing_check_clears_its_folder_once_a_run_after_its_answer() {
        let tmp = tempfile::tempdir().unwrap();
        let left = aged_file(
            tmp.path(),
            ".upriv-check-0123456789abcdef",
            PROBE_LEFTOVER_AGE * 2,
        );
        assert_eq!(probe_writable(tmp.path()), FolderState::Ok);
        let started = Instant::now();
        while left.exists() && started.elapsed() < Duration::from_secs(10) {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!left.exists());
        // Once per run: this folder's clearing has started already.
        assert!(!clear_leftovers_once(tmp.path()));

        // A check that does not pass starts none.
        let gone = tmp.path().join("gone");
        assert_eq!(probe_writable(&gone), FolderState::Missing);
        assert!(clear_leftovers_once(&gone));
    }

    #[test]
    fn a_writable_folder_is_ok_and_keeps_no_probe_file() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(probe_writable(tmp.path()), FolderState::Ok);
        assert_eq!(crate::host_fs::read_dir(tmp.path()).unwrap().count(), 0);
    }

    #[test]
    fn a_folder_that_is_gone_is_missing_and_never_made() {
        let tmp = tempfile::tempdir().unwrap();
        let gone = tmp.path().join("unplugged");
        assert_eq!(probe_writable(&gone), FolderState::Missing);
        assert!(!gone.host_exists());
    }

    /// What a phone's picked folder and a network mount that dropped answer.
    #[test]
    fn a_drive_that_is_away_leaves_its_folder_missing() {
        let error = std::io::Error::from(ErrorKind::NotConnected);
        assert_eq!(FolderState::of_io(&error), FolderState::Missing);
    }

    #[test]
    fn a_file_where_a_folder_should_be_is_missing() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("file");
        std::fs::write(&file, b"x").unwrap();
        assert_eq!(probe_writable(&file), FolderState::Missing);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_answers_as_the_folder_it_leads_to() {
        let tmp = tempfile::tempdir().unwrap();
        let (folder, file) = (tmp.path().join("folder"), tmp.path().join("file"));
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(&file, b"x").unwrap();
        for (target, state) in [
            (&folder, FolderState::Ok),
            (&file, FolderState::Missing),
            (&tmp.path().join("gone"), FolderState::Missing),
        ] {
            let link = tmp.path().join("link");
            std::os::unix::fs::symlink(target, &link).unwrap();
            assert_eq!(probe_writable(&link), state, "{target:?}");
            std::fs::remove_file(&link).unwrap();
        }
        assert_eq!(crate::host_fs::read_dir(&folder).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_read_only_folder_reports_no_permission() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o500)).unwrap();
        let state = probe_writable(tmp.path());
        std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        assert_eq!(state, FolderState::NoPermission);
    }

    #[test]
    fn a_file_larger_than_the_free_space_has_no_room() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(room_for(tmp.path(), u64::MAX), FolderState::NoRoom);
        assert_eq!(room_for(tmp.path(), 1), FolderState::Ok);
    }

    #[test]
    fn a_read_only_error_is_a_permission_problem() {
        let error = std::io::Error::from(ErrorKind::ReadOnlyFilesystem);
        assert_eq!(FolderState::of_io(&error), FolderState::NoPermission);
    }

    #[test]
    fn a_question_about_another_part_of_the_folder_gets_its_own_answer() {
        let tmp = tempfile::tempdir().unwrap();
        let limit = Duration::from_secs(10);
        let (started, running) = std::sync::mpsc::channel::<()>();
        let (release, wait) = std::sync::mpsc::channel::<()>();
        std::thread::scope(|scope| {
            let first = scope.spawn(|| {
                within_limit(tmp.path(), CheckKind::of("part", "a"), limit, move || {
                    started.send(()).unwrap();
                    let _ = wait.recv();
                    "a"
                })
            });
            running.recv().unwrap();
            let other = within_limit(tmp.path(), CheckKind::of("part", "b"), limit, || "b");
            assert_eq!(other, Some("b"));
            release.send(()).unwrap();
            assert_eq!(first.join().unwrap(), Some("a"));
        });
    }

    #[test]
    fn a_check_nobody_waits_for_does_not_hold_the_next_question_back() {
        let tmp = tempfile::tempdir().unwrap();
        let (answered, answers) = std::sync::mpsc::channel::<&str>();
        let (release, wait) = std::sync::mpsc::channel::<()>();
        let slow = answered.clone();
        let first = within_limit(tmp.path(), "behind", Duration::ZERO, move || {
            let _ = wait.recv();
            slow.send("first").unwrap();
        });
        let second = within_limit(tmp.path(), "behind too", Duration::ZERO, move || {
            answered.send("second").unwrap();
        });
        assert_eq!(first, None);
        // It may have answered before anyone looked.
        assert!(matches!(second, None | Some(())));
        assert_eq!(answers.recv().unwrap(), "second");
        release.send(()).unwrap();
        assert_eq!(answers.recv().unwrap(), "first");
    }

    #[test]
    fn a_check_that_breaks_ends_the_wait_of_everyone_at_once() {
        let tmp = tempfile::tempdir().unwrap();
        let limit = Duration::from_secs(60);
        let (started, running) = std::sync::mpsc::channel::<()>();
        let (release, wait) = std::sync::mpsc::channel::<()>();
        let began = Instant::now();
        std::thread::scope(|scope| {
            let first = scope.spawn(|| {
                within_limit(tmp.path(), "breaks", limit, move || -> FolderState {
                    started.send(()).unwrap();
                    let _ = wait.recv();
                    panic!("a broken check")
                })
            });
            running.recv().unwrap();
            let joined = scope.spawn(|| {
                within_limit(tmp.path(), "breaks", limit, || -> FolderState {
                    unreachable!("it joins the check that runs")
                })
            });
            while Arc::strong_count(&lock_table(&PROBES)[&(tmp.path().into(), "breaks".into())]) < 4
            {
                std::thread::yield_now();
            }
            release.send(()).unwrap();
            assert_eq!(first.join().unwrap(), None);
            assert_eq!(joined.join().unwrap(), None);
        });
        assert!(began.elapsed() < limit / 2);
        let again = within_limit(tmp.path(), "breaks", limit, || FolderState::Ok);
        assert_eq!(again, Some(FolderState::Ok));
    }

    #[test]
    fn a_folder_that_does_not_answer_costs_one_thread() {
        let tmp = tempfile::tempdir().unwrap();
        let key = tmp.path().join("stuck");
        let runs = Arc::new(AtomicUsize::new(0));
        let (release, wait) = std::sync::mpsc::channel::<()>();
        let counted = Arc::clone(&runs);
        let first = within_limit(&key, "test", Duration::from_millis(30), move || {
            counted.fetch_add(1, Ordering::SeqCst);
            let _ = wait.recv();
            FolderState::Ok
        });
        assert_eq!(first, None);

        let counted = Arc::clone(&runs);
        let again = within_limit(&key, "test", Duration::from_millis(30), move || {
            counted.fetch_add(1, Ordering::SeqCst);
            FolderState::Ok
        });
        assert_eq!(again, None);
        let counted = Arc::clone(&runs);
        let other_kind = within_limit(&key, "other", Duration::from_millis(30), move || {
            counted.fetch_add(1, Ordering::SeqCst);
            7u32
        });
        assert_eq!(other_kind, None);
        assert_eq!(runs.load(Ordering::SeqCst), 1, "no second thread");

        release.send(()).unwrap();
        for _ in 0..200 {
            if !lock_table(&PROBES).keys().any(|(path, _)| path == &key) {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        let later = within_limit(&key, "test", Duration::from_secs(2), || FolderState::Ok);
        assert_eq!(later, Some(FolderState::Ok));
    }
}
