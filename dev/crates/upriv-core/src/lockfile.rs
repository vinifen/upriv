//! Exclusive `runtime/<id>.lock` of one vault (RF-54): one process at a time
//! has the vault open or works on it closed.

use crate::host_fs::{self as fs, File, OpenOptions};
use std::collections::BTreeMap;
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::error::{Result, UprivError};
use crate::session::lock_table;
use crate::time::utc_timestamp_iso_millis;

/// Who holds the lock. Only the flock decides whether a holder is live; the
/// body says which process and device it was.
#[derive(Debug, Serialize, Deserialize)]
struct LockBody {
    pid: u32,
    /// [`crate::device::ThisDevice::record_key`]: the device ID, or the run.
    device: String,
    started_at: String,
}

/// Held while a vault session is open, or while work on the closed vault runs.
/// The lock goes with its last clone.
#[derive(Debug, Clone)]
pub struct VaultLock(Arc<HeldLock>);

impl VaultLock {
    pub fn path(&self) -> &Path {
        &self.0.path
    }
}

/// The fd keeps an exclusive flock. Drop unlinks the path only when it still
/// names this inode.
#[derive(Debug)]
struct HeldLock {
    path: PathBuf,
    /// `None` only while it is let go.
    file: Option<File>,
    identity: FileIdentity,
}

impl Drop for HeldLock {
    fn drop(&mut self) {
        // The fd (and its flock) stays until after the inode check.
        if identity_of_path(&self.path).ok().as_ref() == Some(&self.identity) {
            let _ = fs::remove_file(&self.path);
        }
        self.file = None;
        // Out of the table only once the flock is free: until then a test of
        // it would take this lock for another process's.
        let mut own = lock_table(&OWN);
        if own
            .get(&self.path)
            .is_some_and(|lock| lock.held.strong_count() == 0)
        {
            own.remove(&self.path);
        }
    }
}

/// The locks this process holds, by path. The system reads a flock of this
/// process as it reads one of another.
static OWN: Mutex<BTreeMap<PathBuf, OwnLock>> = Mutex::new(BTreeMap::new());

#[derive(Debug, Clone)]
struct OwnLock {
    held: Weak<HeldLock>,
    /// Taken by [`acquire_vault_lock`].
    live: bool,
    /// The path still named the locked file once the lock was taken. Until
    /// then the file may be one its last holder removed, a lock no other
    /// process sees, and nothing shares it.
    settled: bool,
}

fn own_lock(path: &Path) -> Option<OwnLock> {
    lock_table(&OWN).get(path).cloned()
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileIdentity {
    dev: u64,
    ino: u64,
}

/// Tries an acquire makes, [`TAKE_PAUSE`] apart, while the flock reads as held
/// or the lock file is removed or replaced under it. One that meets a lock this
/// process is letting go of is not counted.
const TAKE_TRIES: u32 = 20;
/// Far longer than a probe ([`probe_lock`]) keeps the flock to test it.
const TAKE_PAUSE: Duration = Duration::from_millis(5);

/// Acquire `runtime/<id>.lock` for a session or a delete: the vault then
/// counts as live ([`lock_held_by_live_process`]). It refuses a lock this
/// process holds too.
pub fn acquire_vault_lock(path: PathBuf) -> Result<VaultLock> {
    take_lock(path, true)
}

/// Hold `runtime/<id>.lock` while work on a closed vault runs, so no other
/// process opens or changes it meanwhile. Work of this process that runs
/// together shares one lock: its own gates keep it apart. Fails only while
/// another process holds the vault. A lock the system does not give (a share
/// with no lock service, a disk that takes no writes) is `None`: no session
/// can take it there either, so the work goes on.
pub(crate) fn hold_vault_lock(path: PathBuf) -> Result<Option<VaultLock>> {
    match take_lock(path, false) {
        Ok(lock) => Ok(Some(lock)),
        Err(error @ UprivError::VaultOpenElsewhere(_)) => Err(error),
        Err(_) => Ok(None),
    }
}

/// The holder keeps an exclusive flock. A lock is taken over only when that
/// flock is free (the previous process is gone). A flock that reads as held is
/// tried again for a moment first: a probe takes it for a few microseconds to
/// test it, and a live holder keeps it far longer. So is a file its last holder
/// is removing.
fn take_lock(path: PathBuf, live: bool) -> Result<VaultLock> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all_private(parent)?;
    }
    let mut tries = 0;
    let mut again = |refused: UprivError| {
        if own_lock(&path).is_none_or(|own| own.held.strong_count() > 0) {
            tries += 1;
        }
        if tries == TAKE_TRIES {
            return Err(refused);
        }
        std::thread::sleep(TAKE_PAUSE);
        Ok(())
    };
    loop {
        // Asked each time: work beside this one may be taking it now.
        let shared = own_lock(&path).filter(|own| !live && own.settled);
        if let Some(held) = shared.and_then(|own| own.held.upgrade()) {
            return Ok(VaultLock(held));
        }
        let file = match open_lock_file(&path, true) {
            Ok(file) => file,
            Err(error) if is_being_removed(&error) => {
                again(error)?;
                continue;
            }
            Err(error) => return Err(error),
        };
        if !try_exclusive_lock(&file)? {
            drop(file);
            again(UprivError::VaultOpenElsewhere(path.clone()))?;
            continue;
        }
        let mut body = file.try_clone()?;
        let held = Arc::new(HeldLock {
            path: path.clone(),
            identity: identity_of_file(&file)?,
            file: Some(file),
        });
        lock_table(&OWN).insert(
            path.clone(),
            OwnLock {
                held: Arc::downgrade(&held),
                live,
                settled: false,
            },
        );
        match identity_of_path(&path) {
            Ok(on_disk) if on_disk == held.identity => {}
            // The holder unlinked the file after we opened it: open it anew.
            Ok(_) | Err(_) => {
                drop((body, held));
                again(UprivError::VaultOpenElsewhere(path.clone()))?;
                continue;
            }
        }
        if let Some(own) = lock_table(&OWN).get_mut(&path) {
            own.settled = true;
        }
        // The exclusive flock is ours, so the previous holder is gone. Rewrite
        // the body even when it names another device (a copied data folder, a
        // run of an unknown device). A lock still held by a live process never
        // reaches here.
        write_lock_body(&mut body)?;
        return Ok(VaultLock(held));
    }
}

fn write_lock_body(file: &mut File) -> Result<()> {
    let body = LockBody {
        pid: std::process::id(),
        device: crate::device::this_device().record_key(),
        started_at: utc_timestamp_iso_millis(),
    };
    let bytes =
        serde_json::to_vec_pretty(&body).map_err(|error| UprivError::VaultStoreInvalid {
            path: PathBuf::from("runtime"),
            detail: format!("serialize lock: {error}"),
        })?;
    file.seek(SeekFrom::Start(0))?;
    file.write_all(&bytes)?;
    file.set_len(bytes.len() as u64)?;
    file.sync_all()?;
    Ok(())
}

/// Windows keeps the name of a removed file while any handle of it is open, on
/// FAT32 and exFAT, and opens no other file by that name until then.
fn is_being_removed(error: &UprivError) -> bool {
    const ERROR_ACCESS_DENIED: i32 = 5;
    cfg!(windows)
        && matches!(error, UprivError::Io(io) if io.raw_os_error() == Some(ERROR_ACCESS_DENIED))
}

fn open_lock_file(path: &Path, create: bool) -> Result<File> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        OpenOptions::new()
            .read(true)
            .write(true)
            .create(create)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
            .map_err(Into::into)
    }
    #[cfg(not(unix))]
    {
        OpenOptions::new()
            .read(true)
            .write(true)
            .create(create)
            .open(path)
            .map_err(Into::into)
    }
}

fn try_exclusive_lock(file: &File) -> Result<bool> {
    #[cfg(unix)]
    {
        use std::os::unix::io::AsRawFd;
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc == 0 {
            return Ok(true);
        }
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::EWOULDBLOCK) || err.raw_os_error() == Some(libc::EAGAIN)
        {
            return Ok(false);
        }
        // Shared storage (Android storage-access) has no kernel file lock.
        // The lock body still records the holder; a missing flock is not a
        // live holder.
        if crate::host_fs::unsupported_fs_op(&err) {
            return Ok(true);
        }
        Err(err.into())
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        #[link(name = "kernel32")]
        extern "system" {
            fn LockFileEx(
                file: *mut core::ffi::c_void,
                flags: u32,
                reserved: u32,
                bytes_low: u32,
                bytes_high: u32,
                overlapped: *mut core::ffi::c_void,
            ) -> i32;
        }
        const LOCKFILE_FAIL_IMMEDIATELY: u32 = 0x1;
        const LOCKFILE_EXCLUSIVE_LOCK: u32 = 0x2;
        #[repr(C)]
        struct Overlapped {
            internal: usize,
            internal_high: usize,
            offset: u64,
            event: *mut core::ffi::c_void,
        }
        let mut overlapped = Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0,
            event: std::ptr::null_mut(),
        };
        let ok = unsafe {
            LockFileEx(
                file.as_raw_handle(),
                LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                0,
                1,
                0,
                &mut overlapped as *mut Overlapped as *mut core::ffi::c_void,
            )
        };
        if ok != 0 {
            return Ok(true);
        }
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(33) {
            return Ok(false);
        }
        Err(err.into())
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = file;
        Ok(true)
    }
}

#[cfg(unix)]
fn identity_of_file(file: &File) -> Result<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata()?;
    Ok(FileIdentity {
        dev: meta.dev(),
        ino: meta.ino(),
    })
}

#[cfg(windows)]
fn identity_of_file(file: &File) -> Result<FileIdentity> {
    let info = crate::host_fs::windows_file_info(file)?;
    Ok(FileIdentity {
        dev: u64::from(info.volume_serial),
        ino: info.index,
    })
}

#[cfg(not(any(unix, windows)))]
fn identity_of_file(file: &File) -> Result<FileIdentity> {
    let _ = file;
    Ok(FileIdentity { dev: 0, ino: 0 })
}

/// The identity of the file at `path`, opened as the lock opens its own: a
/// phone can show a file opened only to read under another one.
fn identity_of_path(path: &Path) -> Result<FileIdentity> {
    identity_of_file(&open_lock_file(path, false)?)
}

const LOCK_HOLDER_POLL: Duration = Duration::from_millis(100);

/// Wait for another process to let go of the lock at `path`, with no time
/// limit: an app that went away leaves its core running until it has closed
/// its vaults, backup zips included, however long that takes. The wait ends
/// early once `give_up` says so, such as on a stop of the work that waits.
pub(crate) fn wait_for_lock_holder(path: &Path, give_up: impl Fn() -> bool) {
    while lock_held_elsewhere(path) && !give_up() {
        std::thread::sleep(LOCK_HOLDER_POLL);
    }
}

/// Test the exclusive lock at `path` without keeping it: `Ok(true)` while any
/// handle holds it, of this process too, `Ok(false)` when it is free or there
/// is no lock file to test, `Err` when the system cannot say, such as a
/// network share with no lock service.
fn probe_lock(path: &Path) -> Result<bool> {
    let Ok(file) = open_lock_file(path, false) else {
        return Ok(false);
    };
    #[cfg(test)]
    if FAILED_PROBES.with(|left| left.replace(left.get().saturating_sub(1)) > 0) {
        return Err(std::io::Error::other("test: the lock cannot be tested").into());
    }
    try_exclusive_lock(&file).map(|free| !free)
}

#[cfg(test)]
thread_local! {
    /// Lock tests left to fail on this thread, as on a share with no lock service.
    static FAILED_PROBES: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

/// Make the next `count` lock tests on this thread fail.
#[cfg(test)]
pub(crate) fn fail_lock_probes(count: u32) {
    FAILED_PROBES.with(|left| left.set(count));
}

/// True while a session or a delete, of this process or another, holds the
/// lock at `path`. A free flock is not live, including when the body names
/// another host. Work of this process on the closed vault
/// ([`hold_vault_lock`]) leaves what is recorded of the vault as it is, so it
/// is not live either. A lock the system cannot test counts as live: recovery
/// must not take over what a running session may still use.
pub fn lock_held_by_live_process(path: &Path) -> bool {
    own_lock(path).map_or_else(|| probe_lock(path).unwrap_or(true), |own| own.live)
}

/// True while another process holds the lock at `path`. A lock the system
/// cannot test counts as free: taking it fails the same way, so no session
/// can hold it, and work that only waits or refuses for a holder goes on.
pub(crate) fn lock_held_elsewhere(path: &Path) -> bool {
    let own = || own_lock(path).is_some();
    // Asked again after the test: this process may have taken it meanwhile.
    !own() && probe_lock(path).unwrap_or(false) && !own()
}

/// The lock at `path` as another process takes it, outside the table of this
/// one: `None` while it is held.
#[cfg(test)]
pub(crate) fn take_as_another_process(path: &Path) -> Option<File> {
    fs::create_dir_all_private(path.parent().unwrap()).unwrap();
    let file = open_lock_file(path, true).unwrap();
    try_exclusive_lock(&file).unwrap().then_some(file)
}

/// The lock at `path`, free until now, as another process holds it.
#[cfg(test)]
pub(crate) fn held_by_another_process(path: &Path) -> File {
    take_as_another_process(path).expect("a free lock")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;

    #[test]
    fn wait_ends_when_the_holder_lets_go() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("notes.lock");
        let held = held_by_another_process(&path);
        let holder = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            drop(held);
        });

        wait_for_lock_holder(&path, || false);

        holder.join().unwrap();
        assert!(acquire_vault_lock(path).is_ok());
    }

    #[test]
    fn wait_ends_when_it_gives_up_on_a_holder_that_stays() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("notes.lock");
        let _held = held_by_another_process(&path);
        let asked = std::cell::Cell::new(0);

        wait_for_lock_holder(&path, || {
            asked.set(asked.get() + 1);
            asked.get() == 3
        });

        assert_eq!(asked.get(), 3, "asked between polls until it gave up");
        assert!(matches!(
            acquire_vault_lock(path),
            Err(UprivError::VaultOpenElsewhere(_))
        ));
    }

    #[test]
    fn wait_returns_at_once_without_a_lock_file() {
        let tmp = tempfile::tempdir().unwrap();
        let started = std::time::Instant::now();
        wait_for_lock_holder(&tmp.path().join("notes.lock"), || false);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn a_held_lock_reads_as_held_and_a_free_or_missing_one_does_not() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("notes.lock");
        assert!(!lock_held_elsewhere(&path));
        assert!(!lock_held_by_live_process(&path));

        let held = held_by_another_process(&path);
        assert!(lock_held_elsewhere(&path));
        assert!(lock_held_by_live_process(&path));
        drop(held);

        let session = acquire_vault_lock(path.clone()).unwrap();
        assert!(!lock_held_elsewhere(&path), "this process has it");
        assert!(lock_held_by_live_process(&path));
        drop(session);

        assert!(!lock_held_elsewhere(&path));
        assert!(!lock_held_by_live_process(&path));
    }

    #[test]
    fn work_on_a_closed_vault_keeps_other_processes_out_and_shares_its_lock() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("runtime").join("notes.lock");
        let first = hold_vault_lock(path.clone()).unwrap().unwrap();
        let second = hold_vault_lock(path.clone()).unwrap().unwrap();
        assert!(!lock_held_elsewhere(&path));
        assert!(!lock_held_by_live_process(&path), "no session, no delete");

        drop(first);
        assert!(take_as_another_process(&path).is_none());
        assert!(acquire_vault_lock(path.clone()).is_err());
        drop(second);
        assert!(!path.host_exists());

        let _other = held_by_another_process(&path);
        assert!(matches!(
            hold_vault_lock(path),
            Err(UprivError::VaultOpenElsewhere(_))
        ));
    }

    #[test]
    fn work_that_starts_together_never_takes_its_own_lock_for_anothers() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("notes.lock");
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    for _ in 0..200 {
                        assert!(hold_vault_lock(path.clone()).unwrap().is_some());
                    }
                });
            }
        });
        assert!(!path.host_exists());
    }

    /// No session can take it either, so the work goes on.
    #[test]
    fn work_on_a_closed_vault_goes_on_where_no_lock_can_be_taken() {
        let tmp = tempfile::tempdir().unwrap();
        crate::host_fs::write(tmp.path().join("runtime"), b"a file").unwrap();
        let path = tmp.path().join("runtime").join("notes.lock");
        assert!(hold_vault_lock(path).unwrap().is_none());
    }

    /// A lock the system cannot test: the open's wait and the refusals go on,
    /// as no session can take it either, and recovery treats it as live.
    #[test]
    fn a_lock_that_cannot_be_tested_is_free_to_wait_on_and_live_for_recovery() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("notes.lock");
        drop(open_lock_file(&path, true).unwrap());

        fail_lock_probes(3);
        assert!(!lock_held_elsewhere(&path));
        assert!(lock_held_by_live_process(&path));
        let started = std::time::Instant::now();
        wait_for_lock_holder(&path, || false);
        assert!(started.elapsed() < Duration::from_secs(5));
        fail_lock_probes(0);
        assert!(!lock_held_by_live_process(&path));
    }

    /// A probe takes the flock for a moment to test it; an acquire that meets
    /// it then waits it out rather than report a holder.
    #[test]
    fn an_acquire_rides_out_a_probe_that_holds_the_flock_for_a_moment() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("notes.lock");
        let probe = open_lock_file(&path, true).unwrap();
        assert!(try_exclusive_lock(&probe).unwrap());
        let (probing, started) = std::sync::mpsc::channel();
        let releases = std::thread::spawn(move || {
            probing.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(15));
            drop(probe);
        });
        started.recv().unwrap();

        let _lock = acquire_vault_lock(path.clone()).expect("taken once the probe lets go");
        releases.join().unwrap();
        assert!(take_as_another_process(&path).is_none());
    }

    #[test]
    fn acquire_and_drop_releases() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("notes.lock");
        {
            let _lock = acquire_vault_lock(path.clone()).unwrap();
            assert!(path.host_is_file());
            let err = acquire_vault_lock(path.clone()).unwrap_err();
            assert!(matches!(err, UprivError::VaultOpenElsewhere(_)));
        }
        assert!(!path.host_exists());
        acquire_vault_lock(path).unwrap();
    }

    /// A phone can show the lock file under another identity once it is opened
    /// only to read. The holder still knows its own file, and removes it.
    #[cfg(unix)]
    #[test]
    fn a_lock_in_a_storage_access_folder_knows_its_own_file() {
        let tree = crate::host_fs::test_bridge::TreeMounted::new(
            "content://com.android.externalstorage.documents/tree/primary%3ALocks",
        );
        let path = tree.root.join("notes.lock");
        let lock = acquire_vault_lock(path.clone()).unwrap();
        assert_eq!(tree.names(), ["notes.lock"]);
        assert!(lock_held_by_live_process(&path));
        assert!(!lock_held_elsewhere(&path));
        drop(lock);
        assert!(tree.names().is_empty());
    }

    /// What the lock at `path`, held here, says. On Windows nobody reads the
    /// first byte of a held one, its `{`.
    fn written_body(path: &Path) -> LockBody {
        let mut file = File::open(path).unwrap();
        file.seek(SeekFrom::Start(1)).unwrap();
        let mut body = b"{".to_vec();
        std::io::Read::read_to_end(&mut file, &mut body).unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    #[test]
    fn a_free_lock_another_device_wrote_is_taken_over_and_names_this_device() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("notes.lock");
        let body = LockBody {
            pid: 1,
            device: "3e301fc022fc5185e12822bc2a251f64".into(),
            started_at: utc_timestamp_iso_millis(),
        };
        crate::host_fs::write(&path, serde_json::to_vec_pretty(&body).unwrap()).unwrap();
        assert!(!lock_held_by_live_process(&path));
        let _lock = acquire_vault_lock(path.clone()).unwrap();
        assert!(lock_held_by_live_process(&path));
        let taken = written_body(&path);
        assert_eq!(taken.device, crate::device::this_device().record_key());
        assert_eq!(taken.pid, std::process::id());
    }

    #[test]
    fn a_free_lock_of_a_process_that_ended_here_is_taken_over() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("notes.lock");
        let body = LockBody {
            pid: u32::MAX,
            device: crate::device::this_device().record_key(),
            started_at: utc_timestamp_iso_millis(),
        };
        crate::host_fs::write(&path, serde_json::to_vec_pretty(&body).unwrap()).unwrap();
        let _lock = acquire_vault_lock(path.clone()).unwrap();
        assert!(path.host_is_file());
        assert_eq!(written_body(&path).pid, std::process::id());
    }
}
