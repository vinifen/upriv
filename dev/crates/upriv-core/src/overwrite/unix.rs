//! POSIX has no conditional unlink by inode. Move the name into a fresh
//! owner-only directory on the same volume. Only unlink from that held
//! directory after checking the object that actually moved. Never unlink
//! the original name, nor overwrite a new arrival when restoring it.
use super::{file_stamp, refused, Stamp};
use crate::host_fs;
use std::ffi::{CStr, CString};
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::Path;

fn rename(from: &File, old: &CStr, to: &File, new: &CStr) -> io::Result<()> {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let result = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            from.as_raw_fd(),
            old.as_ptr(),
            to.as_raw_fd(),
            new.as_ptr(),
            1u32, /* RENAME_NOREPLACE */
        )
    };
    #[cfg(target_vendor = "apple")]
    let result = unsafe {
        libc::renameatx_np(
            from.as_raw_fd(),
            old.as_ptr(),
            to.as_raw_fd(),
            new.as_ptr(),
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

fn remove_held(dir: &File, expected: &Stamp) -> io::Result<()> {
    let folder = expected.size.is_none();
    let flags = libc::O_CLOEXEC
        | libc::O_NOFOLLOW
        | libc::O_NONBLOCK
        | if folder {
            libc::O_RDONLY | libc::O_DIRECTORY
        } else {
            libc::O_RDONLY
        };
    let fd = unsafe { libc::openat(dir.as_raw_fd(), c"item".as_ptr(), flags) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // openat returned a fresh descriptor owned by this call.
    let held = unsafe { File::from_raw_fd(fd) };
    if host_fs::opened_identity(&held)? != expected.id
        || (!folder && file_stamp(&held)? != *expected)
    {
        return Err(refused());
    }
    let flags = if folder { libc::AT_REMOVEDIR } else { 0 };
    if unsafe { libc::unlinkat(dir.as_raw_fd(), c"item".as_ptr(), flags) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub(super) fn claim_and_remove(
    path: &Path,
    expected: &Stamp,
    retained: &mut Option<String>,
) -> io::Result<()> {
    let parent = path.parent().ok_or_else(refused)?;
    let source = File::open(parent)?;
    let name = CString::new(path.file_name().ok_or_else(refused)?.as_encoded_bytes())?;
    let leaf = format!(".upriv-erase-{}", uuid::Uuid::new_v4());
    let private = parent.join(&leaf);
    fs::DirBuilder::new().mode(0o700).create(&private)?;
    let result = (|| {
        let dir = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
            .open(&private)?;
        // Android shared storage projects its own modes over mkdir(0700).
        // Only rmdir on a verified empty directory is allowed through this route
        // there. Regular files always use the granted document descriptor.
        #[cfg(target_os = "android")]
        if expected.size.is_some() {
            return Err(refused());
        }
        #[cfg(not(target_os = "android"))]
        {
            use std::os::unix::fs::MetadataExt;
            let meta = dir.metadata()?;
            if meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
                return Err(refused());
            }
        }
        rename(&source, &name, &dir, c"item")?;
        if let Err(error) = remove_held(&dir, expected) {
            if rename(&dir, c"item", &source, &name).is_err() {
                *retained = Some(format!("{leaf}/item"));
            }
            return Err(error);
        }
        Ok(())
    })();
    // An unexpected child is never cleaned up recursively.
    let cleanup = fs::remove_dir(private);
    result.and(cleanup)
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
        assert!(claim_and_remove(&path, &expected, &mut retained).is_err());
        assert_eq!(retained, None);
        assert_eq!(fs::read(path).unwrap(), b"replaced");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }
    #[test]
    fn a_new_child_prevents_directory_removal() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("folder");
        fs::create_dir(&path).unwrap();
        let expected = super::super::desktop::inspect(&path).unwrap().0;
        fs::write(path.join("new"), b"keep").unwrap();
        assert!(claim_and_remove(&path, &expected, &mut None).is_err());
        assert_eq!(fs::read(path.join("new")).unwrap(), b"keep");
    }
}
