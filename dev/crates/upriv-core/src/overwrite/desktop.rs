use super::{changed, file_stamp, link_count, Kind, Reason, Seen, Stamp};
#[cfg(windows)]
pub(super) mod windows;
use crate::host_fs;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

/// `path` with every link before its last name resolved. What the last name
/// is itself, a link too, stays the item.
pub(super) fn locate(path: &Path) -> io::Result<PathBuf> {
    if !path.is_absolute() {
        return Err(io::ErrorKind::NotFound.into());
    }
    let exact = host_fs::exact_path(path);
    let found = match (exact.parent(), exact.file_name()) {
        (Some(parent), Some(name)) => fs::canonicalize(parent)?.join(name),
        _ => fs::canonicalize(&exact)?,
    };
    let home = std::env::home_dir().and_then(|home| fs::canonicalize(home).ok());
    if home.is_some_and(|home| home.starts_with(&found)) {
        return Err(Reason::Home.into());
    }
    Ok(found)
}

pub(super) fn is_folder(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir())
}

pub(super) fn is_there(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// What Upriv works on now, by where it is and, for a folder reached some
/// other way, by what it is.
#[derive(Default)]
pub(super) struct InUse {
    paths: Vec<PathBuf>,
    folders: Vec<Vec<u8>>,
}

impl InUse {
    pub(super) fn now() -> io::Result<Self> {
        let mut in_use = Self::default();
        for path in super::paths_in_use() {
            in_use
                .folders
                .extend(host_fs::directory_identity(&path).ok());
            in_use.paths.extend(fs::canonicalize(&path).ok());
            in_use.paths.extend(locate(&path).ok());
            in_use.paths.push(path);
        }
        Ok(in_use)
    }

    pub(super) fn holds_path(&self, at: &Path) -> bool {
        self.paths.iter().any(|path| at.starts_with(path))
    }

    pub(super) fn holds(&self, seen: &Seen) -> bool {
        self.holds_path(&seen.place)
            || (seen.stamp.kind == Kind::Folder && self.folders.contains(&seen.stamp.id))
    }
}

// Keep the parent pinned until the last operation. Open every component
// without following links: `locate` resolved them, so one here is new.
#[cfg(target_os = "linux")]
fn at_parent<T>(path: &Path, use_path: impl FnOnce(&Path) -> io::Result<T>) -> io::Result<T> {
    use std::os::{fd::AsRawFd, unix::fs::OpenOptionsExt};
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
        return use_path(path);
    };
    let mut dir = File::open("/")?;
    for part in parent.components() {
        if let std::path::Component::Normal(name) = part {
            let child = PathBuf::from(format!("/proc/self/fd/{}", dir.as_raw_fd())).join(name);
            dir = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW)
                .open(child)?;
        }
    }
    use_path(&PathBuf::from(format!("/proc/self/fd/{}", dir.as_raw_fd())).join(name))
}

#[cfg(not(target_os = "linux"))]
fn at_parent<T>(path: &Path, use_path: impl FnOnce(&Path) -> io::Result<T>) -> io::Result<T> {
    if let Some(parent) = path.parent() {
        if fs::canonicalize(parent)? != parent {
            return Err(changed());
        }
    }
    use_path(path)
}

#[cfg(windows)]
const OPEN_REPARSE_POINT: u32 = 0x0020_0000;

/// A file opened for the pass. One its owner marked read-only opens too,
/// since the owner may lift the mark: with `lift` it is lifted while the file
/// opens for writing, and without it the file opens for reading alone.
fn open_at(path: &Path, lift: bool) -> io::Result<File> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() {
        return Err(changed());
    }
    match open_plain(path, true) {
        Err(error) if is_marked_read_only(&meta, &error) => {
            let file = open_plain(path, false)?;
            #[cfg(unix)]
            if lift {
                use std::os::unix::fs::PermissionsExt;
                let marked = meta.permissions();
                file.set_permissions(fs::Permissions::from_mode(marked.mode() | 0o200))?;
                let writable = open_plain(path, true);
                let _ = file.set_permissions(marked);
                return writable;
            }
            let _ = lift;
            Ok(file)
        }
        opened => opened,
    }
}

#[cfg(unix)]
fn is_marked_read_only(meta: &fs::Metadata, error: &io::Error) -> bool {
    use std::os::unix::fs::MetadataExt;
    error.raw_os_error() == Some(libc::EACCES)
        && meta.uid() == unsafe { libc::geteuid() }
        && meta.mode() & 0o200 == 0
}

#[cfg(windows)]
fn is_marked_read_only(meta: &fs::Metadata, error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::PermissionDenied && meta.permissions().readonly()
}

fn open_plain(path: &Path, write: bool) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(write);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    #[cfg(windows)]
    if file.metadata()?.is_symlink() {
        return Err(changed());
    }
    Ok(file)
}

pub(super) fn open(path: &Path, lift: bool) -> io::Result<File> {
    at_parent(path, |at| open_at(at, lift))
}

/// The item's stamp and how many names it has.
fn stamp(path: &Path) -> io::Result<(Stamp, u64)> {
    let meta = fs::symlink_metadata(path)?;
    if meta.is_file() {
        let file = open_at(path, false)?;
        return Ok((file_stamp(&file)?, link_count(&file)?));
    }
    let kind = if meta.is_dir() {
        Kind::Folder
    } else if is_name(&meta) {
        Kind::Name
    } else {
        return Err(Reason::Special.into());
    };
    #[cfg(unix)]
    let id = host_fs::metadata_identity(&meta);
    #[cfg(windows)]
    let id = host_fs::opened_identity(&host_fs::windows_open_attributes(path)?)?;
    Ok((Stamp { id, kind }, 1))
}

/// A link, or a name two programs meet at: nothing of its own to overwrite.
fn is_name(meta: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileTypeExt;
        let kind = meta.file_type();
        kind.is_symlink() || kind.is_socket() || kind.is_fifo()
    }
    #[cfg(not(unix))]
    {
        meta.is_symlink()
    }
}

/// `chosen` is false for an item found inside a chosen folder.
pub(super) fn inspect(path: &Path, chosen: bool) -> io::Result<Seen> {
    at_parent(path, |at| {
        let (stamp, links) = stamp(at)?;
        let folder = stamp.kind == Kind::Folder;
        let drive = folder && is_drive(path, at)?;
        if drive && !chosen {
            return Err(Reason::OtherDrive.into());
        }
        // Without these checks the content goes and the name stays.
        #[cfg(unix)]
        if !drive {
            let parent = at.parent().ok_or_else(changed)?;
            if chosen {
                ensure_names_can_go(parent)?;
            }
            ensure_not_kept_for_another(parent, at)?;
        }
        let mut children = Vec::new();
        if folder {
            for child in fs::read_dir(at)? {
                children.push(path.join(child?.file_name()));
            }
            #[cfg(unix)]
            ensure_names_can_go(at)?;
        }
        Ok(Seen {
            stamp,
            links,
            children,
            drive,
            place: path.to_path_buf(),
        })
    })
}

/// Whether the folder is the top of a drive, or of a folder shown in a second
/// place (a bind mount), which no program can delete.
fn is_drive(path: &Path, at: &Path) -> io::Result<bool> {
    let Some(parent) = path.parent().and(at.parent()) else {
        return Ok(true);
    };
    #[cfg(target_os = "linux")]
    if let Some(mounted) = is_mount_root(at)? {
        return Ok(mounted);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(fs::symlink_metadata(at)?.dev() != fs::metadata(parent)?.dev())
    }
    #[cfg(not(unix))]
    {
        let _ = parent;
        Ok(false)
    }
}

/// What the kernel says of `at`; `None` from one older than 5.8.
#[cfg(target_os = "linux")]
fn is_mount_root(at: &Path) -> io::Result<Option<bool>> {
    let path = std::ffi::CString::new(at.as_os_str().as_encoded_bytes())?;
    let mut found = std::mem::MaybeUninit::<libc::statx>::uninit();
    let result = unsafe {
        libc::statx(
            libc::AT_FDCWD,
            path.as_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
            0,
            found.as_mut_ptr(),
        )
    };
    if result != 0 {
        return Ok(None);
    }
    // statx filled it.
    let found = unsafe { found.assume_init() };
    let root = libc::STATX_ATTR_MOUNT_ROOT as u64;
    Ok((found.stx_attributes_mask & root != 0).then_some(found.stx_attributes & root != 0))
}

/// In a folder such as `/tmp`, only the owner of an item, or of the folder,
/// may take its name away, whoever may write to the item.
#[cfg(unix)]
fn ensure_not_kept_for_another(parent: &Path, at: &Path) -> io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    #[allow(clippy::unnecessary_cast)] // Narrower on macOS.
    const STICKY: u32 = libc::S_ISVTX as u32;
    let me = unsafe { libc::geteuid() };
    let folder = fs::metadata(parent)?;
    if me == 0 || folder.mode() & STICKY == 0 || folder.uid() == me {
        return Ok(());
    }
    if fs::symlink_metadata(at)?.uid() != me {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

#[cfg(unix)]
fn ensure_names_can_go(folder: &Path) -> io::Result<()> {
    let folder = std::ffi::CString::new(folder.as_os_str().as_encoded_bytes())?;
    if unsafe { libc::access(folder.as_ptr(), libc::W_OK | libc::X_OK) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Overwrite one file with `pass`, once `check` finds it as it was, then
/// delete it. The private folder its name leaves through is there before the
/// first write, so a drive that offers none keeps the file whole.
#[cfg(unix)]
pub(super) fn erase_file(
    path: &Path,
    check: impl FnOnce(&mut File) -> io::Result<()>,
    pass: impl FnOnce(&mut File) -> io::Result<Stamp>,
    retained: &mut Option<String>,
) -> io::Result<()> {
    use super::unix::PrivateFolder;
    at_parent(path, |at| {
        let mut file = open_at(at, true)?;
        check(&mut file)?;
        let folder = match PrivateFolder::beside(at) {
            Ok(folder) => Some(folder),
            Err(error) if Reason::of(&error) == Reason::NoSpace => None,
            Err(error) => return Err(error),
        };
        let mut current = pass(&mut file)?;
        let folder = match folder {
            Some(folder) => folder,
            None => {
                // The room of the file, whose content is gone, does for it.
                file.set_len(0)?;
                file.sync_all()?;
                current = file_stamp(&file)?;
                PrivateFolder::beside(at)?
            }
        };
        folder.remove(&current, Some(file), retained)
    })
}

/// Delete a name with no content to overwrite, or an empty folder.
#[cfg(unix)]
pub(super) fn remove(
    path: &Path,
    expected: &Stamp,
    retained: &mut Option<String>,
) -> io::Result<()> {
    at_parent(path, |at| {
        let current = Stamp {
            id: host_fs::metadata_identity(&fs::symlink_metadata(at)?),
            kind: expected.kind,
        };
        let same = match expected.kind {
            Kind::Folder => stamp(at)?.0.kind == Kind::Folder && fs::read_dir(at)?.next().is_none(),
            _ => current.id == expected.id,
        };
        if !same {
            return Err(changed());
        }
        super::unix::PrivateFolder::beside(at)?.remove(&current, None, retained)
    })
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    #[test]
    fn the_top_of_a_mount_is_a_drive_and_a_folder_is_not() {
        let dir = tempfile::tempdir().unwrap();
        let proc = Path::new("/proc");
        assert!(is_drive(proc, proc).unwrap());
        assert!(!is_drive(dir.path(), dir.path()).unwrap());
        let inside = inspect(proc, false).err();
        assert_eq!(inside.map(|e| Reason::of(&e)), Some(Reason::OtherDrive));
    }
}
