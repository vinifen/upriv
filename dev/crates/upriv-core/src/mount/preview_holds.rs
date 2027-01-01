//! Keeps hold of the previews other programs make of a vault folder's files,
//! so the bytes of one that is replaced or deleted can still be overwritten.
//!
//! A file manager puts a new preview in the place of the old one with a
//! rename when a file changes. The old preview then has no name, and the scan
//! of `thumbnails` finds files by name. An open handle still reaches it.
//!
//! GNOME draws each preview in a folder of its own under `/tmp` and deletes it
//! there. That file names no source, so while a vault folder is watched every
//! one of them is overwritten once GNOME deleted it. A `/tmp` in RAM is left
//! alone.
//!
//! Nothing here removes or changes a preview that still has its name: the
//! file manager would only draw it again. The scan does that on its interval
//! and at the close.

use std::collections::HashMap;
use std::ffi::{CString, OsStr};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};

use super::thumbnails::{
    log_purge_problem, png_thumb_uri, thumbnail_cache_roots, uri_is_under_folder, MAX_PNG_LEN,
    PNG_SIGNATURE, THUMB_SIZE_DIRS,
};
use crate::trace_cleanup::TraceCleanup;

const TEMP_DIR: &str = "/tmp";
const GNOME_DIR_PREFIX: &str = "gnome-desktop-thumbnailer-";
const GNOME_FILE: &str = "gnome-desktop-thumbnailer.png";
/// Handles kept at a time. A preview past it is left to the scan.
const MAX_HELD: usize = 256;

struct Shared {
    /// Each folder watched, with every name it has.
    folders: HashMap<PathBuf, Vec<PathBuf>>,
    /// Wakes the thread. `None` while none runs.
    wake: Option<UnixStream>,
    /// Held from the last [`unwatch`] until the thread is done.
    ending: Option<TraceCleanup>,
}

fn shared() -> MutexGuard<'static, Shared> {
    static SHARED: OnceLock<Mutex<Shared>> = OnceLock::new();
    SHARED
        .get_or_init(|| {
            Mutex::new(Shared {
                folders: HashMap::new(),
                wake: None,
                ending: None,
            })
        })
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

/// Hold the previews of files under `folder` until [`unwatch`].
pub(super) fn watch(folder: &Path) {
    let names = super::names_of(folder);
    let mut shared = shared();
    shared.folders.insert(folder.to_path_buf(), names);
    shared.ending = None;
    if shared.wake.is_some() {
        return;
    }
    let started = (|| {
        let temp = Path::new(TEMP_DIR);
        let temp = (!is_in_ram(temp)).then_some(temp);
        let holder = Holder::new(thumbnail_cache_roots(), temp)?;
        let (wake, woken) = UnixStream::pair()?;
        std::thread::Builder::new()
            .name("upriv-preview-holds".into())
            .spawn(move || run(holder, &woken))?;
        std::io::Result::Ok(wake)
    })();
    match started {
        Ok(wake) => shared.wake = Some(wake),
        // The scan still runs on its interval and at the close.
        Err(_) => log_purge_problem(),
    }
}

/// Stop holding previews of `folder`. After the last folder the thread
/// overwrites what has no name anymore, and ends.
pub(super) fn unwatch(folder: &Path) {
    let mut shared = shared();
    shared.folders.remove(folder);
    if !shared.folders.is_empty() || shared.wake.is_none() {
        return;
    }
    shared.ending = Some(TraceCleanup::begin());
    if let Some(mut wake) = shared.wake.as_ref() {
        let _ = wake.write_all(&[0]);
    }
}

fn run(mut holder: Holder, woken: &UnixStream) {
    loop {
        let mut ready = [holder.inotify.as_raw_fd(), woken.as_raw_fd()].map(|fd| libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        });
        let polled = unsafe { libc::poll(ready.as_mut_ptr(), ready.len() as libc::nfds_t, -1) };
        if polled < 0 && std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
            log_purge_problem();
            let mut shared = shared();
            shared.wake = None;
            shared.ending = None;
            return;
        }
        let folders: Vec<PathBuf> = shared().folders.values().flatten().cloned().collect();
        holder.read_events(&folders);
        holder.overwrite_nameless();
        if ready[1].revents != 0 {
            let _ = (&*woken).read(&mut [0u8; 64]);
            let mut shared = shared();
            // Watched again meanwhile: go on.
            if shared.folders.is_empty() {
                shared.wake = None;
                shared.ending = None;
                return;
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    /// Holds a folder of the cache that may not be there yet.
    Parent,
    /// Finished previews.
    Previews,
    /// `/tmp`, where GNOME makes a folder for each preview.
    Temp,
    /// One such folder.
    TempPreview,
}

struct Holder {
    inotify: OwnedFd,
    caches: Vec<PathBuf>,
    dirs: HashMap<libc::c_int, (PathBuf, Role)>,
    held: HashMap<PathBuf, File>,
    /// Previews that lost their name, to overwrite.
    nameless: Vec<File>,
}

impl Holder {
    fn new(caches: Vec<PathBuf>, temp: Option<&Path>) -> std::io::Result<Self> {
        let fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let mut holder = Self {
            inotify: unsafe { OwnedFd::from_raw_fd(fd) },
            caches,
            dirs: HashMap::new(),
            held: HashMap::new(),
            nameless: Vec::new(),
        };
        holder.watch_cache_dirs();
        if let Some(temp) = temp {
            holder.add(temp.to_path_buf(), Role::Temp);
        }
        Ok(holder)
    }

    /// Watch `dir`. False when it is not there, or is watched already.
    fn add(&mut self, dir: PathBuf, role: Role) -> bool {
        let mask = match role {
            Role::Parent | Role::Temp => libc::IN_CREATE | libc::IN_MOVED_TO,
            // Not `IN_CLOSE_WRITE`: letting go of a handle here would raise it.
            Role::Previews => libc::IN_MOVED_TO | libc::IN_DELETE,
            Role::TempPreview => libc::IN_CREATE | libc::IN_DELETE,
        } | libc::IN_ONLYDIR
            | libc::IN_DONT_FOLLOW;
        let Ok(path) = CString::new(dir.as_os_str().as_bytes()) else {
            return false;
        };
        if self.dirs.values().any(|(known, _)| *known == dir) {
            return false;
        }
        let wd = unsafe { libc::inotify_add_watch(self.inotify.as_raw_fd(), path.as_ptr(), mask) };
        if wd < 0 {
            return false;
        }
        self.dirs.insert(wd, (dir, role));
        true
    }

    /// The size folders of each cache, and above them what is there until
    /// they are made. Returns the folders of previews that are new.
    fn watch_cache_dirs(&mut self) -> Vec<PathBuf> {
        let mut new = Vec::new();
        for cache in self.caches.clone() {
            if let Some(parent) = cache.parent() {
                self.add(parent.to_path_buf(), Role::Parent);
            }
            self.add(cache.clone(), Role::Parent);
            for size in THUMB_SIZE_DIRS {
                let dir = cache.join(size);
                if self.add(dir.clone(), Role::Previews) {
                    new.push(dir);
                }
            }
        }
        new
    }

    fn read_events(&mut self, folders: &[PathBuf]) {
        const HEADER: usize = std::mem::size_of::<libc::inotify_event>();
        let mut buffer = [0u8; 16 * 1024];
        loop {
            let read = unsafe {
                libc::read(
                    self.inotify.as_raw_fd(),
                    buffer.as_mut_ptr().cast(),
                    buffer.len(),
                )
            };
            let Ok(read @ 1..) = usize::try_from(read) else {
                return;
            };
            let mut at = 0;
            while at + HEADER <= read {
                let event: libc::inotify_event =
                    unsafe { std::ptr::read_unaligned(buffer.as_ptr().add(at).cast()) };
                let name = &buffer[at + HEADER..read.min(at + HEADER + event.len as usize)];
                let name = name.split(|byte| *byte == 0).next().unwrap_or_default();
                self.on_event(event.wd, event.mask, OsStr::from_bytes(name), folders);
                at += HEADER + event.len as usize;
            }
        }
    }

    fn on_event(&mut self, wd: libc::c_int, mask: u32, name: &OsStr, folders: &[PathBuf]) {
        if mask & libc::IN_Q_OVERFLOW != 0 {
            self.release_nameless();
            return;
        }
        if mask & libc::IN_IGNORED != 0 {
            self.dirs.remove(&wd);
            return;
        }
        let Some((dir, role)) = self.dirs.get(&wd).cloned() else {
            return;
        };
        let path = dir.join(name);
        match role {
            Role::Parent => {
                for dir in self.watch_cache_dirs() {
                    // Made before the watch was there.
                    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                        self.hold_preview(entry.path(), folders);
                    }
                }
            }
            Role::Previews => {
                self.release(&path);
                if mask & libc::IN_DELETE == 0 {
                    self.hold_preview(path, folders);
                }
            }
            Role::Temp => {
                if name.as_bytes().starts_with(GNOME_DIR_PREFIX.as_bytes())
                    && self.add(path.clone(), Role::TempPreview)
                {
                    self.hold(path.join(GNOME_FILE));
                }
            }
            Role::TempPreview if name == GNOME_FILE => {
                if mask & libc::IN_DELETE != 0 {
                    self.release(&path);
                } else if !self.held.contains_key(&path) {
                    self.hold(path);
                }
            }
            Role::TempPreview => {}
        }
    }

    /// Hold the preview at `path` when it shows a file of one of `folders`.
    fn hold_preview(&mut self, path: PathBuf, folders: &[PathBuf]) {
        if path.extension() != Some(OsStr::new("png")) {
            return;
        }
        let Some(mut file) = self.open(&path) else {
            return;
        };
        let ours = png_thumb_uri(&mut file)
            .is_some_and(|uri| folders.iter().any(|dir| uri_is_under_folder(&uri, dir)));
        if ours {
            self.held.insert(path, file);
        }
    }

    fn hold(&mut self, path: PathBuf) {
        if let Some(file) = self.open(&path) {
            self.held.insert(path, file);
        }
    }

    fn open(&self, path: &Path) -> Option<File> {
        if self.held.len() + self.nameless.len() >= MAX_HELD {
            return None;
        }
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(path)
            .ok()?;
        let meta = file.metadata().ok()?;
        let owned = meta.uid() == unsafe { libc::geteuid() };
        (meta.is_file() && owned && meta.len() <= MAX_PNG_LEN).then_some(file)
    }

    /// The preview at `path` was replaced or deleted.
    fn release(&mut self, path: &Path) {
        if let Some(file) = self.held.remove(path) {
            if is_nameless(&file) {
                self.nameless.push(file);
            }
        }
    }

    /// Events were lost: look at every handle.
    fn release_nameless(&mut self) {
        let (nameless, held) = std::mem::take(&mut self.held)
            .into_iter()
            .partition(|(_, file)| is_nameless(file));
        self.held = held;
        self.nameless.extend(nameless.into_values());
    }

    fn overwrite_nameless(&mut self) {
        for mut file in self.nameless.drain(..) {
            if overwrite(&mut file).is_err() {
                log_purge_problem();
            }
        }
    }
}

fn is_nameless(file: &File) -> bool {
    file.metadata().is_ok_and(|meta| meta.nlink() == 0)
}

/// Overwrite a preview, unless the scan already did before it took the name.
fn overwrite(file: &mut File) -> std::io::Result<()> {
    let len = file.metadata()?.len();
    let mut start = [0u8; PNG_SIGNATURE.len()];
    file.seek(SeekFrom::Start(0))?;
    if len < start.len() as u64 || len > MAX_PNG_LEN {
        return Ok(());
    }
    file.read_exact(&mut start)?;
    if &start != PNG_SIGNATURE {
        return Ok(());
    }
    crate::vault::wipe::overwrite_contents(file, len, &AtomicBool::new(false))
}

fn is_in_ram(dir: &Path) -> bool {
    let Ok(path) = CString::new(dir.as_os_str().as_bytes()) else {
        return false;
    };
    let mut stat: libc::statfs = unsafe { std::mem::zeroed() };
    let known = unsafe { libc::statfs(path.as_ptr(), &mut stat) } == 0;
    known && stat.f_type == libc::TMPFS_MAGIC
}

#[cfg(test)]
mod tests {
    use super::super::thumbnails::tests::thumb_png;
    use super::*;
    use crate::test_support::keep_file;

    fn folders() -> Vec<PathBuf> {
        vec![PathBuf::from("/mnt/vault")]
    }

    fn step(holder: &mut Holder) {
        holder.read_events(&folders());
        holder.overwrite_nameless();
    }

    /// Put `body` at `path` the way a file manager does.
    fn publish(path: &Path, body: &[u8]) {
        let temp = path.with_extension("part");
        std::fs::write(&temp, body).unwrap();
        std::fs::rename(temp, path).unwrap();
    }

    #[test]
    fn a_replaced_or_deleted_preview_is_overwritten_and_a_named_one_stays() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().join("cache/thumbnails");
        std::fs::create_dir_all(cache.parent().unwrap()).unwrap();
        let mut holder = Holder::new(vec![cache.clone()], None).unwrap();
        // The file manager makes the cache after the vault opened.
        std::fs::create_dir(&cache).unwrap();
        step(&mut holder);
        let large = cache.join("large");
        std::fs::create_dir(&large).unwrap();
        step(&mut holder);

        let first = thumb_png("file:///mnt/vault/a.png");
        let mut second = first.clone();
        second.extend_from_slice(b"second");
        let other = thumb_png("file:///mnt/elsewhere/a.png");
        publish(&large.join("a.png"), &first);
        publish(&large.join("other.png"), &other);
        step(&mut holder);
        let old = keep_file(&large.join("a.png"));
        let not_ours = keep_file(&large.join("other.png"));

        publish(&large.join("a.png"), &second);
        std::fs::remove_file(large.join("other.png")).unwrap();
        step(&mut holder);
        let replaced = old.read();
        assert_eq!(replaced.len(), first.len());
        assert_ne!(replaced, first);
        assert_eq!(not_ours.read(), other);
        assert_eq!(std::fs::read(large.join("a.png")).unwrap(), second);

        let last = keep_file(&large.join("a.png"));
        std::fs::remove_file(large.join("a.png")).unwrap();
        step(&mut holder);
        assert_ne!(last.read(), second);
        assert!(holder.held.is_empty());
    }

    #[test]
    fn the_file_gnome_draws_in_the_temporary_folder_is_overwritten_once_deleted() {
        let tmp = tempfile::tempdir().unwrap();
        let mut holder = Holder::new(Vec::new(), Some(tmp.path())).unwrap();
        let dir = tmp.path().join(format!("{GNOME_DIR_PREFIX}AB12CD"));
        std::fs::create_dir(&dir).unwrap();
        let png = dir.join(GNOME_FILE);
        let body = thumb_png("file:///any.png");
        std::fs::write(&png, &body).unwrap();
        step(&mut holder);
        let kept = keep_file(&png);
        assert_eq!(kept.read(), body);
        std::fs::remove_file(&png).unwrap();
        std::fs::remove_dir(&dir).unwrap();
        step(&mut holder);
        assert_ne!(kept.read(), body);
        assert!(holder.held.is_empty());
        // The system lets go of the folder once every handle in it is closed.
        drop(kept);
        step(&mut holder);
        assert_eq!(holder.dirs.len(), 1);
    }
}
