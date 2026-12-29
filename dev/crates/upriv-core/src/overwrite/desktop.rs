use super::{file_stamp, refused, Stamp};
#[cfg(windows)]
pub(super) mod windows;
use crate::host_fs;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Component, Path, PathBuf};

pub(super) fn ensure_inactive(path: &Path, active: &Path) -> io::Result<()> {
    let parent = path.parent().ok_or_else(refused)?;
    if crate::session::same_data_folder_upriv(parent, active)
        || host_fs::directory_identity(path)?
            == host_fs::directory_identity(&active.join(crate::paths::UPRIV_DIR_NAME))?
    {
        return Err(refused());
    }
    Ok(())
}

fn check(path: &Path) -> io::Result<()> {
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir))
        || std::env::home_dir().is_some_and(|home| home.starts_with(path))
        || std::env::current_exe()?.starts_with(path)
    {
        return Err(refused());
    }
    #[cfg(unix)]
    if path.components().count() < 3
        || [
            "/bin",
            "/boot",
            "/dev",
            "/etc",
            "/lib",
            "/lib64",
            "/proc",
            "/root",
            "/sbin",
            "/sys",
            "/usr",
            "/var",
            "/run",
            "/opt",
            "/srv",
            "/snap",
            "/System",
            "/Library",
            "/Applications",
        ]
        .iter()
        .any(|root| path.starts_with(root))
            && !path.starts_with("/run/media")
    {
        return Err(refused());
    }
    #[cfg(windows)]
    {
        if !matches!(path.components().next(), Some(Component::Prefix(prefix)) if matches!(prefix.kind(),std::path::Prefix::Disk(_)))
            || path.components().count() < 4
            || (path.components().count() == 4
                && path
                    .components()
                    .nth(2)
                    .is_some_and(|c| c.as_os_str().eq_ignore_ascii_case("users")))
            || path
                .components()
                .skip(2)
                .any(|c| c.as_os_str().to_string_lossy().contains(':'))
        {
            return Err(refused());
        }
        for part in path.ancestors() {
            let meta = host_fs::windows_file_info(&host_fs::windows_open_attributes(part)?)?;
            if meta.attributes & host_fs::WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(refused());
            }
        }
        let canonical = fs::canonicalize(path)?;
        super::check_original(&canonical, super::selected_upriv_depth(path))?;
        let exact = canonical.to_string_lossy().to_lowercase();
        if [
            "windows",
            "program files",
            "program files (x86)",
            "programdata",
            "system volume information",
            "$recycle.bin",
        ]
        .iter()
        .any(|name| exact.split('\\').any(|p| p == *name))
        {
            return Err(refused());
        }
    }
    Ok(())
}

// Keep the parent pinned until the last operation. Open every component
// without following links, including parents outside the selected tree.
#[cfg(target_os = "linux")]
fn at_parent<T>(path: &Path, use_path: impl FnOnce(&Path) -> io::Result<T>) -> io::Result<T> {
    use std::os::{fd::AsRawFd, unix::fs::OpenOptionsExt};
    check(path)?;
    let mut dir = File::open("/")?;
    for part in path.parent().ok_or_else(refused)?.components() {
        if let Component::Normal(name) = part {
            let child = PathBuf::from(format!("/proc/self/fd/{}", dir.as_raw_fd())).join(name);
            dir = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW)
                .open(child)?;
        }
    }
    use_path(
        &PathBuf::from(format!("/proc/self/fd/{}", dir.as_raw_fd()))
            .join(path.file_name().ok_or_else(refused)?),
    )
}

#[cfg(not(target_os = "linux"))]
fn at_parent<T>(path: &Path, use_path: impl FnOnce(&Path) -> io::Result<T>) -> io::Result<T> {
    check(path)?;
    for part in path.ancestors() {
        if fs::symlink_metadata(part)?.is_symlink() {
            return Err(refused());
        }
    }
    use_path(path)
}

#[cfg(windows)]
const OPEN_REPARSE_POINT: u32 = 0x0020_0000;

fn open_at(path: &Path) -> io::Result<File> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(refused());
    }
    let mut options = OpenOptions::new();
    options.read(true).write(true);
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
    if host_fs::windows_file_info(&file)?.attributes & host_fs::WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT
        != 0
    {
        return Err(refused());
    }
    Ok(file)
}

pub(super) fn open(path: &Path) -> io::Result<File> {
    at_parent(path, open_at)
}

fn stamp(path: &Path) -> io::Result<Stamp> {
    let meta = fs::symlink_metadata(path)?;
    if meta.is_dir() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if meta.dev() != fs::metadata(path.parent().ok_or_else(refused)?)?.dev() {
                return Err(refused());
            }
        }
        return Ok(Stamp {
            id: host_fs::directory_identity(path)?,
            modified: None,
            size: None,
        });
    }
    file_stamp(&open_at(path)?)
}

pub(super) fn inspect(path: &Path) -> io::Result<(Stamp, Vec<PathBuf>)> {
    at_parent(path, |at| {
        let seen = stamp(at)?;
        let mut children = Vec::new();
        if seen.size.is_none() {
            for child in fs::read_dir(at)? {
                children.push(path.join(child?.file_name()));
            }
        }
        Ok((seen, children))
    })
}

#[cfg(unix)]
pub(super) fn remove(
    path: &Path,
    expected: &Stamp,
    retained: &mut Option<String>,
) -> io::Result<()> {
    at_parent(path, |at| {
        if stamp(at)? != *expected
            || (expected.size.is_none() && fs::read_dir(at)?.next().is_some())
        {
            return Err(refused());
        }
        super::unix::claim_and_remove(at, expected, retained)
    })
}
