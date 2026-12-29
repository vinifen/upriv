//! POSIX has no conditional unlink by inode. Move the name into a fresh
//! owner-only directory on the same volume. Only unlink from that held
//! directory after checking the object that actually moved. Never unlink
//! the original name, nor overwrite a new arrival when restoring it.
use super::{changed, file_stamp, Kind, Stamp};
use crate::host_fs;
use std::ffi::{CStr, CString};
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

/// Move a name into the fresh private folder, where nothing can be replaced.
/// Some file systems (NTFS through FUSE, network shares) know no other rename.
fn claim(from: &File, name: &CStr, to: &File) -> io::Result<()> {
    let result = unsafe {
        libc::renameat(
            from.as_raw_fd(),
            name.as_ptr(),
            to.as_raw_fd(),
            ITEM.as_ptr(),
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

const ITEM: &CStr = c"item";

/// Give a claimed name back, unless something took its place meanwhile.
fn restore(from: &File, to: &File, name: &CStr) -> io::Result<()> {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let result = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            from.as_raw_fd(),
            ITEM.as_ptr(),
            to.as_raw_fd(),
            name.as_ptr(),
            1u32, /* RENAME_NOREPLACE */
        )
    };
    #[cfg(target_vendor = "apple")]
    let result = unsafe {
        libc::renameatx_np(
            from.as_raw_fd(),
            ITEM.as_ptr(),
            to.as_raw_fd(),
            name.as_ptr(),
            libc::RENAME_EXCL,
        )
    };
    #[cfg(not(any(target_os = "linux", target_os = "android", target_vendor = "apple")))]
    let result = -1;
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// The identity of the claimed item itself, a link or a socket too.
#[allow(clippy::unnecessary_cast)] // The two fields are narrower on macOS.
fn held_identity(dir: &File) -> io::Result<Vec<u8>> {
    let mut meta = std::mem::MaybeUninit::<libc::stat>::uninit();
    let result = unsafe {
        libc::fstatat(
            dir.as_raw_fd(),
            ITEM.as_ptr(),
            meta.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    // fstatat filled it.
    let meta = unsafe { meta.assume_init() };
    Ok(host_fs::unix_identity(
        meta.st_dev as u64,
        meta.st_ino as u64,
    ))
}

fn remove_held(dir: &File, expected: &Stamp, file: Option<File>) -> io::Result<()> {
    if held_identity(dir)? != expected.id {
        return Err(changed());
    }
    if matches!(expected.kind, Kind::File { .. }) {
        let flags = libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_RDONLY;
        let fd = unsafe { libc::openat(dir.as_raw_fd(), ITEM.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // openat returned a fresh descriptor owned by this call.
        let held = unsafe { File::from_raw_fd(fd) };
        if file_stamp(&held)? != *expected {
            return Err(changed());
        }
    }
    drop(file);
    let flags = if expected.kind == Kind::Folder {
        libc::AT_REMOVEDIR
    } else {
        0
    };
    if unsafe { libc::unlinkat(dir.as_raw_fd(), ITEM.as_ptr(), flags) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Only the person can reach into the private folder, or its drive keeps no
/// permissions of its own (FAT, exFAT, NTFS through FUSE): then it reads as
/// the folder it is in, which offers no more. A network drive may give it
/// another owner than the person; opening it then takes the person's own
/// access, which only root has everywhere.
#[cfg(not(target_os = "android"))]
fn is_private(private: &fs::Metadata, parent: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    let me = unsafe { libc::geteuid() };
    let owner_only = private.mode() & 0o077 == 0 && (private.uid() == me || me != 0);
    let no_permissions = private.uid() == parent.uid() && private.mode() == parent.mode();
    owner_only || no_permissions
}

/// The fresh private folder beside an item, which goes when this does. An
/// unexpected child is never cleaned up with it.
pub(super) struct PrivateFolder {
    parent: File,
    /// The item's own name.
    name: CString,
    leaf: String,
    path: PathBuf,
    dir: File,
}

impl PrivateFolder {
    pub(super) fn beside(item: &Path) -> io::Result<Self> {
        let parent_path = item.parent().ok_or_else(changed)?;
        let parent = File::open(parent_path)?;
        let name = CString::new(item.file_name().ok_or_else(changed)?.as_encoded_bytes())?;
        let leaf = format!(".upriv-erase-{}", uuid::Uuid::new_v4());
        let path = parent_path.join(&leaf);
        fs::DirBuilder::new().mode(0o700).create(&path)?;
        let opened = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
            .open(&path);
        let dir = opened.inspect_err(|_| {
            let _ = fs::remove_dir(&path);
        })?;
        let folder = Self {
            parent,
            name,
            leaf,
            path,
            dir,
        };
        // Android shared storage projects its own modes over mkdir(0700).
        #[cfg(not(target_os = "android"))]
        if !is_private(&folder.dir.metadata()?, &folder.parent.metadata()?) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok(folder)
    }

    /// Move the item in and delete it there, once it is what `expected` tells.
    /// `file` is the item while it is open: a network drive keeps the name of
    /// an open file under another one, so it closes before the delete.
    pub(super) fn remove(
        self,
        expected: &Stamp,
        file: Option<File>,
        retained: &mut Option<String>,
    ) -> io::Result<()> {
        // Only rmdir of an empty folder goes through here on Android. Files
        // always use the granted document descriptor.
        #[cfg(target_os = "android")]
        if expected.kind != Kind::Folder {
            return Err(changed());
        }
        claim(&self.parent, &self.name, &self.dir)?;
        let removed = remove_held(&self.dir, expected, file);
        if removed.is_err() && restore(&self.dir, &self.parent, &self.name).is_err() {
            *retained = Some(format!("{}/item", self.leaf));
        }
        removed
    }
}

impl Drop for PrivateFolder {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.path);
    }
}

/// The parts of the first `len` bytes that take room on the drive, as
/// `(offset, length)`. A drive that does not tell answers all of them.
pub(super) fn data_ranges(file: &File, len: u64) -> Vec<(u64, u64)> {
    let seek = |from: u64, whence| {
        let found = unsafe { libc::lseek(file.as_raw_fd(), from as libc::off_t, whence) };
        u64::try_from(found).map_err(|_| io::Error::last_os_error())
    };
    let mut ranges = Vec::new();
    let mut at = 0;
    while at < len {
        let start = match seek(at, libc::SEEK_DATA) {
            Ok(start) => start.min(len),
            // Nothing but a hole is left.
            Err(error) if error.raw_os_error() == Some(libc::ENXIO) => break,
            Err(_) => return vec![(0, len)],
        };
        let Ok(end) = seek(start, libc::SEEK_HOLE) else {
            return vec![(0, len)];
        };
        let end = end.min(len);
        if end <= start {
            break;
        }
        ranges.push((start, end - start));
        at = end;
    }
    ranges
}

#[cfg(all(test, not(target_os = "android")))]
mod tests {
    use super::*;
    #[test]
    fn a_replacement_between_check_and_rename_is_restored() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("file");
        fs::write(&path, b"expected").unwrap();
        let expected = file_stamp(&File::open(&path).unwrap()).unwrap();
        fs::rename(&path, dir.path().join("saved")).unwrap();
        fs::write(&path, b"replaced").unwrap();
        let mut retained = None;
        let folder = PrivateFolder::beside(&path).unwrap();
        assert!(folder.remove(&expected, None, &mut retained).is_err());
        assert_eq!(retained, None);
        assert_eq!(fs::read(path).unwrap(), b"replaced");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }
    #[test]
    fn a_new_child_prevents_directory_removal() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("folder");
        fs::create_dir(&path).unwrap();
        let expected = super::super::desktop::inspect(&path, true).unwrap().stamp;
        fs::write(path.join("new"), b"keep").unwrap();
        let private = PrivateFolder::beside(&path).unwrap();
        assert!(private.remove(&expected, None, &mut None).is_err());
        assert_eq!(fs::read(path.join("new")).unwrap(), b"keep");
    }
}
