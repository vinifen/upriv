//! Overwrite + fsync + unlink (SDD §2.10). SSD/flash is best-effort.
//!
//! [`secure_wipe_path`] removes a path the app owns (a vault file, a cached
//! preview). A file there is overwritten even when it has a second name, so a
//! preview with a hard link loses its bytes too. A plaintext folder other apps
//! can write uses `plain::sweep`, which does not overwrite through a link.
//!
//! Work that overwrites many files makes them durable together
//! ([`make_durable`], in batches of [`BATCH_FILES`] files or [`BATCH_BYTES`]):
//! the plain-text sweep, the delete engine (`vault::erase`), and a save that
//! replaced header or index files ([`PreviousCopies`]).

use crate::host_fs as fs;
#[allow(unused_imports)]
use crate::host_fs::HostFsQuery;
use std::io::{self, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use rand::RngCore;

use crate::config::vault_config::VaultWipePattern;
use crate::error::{Result, UprivError};
use crate::paths::{open_nofollow, NofollowMode};

/// Bytes overwritten between flushes to disk. One flush at the end of a large
/// file would hold a stop for minutes.
const OVERWRITE_SYNC_BYTES: u64 = 64 * 1024 * 1024;

/// Overwritten files a batch holds before they are made durable together,
/// and their bytes. Bounds the open descriptors and how long a stop waits.
pub(crate) const BATCH_FILES: usize = 256;
pub(crate) const BATCH_BYTES: u64 = 64 * 1024 * 1024;

/// What an overwrite asks between its writes whether to end early, and
/// tells how many bytes it wrote.
pub(crate) trait OverwriteWatch {
    /// True once the overwrite must end where it is: the rest of the file is
    /// left as it is.
    fn halted(&self) -> bool;

    /// `bytes` more were written, in any pass.
    fn wrote(&self, _bytes: u64) {}
}

/// One flag: a stop.
impl OverwriteWatch for AtomicBool {
    fn halted(&self) -> bool {
        self.load(Ordering::Relaxed)
    }
}

#[derive(Debug, Clone, Copy)]
pub struct WipeOptions {
    pub passes: u32,
    pub pattern: VaultWipePattern,
}

impl WipeOptions {
    pub fn from_vault_config(config: &crate::config::VaultConfig) -> Self {
        Self::from_security(&config.security)
    }

    /// The vault's own settings, or the defaults when its config cannot be read.
    pub fn for_vault_dir(vault_dir: &Path) -> Self {
        match crate::config::load_vault_config(vault_dir) {
            Ok(config) => Self::from_vault_config(&config),
            Err(_) => Self::default(),
        }
    }

    fn from_security(security: &crate::config::vault_config::VaultSecuritySection) -> Self {
        Self {
            passes: security.wipe_passes.max(1),
            pattern: security.wipe_pattern,
        }
    }
}

/// The settings a vault's `[security]` has before anyone changes them.
impl Default for WipeOptions {
    fn default() -> Self {
        Self::from_security(&Default::default())
    }
}

/// What a save does with the header or index file it puts new bytes in place
/// of, by the vault's Overwriting mode: an old index file still names the
/// files deleted since, and an old header still opens the keys with the
/// password.
#[derive(Debug, Clone, Copy)]
pub(crate) enum PreviousCopies {
    /// Its bytes stay where they were: Don't overwrite, or a write that
    /// erases nothing (a rebuild, a store being made).
    Keep,
    /// The part of it that opens what it held is overwritten once the new
    /// file is surely in place ([`erase_replaced`]).
    Erase(WipeOptions),
}

impl PreviousCopies {
    /// Write `bytes` to `path` atomically, as one write of a save. In
    /// [`Self::Erase`] the file it replaces comes back for [`Self::settle`].
    pub(crate) fn write(
        self,
        path: &Path,
        bytes: &[u8],
    ) -> std::result::Result<Vec<crate::paths::Replaced>, crate::paths::AtomicWriteError> {
        match self {
            Self::Keep => {
                crate::paths::write_bytes_atomic_reporting(path, bytes).map(|()| Vec::new())
            }
            Self::Erase(_) => crate::paths::write_bytes_atomic_keeping(path, bytes),
        }
    }

    /// After the writes of one save of the store at `store_dir`, those that
    /// failed too: erase what they replaced ([`erase_replaced`]), unless
    /// `unflushed` of them put their file in place without the folder flush
    /// that proves it, when a power cut could still bring an old name back.
    /// Then nothing is erased, and the log says so. A write that put nothing
    /// in place replaced nothing and does not count.
    pub(crate) fn settle(
        self,
        store_dir: &Path,
        replaced: Vec<(crate::paths::Replaced, CopyPart)>,
        unflushed: usize,
    ) {
        let Self::Erase(opts) = self else {
            return;
        };
        if unflushed == 0 {
            erase_replaced(store_dir, replaced, &opts);
        } else {
            log_copy_kept(store_dir, replaced.len() + unflushed);
        }
    }

    /// A write that is a save on its own, such as a twin written again at an
    /// unlock: [`Self::write`], then [`Self::settle`] of `part` of the file it
    /// replaced.
    pub(crate) fn write_alone(
        self,
        store_dir: &Path,
        path: &Path,
        bytes: &[u8],
        part: CopyPart,
    ) -> Result<()> {
        match self.write(path, bytes) {
            Ok(replaced) => {
                let replaced = replaced.into_iter().map(|one| (one, part)).collect();
                self.settle(store_dir, replaced, 0);
                Ok(())
            }
            Err(crate::paths::AtomicWriteError::Unflushed(error)) => {
                self.settle(store_dir, Vec::new(), 1);
                Err(error)
            }
            Err(crate::paths::AtomicWriteError::NotWritten(error)) => Err(error),
        }
    }
}

/// What of a replaced header or index file a save overwrites.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CopyPart {
    /// Its first bytes: an index file's nonce and synthetic IV lie in its
    /// first 4096 bytes, and it does not decrypt without them.
    Head(u64),
    /// All of it: a header file is a few KB.
    Whole,
}

/// Overwrite the part `part` of each file a save replaced with `opts`, make
/// them durable together, then let them go: a handle closes, an aside file
/// loses its name. Each new file is surely on the disk before this runs. A
/// file that cannot be erased stays as it is, and the log says
/// `vault_copy_kept`. An aside file that stays, erased or not, is erased by
/// the next save of its file.
fn erase_replaced(
    store_dir: &Path,
    replaced: Vec<(crate::paths::Replaced, CopyPart)>,
    opts: &WipeOptions,
) {
    if replaced.is_empty() {
        return;
    }
    let mut kept = 0usize;
    let mut written: Vec<(fs::File, Option<std::path::PathBuf>)> = Vec::new();
    for (one, part) in replaced {
        let (mut file, aside) = match one {
            crate::paths::Replaced::Handle(file) => (file, None),
            crate::paths::Replaced::Aside(path) => {
                match open_nofollow(&path, NofollowMode::ReadWrite) {
                    Ok(file) => (file, Some(path)),
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {
                        crate::paths::aside_gone(&path);
                        continue;
                    }
                    Err(_) => {
                        kept += 1;
                        continue;
                    }
                }
            }
        };
        // A `Handle` has already lost its directory entry to the atomic rename
        // (normal `nlink == 0`), while an `Aside` still has its aside name
        // (normal `nlink == 1`). Any extra link means another path shares this
        // inode: never overwrite in place, only drop our handle / unlink aside.
        let other_links = match file.link_count() {
            Ok(Some(n)) => {
                if aside.is_some() {
                    n > 1
                } else {
                    n > 0
                }
            }
            Ok(None) => false,
            Err(_) => {
                kept += 1;
                continue;
            }
        };
        if other_links {
            drop(file);
            if let Some(aside) = aside {
                if fs::remove_file(&aside).is_ok() {
                    crate::paths::aside_gone(&aside);
                }
            }
            continue;
        }
        let erased = file.metadata().and_then(|meta| {
            let end = match part {
                CopyPart::Head(head) => head.min(meta.len()),
                CopyPart::Whole => meta.len(),
            };
            overwrite_contents_unflushed(&mut file, &[(0, end)], opts, &AtomicBool::new(false))
        });
        match erased {
            Ok(()) => written.push((file, aside)),
            Err(_) => kept += 1,
        }
    }
    let local: Vec<&std::fs::File> = written
        .iter()
        .filter_map(|(file, _)| file.as_local())
        .collect();
    let durable = make_durable(&local).is_ok()
        && written
            .iter()
            .filter(|(file, _)| file.as_local().is_none())
            .all(|(file, _)| file.sync_all().is_ok());
    if durable {
        for (file, aside) in written {
            drop(file);
            if let Some(aside) = aside {
                if fs::remove_file(&aside).is_ok() {
                    crate::paths::aside_gone(&aside);
                }
            }
        }
    } else {
        kept += written.len();
    }
    log_copy_kept(store_dir, kept);
}

/// `count` header or index files a save of the store at `store_dir`
/// replaced keep their bytes: the folder of the new file did not flush, or
/// the erase failed. Nothing is logged for none.
fn log_copy_kept(store_dir: &Path, count: usize) {
    if count == 0 {
        return;
    }
    let id = store_dir
        .parent()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str())
        .unwrap_or("");
    let count = count.to_string();
    crate::logging::log_event(
        crate::logging::LogLevel::Warn,
        "vault_copy_kept",
        &[("id", id), ("count", count.as_str())],
    );
}

/// Depth-first overwrite of a file or directory. Refuses to follow symlinks.
pub fn secure_wipe_path(path: &Path, opts: &WipeOptions) -> Result<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    if meta.file_type().is_symlink() {
        fs::remove_file(path)?;
        return Ok(());
    }
    if meta.host_is_file() {
        wipe_file_then_unlink(path, opts)?;
        return Ok(());
    }
    if meta.host_is_dir() {
        let mut children: Vec<_> = fs::read_dir(path)?.filter_map(|e| e.ok()).collect();
        children.sort_by_key(|e| std::cmp::Reverse(e.path().as_os_str().to_os_string()));
        for child in children {
            secure_wipe_path(&child.path(), opts)?;
        }
        fs::remove_dir(path)?;
        if let Some(parent) = path.parent() {
            let _ = fs::File::open(parent).and_then(|f| f.sync_all());
        }
        return Ok(());
    }
    Err(UprivError::VaultStoreInvalid {
        path: path.to_path_buf(),
        detail: "refusing to wipe special file".into(),
    })
}

/// Overwrite one regular file, then remove its name. The open does not follow
/// a link swapped in after the caller looked at the path.
pub(crate) fn wipe_file_then_unlink(path: &Path, opts: &WipeOptions) -> io::Result<()> {
    wipe_file_then_unlink_until(path, opts, &AtomicBool::new(false))
}

/// [`wipe_file_then_unlink`]; once `stop` is set the rest of the file is left
/// as it is and its name still goes.
pub(crate) fn wipe_file_then_unlink_until(
    path: &Path,
    opts: &WipeOptions,
    stop: &AtomicBool,
) -> io::Result<()> {
    let mut file = open_nofollow(path, NofollowMode::ReadWrite)?;
    if !file.has_other_links()? {
        let len = file.metadata()?.len();
        overwrite_contents(&mut file, len, opts, stop)?;
    }
    drop(file);
    match fs::remove_file(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// A file the wipe can rewrite in place and flush.
pub(crate) trait Overwrite: Write + Seek {
    fn flush_to_disk(&self) -> io::Result<()>;
}

impl Overwrite for std::fs::File {
    fn flush_to_disk(&self) -> io::Result<()> {
        self.sync_all()
    }
}

impl Overwrite for fs::File {
    fn flush_to_disk(&self) -> io::Result<()> {
        self.sync_all()
    }
}

/// Write `opts.pattern` over the first `len` bytes, `opts.passes` times, and
/// flush after each pass and every [`OVERWRITE_SYNC_BYTES`]. Once `watch` is
/// halted the rest of the file is left as it is.
pub(crate) fn overwrite_contents(
    file: &mut impl Overwrite,
    len: u64,
    opts: &WipeOptions,
    watch: &impl OverwriteWatch,
) -> io::Result<()> {
    overwrite_passes(file, &[(0, len)], opts, watch, true)
}

/// Write `opts.pattern` over each `(offset, len)` of `ranges` without the
/// flush to disk that ends the last pass, for a caller that makes many
/// overwritten files durable at once. The file must reach the disk before
/// its name goes. An early end ([`OverwriteWatch::halted`]) returns `Ok`.
pub(crate) fn overwrite_contents_unflushed(
    file: &mut impl Overwrite,
    ranges: &[(u64, u64)],
    opts: &WipeOptions,
    watch: &impl OverwriteWatch,
) -> io::Result<()> {
    overwrite_passes(file, ranges, opts, watch, false)
}

/// Each pass covers every range before the next pass starts, so a file with
/// many ranges is flushed once per pass, not once per range.
fn overwrite_passes(
    file: &mut impl Overwrite,
    ranges: &[(u64, u64)],
    opts: &WipeOptions,
    watch: &impl OverwriteWatch,
    flush_last: bool,
) -> io::Result<()> {
    if ranges.iter().all(|&(_, len)| len == 0) {
        return Ok(());
    }
    let mut buf = vec![0u8; 64 * 1024];
    let passes = opts.passes.max(1);
    for pass in 1..=passes {
        let mut unsynced = 0u64;
        for &(start, len) in ranges {
            file.seek(SeekFrom::Start(start))?;
            let mut remaining = len;
            while remaining > 0 {
                if watch.halted() {
                    return Ok(());
                }
                let n = remaining.min(buf.len() as u64) as usize;
                fill_pattern(&mut buf[..n], opts.pattern);
                file.write_all(&buf[..n])?;
                watch.wrote(n as u64);
                remaining -= n as u64;
                unsynced += n as u64;
                if unsynced >= OVERWRITE_SYNC_BYTES {
                    file.flush()?;
                    file.flush_to_disk()?;
                    unsynced = 0;
                }
            }
        }
        file.flush()?;
        // Each pass reaches the disk before the next writes over it.
        if pass < passes || flush_last {
            file.flush_to_disk()?;
        }
    }
    Ok(())
}

/// Every file's overwrite on the disk, with one flush of the drive's cache
/// for all of them. One file is a plain flush of that file. Nothing else
/// the file system holds unwritten goes out with them: plain text an open
/// just wrote would hold the batch, and a close hurried meanwhile, until a
/// slow drive took all of it. The files are on one device.
#[cfg(target_os = "linux")]
pub(crate) fn make_durable(files: &[&std::fs::File]) -> io::Result<()> {
    match files {
        [] => Ok(()),
        [only] => only.sync_all(),
        [.., last] => {
            files.iter().try_for_each(|file| write_out(file))?;
            last.sync_data()
        }
    }
}

/// Send `file`'s bytes to the drive and wait for them, without a flush of
/// the drive's cache. A file system that cannot do that flushes the file.
#[cfg(target_os = "linux")]
fn write_out(file: &std::fs::File) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let flags = libc::SYNC_FILE_RANGE_WAIT_BEFORE
        | libc::SYNC_FILE_RANGE_WRITE
        | libc::SYNC_FILE_RANGE_WAIT_AFTER;
    // SAFETY: the descriptor is open for the life of `file`, and the call
    // reads no memory of this process. A length of 0 runs to the end.
    match check(unsafe { libc::sync_file_range(file.as_raw_fd(), 0, 0, flags) }) {
        Err(error)
            if matches!(
                error.raw_os_error(),
                Some(libc::ENOSYS | libc::EINVAL | libc::EOPNOTSUPP)
            ) =>
        {
            file.sync_data()
        }
        other => other,
    }
}

/// Every file's overwrite on the disk, with one flush of the drive's cache
/// for all of them. One file is a plain flush of that file. The files are on
/// one file system.
#[cfg(target_os = "android")]
pub(crate) fn make_durable(files: &[&std::fs::File]) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    match files {
        [] => Ok(()),
        [only] => only.sync_all(),
        [first, .., last] => {
            // Writes back and waits for every dirty file on this
            // filesystem, these included.
            check(unsafe { libc::syncfs(first.as_raw_fd()) })?;
            // FAT and exFAT leave the drive's cache to an fsync.
            last.sync_data()
        }
    }
}

/// Every file's overwrite on the disk, with one flush of the drive's cache
/// for all of them. One file is a plain flush of that file. The files are on
/// one device.
#[cfg(target_vendor = "apple")]
pub(crate) fn make_durable(files: &[&std::fs::File]) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    match files {
        [] => Ok(()),
        [only] => only.sync_all(),
        [.., last] => {
            // `fsync` hands each file's bytes to the drive; one
            // `F_FULLFSYNC` then empties the drive's cache for all of them.
            for file in files {
                check(unsafe { libc::fsync(file.as_raw_fd()) })?;
            }
            check(unsafe { libc::fcntl(last.as_raw_fd(), libc::F_FULLFSYNC) })
        }
    }
}

/// Every file's overwrite on the disk, one flush per file: Windows, and any
/// other system with no flush that serves several files.
#[cfg(not(any(target_os = "linux", target_os = "android", target_vendor = "apple")))]
pub(crate) fn make_durable(files: &[&std::fs::File]) -> io::Result<()> {
    files.iter().try_for_each(|file| file.sync_all())
}

/// A libc return code as an `io::Result`: below zero is the call's error.
#[cfg(unix)]
pub(crate) fn check(rc: libc::c_int) -> io::Result<()> {
    if rc < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn fill_pattern(buf: &mut [u8], pattern: VaultWipePattern) {
    match pattern {
        VaultWipePattern::Zeros => buf.fill(0),
        VaultWipePattern::Random => rand::thread_rng().fill_bytes(buf),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[allow(unused_imports)]
    use crate::host_fs::HostFsQuery;

    fn zeros() -> WipeOptions {
        WipeOptions {
            passes: 1,
            pattern: VaultWipePattern::Zeros,
        }
    }

    #[test]
    fn a_stop_leaves_the_rest_of_the_file_and_still_removes_it() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("secret.bin");
        crate::host_fs::write(&path, b"plaintext-secret").unwrap();
        // An open descriptor still sees the bytes after the name is gone.
        let mut reader = std::fs::File::open(&path).unwrap();
        wipe_file_then_unlink_until(&path, &zeros(), &AtomicBool::new(true)).unwrap();
        assert!(!path.host_exists());
        let mut left = Vec::new();
        io::Read::read_to_end(&mut reader, &mut left).unwrap();
        assert_eq!(left, b"plaintext-secret");
    }

    /// A file in RAM that counts its flushes to disk.
    struct Counted {
        bytes: io::Cursor<Vec<u8>>,
        flushes: std::cell::Cell<u32>,
    }

    impl Counted {
        fn holding(bytes: &[u8]) -> Self {
            Self {
                bytes: io::Cursor::new(bytes.to_vec()),
                flushes: std::cell::Cell::new(0),
            }
        }
    }

    impl Write for Counted {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.bytes.write(buf)
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl Seek for Counted {
        fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
            self.bytes.seek(pos)
        }
    }

    impl Overwrite for Counted {
        fn flush_to_disk(&self) -> io::Result<()> {
            self.flushes.set(self.flushes.get() + 1);
            Ok(())
        }
    }

    const THREE_PASSES: WipeOptions = WipeOptions {
        passes: 3,
        pattern: VaultWipePattern::Zeros,
    };

    #[test]
    fn each_pass_reaches_the_disk_and_an_unflushed_overwrite_leaves_the_last_to_its_caller() {
        let mut flushed = Counted::holding(b"plaintext");
        overwrite_contents(&mut flushed, 9, &THREE_PASSES, &AtomicBool::new(false)).unwrap();
        assert_eq!(flushed.flushes.get(), 3);
        let mut unflushed = Counted::holding(b"plaintext");
        overwrite_contents_unflushed(
            &mut unflushed,
            &[(0, 9)],
            &THREE_PASSES,
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(unflushed.flushes.get(), 2);
        assert_eq!(unflushed.bytes.into_inner(), vec![0u8; 9]);
    }

    #[test]
    fn ranges_are_overwritten_alone_with_one_flush_per_pass() {
        /// Counts the bytes it hears of, and halts once told to.
        struct Watch {
            wrote: std::cell::Cell<u64>,
            halted: bool,
        }
        impl OverwriteWatch for Watch {
            fn halted(&self) -> bool {
                self.halted
            }
            fn wrote(&self, bytes: u64) {
                self.wrote.set(self.wrote.get() + bytes);
            }
        }
        let mut file = Counted::holding(b"abcdefghijkl");
        let watch = Watch {
            wrote: std::cell::Cell::new(0),
            halted: false,
        };
        overwrite_contents_unflushed(&mut file, &[(1, 2), (6, 3)], &THREE_PASSES, &watch).unwrap();
        assert_eq!(file.bytes.get_ref().as_slice(), b"a\0\0def\0\0\0jkl");
        assert_eq!(file.flushes.get(), 2, "one per pass but the last");
        assert_eq!(watch.wrote.get(), 3 * 5);

        let mut untouched = Counted::holding(b"abcdefghijkl");
        let halted = Watch {
            wrote: std::cell::Cell::new(0),
            halted: true,
        };
        overwrite_contents_unflushed(&mut untouched, &[(0, 12)], &THREE_PASSES, &halted).unwrap();
        assert_eq!(untouched.bytes.into_inner(), b"abcdefghijkl");
        assert_eq!(halted.wrote.get(), 0);
    }

    #[test]
    fn wipe_removes_file_after_overwrite() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("secret.bin");
        crate::host_fs::write(&path, b"plaintext-secret").unwrap();
        secure_wipe_path(&path, &zeros()).unwrap();
        assert!(!path.host_exists());
    }

    #[cfg(unix)]
    #[test]
    fn wipe_unlinks_a_symlink_and_leaves_its_target() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("target.txt");
        std::fs::write(&target, b"keep").unwrap();
        let link = tmp.path().join("link.txt");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        secure_wipe_path(&link, &zeros()).unwrap();
        assert!(std::fs::symlink_metadata(&link).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"keep");
    }

    #[test]
    fn wipe_unlinks_a_hardlink_without_overwriting_its_target() {
        let tmp = tempfile::tempdir().unwrap();
        let victim = tmp.path().join("victim.txt");
        std::fs::write(&victim, b"precious-user-data").unwrap();
        let link = tmp.path().join("planted.upriv-part");
        std::fs::hard_link(&victim, &link).unwrap();

        wipe_file_then_unlink(&link, &zeros()).unwrap();
        assert!(!link.exists());
        assert_eq!(std::fs::read(&victim).unwrap(), b"precious-user-data");
    }
}
