//! The system's notice of changes in an open plaintext folder: inotify on
//! Linux, a change notification on Windows. macOS has none here and uses the
//! two-minute pass in `upriv-core`, as a folder the system cannot watch does.
//! The mobile library does not link this watcher.

/// Install the folder watcher for this process. A failure leaves the
/// two-minute pass as the only notice of outside edits.
pub fn install() {
    #[cfg(target_os = "linux")]
    linux::install();
    #[cfg(windows)]
    windows::install();
}

#[cfg(target_os = "linux")]
mod linux {
    use std::collections::HashMap;
    use std::ffi::{CString, OsStr};
    use std::io;
    use std::os::unix::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::sync::mpsc::{self, Receiver, Sender};
    use std::sync::Arc;

    use upriv_core::{set_plain_observer, PlainObserver};

    pub fn install() {
        if let Some(watch) = LinuxWatch::spawn() {
            set_plain_observer(Arc::new(watch));
        }
    }

    pub(super) struct LinuxWatch {
        tx: Sender<Cmd>,
        wake: libc::c_int,
    }

    enum Cmd {
        Watch {
            vault_id: String,
            folder: PathBuf,
            changed: Arc<dyn Fn() + Send + Sync>,
        },
        Unwatch {
            vault_id: String,
        },
    }

    #[derive(Clone)]
    struct Watched {
        vault_id: String,
        path: PathBuf,
        changed: Arc<dyn Fn() + Send + Sync>,
    }

    const INTEREST: u32 = libc::IN_ATTRIB
        | libc::IN_CLOSE_WRITE
        | libc::IN_CREATE
        | libc::IN_DELETE
        | libc::IN_MODIFY
        | libc::IN_MOVED_FROM
        | libc::IN_MOVED_TO
        | libc::IN_DELETE_SELF
        | libc::IN_DONT_FOLLOW
        | libc::IN_ONLYDIR
        | libc::IN_EXCL_UNLINK;

    impl LinuxWatch {
        pub(super) fn spawn() -> Option<Self> {
            let (tx, rx) = mpsc::channel();
            let wake = unsafe { libc::eventfd(0, libc::EFD_CLOEXEC | libc::EFD_NONBLOCK) };
            if wake < 0 {
                return None;
            }
            let inotify = unsafe { libc::inotify_init1(libc::IN_CLOEXEC | libc::IN_NONBLOCK) };
            if inotify < 0 {
                unsafe { libc::close(wake) };
                return None;
            }
            if std::thread::Builder::new()
                .name("upriv-plain-watch".into())
                .spawn(move || run(inotify, wake, rx))
                .is_err()
            {
                unsafe {
                    libc::close(inotify);
                    libc::close(wake);
                }
                return None;
            }
            Some(Self { tx, wake })
        }

        fn signal(&self) {
            let one = 1u64;
            unsafe {
                libc::write(
                    self.wake,
                    &one as *const u64 as *const libc::c_void,
                    std::mem::size_of::<u64>(),
                );
            }
        }
    }

    impl PlainObserver for LinuxWatch {
        fn watch(&self, vault_id: &str, folder: &Path, changed: Arc<dyn Fn() + Send + Sync>) {
            if self
                .tx
                .send(Cmd::Watch {
                    vault_id: vault_id.to_string(),
                    folder: folder.to_path_buf(),
                    changed,
                })
                .is_ok()
            {
                self.signal();
            }
        }

        fn unwatch(&self, vault_id: &str) {
            if self
                .tx
                .send(Cmd::Unwatch {
                    vault_id: vault_id.to_string(),
                })
                .is_ok()
            {
                self.signal();
            }
        }
    }

    #[repr(C, align(8))]
    struct Aligned([u8; 8192]);

    fn run(inotify: libc::c_int, wake: libc::c_int, rx: Receiver<Cmd>) {
        let mut by_wd: HashMap<i32, Watched> = HashMap::new();
        loop {
            let mut fds = [
                libc::pollfd {
                    fd: inotify,
                    events: libc::POLLIN,
                    revents: 0,
                },
                libc::pollfd {
                    fd: wake,
                    events: libc::POLLIN,
                    revents: 0,
                },
            ];
            let ready = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, -1) };
            if ready < 0 {
                if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                break;
            }
            if fds[1].revents & libc::POLLIN != 0 {
                let mut value = 0u64;
                unsafe {
                    libc::read(
                        wake,
                        &mut value as *mut u64 as *mut libc::c_void,
                        std::mem::size_of::<u64>(),
                    );
                }
                while let Ok(cmd) = rx.try_recv() {
                    match cmd {
                        Cmd::Watch {
                            vault_id,
                            folder,
                            changed,
                        } => {
                            drop_vault(&mut by_wd, inotify, &vault_id);
                            add_tree(&mut by_wd, inotify, &vault_id, &folder, &changed);
                            changed();
                        }
                        Cmd::Unwatch { vault_id } => drop_vault(&mut by_wd, inotify, &vault_id),
                    }
                }
            }
            if fds[0].revents & (libc::POLLIN | libc::POLLERR) != 0 {
                drain_inotify(inotify, &mut by_wd);
            }
        }
    }

    fn drain_inotify(inotify: libc::c_int, by_wd: &mut HashMap<i32, Watched>) {
        let mut buf = Aligned([0u8; 8192]);
        let mut notify: Vec<Arc<dyn Fn() + Send + Sync>> = Vec::new();
        loop {
            let n = unsafe {
                libc::read(
                    inotify,
                    buf.0.as_mut_ptr() as *mut libc::c_void,
                    buf.0.len(),
                )
            };
            if n <= 0 {
                break;
            }
            let n = n as usize;
            let header = std::mem::size_of::<libc::inotify_event>();
            let mut offset = 0;
            while offset + header <= n {
                let event = unsafe { &*(buf.0.as_ptr().add(offset) as *const libc::inotify_event) };
                let total = header + event.len as usize;
                if offset + total > n {
                    break;
                }
                let name = event_name(&buf.0[offset + header..offset + total]);
                handle_event(inotify, by_wd, event, name, &mut notify);
                offset += total;
            }
        }
        for changed in notify {
            changed();
        }
    }

    fn handle_event(
        inotify: libc::c_int,
        by_wd: &mut HashMap<i32, Watched>,
        event: &libc::inotify_event,
        name: Option<&OsStr>,
        notify: &mut Vec<Arc<dyn Fn() + Send + Sync>>,
    ) {
        if event.mask & libc::IN_Q_OVERFLOW != 0 {
            let mut seen = std::collections::HashSet::new();
            for watched in by_wd.values() {
                if seen.insert(watched.vault_id.clone()) {
                    notify.push(Arc::clone(&watched.changed));
                }
            }
            return;
        }
        let Some(watched) = by_wd.get(&event.wd).cloned() else {
            return;
        };
        if event.mask & (libc::IN_IGNORED | libc::IN_DELETE_SELF) != 0 {
            by_wd.remove(&event.wd);
            notify.push(watched.changed);
            return;
        }
        if event.mask & libc::IN_ISDIR != 0
            && event.mask & (libc::IN_CREATE | libc::IN_MOVED_TO) != 0
        {
            if let Some(name) = name {
                if name != "." && name != ".." {
                    let child = watched.path.join(name);
                    add_tree(by_wd, inotify, &watched.vault_id, &child, &watched.changed);
                }
            }
        }
        notify.push(watched.changed);
    }

    fn event_name(bytes: &[u8]) -> Option<&OsStr> {
        let end = bytes
            .iter()
            .position(|byte| *byte == 0)
            .unwrap_or(bytes.len());
        if end == 0 {
            None
        } else {
            Some(OsStr::from_bytes(&bytes[..end]))
        }
    }

    fn add_tree(
        by_wd: &mut HashMap<i32, Watched>,
        inotify: libc::c_int,
        vault_id: &str,
        path: &Path,
        changed: &Arc<dyn Fn() + Send + Sync>,
    ) {
        let mut pending = vec![path.to_path_buf()];
        while let Some(path) = pending.pop() {
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_dir() {
                continue;
            }
            let Ok(c_path) = CString::new(path.as_os_str().as_bytes()) else {
                continue;
            };
            let wd = unsafe { libc::inotify_add_watch(inotify, c_path.as_ptr(), INTEREST) };
            if wd >= 0 {
                by_wd.insert(
                    wd,
                    Watched {
                        vault_id: vault_id.to_string(),
                        path: path.clone(),
                        changed: Arc::clone(changed),
                    },
                );
            }
            let Ok(entries) = std::fs::read_dir(&path) else {
                continue;
            };
            for entry in entries.flatten() {
                pending.push(entry.path());
            }
        }
    }

    fn drop_vault(by_wd: &mut HashMap<i32, Watched>, inotify: libc::c_int, vault_id: &str) {
        let stale: Vec<i32> = by_wd
            .iter()
            .filter(|(_, watched)| watched.vault_id == vault_id)
            .map(|(wd, _)| *wd)
            .collect();
        for wd in stale {
            by_wd.remove(&wd);
            unsafe {
                libc::inotify_rm_watch(inotify, wd);
            }
        }
    }
}

/// One thread per folder, asleep until the system reports a change under it.
/// Which file changed does not matter: the pass compares both sides.
#[cfg(windows)]
mod windows {
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
    use std::path::{Path, PathBuf};
    use std::ptr::null;
    use std::sync::{Arc, Mutex, MutexGuard};
    use std::thread::JoinHandle;

    use upriv_core::{set_plain_observer, PlainObserver};

    /// Names of files and folders, attributes, sizes, and last writes.
    const INTEREST: u32 = 0x01 | 0x02 | 0x04 | 0x08 | 0x10;
    const INVALID_HANDLE_VALUE: RawHandle = -1_isize as RawHandle;
    const WAIT_OBJECT_0: u32 = 0;
    const INFINITE: u32 = u32::MAX;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateEventW(
            attributes: *const c_void,
            manual_reset: i32,
            initial_state: i32,
            name: *const u16,
        ) -> RawHandle;
        fn SetEvent(event: RawHandle) -> i32;
        fn FindFirstChangeNotificationW(path: *const u16, subtree: i32, filter: u32) -> RawHandle;
        fn FindNextChangeNotification(change: RawHandle) -> i32;
        fn FindCloseChangeNotification(change: RawHandle) -> i32;
        fn WaitForMultipleObjects(
            count: u32,
            handles: *const RawHandle,
            wait_all: i32,
            milliseconds: u32,
        ) -> u32;
    }

    pub fn install() {
        set_plain_observer(Arc::new(WindowsWatch::default()));
    }

    #[derive(Default)]
    pub(super) struct WindowsWatch {
        by_vault: Mutex<HashMap<String, FolderThread>>,
    }

    impl WindowsWatch {
        fn by_vault(&self) -> MutexGuard<'_, HashMap<String, FolderThread>> {
            self.by_vault
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
        }
    }

    impl PlainObserver for WindowsWatch {
        fn watch(&self, vault_id: &str, folder: &Path, changed: Arc<dyn Fn() + Send + Sync>) {
            self.unwatch(vault_id);
            if let Ok(thread) = FolderThread::spawn(folder.to_path_buf(), changed) {
                self.by_vault().insert(vault_id.to_string(), thread);
            }
        }

        fn unwatch(&self, vault_id: &str) {
            let thread = self.by_vault().remove(vault_id);
            if let Some(thread) = thread {
                thread.end();
            }
        }
    }

    struct FolderThread {
        stop: Arc<OwnedHandle>,
        thread: JoinHandle<()>,
    }

    impl FolderThread {
        fn spawn(folder: PathBuf, changed: Arc<dyn Fn() + Send + Sync>) -> io::Result<Self> {
            let stop = unsafe { CreateEventW(null(), 1, 0, null()) };
            if stop.is_null() {
                return Err(io::Error::last_os_error());
            }
            let stop = Arc::new(unsafe { OwnedHandle::from_raw_handle(stop) });
            let stopped = Arc::clone(&stop);
            let thread = std::thread::Builder::new()
                .name("upriv-plain-watch".into())
                .spawn(move || run(&folder, &stopped, &*changed))?;
            Ok(Self { stop, thread })
        }

        /// Returns once the folder's handle is closed: Windows keeps the name
        /// of a removed folder while anyone holds it open.
        fn end(self) {
            unsafe { SetEvent(self.stop.as_raw_handle()) };
            let _ = self.thread.join();
        }
    }

    /// The system's notification for one folder and all it holds.
    struct ChangeNotification(RawHandle);

    impl ChangeNotification {
        fn open(folder: &Path) -> Option<Self> {
            let path: Vec<u16> = folder.as_os_str().encode_wide().chain([0]).collect();
            let handle = unsafe { FindFirstChangeNotificationW(path.as_ptr(), 1, INTEREST) };
            (handle != INVALID_HANDLE_VALUE && !handle.is_null()).then_some(Self(handle))
        }

        /// Ask for the next change. One made since the last was reported
        /// answers the next wait at once.
        fn rearm(&self) -> bool {
            unsafe { FindNextChangeNotification(self.0) != 0 }
        }
    }

    impl Drop for ChangeNotification {
        fn drop(&mut self) {
            unsafe { FindCloseChangeNotification(self.0) };
        }
    }

    /// Ends when the vault stops the watch, or when the system no longer
    /// reports on the folder (it is gone, or its drive is).
    fn run(folder: &Path, stop: &OwnedHandle, changed: &(dyn Fn() + Send + Sync)) {
        let Some(change) = ChangeNotification::open(folder) else {
            return;
        };
        changed();
        let handles = [stop.as_raw_handle(), change.0];
        loop {
            let ready = unsafe {
                WaitForMultipleObjects(handles.len() as u32, handles.as_ptr(), 0, INFINITE)
            };
            if ready != WAIT_OBJECT_0 + 1 {
                return;
            }
            changed();
            if !change.rearm() {
                return;
            }
        }
    }
}

#[cfg(all(test, any(target_os = "linux", windows)))]
mod tests {
    use std::path::Path;
    use std::sync::mpsc::{channel, Receiver};
    use std::sync::Arc;
    use std::time::Duration;

    use upriv_core::PlainObserver;

    #[cfg(target_os = "linux")]
    fn observer() -> impl PlainObserver {
        super::linux::LinuxWatch::spawn().unwrap()
    }

    #[cfg(windows)]
    fn observer() -> impl PlainObserver {
        super::windows::WindowsWatch::default()
    }

    fn watched(observer: &impl PlainObserver, folder: &Path) -> Receiver<()> {
        let (tx, rx) = channel();
        let changed = Arc::new(move || {
            let _ = tx.send(());
        });
        observer.watch("notes", folder, changed);
        assert_reported(&rx, "the watch itself");
        rx
    }

    fn settle(rx: &Receiver<()>) {
        while rx.recv_timeout(Duration::from_millis(300)).is_ok() {}
    }

    fn assert_reported(rx: &Receiver<()>, what: &str) {
        assert!(rx.recv_timeout(Duration::from_secs(10)).is_ok(), "{what}");
        settle(rx);
    }

    #[test]
    fn every_kind_of_change_under_the_folder_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("a/b")).unwrap();
        let observer = observer();
        let rx = watched(&observer, dir.path());

        let note = dir.path().join("a/b/note.txt");
        std::fs::write(&note, b"one").unwrap();
        assert_reported(&rx, "a new file");
        std::fs::write(&note, b"one and two").unwrap();
        assert_reported(&rx, "a write");
        let draft = dir.path().join("a/b/note.tmp");
        std::fs::write(&draft, b"three").unwrap();
        settle(&rx);
        std::fs::rename(&draft, &note).unwrap();
        assert_reported(&rx, "a save by rename");
        std::fs::create_dir(dir.path().join("c")).unwrap();
        assert_reported(&rx, "a new folder");
        std::fs::write(dir.path().join("c/in it.txt"), b"four").unwrap();
        assert_reported(&rx, "a file of a folder made since");
        std::fs::remove_file(&note).unwrap();
        assert_reported(&rx, "a delete");
        observer.unwatch("notes");
    }

    #[test]
    fn a_folder_goes_right_after_its_watch_ends_and_can_be_watched_again() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("notes");
        let observer = observer();
        for _ in 0..5 {
            std::fs::create_dir(&folder).unwrap();
            let rx = watched(&observer, &folder);
            observer.unwatch("notes");
            std::fs::remove_dir_all(&folder).unwrap();
            assert!(!folder.exists());
            drop(rx);
        }
    }

    #[test]
    fn a_folder_that_is_not_there_is_not_watched() {
        let dir = tempfile::tempdir().unwrap();
        let observer = observer();
        observer.watch("notes", &dir.path().join("gone"), Arc::new(|| {}));
        observer.unwatch("notes");
        observer.unwatch("never watched");
    }
}
