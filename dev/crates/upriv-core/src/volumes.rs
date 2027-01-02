//! The drives this computer has mounted, for looking for a folder whose
//! drive took another letter or mount point.

use std::path::{Path, PathBuf};

/// One mounted drive.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MountedVolume {
    pub root: PathBuf,
    /// A network share, a cloud drive, or another file system a program
    /// serves: it may take long to answer.
    pub slow: bool,
}

/// Every mounted drive that can hold a person's folders. Empty on a phone,
/// whose folders are storage-access trees and never move.
pub(crate) fn mounted_volumes() -> Vec<MountedVolume> {
    #[cfg(target_os = "linux")]
    {
        linux_volumes(&linux_mounts())
    }
    #[cfg(target_os = "macos")]
    {
        macos_volumes()
    }
    #[cfg(windows)]
    {
        windows_volumes()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        Vec::new()
    }
}

/// One line of `/proc/self/mountinfo`.
#[cfg(target_os = "linux")]
pub(crate) struct LinuxMount {
    pub point: PathBuf,
    pub fstype: String,
    /// What the file system was mounted with, by commas.
    options: String,
}

#[cfg(target_os = "linux")]
impl LinuxMount {
    /// A FAT drive mounted with no UTF-8 gives a name back in another letter
    /// set, or with `?` for a letter that set lacks.
    fn loses_letters(&self) -> bool {
        matches!(self.fstype.as_str(), "vfat" | "msdos")
            && !self
                .options
                .split(',')
                .any(|option| matches!(option, "utf8" | "utf8=1" | "iocharset=utf8"))
    }
}

/// Whether the drive `path` is on was mounted without the letters outside
/// ASCII: a folder made there with one comes back under another name.
pub(crate) fn loses_letters(path: &Path) -> bool {
    #[cfg(test)]
    if tests::loses_letters_here(path) {
        return true;
    }
    #[cfg(target_os = "linux")]
    {
        linux_mount(path).is_some_and(|mount| mount.loses_letters())
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = path;
        false
    }
}

/// The mount `path` is on: the longest mount point that holds it. A later
/// line for the same point wins, as the kernel stacks it on top.
#[cfg(target_os = "linux")]
pub(crate) fn linux_mount(path: &Path) -> Option<LinuxMount> {
    let target = std::fs::canonicalize(path).ok()?;
    let mut best: Option<LinuxMount> = None;
    for mount in linux_mounts() {
        let longer = best
            .as_ref()
            .is_none_or(|best| mount.point.as_os_str().len() >= best.point.as_os_str().len());
        if longer && target.starts_with(&mount.point) {
            best = Some(mount);
        }
    }
    best
}

/// The mounts of this process, in the kernel's order: a later one on the
/// same point is stacked on top.
#[cfg(target_os = "linux")]
fn linux_mounts() -> Vec<LinuxMount> {
    std::fs::read_to_string("/proc/self/mountinfo")
        .map(|text| parse_mountinfo(&text))
        .unwrap_or_default()
}

#[cfg(target_os = "linux")]
fn parse_mountinfo(text: &str) -> Vec<LinuxMount> {
    text.lines()
        .filter_map(|line| {
            let (head, tail) = line.split_once(" - ")?;
            let mut tail = tail.split(' ');
            Some(LinuxMount {
                point: PathBuf::from(unescape_mount_field(head.split(' ').nth(4)?)),
                fstype: tail.next()?.to_string(),
                options: tail.nth(1).unwrap_or_default().to_string(),
            })
        })
        .collect()
}

/// `mountinfo` writes a space as `\040` (octal), and the same for tab,
/// newline, and backslash.
#[cfg(target_os = "linux")]
fn unescape_mount_field(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'\\' && index + 4 <= bytes.len() {
            if let Ok(value) = u8::from_str_radix(&raw[index + 1..index + 4], 8) {
                out.push(value);
                index += 4;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// File systems of a Linux drive. The kernel's own (`proc`, `cgroup2`, …), a
/// RAM disk, a read-only package image, an automount point, which mounts
/// what it stands for once it is touched, and Upriv's own mounts are none.
#[cfg(target_os = "linux")]
fn linux_volumes(mounts: &[LinuxMount]) -> Vec<MountedVolume> {
    const DRIVES: &[&str] = &[
        "ext2", "ext3", "ext4", "btrfs", "xfs", "f2fs", "jfs", "reiserfs", "bcachefs", "zfs",
        "nilfs2", "vfat", "msdos", "exfat", "ntfs", "ntfs3", "fuseblk", "hfs", "hfsplus", "apfs",
        "udf",
    ];
    const SHARES: &[&str] = &[
        "nfs",
        "nfs4",
        "cifs",
        "smb3",
        "smbfs",
        "9p",
        "afs",
        "ceph",
        "glusterfs",
        "davfs",
        "lustre",
        "sshfs",
    ];
    const NOT_DRIVES: &[&str] = &["fuse.upriv", "fuse.portal", "fuse.lxcfs", "fuse.snapfuse"];
    let mut volumes: Vec<MountedVolume> = Vec::new();
    for mount in mounts {
        let fstype = mount.fstype.as_str();
        let slow = SHARES.contains(&fstype) || fstype.starts_with("fuse.");
        let drive = DRIVES.contains(&fstype) || (slow && !NOT_DRIVES.contains(&fstype));
        volumes.retain(|volume| volume.root != mount.point);
        if drive && mount.point.is_absolute() {
            volumes.push(MountedVolume {
                root: mount.point.clone(),
                slow,
            });
        }
    }
    volumes
}

#[cfg(target_os = "macos")]
fn macos_volumes() -> Vec<MountedVolume> {
    use std::ffi::CStr;
    let mut table: *mut libc::statfs = std::ptr::null_mut();
    // MNT_NOWAIT: what the kernel knows, without asking a share that is away.
    let count = unsafe { libc::getmntinfo(&mut table, libc::MNT_NOWAIT) };
    if count <= 0 || table.is_null() {
        return Vec::new();
    }
    let entries = unsafe { std::slice::from_raw_parts(table, count as usize) };
    entries
        .iter()
        .filter_map(|entry| {
            let root = unsafe { CStr::from_ptr(entry.f_mntonname.as_ptr()) }
                .to_str()
                .ok()?;
            (root == "/" || root.starts_with("/Volumes/")).then(|| MountedVolume {
                root: PathBuf::from(root),
                slow: entry.f_flags & (libc::MNT_LOCAL as u32) == 0,
            })
        })
        .collect()
}

#[cfg(windows)]
fn windows_volumes() -> Vec<MountedVolume> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetLogicalDrives() -> u32;
        fn GetDriveTypeW(root: *const u16) -> u32;
    }
    const DRIVE_REMOVABLE: u32 = 2;
    const DRIVE_FIXED: u32 = 3;
    const DRIVE_REMOTE: u32 = 4;
    let present = unsafe { GetLogicalDrives() };
    (0..26u8)
        .filter(|index| present & (1 << index) != 0)
        .filter_map(|index| {
            let root = format!("{}:\\", char::from(b'A' + index));
            let wide: Vec<u16> = root.encode_utf16().chain([0]).collect();
            let kind = unsafe { GetDriveTypeW(wide.as_ptr()) };
            matches!(kind, DRIVE_REMOVABLE | DRIVE_FIXED | DRIVE_REMOTE).then(|| MountedVolume {
                root: PathBuf::from(root),
                slow: kind == DRIVE_REMOTE,
            })
        })
        .collect()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    static LOSES_LETTERS: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

    pub(super) fn loses_letters_here(path: &Path) -> bool {
        let path = crate::host_fs::exact_path(path);
        let drives = crate::session::lock_table(&LOSES_LETTERS);
        drives
            .iter()
            .any(|drive| path.starts_with(crate::host_fs::exact_path(drive)))
    }

    /// Treat `drive`, a temporary folder of one test, as mounted without the
    /// letters outside ASCII while `run` runs.
    pub(crate) fn on_a_drive_that_loses_letters<T>(drive: &Path, run: impl FnOnce() -> T) -> T {
        crate::session::lock_table(&LOSES_LETTERS).push(drive.to_path_buf());
        let result = run();
        crate::session::lock_table(&LOSES_LETTERS).retain(|at| at != drive);
        result
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_fat_drive_keeps_every_letter_only_with_utf8() {
        let lost = |mount: &str| parse_mountinfo(mount)[0].loses_letters();
        let fat = |options: &str| {
            lost(&format!(
                "28 25 8:1 / /mnt/usb rw,relatime shared:9 - vfat /dev/sdb1 {options}"
            ))
        };
        assert!(fat(
            "rw,fmask=0022,codepage=437,iocharset=iso8859-1,shortname=mixed"
        ));
        assert!(fat("rw,codepage=437,iocharset=ascii,shortname=mixed"));
        assert!(!fat(
            "rw,iocharset=ascii,shortname=mixed,utf8,flush,errors=remount-ro"
        ));
        assert!(!fat("rw,codepage=437,iocharset=utf8,shortname=mixed"));
        for other in ["ext4", "exfat", "ntfs3", "fuseblk"] {
            assert!(!lost(&format!(
                "28 25 8:1 / /mnt rw - {other} /dev/sdb1 rw"
            )));
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn mount_fields_unescape_octal() {
        assert_eq!(unescape_mount_field(r"/media/a\040b"), "/media/a b");
        assert_eq!(unescape_mount_field(r"/x\134y"), r"/x\y");
        assert_eq!(unescape_mount_field(r"/trailing\04"), r"/trailing\04");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn drives_and_shares_are_told_from_the_kernels_own_mounts() {
        let mounts = parse_mountinfo(
            "25 1 259:2 / / rw - ext4 /dev/nvme0n1p2 rw\n\
             26 25 0:23 / /proc rw - proc proc rw\n\
             27 25 0:24 / /run/user/1000 rw - tmpfs tmpfs rw\n\
             28 25 8:1 / /media/ana/HD\\040A rw - fuseblk /dev/sda1 rw\n\
             29 25 0:50 / /mnt/nas rw - cifs //nas/b rw\n\
             30 25 0:51 / /home/ana/Drive rw - fuse.rclone gdrive: rw\n\
             31 25 0:52 / /home/ana/upriv-unlocked/Notes rw - fuse.upriv upriv rw\n\
             32 25 0:53 / /mnt/auto rw - autofs systemd-1 rw\n\
             33 25 7:1 / /snap/core/1 ro - squashfs /dev/loop1 ro\n",
        );
        let volume = |root: &str, slow: bool| MountedVolume {
            root: root.into(),
            slow,
        };
        assert_eq!(
            linux_volumes(&mounts),
            [
                volume("/", false),
                volume("/media/ana/HD A", false),
                volume("/mnt/nas", true),
                volume("/home/ana/Drive", true),
            ]
        );
    }

    #[test]
    fn this_computer_has_a_drive() {
        if cfg!(any(target_os = "linux", target_os = "macos", windows)) {
            // A container may show no drive but its overlay root.
            for volume in mounted_volumes() {
                assert!(volume.root.is_absolute());
            }
        }
    }
}
