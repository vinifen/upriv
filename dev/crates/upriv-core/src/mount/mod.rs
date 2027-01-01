//! An encrypted vault's unlocked folder (FUSE / WinFsp). The in-app file
//! manager does not depend on it: a vault whose folder fails stays open there.

#[cfg(any(target_os = "linux", windows))]
use crate::host_fs::HostFsQuery;
use std::path::{Path, PathBuf};

use crate::error::{Result, UprivError};
use crate::folder_probe::{within_limit, FOLDER_STATUS_CHECK_LIMIT};

#[cfg_attr(not(windows), allow(dead_code))]
mod access;
#[cfg_attr(not(windows), allow(dead_code))]
mod explorer;
#[cfg(target_os = "linux")]
mod fuse_host;
#[cfg(target_os = "linux")]
mod preview_holds;
mod thumbnails;
#[cfg(windows)]
mod winfsp_windows;

#[cfg_attr(not(target_os = "linux"), allow(unused_imports))]
pub(crate) use thumbnails::{
    purge_folder_thumbnails, unwatch_vault_folder, uri_is_under_folder, watch_vault_folder,
};

/// Windows: from then on, a DLL loaded by name comes only from the program's
/// folder and System32, never from the current folder or `PATH`. The daemon
/// calls it once at start. The WinFsp DLL loads by its full path.
#[cfg(windows)]
pub fn restrict_dll_search() {
    const LOAD_LIBRARY_SEARCH_DEFAULT_DIRS: u32 = 0x0000_1000;
    #[link(name = "kernel32")]
    extern "system" {
        fn SetDefaultDllDirectories(flags: u32) -> i32;
    }
    // SAFETY: takes a flag word only.
    let _ = unsafe { SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_DEFAULT_DIRS) };
}

/// Held while a vault is mounted. Unmounts and removes the leaf on drop.
pub struct MountedVault {
    pub(crate) mount_point: PathBuf,
    #[cfg(target_os = "linux")]
    pub(crate) fuse: Option<fuse_host::FuseSession>,
    #[cfg(windows)]
    pub(crate) winfsp: Option<winfsp_windows::WinFspVolume>,
}

impl std::fmt::Debug for MountedVault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MountedVault")
            .field("mount_point", &self.mount_point)
            .finish_non_exhaustive()
    }
}

impl MountedVault {
    pub fn mount_point(&self) -> &Path {
        &self.mount_point
    }

    /// The handle of a mount whose folder is there and shows nothing.
    #[cfg(test)]
    pub(crate) fn pretend(mount_point: PathBuf) -> Self {
        Self {
            mount_point,
            #[cfg(target_os = "linux")]
            fuse: None,
            #[cfg(windows)]
            winfsp: None,
        }
    }
}

impl Drop for MountedVault {
    fn drop(&mut self) {
        #[cfg(windows)]
        {
            // Stop WinFsp before removing the directory. The host unmounts on drop.
            self.winfsp.take();
        }
        #[cfg(target_os = "linux")]
        {
            self.fuse.take();
            unwatch_vault_folder(&self.mount_point);
        }
        if force_unmount(&self.mount_point).is_ok() {
            let _ = crate::host_fs::remove_dir(&self.mount_point);
        }
    }
}

/// Force-unmount a leftover mountpoint after a dirty exit.
///
/// Linux detaches a dead Upriv FUSE leaf (`fusermount -uz`, then `umount2`).
/// Do not gate that on `path.host_exists()`: a killed FUSE daemon makes `stat`
/// return ENOTCONN, and `exists()` is then false. A path that is not an Upriv
/// mount is left alone. A dead WinFsp process drops its volume with the
/// process, so Windows only needs the empty leaf removed by the caller.
/// Missing paths succeed so the launch sweep is idempotent.
pub fn force_unmount(path: &Path) -> Result<()> {
    #[cfg(target_os = "linux")]
    {
        linux_umount(path)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = path;
        Ok(())
    }
}

/// The names a vault's unlocked folder has: `folder` as it is written, and,
/// when a link leads to it, where it really is. The system and other programs
/// may know it by either. Only the folder above is asked, since a mount whose
/// process ended does not answer, and one that does not answer in time leaves
/// the name as it is written.
pub(crate) fn names_of(folder: &Path) -> Vec<PathBuf> {
    let mut names = vec![folder.to_path_buf()];
    if let (Some(parent), Some(name)) = (folder.parent(), folder.file_name()) {
        let above = parent.to_path_buf();
        let real = within_limit(parent, "real_place", FOLDER_STATUS_CHECK_LIMIT, move || {
            crate::host_fs::real_place(&above)
        });
        names.extend(
            real.filter(|real| real != parent)
                .map(|real| real.join(name)),
        );
    }
    names
}

/// True while an Upriv vault is mounted at `path`, or nothing can tell. A
/// WinFsp mount goes with the process that made it.
pub(crate) fn is_mounted(path: &Path) -> bool {
    #[cfg(target_os = "linux")]
    {
        matches!(
            upriv_mount_kind(path),
            MountKind::Upriv | MountKind::Unknown
        )
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = path;
        false
    }
}

/// True while a running Upriv shows a vault at `path`: the mount of one that
/// ended does not answer. Another Upriv can have a vault of the same name,
/// from another data folder, in the same place. One slow to answer counts as
/// running.
pub(crate) fn is_served(path: &Path) -> bool {
    #[cfg(target_os = "linux")]
    let mounted = upriv_mount_kind(path) == MountKind::Upriv;
    // WinFsp mounts a folder as a junction to its volume.
    #[cfg(windows)]
    let mounted =
        crate::host_fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink());
    #[cfg(not(any(target_os = "linux", windows)))]
    let mounted = false;
    let folder = path.to_path_buf();
    mounted
        && within_limit(
            path,
            "mount_answers",
            FOLDER_STATUS_CHECK_LIMIT,
            move || crate::host_fs::read_dir(folder).is_ok(),
        )
        .unwrap_or(true)
}

#[cfg(any(target_os = "linux", windows))]
fn mount_point_busy(mount_point: &Path) -> UprivError {
    UprivError::VaultMountFailed(format!(
        "mount point busy: {}",
        crate::host_fs::path_text(mount_point)
    ))
}

/// Mount `encrypted` at `mount_point` backed by the open session.
pub fn mount_encrypted(
    root: crate::paths::DataFolder,
    vault_id: String,
    mount_point: PathBuf,
) -> Result<MountedVault> {
    #[cfg(not(any(target_os = "linux", windows)))]
    {
        let _ = (root, vault_id, mount_point);
        Err(UprivError::VaultMountFailed(
            "OS mount is not enabled on this platform; use the in-app file manager".into(),
        ))
    }
    #[cfg(any(target_os = "linux", windows))]
    {
        prepare_mount_directory(&mount_point)?;
        let mounted = mount_prepared(root, vault_id, mount_point.clone());
        if mounted.is_err() {
            let _ = crate::host_fs::remove_dir(&mount_point);
        }
        mounted
    }
}

/// The vault's folder inside an `upriv-unlocked` that already exists: the
/// caller makes that folder, and nothing above it is ever made.
///
/// Linux mounts onto an empty directory that already exists. WinFsp creates the
/// leaf itself and returns `STATUS_OBJECT_NAME_COLLISION` (`0xC0000035`) when
/// that name is already there, so Windows only removes an empty leftover.
#[cfg(any(target_os = "linux", windows))]
fn prepare_mount_directory(mount_point: &Path) -> Result<()> {
    if !mount_point.is_absolute() || crate::paths::path_is_under_reserved_upriv_tree(mount_point) {
        return Err(UprivError::VaultMountFailed(
            "mount path must be an absolute folder outside .upriv".into(),
        ));
    }
    if is_served(mount_point) {
        return Err(mount_point_busy(mount_point));
    }
    if !mount_point
        .parent()
        .is_some_and(|parent| parent.host_is_dir())
    {
        return Err(std::io::Error::from(std::io::ErrorKind::NotFound).into());
    }
    #[cfg(windows)]
    {
        clear_windows_mount_leaf(mount_point)
    }
    #[cfg(target_os = "linux")]
    {
        prepare_linux_mount_leaf(mount_point)
    }
}

/// Detach a leftover FUSE leaf, then create an empty directory for the mount.
#[cfg(target_os = "linux")]
fn prepare_linux_mount_leaf(mount_point: &Path) -> Result<()> {
    // `create_dir` on a disconnected FUSE leaf returns ENOTCONN, which is not
    // `AlreadyExists`.
    if force_unmount(mount_point).is_ok() {
        let _ = crate::host_fs::remove_dir(mount_point);
    }
    match crate::host_fs::create_dir_private(mount_point) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            if force_unmount(mount_point).is_ok() {
                let _ = crate::host_fs::remove_dir(mount_point);
            }
            if crate::host_fs::create_dir_private(mount_point).is_err() {
                return Err(mount_point_busy(mount_point));
            }
            Ok(())
        }
        Err(error) => Err(error.into()),
    }
}

/// WinFsp refuses a directory that already exists. An empty leftover is removed.
/// A directory that already has files stays, and the mount fails.
#[cfg(windows)]
fn clear_windows_mount_leaf(mount_point: &Path) -> Result<()> {
    match crate::host_fs::symlink_metadata(mount_point) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
        Ok(meta) if !meta.is_dir() => {
            return Err(mount_point_busy(mount_point));
        }
        Ok(_) => {}
    }
    let empty = match crate::host_fs::read_dir(mount_point) {
        Ok(entries) => entries.flatten().next().is_none(),
        // A leftover junction whose target is gone still occupies the name.
        Err(_) => true,
    };
    if empty && crate::host_fs::remove_dir(mount_point).is_ok() {
        return Ok(());
    }
    Err(mount_point_busy(mount_point))
}

#[cfg(target_os = "linux")]
fn mount_prepared(
    root: crate::paths::DataFolder,
    vault_id: String,
    mount_point: PathBuf,
) -> Result<MountedVault> {
    fuse_host::spawn(root, vault_id, mount_point)
}

#[cfg(windows)]
fn mount_prepared(
    root: crate::paths::DataFolder,
    vault_id: String,
    mount_point: PathBuf,
) -> Result<MountedVault> {
    winfsp_windows::spawn(root, vault_id, mount_point)
}

#[cfg(target_os = "linux")]
fn linux_umount(path: &Path) -> Result<()> {
    let Some(text) = path.to_str() else {
        return Err(UprivError::VaultMountFailed(
            "mount path is not valid UTF-8".into(),
        ));
    };
    let Some(c_path) = std::ffi::CString::new(text).ok() else {
        return Err(UprivError::VaultMountFailed(
            "mount path is not valid UTF-8".into(),
        ));
    };
    // Another filesystem at this exact path (sshfs, a disk, a different FUSE
    // mount) must stay. Only an `upriv` FUSE leaf is detached. A path that is
    // not in the mount table is already clear.
    match upriv_mount_kind(path) {
        MountKind::Other | MountKind::Unknown => {
            return Err(UprivError::VaultMountFailed(
                "path is mounted, but not as an Upriv vault".into(),
            ));
        }
        // Not a mount. `umount2` on that path returns EPERM here, which is not
        // "not a mount", so do not call it. The empty leaf can still be removed.
        // This return does not wipe previews. A recorded leftover path is wiped
        // by the caller (`sweep_stale_mount_leaves`, `release_recorded_mount`).
        MountKind::NotListed => return Ok(()),
        MountKind::Upriv => {}
    }
    // `fusermount -uz` detaches a FUSE mount whose daemon is gone. `umount2`
    // on that path can itself fail with ENOTCONN, which is the dialog the
    // desktop shows when anything stats the leaf.
    for bin in ["fusermount3", "fusermount"] {
        let status = std::process::Command::new(bin)
            .args(["-u", "-z", "--", text])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        if matches!(status, Ok(code) if code.success()) {
            purge_folder_thumbnails(path);
            return Ok(());
        }
    }
    const MNT_FORCE: libc::c_int = 1;
    const MNT_DETACH: libc::c_int = 2;
    let rc = unsafe { libc::umount2(c_path.as_ptr(), MNT_DETACH) };
    if rc == 0 {
        purge_folder_thumbnails(path);
        return Ok(());
    }
    let err = std::io::Error::last_os_error();
    // Not a mount. A missing path is the same outcome the launch sweep wants.
    if matches!(err.raw_os_error(), Some(libc::EINVAL) | Some(libc::ENOENT)) {
        return Ok(());
    }
    let forced = unsafe { libc::umount2(c_path.as_ptr(), MNT_FORCE | MNT_DETACH) };
    if forced == 0 {
        purge_folder_thumbnails(path);
        return Ok(());
    }
    let forced_err = std::io::Error::last_os_error();
    if matches!(
        forced_err.raw_os_error(),
        Some(libc::EINVAL) | Some(libc::ENOENT)
    ) {
        return Ok(());
    }
    Err(UprivError::VaultMountFailed(forced_err.to_string()))
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MountKind {
    /// This path is an Upriv FUSE mount (`fuse.upriv` / source `upriv`).
    Upriv,
    /// This path is some other mount. Do not detach it.
    Other,
    /// Not present in the mount table.
    NotListed,
    /// Mount table could not be read. Detach is still attempted.
    Unknown,
}

/// The table holds the real place of a mount, which is not `path` when a link
/// leads to it.
#[cfg(target_os = "linux")]
fn upriv_mount_kind(path: &Path) -> MountKind {
    let Ok(text) = crate::host_fs::read_to_string("/proc/self/mountinfo") else {
        return MountKind::Unknown;
    };
    match classify_mount_point(path, &text) {
        MountKind::NotListed => names_of(path).get(1).map_or(MountKind::NotListed, |real| {
            classify_mount_point(real, &text)
        }),
        kind => kind,
    }
}

/// `mountinfo` mount-point field, compared without stating the path.
#[cfg(target_os = "linux")]
fn classify_mount_point(path: &Path, mountinfo: &str) -> MountKind {
    let Some(want) = path.to_str() else {
        return MountKind::NotListed;
    };
    let want = want.trim_end_matches('/');
    if want.is_empty() {
        return MountKind::Other;
    }
    for line in mountinfo.lines() {
        let Some((point, fstype, source)) = mountinfo_fields(line) else {
            continue;
        };
        if point.trim_end_matches('/') != want {
            continue;
        }
        if is_upriv_fuse(fstype, source) {
            return MountKind::Upriv;
        }
        return MountKind::Other;
    }
    MountKind::NotListed
}

#[cfg(target_os = "linux")]
fn is_upriv_fuse(fstype: &str, source: &str) -> bool {
    fstype == "fuse.upriv" || (fstype == "fuse" && source == "upriv")
}

/// Fields 5 (mount point), 9 (fstype), and 10 (source) of one mountinfo line.
#[cfg(target_os = "linux")]
fn mountinfo_fields(line: &str) -> Option<(String, &str, &str)> {
    let (before, after) = line.split_once(" - ")?;
    let mut head = before.split_whitespace();
    let point = unescape_mount_field(head.nth(4)?);
    let mut tail = after.split_whitespace();
    let fstype = tail.next()?;
    let source = tail.next()?;
    Some((point, fstype, source))
}

#[cfg(target_os = "linux")]
fn unescape_mount_field(field: &str) -> String {
    let mut out = String::with_capacity(field.len());
    let mut chars = field.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        let octal: String = chars.by_ref().take(3).collect();
        let Ok(code) = u8::from_str_radix(&octal, 8) else {
            out.push('\\');
            out.push_str(&octal);
            continue;
        };
        out.push(char::from(code));
    }
    out
}

#[cfg(all(test, unix))]
mod name_tests {
    use super::names_of;

    #[test]
    fn a_folder_goes_by_its_path_and_by_where_its_links_lead() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let (real, link) = (base.join("drive"), base.join("link"));
        std::fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let (real, by_link) = (real.join("notes"), link.join("notes"));
        assert_eq!(names_of(&real), std::slice::from_ref(&real));
        assert_eq!(names_of(&by_link), [by_link.clone(), real.clone()]);
        // What stands at the folder itself is never followed.
        std::os::unix::fs::symlink(&base, &real).unwrap();
        assert_eq!(names_of(&by_link), [by_link, real]);
    }
}

#[cfg(all(test, target_os = "linux"))]
mod mountinfo_tests {
    use super::{classify_mount_point, MountKind};
    use std::path::Path;

    const SAMPLE: &str = "\
36 25 0:32 / /home/vini/workspace/test rw,nosuid,nodev - fuse.upriv upriv rw,user_id=1000\n\
40 25 0:40 / /home/vini/ssh rw,nosuid,nodev - fuse.sshfs user@host rw\n\
41 25 8:1 / /home/vini/disk rw - ext4 /dev/sda1 rw\n\
42 25 0:41 / /home/vini/My\\040Vault rw - fuse.upriv upriv rw\n\
43 25 8:2 / /home/vini/upriv-disk rw - ext4 upriv rw\n\
44 25 0:42 / /home/vini/plain-fuse rw - fuse upriv rw\n";

    #[test]
    fn classifies_only_upriv_leaves() {
        assert_eq!(
            classify_mount_point(Path::new("/home/vini/workspace/test"), SAMPLE),
            MountKind::Upriv
        );
        assert_eq!(
            classify_mount_point(Path::new("/home/vini/My Vault"), SAMPLE),
            MountKind::Upriv
        );
        assert_eq!(
            classify_mount_point(Path::new("/home/vini/ssh"), SAMPLE),
            MountKind::Other
        );
        assert_eq!(
            classify_mount_point(Path::new("/home/vini/disk"), SAMPLE),
            MountKind::Other
        );
        assert_eq!(
            classify_mount_point(Path::new("/home/vini/workspace"), SAMPLE),
            MountKind::NotListed
        );
        assert_eq!(
            classify_mount_point(Path::new("/home/vini/upriv-disk"), SAMPLE),
            MountKind::Other
        );
        assert_eq!(
            classify_mount_point(Path::new("/home/vini/plain-fuse"), SAMPLE),
            MountKind::Upriv
        );
        assert_eq!(
            classify_mount_point(Path::new("/"), SAMPLE),
            MountKind::Other
        );
    }
}
