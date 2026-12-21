//! Zip envelope of a ciphertext `store/` tree (no zip password):
//! `README.md`, `config.toml`, and `store/`, in the vault folder of a package
//! (`super::package`): `<id>/` in a backup, `<stem>/<id>/` in an export. A
//! backup also holds `.upriv-meta/upriv-backup.json` beside that folder
//! (`super::backup_meta`), which an export of the vault does not.

use crate::host_fs::File;
use crate::host_fs::HostFsQuery;
use std::collections::{HashMap, HashSet};
use std::io::{Cursor, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use zeroize::{Zeroize, Zeroizing};
use zip::result::ZipError;
use zip::write::FileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::error::{Result, UprivError};
use crate::session::Job;

use super::backup_meta::{backup_meta_bytes, backup_meta_path, backup_written_in};
use super::carried_backups::{count_carried_backups, CarriedBackup, CARRIED_BACKUPS_DIR};
use super::embedded_settings::{store_zip_readme, ZIP_CONFIG_ENTRY, ZIP_README_ENTRY};
use super::package::Package;
use super::positions::{hash_index_file, read_bounded, read_valid, PositionsList};

use crate::paths::{POSITIONS_FILE_NAME, STORE_DIR_NAME};
use crate::store::{
    blob_file_id, parse_header_bytes, record_chain, slot_ranges, KdfCost, VaultHeader,
    DATA_DIR_NAME, HEADER_COPY_FILE_NAME, HEADER_DIR_NAME, HEADER_FILE_NAME, INDEX_COPY_FILE_NAME,
    INDEX_DIR_NAME, INDEX_FILE_NAME, META_DIR,
};

const ZIP_WRITE_BUFFER: usize = 256 * 1024;
/// Bytes an export or backup file writes between two steps of sending it to
/// the disk ([`PacedFile`]). One flush at the end of a large file would hold
/// its last step for minutes on a slow drive.
const PACED_WINDOW_BYTES: u64 = 64 * 1024 * 1024;
/// Bytes moved per read when a file goes into or out of a zip.
const ZIP_COPY_BUFFER: usize = 256 * 1024;
/// What [`SeekBufReader`] reads at a time. A scan of local headers reads at
/// most this much per entry, so a zip of large files is not read through.
const ZIP_READ_WINDOW: usize = 8 * 1024;
/// Bytes a backward seek keeps after its target, so the record read there
/// (an end-of-archive record is 22 bytes) does not run off the window.
const ZIP_READ_BACK_TAIL: usize = 64;

/// A store ZIP can patch headers in the pending bytes. Other exports flush
/// on seek so that readable files spend no extra time in memory.
struct ZipWindow<'a> {
    job: &'a Job,
    start: u64,
    pos: usize,
}

/// Batches small ZIP writes. Callers must flush explicitly before publishing.
/// Drop wipes the buffer without writing it.
///
/// Once a write, flush, or seek fails, every later one fails too. The zip
/// writer rewrites each finished entry's header in place: a rewrite that fails
/// after its seek leaves the file inside that header, and the next finish of
/// the entry, which the zip writer's drop runs, would take its size from there
/// and come out below zero.
pub(super) struct SeekBufWriter<'a, W: Write + Seek> {
    window: Option<ZipWindow<'a>>,
    inner: W,
    buf: Zeroizing<Box<[u8]>>,
    /// End of initialized data, including the tail beyond a header patch.
    len: usize,
    failed: bool,
}

pub(super) fn buffered_zip_file<W: Write + Seek>(file: W) -> SeekBufWriter<'static, W> {
    SeekBufWriter {
        window: None,
        inner: file,
        buf: Zeroizing::new(vec![0; ZIP_WRITE_BUFFER].into_boxed_slice()),
        len: 0,
        failed: false,
    }
}

/// The file a zip of `job` writes: [`buffered_zip_file`] over `file`, with
/// every write refused once the job is asked to stop. The stop sits beneath
/// the buffer, so the write it refuses fails the buffer, and with it every
/// later write, flush, and seek of the zip.
pub(super) fn job_zip_file<'a, W: Write + Seek + 'a>(
    job: &'a Job,
    file: W,
) -> SeekBufWriter<'a, impl Write + Seek + 'a> {
    buffered_zip_file(job.writer(file))
}

fn store_zip_file<'a, W: Write + Seek + 'a>(
    job: &'a Job,
    mut file: W,
) -> std::io::Result<SeekBufWriter<'a, impl Write + Seek + 'a>> {
    let start = file.stream_position()?;
    let mut writer = job_zip_file(job, file);
    writer.window = Some(ZipWindow { job, start, pos: 0 });
    Ok(writer)
}

impl<W: Write + Seek> SeekBufWriter<'_, W> {
    fn unless_failed<T>(
        &mut self,
        op: impl FnOnce(&mut Self) -> std::io::Result<T>,
    ) -> std::io::Result<T> {
        if self.failed {
            return Err(std::io::Error::other("an earlier write to this zip failed"));
        }
        // In-window operations never reach the underlying JobWriter.
        let result = if self.window.as_ref().is_some_and(|w| w.job.halted()) {
            Err(std::io::Error::other("job stopped"))
        } else {
            op(self)
        };
        if result
            .as_ref()
            .is_err_and(|error| error.kind() != ErrorKind::Interrupted)
        {
            self.failed = true;
            self.wipe_pending();
        }
        result
    }
}

/// An export or backup file that goes to the disk while it is written, one
/// [`PACED_WINDOW_BYTES`] window at a time, so the flush before its rename
/// stays short and a stop is never far behind one.
///
/// On Linux each window starts going out without a wait, after the window
/// before it is waited for: the disk writes while the next window is made, and
/// at most two windows wait in RAM. Elsewhere each window is flushed. Neither
/// reaches the drive's own cache: the export's install flushes the whole file
/// (`sync_file_durable`) before it renames it. A failed send fails the file,
/// and is never tried again.
pub(super) struct PacedFile {
    file: File,
    /// [`PACED_WINDOW_BYTES`], smaller in a test.
    window: u64,
    unsent: u64,
    /// Where the bytes already sent to the disk end.
    #[cfg(target_os = "linux")]
    sent_to: u64,
    /// This file takes ranges ([`send_range`]); one that does not is flushed.
    #[cfg(target_os = "linux")]
    ranges: bool,
}

impl PacedFile {
    pub(super) fn new(file: File) -> Self {
        Self {
            file,
            window: PACED_WINDOW_BYTES,
            unsent: 0,
            #[cfg(target_os = "linux")]
            sent_to: 0,
            #[cfg(target_os = "linux")]
            ranges: true,
        }
    }

    pub(super) fn into_file(self) -> File {
        self.file
    }

    #[cfg(target_os = "linux")]
    fn send_window(&mut self) -> std::io::Result<()> {
        if self.ranges {
            let end = self.file.stream_position()?.max(self.sent_to);
            match send_range(&self.file, self.sent_to, end) {
                Ok(()) => {
                    self.sent_to = end;
                    return Ok(());
                }
                Err(error) if range_unsupported(&error) => self.ranges = false,
                Err(error) => return Err(error),
            }
        }
        self.file.sync_data()
    }

    #[cfg(not(target_os = "linux"))]
    fn send_window(&mut self) -> std::io::Result<()> {
        self.file.sync_data()
    }
}

/// Wait until `..from` of `file` is written, writing what is still dirty
/// there (a header rewritten in place), then start `from..to` without a wait.
#[cfg(target_os = "linux")]
fn send_range(file: &File, from: u64, to: u64) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;
    let range = |offset: u64, len: u64, flags: libc::c_uint| {
        let (Ok(offset), Ok(len)) = (
            libc::off64_t::try_from(offset),
            libc::off64_t::try_from(len),
        ) else {
            return Err(std::io::Error::from(ErrorKind::InvalidInput));
        };
        // SAFETY: the descriptor stays open for the life of `file`, and the
        // call reads no memory of this process.
        match unsafe { libc::sync_file_range(file.as_raw_fd(), offset, len, flags) } {
            0 => Ok(()),
            _ => Err(std::io::Error::last_os_error()),
        }
    };
    if from > 0 {
        range(
            0,
            from,
            libc::SYNC_FILE_RANGE_WAIT_BEFORE
                | libc::SYNC_FILE_RANGE_WRITE
                | libc::SYNC_FILE_RANGE_WAIT_AFTER,
        )?;
    }
    if to > from {
        range(from, to - from, libc::SYNC_FILE_RANGE_WRITE)?;
    }
    Ok(())
}

/// A file system or descriptor that cannot send a range: it is flushed.
#[cfg(target_os = "linux")]
fn range_unsupported(error: &std::io::Error) -> bool {
    matches!(
        error.raw_os_error(),
        Some(libc::ENOSYS | libc::EINVAL | libc::ESPIPE | libc::EOPNOTSUPP)
    )
}

fn retry_interrupted<T>(mut operation: impl FnMut() -> std::io::Result<T>) -> std::io::Result<T> {
    loop {
        match operation() {
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            result => return result,
        }
    }
}

impl Write for PacedFile {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let written = self.file.write(buf)?;
        self.unsent += written as u64;
        if self.unsent >= self.window {
            // The write already succeeded. Retrying it would duplicate bytes.
            retry_interrupted(|| self.send_window())?;
            self.unsent = 0;
        }
        Ok(written)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}

impl Seek for PacedFile {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.file.seek(pos)
    }
}

impl<W: Write + Seek> SeekBufWriter<'_, W> {
    fn wipe_pending(&mut self) {
        self.buf[..self.len].zeroize();
        self.len = 0;
    }

    fn write_out(&mut self) -> std::io::Result<()> {
        if self.len == 0 {
            return Ok(());
        }
        let len = self.len;
        let written = self.inner.write_all(&self.buf[..len]);
        self.wipe_pending();
        written?;
        if let Some(window) = &mut self.window {
            window.start += window.pos as u64;
            let restore = window.pos != len;
            window.pos = 0;
            // A flush in the middle of a patch must preserve the logical cursor.
            if restore {
                retry_interrupted(|| self.inner.seek(SeekFrom::Start(window.start)))?;
            }
        }
        Ok(())
    }
}

impl<W: Write + Seek> Write for SeekBufWriter<'_, W> {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.unless_failed(|this| {
            let mut pos = this.len;
            if let Some(window) = &this.window {
                pos = window.pos;
                (window.start + pos as u64)
                    .checked_add(data.len() as u64)
                    .ok_or_else(|| {
                        std::io::Error::new(ErrorKind::InvalidInput, "ZIP offset overflow")
                    })?;
            }
            if data.len() >= ZIP_WRITE_BUFFER || data.len() > ZIP_WRITE_BUFFER - pos {
                this.write_out()?;
                pos = 0;
            }
            if data.len() >= ZIP_WRITE_BUFFER {
                this.inner.write_all(data)?;
                if let Some(window) = &mut this.window {
                    window.start += data.len() as u64;
                }
            } else {
                let end = pos + data.len();
                this.buf[pos..end].copy_from_slice(data);
                this.len = this.len.max(end);
                if let Some(window) = &mut this.window {
                    window.pos = end;
                }
            }
            Ok(data.len())
        })
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.unless_failed(|this| {
            this.write_out()?;
            this.inner.flush()
        })
    }
}

impl<W: Write + Seek> Seek for SeekBufWriter<'_, W> {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.unless_failed(|this| {
            if let Some(window) = &mut this.window {
                let target = match pos {
                    SeekFrom::Start(at) => Some(at),
                    SeekFrom::Current(delta) => {
                        (window.start + window.pos as u64).checked_add_signed(delta)
                    }
                    SeekFrom::End(_) => None,
                };
                if let Some(at) = target {
                    if at >= window.start && at - window.start <= this.len as u64 {
                        window.pos = (at - window.start) as usize;
                        return Ok(at);
                    }
                }
            }
            this.write_out()?;
            let at = retry_interrupted(|| this.inner.seek(pos))?;
            if let Some(window) = &mut this.window {
                window.start = at;
            }
            Ok(at)
        })
    }
}

/// Buffered reads that keep their window when a seek lands inside it.
///
/// The zip reader seeks, then reads two or four bytes at a time, for every
/// entry it opens, and looks for the end of the archive one byte at a time,
/// backward. On a plain file each of those reads is a call, and on a
/// storage-access file a round trip. Here entries next to each other share one
/// read, a seek just before the window reads the window that ends a little
/// past its target, and a read at least as large as the window goes straight
/// to the file.
pub(super) struct SeekBufReader<R: Read + Seek> {
    inner: R,
    buf: Box<[u8]>,
    /// Offset of `buf[0]` in `inner`. `inner` itself sits at `start + filled`.
    start: u64,
    filled: usize,
    pos: usize,
}

/// Buffered reads of `inner`, starting where it is now.
pub(super) fn buffered_zip_reader<R: Read + Seek>(
    mut inner: R,
) -> std::io::Result<SeekBufReader<R>> {
    let start = inner.stream_position()?;
    Ok(SeekBufReader {
        inner,
        buf: vec![0; ZIP_READ_WINDOW].into_boxed_slice(),
        start,
        filled: 0,
        pos: 0,
    })
}

impl<R: Read + Seek> SeekBufReader<R> {
    /// An empty window at `at`, where `inner` now sits.
    fn empty_at(&mut self, at: u64) {
        self.start = at;
        self.filled = 0;
        self.pos = 0;
    }

    /// Read the window that ends [`ZIP_READ_BACK_TAIL`] bytes past `target`
    /// and point at `target`. False when a short read left `target` outside
    /// it. On false or an error, `inner` sits where the window says.
    fn fill_before(&mut self, target: u64) -> std::io::Result<bool> {
        let from = target.saturating_sub((self.buf.len() - ZIP_READ_BACK_TAIL) as u64);
        self.inner.seek(SeekFrom::Start(from))?;
        self.empty_at(from);
        self.filled = self.inner.read(&mut self.buf)?;
        if target - from > self.filled as u64 {
            return Ok(false);
        }
        self.pos = (target - from) as usize;
        Ok(true)
    }
}

impl<R: Read + Seek> Read for SeekBufReader<R> {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        if self.pos == self.filled {
            self.empty_at(self.start + self.filled as u64);
            if out.len() >= self.buf.len() {
                let read = self.inner.read(out)?;
                self.start += read as u64;
                return Ok(read);
            }
            self.filled = self.inner.read(&mut self.buf)?;
        }
        let n = out.len().min(self.filled - self.pos);
        out[..n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

impl<R: Read + Seek> Seek for SeekBufReader<R> {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        let target = match to {
            SeekFrom::Start(offset) => offset,
            SeekFrom::Current(delta) => (self.start + self.pos as u64)
                .checked_add_signed(delta)
                .ok_or_else(|| {
                    std::io::Error::new(ErrorKind::InvalidInput, "seek outside the file")
                })?,
            SeekFrom::End(_) => {
                let at = self.inner.seek(to)?;
                self.empty_at(at);
                return Ok(at);
            }
        };
        if target >= self.start && target - self.start <= self.filled as u64 {
            self.pos = (target - self.start) as usize;
            return Ok(target);
        }
        // Reading ahead of a backward step is only a shortcut: when it fails,
        // the seek below still runs.
        let just_before = target < self.start && self.start - target <= self.buf.len() as u64;
        if just_before && matches!(self.fill_before(target), Ok(true)) {
            return Ok(target);
        }
        let at = self.inner.seek(SeekFrom::Start(target))?;
        self.empty_at(at);
        Ok(at)
    }
}

/// `std::io::copy` through `buf`, one read per `buf.len()` bytes rather than
/// its 8 KiB.
fn copy_through(
    reader: &mut impl Read,
    writer: &mut impl Write,
    buf: &mut [u8],
) -> std::io::Result<u64> {
    let mut copied = 0u64;
    loop {
        let read = match reader.read(buf) {
            Ok(0) => return Ok(copied),
            Ok(read) => read,
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        writer.write_all(&buf[..read])?;
        copied += read as u64;
    }
}

pub(super) fn zip_err(path: &Path, error: impl std::fmt::Display) -> UprivError {
    UprivError::VaultStoreInvalid {
        path: path.to_path_buf(),
        detail: error.to_string(),
    }
}

/// What one read tells of a file that may be a backup: `Ok(Some(_))` for a
/// backup, `Ok(None)` for a file that reads and holds none, and `Err` for a
/// read that failed, which says nothing of what the file holds: an I/O
/// error, or [`UprivError::FileTooNew`] for a backup a newer Upriv wrote,
/// which this one does not read.
pub(crate) type BackupRead<T> = Result<Option<T>>;

/// `Ok(None)` when `error` tells what is at the path: no regular file (gone,
/// a symlink at its final component, a folder), or bytes that are no zip or
/// are cut short. Any other error is a read that failed, and comes back.
fn holds_no_backup<T>(error: std::io::Error) -> BackupRead<T> {
    match error.kind() {
        ErrorKind::NotFound
        | ErrorKind::InvalidInput
        | ErrorKind::InvalidData
        | ErrorKind::UnexpectedEof => Ok(None),
        _ => Err(error.into()),
    }
}

/// [`holds_no_backup`] for an error of the zip crate: one that is no I/O
/// error says the bytes are no zip Upriv reads, or lack the entry asked for.
fn zip_holds_no_backup<T>(error: ZipError) -> BackupRead<T> {
    match error {
        ZipError::Io(error) => holds_no_backup(error),
        _ => Ok(None),
    }
}

/// A backup zip, opened: its archive, its envelope, and when it was written.
pub(super) struct OpenedBackup {
    pub(super) archive: ZipArchive<SeekBufReader<File>>,
    pub(super) envelope: StoreEnvelope,
    /// UTC `YYYYMMDDHHmmss`, from its `upriv-backup.json`.
    pub(super) written: String,
}

/// Open the file at `path` as a backup: a regular file (a symlink at its
/// final component is none) that holds a store ([`StoreEnvelope`]) and a
/// `upriv-backup.json` beside its vault folder that reads
/// (`super::backup_meta`). Reads the central directory and that one small
/// entry, buffered: one zip of a large vault is a few reads, not a seek per
/// entry.
pub(super) fn open_backup(path: &Path) -> BackupRead<OpenedBackup> {
    let file = match crate::paths::open_nofollow(path, crate::paths::NofollowMode::Read) {
        Ok(file) => file,
        Err(error) => return holds_no_backup(error),
    };
    let mut archive = match ZipArchive::new(buffered_zip_reader(file)?) {
        Ok(archive) => archive,
        Err(error) => return zip_holds_no_backup(error),
    };
    let Some(envelope) = StoreEnvelope::find(&archive) else {
        return Ok(None);
    };
    let written = backup_written_in(&mut archive, envelope.package())?;
    Ok(written.map(|written| OpenedBackup {
        archive,
        envelope,
        written,
    }))
}

/// When the backup zip at `path` was written, from its `upriv-backup.json`
/// ([`open_backup`]).
pub(crate) fn backup_written(path: &Path) -> BackupRead<String> {
    Ok(open_backup(path)?.map(|opened| opened.written))
}

/// The entry `name` of `archive`, whole: `Ok(None)` when the archive does not
/// hold it, it holds more than `max` bytes, or its bytes are cut short.
pub(super) fn try_read_small_zip_entry<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    name: &str,
    max: u64,
) -> BackupRead<Vec<u8>> {
    let entry = match archive.by_name(name) {
        Ok(entry) => entry,
        Err(error) => return zip_holds_no_backup(error),
    };
    if entry.size() > max {
        return Ok(None);
    }
    let mut bytes = Vec::with_capacity(entry.size() as usize);
    if let Err(error) = entry.take(max + 1).read_to_end(&mut bytes) {
        return holds_no_backup(error);
    }
    Ok((bytes.len() as u64 <= max).then_some(bytes))
}

/// The entry `name` of `archive`, whole, when it reads and holds at most
/// `max` bytes ([`try_read_small_zip_entry`]).
pub(super) fn read_small_zip_entry<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    name: &str,
    max: u64,
) -> Option<Vec<u8>> {
    try_read_small_zip_entry(archive, name, max).ok().flatten()
}

/// The byte ranges of the backup zip at `path` that open its data, for a
/// delete that holds no key, as `(offset, len)` sorted by offset: every entry
/// under `store/header/` and `store/index/` of its envelope, its positions
/// list, and `config.toml` (it holds the vault name and preferences), whole; and each
/// entry under `store/data/` by the slot rule with the zip's own positions list
/// (`store::slot_ranges`): its key copy, the block at the start of every
/// slot, every record its footers chain, and every byte outside the slots.
/// A data entry that is not Stored, that the list does not place, or whose
/// last bytes are not a footer that reads, goes whole. A backup zip is
/// Stored, so an entry's data on disk is its bytes, and a range never runs
/// past them into the next entry's header.
///
/// Reads the central directory, each entry's local header, the positions
/// list, the index entry it names (for its hash), and the footers of each
/// data entry. `None` when the zip does not read, holds no store, or its
/// list is missing, does not read, or was written for another index: then
/// only the whole overwrite is sure.
pub(crate) fn store_zip_ranges(path: &Path) -> Option<Vec<(u64, u64)>> {
    store_zip_ranges_with_ram(path, crate::sys_memory::mem_available_bytes())
}

fn store_zip_ranges_with_ram(path: &Path, available: Option<u64>) -> Option<Vec<(u64, u64)>> {
    let file = crate::paths::open_nofollow(path, crate::paths::NofollowMode::Read).ok()?;
    let mut archive = ZipArchive::new(buffered_zip_reader(file).ok()?).ok()?;
    let envelope = StoreEnvelope::find(&archive)?;
    let list = zip_positions(&mut archive, &envelope, available)?;
    let header = format!("{STORE_DIR_NAME}/{HEADER_DIR_NAME}/");
    let index = format!("{STORE_DIR_NAME}/{INDEX_DIR_NAME}/");
    let data = format!("{STORE_DIR_NAME}/{DATA_DIR_NAME}/");
    let positions = format!("{STORE_DIR_NAME}/{POSITIONS_FILE_NAME}");
    let mut ranges = Vec::new();
    // Each blob the list places: where its data starts, its length, its runs.
    let mut placed = Vec::new();
    for at in 0..archive.len() {
        let entry = archive.by_index_raw(at).ok()?;
        if entry.is_dir() {
            continue;
        }
        let member = entry.name().replace('\\', "/");
        let Some(name) = envelope.inside(&member) else {
            continue;
        };
        let whole = (entry.data_start(), entry.compressed_size());
        if name.starts_with(&header)
            || name.starts_with(&index)
            || name == positions
            || name == ZIP_CONFIG_ENTRY
        {
            ranges.push(whole);
        } else if let Some(blob) = name.strip_prefix(&data) {
            let runs = blob_file_id(Path::new(blob))
                .filter(|_| entry.compression() == CompressionMethod::Stored)
                .and_then(|file_id| list.runs_of(file_id));
            match runs {
                Some(runs) => placed.push((whole.0, whole.1, runs)),
                None => ranges.push(whole),
            }
        }
    }
    let mut reader = archive.into_inner();
    for (start, len, runs) in placed {
        let pieces = record_chain(&mut reader, start, len)
            .and_then(|records| slot_ranges(runs, &records, len));
        match pieces {
            Some(pieces) => {
                ranges.extend(pieces.into_iter().map(|(at, piece)| (start + at, piece)))
            }
            None => ranges.push((start, len)),
        }
    }
    ranges.retain(|&(_, len)| len > 0);
    ranges.sort_unstable();
    Some(ranges)
}

/// Blob length and CRC-32 by file id, from the central directory.
type BlobSums = HashMap<String, (u64, u32)>;

impl OpenedBackup {
    pub(super) fn blob_sums(&mut self) -> BackupRead<BlobSums> {
        let data = format!("{STORE_DIR_NAME}/{DATA_DIR_NAME}/");
        let mut blobs = HashMap::new();
        for at in 0..self.archive.len() {
            let entry = match self.archive.by_index_raw(at) {
                Ok(entry) => entry,
                Err(error) => return zip_holds_no_backup(error),
            };
            let member = entry.name().replace('\\', "/");
            let file_id = self
                .envelope
                .inside(&member)
                .and_then(|name| name.strip_prefix(&data))
                .and_then(|blob| blob_file_id(Path::new(blob)));
            if let Some(file_id) = file_id.filter(|_| !entry.is_dir()) {
                blobs.insert(file_id.to_string(), (entry.size(), entry.crc32()));
            }
        }
        Ok(Some(blobs))
    }

    /// Use the same open archive for the comparison and its positions list.
    pub(super) fn positions(&mut self) -> Option<PositionsList> {
        zip_positions(
            &mut self.archive,
            &self.envelope,
            crate::sys_memory::mem_available_bytes(),
        )
    }
}

/// The positions list of a backup zip, in `envelope`, when it counts for the
/// index file the zip holds beside it.
fn zip_positions<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    envelope: &StoreEnvelope,
    available: Option<u64>,
) -> Option<PositionsList> {
    let entry = archive
        .by_name(&envelope.member(&format!("{STORE_DIR_NAME}/{POSITIONS_FILE_NAME}")))
        .ok()?;
    let size = entry.size();
    let bytes = read_bounded(entry, size, available)?;
    let index = archive
        .by_name(&envelope.member(&format!(
            "{STORE_DIR_NAME}/{INDEX_DIR_NAME}/{INDEX_FILE_NAME}"
        )))
        .ok()?;
    let hash = hash_index_file(index).ok()?;
    read_valid(&bytes, &hash)
}

/// Require the two sealed index files to be present and byte-identical, after
/// [`verify_store_zip_entries`].
pub(crate) fn verify_store_zip_copies(path: &Path, job: &Job) -> Result<()> {
    match verify_store_zip_entries(path, job)? {
        (Some(primary), Some(copy)) if primary == copy && !primary.is_empty() => Ok(()),
        (Some(_), Some(_)) => Err(zip_err(path, "index copies in the backup zip differ")),
        _ => Err(zip_err(path, "backup zip is missing an index copy")),
    }
}

/// The primary index file and the index copy of a store zip, when it has them.
pub(crate) type ZipIndexFiles = (Option<Vec<u8>>, Option<Vec<u8>>);

/// Read every entry of the store zip at `path` against its checksum, and
/// return its index files.
///
/// Every entry is read through to the end so its checksum is checked before
/// an older backup can be deleted. Skipping bodies on a storage-access folder
/// let a bad persist replace the previous zip.
pub(crate) fn verify_store_zip_entries(path: &Path, job: &Job) -> Result<ZipIndexFiles> {
    let file = buffered_zip_reader(File::open(path)?)?;
    let mut archive = ZipArchive::new(file).map_err(|e| zip_err(path, e))?;
    let envelope = StoreEnvelope::find(&archive)
        .ok_or_else(|| zip_err(path, "zip holds no store/header/vault.header"))?;
    let mut primary = None;
    let mut copy = None;
    let mut buf = [0u8; 64 * 1024];
    for i in 0..archive.len() {
        job.ensure_running()?;
        let mut entry = archive.by_index(i).map_err(|e| zip_err(path, e))?;
        let name = entry.name().replace('\\', "/");
        let keep = envelope.inside(&name).and_then(index_zip_role);
        let bytes = read_zip_entry_checked(path, &mut entry, keep.is_some(), &mut buf, job)?;
        match keep {
            Some(IndexZipRole::Primary) if primary.is_some() => {
                return Err(zip_err(path, "backup zip has two primary index files"));
            }
            Some(IndexZipRole::Primary) => primary = bytes,
            Some(IndexZipRole::Copy) if copy.is_some() => {
                return Err(zip_err(path, "backup zip has two index copies"));
            }
            Some(IndexZipRole::Copy) => copy = bytes,
            None => {}
        }
    }
    Ok((primary, copy))
}

enum IndexZipRole {
    Primary,
    Copy,
}

/// What `rest`, a path in the envelope, is among the index files.
fn index_zip_role(rest: &str) -> Option<IndexZipRole> {
    let name = rest.strip_prefix(&format!("{STORE_DIR_NAME}/"))?;
    let (dir, file) = name.rsplit_once('/')?;
    if dir != INDEX_DIR_NAME {
        return None;
    }
    if file == INDEX_COPY_FILE_NAME {
        Some(IndexZipRole::Copy)
    } else if file == INDEX_FILE_NAME {
        Some(IndexZipRole::Primary)
    } else {
        None
    }
}

fn read_zip_entry_checked(
    path: &Path,
    entry: &mut impl Read,
    keep: bool,
    buf: &mut [u8],
    job: &Job,
) -> Result<Option<Vec<u8>>> {
    let mut kept = Vec::new();
    loop {
        job.ensure_running()?;
        let n = entry.read(buf).map_err(|e| zip_err(path, e))?;
        if n == 0 {
            break;
        }
        if keep {
            kept.extend_from_slice(&buf[..n]);
        }
    }
    Ok(if keep { Some(kept) } else { None })
}

/// The package folders of `envelope`; for a backup written at `backup`, its
/// `upriv-backup.json` beside the vault folder; then `README.md` and
/// `config.toml` beside `store/` in the vault folder.
///
/// The warning file already in `store/` is copied with the tree, and each
/// byte copied from `store/` counts toward `job`.
#[allow(clippy::too_many_arguments)]
fn write_zip_with_config<W: Write + std::io::Seek>(
    tree: &ZipTree<'_>,
    envelope: &StoreEnvelope,
    config_toml: &[u8],
    readme: &str,
    backup: Option<&str>,
    carried: &[CarriedBackup],
    writer: W,
    job: &Job,
) -> Result<W> {
    let src = tree.root;
    let mut zip = ZipWriter::new(writer);
    let options = FileOptions::default().compression_method(CompressionMethod::Stored);
    for folder in envelope.folders() {
        zip.add_directory(folder, options)
            .map_err(|e| zip_err(src, e))?;
    }
    if let Some(stamp) = backup {
        zip.start_file(envelope.package().beside(&backup_meta_path()), options)
            .map_err(|e| zip_err(src, e))?;
        zip.write_all(&backup_meta_bytes(stamp))
            .map_err(|e| zip_err(src, e))?;
    }
    zip.start_file(envelope.member(ZIP_README_ENTRY), options)
        .map_err(|e| zip_err(src, e))?;
    zip.write_all(readme.as_bytes())
        .map_err(|e| zip_err(src, e))?;
    zip.start_file(envelope.member(ZIP_CONFIG_ENTRY), options)
        .map_err(|e| zip_err(src, e))?;
    zip.write_all(config_toml).map_err(|e| zip_err(src, e))?;
    zip.add_directory(format!("{}/", envelope.member(STORE_DIR_NAME)), options)
        .map_err(|e| zip_err(src, e))?;
    tree.write(&mut zip, options, job)?;
    write_carried_backups(&mut zip, envelope.package(), carried, options, job)?;
    zip.finish().map_err(|e| zip_err(src, e))
}

/// Each backup of `carried` byte for byte under `upriv-backups/` of
/// `package`, beside its vault folder.
fn write_carried_backups<W: Write + Seek>(
    zip: &mut ZipWriter<W>,
    package: &Package,
    carried: &[CarriedBackup],
    options: FileOptions,
    job: &Job,
) -> Result<()> {
    if carried.is_empty() {
        return Ok(());
    }
    zip.add_directory(format!("{}/", package.beside(CARRIED_BACKUPS_DIR)), options)
        .map_err(|e| zip_err(Path::new(CARRIED_BACKUPS_DIR), e))?;
    let mut buf = vec![0u8; ZIP_COPY_BUFFER];
    for backup in carried {
        job.ensure_running()?;
        let (input, metadata) = open_regular_nofollow(&backup.path)?;
        let large = entry_uses_large_file(metadata.len());
        zip.start_file(
            package.beside(&backup.package_path()),
            options.large_file(large),
        )
        .map_err(|e| zip_err(&backup.path, e))?;
        let mut file = job.progress_reader(input);
        copy_through(&mut file, zip, &mut buf).map_err(|e| zip_err(&backup.path, e))?;
    }
    Ok(())
}

/// Zip of `store/` plus `README.md` and `config.toml` in `envelope`, written
/// to `dest`, with no file of `leave_out` (paths below `store/`): a close
/// leaves out the blobs the vault let go of that are still in `data/`. Each
/// write fails once `job` is asked to stop. Its progress counts the bytes of
/// `store/` copied.
///
/// `created_stamp` is UTC `YYYYMMDDHHmmss` and is written into `README.md`,
/// and, for a `backup`, into its `upriv-backup.json` as `written_at`: one
/// stamp, so the two always name the same instant. A backup is Upriv's to
/// keep, so on Unix it is owner-only; any other zip is an export the person
/// takes out, made with the mode the system gives a new file. A vault
/// export carries the backups of `carried` beside its vault folder, and its
/// progress counts their bytes too.
#[allow(clippy::too_many_arguments)]
pub(super) fn zip_store_with_config_to_path(
    store: &Path,
    envelope: &StoreEnvelope,
    config_toml: &[u8],
    created_stamp: &str,
    backup: bool,
    carried: &[CarriedBackup],
    dest: &Path,
    created: File,
    leave_out: &HashSet<PathBuf>,
    job: &Job,
) -> Result<u64> {
    // One listing gives both the size `README.md` records and what to copy.
    let prefix = PathBuf::from(envelope.member(STORE_DIR_NAME));
    let tree = ZipTree::list(store, &prefix, leave_out)?;
    let mut carried_bytes = 0u64;
    for backup in carried {
        carried_bytes = carried_bytes.saturating_add(crate::host_fs::metadata(&backup.path)?.len());
    }
    job.set_total(tree.bytes.saturating_add(carried_bytes));
    let readme = store_zip_readme(created_stamp, tree.bytes)?;
    let file = store_zip_file(job, PacedFile::new(created))?;
    let backup = backup.then_some(created_stamp);
    let mut file = write_zip_with_config(
        &tree,
        envelope,
        config_toml,
        &readme,
        backup,
        carried,
        file,
        job,
    )?;
    // Dropping a buffered writer would discard a failed last flush.
    file.flush()?;
    written_len(file, dest)
}

/// End records, zip64 records, and room for small entries written beside a
/// tree, such as `README.md`, `config.toml`, and a backup's
/// `upriv-backup.json`, or a log that grows while it is copied.
pub(super) const ZIP_SLACK: u64 = 1024 * 1024;

/// What one entry adds around its bytes: the local header and the central
/// record, each with the name and a zip64 field.
pub(super) fn zip_entry_overhead(name: &str) -> u64 {
    zip_overhead_for_len(name.len())
}

fn zip_overhead_for_len(len: usize) -> u64 {
    30 + 46 + 2 * 28 + 2 * len as u64
}

/// At most how many bytes [`zip_store_with_config_to_path`] writes for a
/// backup of `store` in `envelope`: its files, what each entry adds, and
/// [`ZIP_SLACK`].
pub(super) fn store_zip_bytes(store: &Path, envelope: &StoreEnvelope) -> Result<u64> {
    // Destination checks can block or fail over. Count without retaining a
    // sorted snapshot that could go stale before the actual write.
    fn count(dir: &Path, prefix_len: usize) -> Result<u64> {
        let mut bytes = 0u64;
        for entry in crate::host_fs::read_dir(dir)? {
            let entry = entry?;
            let len = prefix_len + 1 + entry.file_name().to_string_lossy().len();
            let kind = entry.file_type()?;
            let payload = if kind.host_is_dir() && !kind.is_symlink() {
                count(&entry.path(), len)?
            } else if kind.host_is_file() && !kind.is_symlink() {
                listed_file_len(&entry)?
            } else {
                return Err(UprivError::VaultStoreInvalid {
                    path: entry.path(),
                    detail: "refusing to count a symlink or special file in a zip".into(),
                });
            };
            bytes = bytes
                .saturating_add(payload)
                .saturating_add(zip_overhead_for_len(len));
        }
        Ok(bytes)
    }
    Ok(count(store, envelope.member(STORE_DIR_NAME).len())?.saturating_add(ZIP_SLACK))
}

/// Storage providers can supply the size in the listing. Local entries
/// read metadata without following the final link.
fn listed_file_len(entry: &crate::host_fs::DirEntry) -> Result<u64> {
    match entry.known_len() {
        Some(len) => Ok(len),
        None => Ok(entry.metadata()?.len()),
    }
}

/// Length of the file `out` wrote to `dest`, from the position on the fd we
/// already hold. A new open would be another storage-access round trip just to
/// read the length.
fn written_len<W: Seek>(mut out: W, dest: &Path) -> Result<u64> {
    match out.stream_position() {
        Ok(len) => Ok(len),
        Err(error) => {
            drop(out);
            crate::host_fs::metadata(dest)
                .map(|meta| meta.len())
                .map_err(|_| error.into())
        }
    }
}

/// Write the end of `zip` and flush it into `dest`. Returns the file's length.
pub(super) fn finish_zip_file<W: Write + Seek>(mut zip: ZipWriter<W>, dest: &Path) -> Result<u64> {
    let mut out = zip.finish().map_err(|e| zip_err(dest, e))?;
    // Dropping a buffered writer would discard a failed last flush.
    out.flush()?;
    written_len(out, dest)
}

/// A store zip's envelope, the `config.toml` beside its `store/`, and the
/// unlock effort of its header, from one open of the zip. All `None` when the
/// zip holds no store.
pub(crate) fn read_store_zip_config<R: Read + Seek>(reader: R) -> Result<StoreZipCarried> {
    let mut archive = ZipArchive::new(reader).map_err(|e| zip_err(Path::new("zip"), e))?;
    let Some(envelope) = StoreEnvelope::find(&archive) else {
        return Ok(StoreZipCarried::default());
    };
    let config = read_envelope_entry(&mut archive, &envelope, ZIP_CONFIG_ENTRY)?;
    let kdf = store_zip_kdf(&mut archive, &envelope)?;
    let backups = count_carried_backups(&envelope, archive.file_names());
    Ok(StoreZipCarried {
        envelope: Some(envelope),
        config,
        kdf,
        backups,
    })
}

/// What a store zip carries beside its ciphertext ([`read_store_zip_config`]).
#[derive(Default)]
pub(crate) struct StoreZipCarried {
    /// `None` when the zip holds no store.
    pub envelope: Option<StoreEnvelope>,
    /// The `config.toml` beside `store/`.
    pub config: Option<Vec<u8>>,
    /// The unlock effort its header names in the clear.
    pub kdf: Option<KdfCost>,
    /// How many backups it carries beside its vault folder.
    pub backups: usize,
}

/// Far above any real header file.
const HEADER_READ_MAX: u64 = 64 * 1024;

/// The unlock effort of the newer of the two header files of the store in
/// `archive` that parse; `None` when neither does. `FileTooNew` when either
/// is a newer Upriv's: this Upriv does not read that store.
fn store_zip_kdf<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    envelope: &StoreEnvelope,
) -> Result<Option<KdfCost>> {
    let mut headers = Vec::with_capacity(2);
    for file in [HEADER_FILE_NAME, HEADER_COPY_FILE_NAME] {
        let name = envelope.member(&format!("{STORE_DIR_NAME}/{HEADER_DIR_NAME}/{file}"));
        let Some(raw) = read_small_zip_entry(archive, &name, HEADER_READ_MAX) else {
            continue;
        };
        match parse_header_bytes(&raw) {
            Err(error @ UprivError::FileTooNew { .. }) => return Err(error),
            parsed => headers.extend(parsed.ok()),
        }
    }
    Ok(headers
        .into_iter()
        .max_by_key(VaultHeader::newest_generation)
        .and_then(|header| header.kdf_cost()))
}

/// One file beside `store/` in a store zip's envelope (`config.toml` or
/// `README.md`), not a file inside `store/`. `None` when the zip holds no
/// store or lacks that file.
#[cfg(test)]
pub(crate) fn read_store_zip_entry<R: Read + Seek>(
    reader: R,
    entry: &str,
) -> Result<Option<Vec<u8>>> {
    let mut archive = ZipArchive::new(reader).map_err(|e| zip_err(Path::new("zip"), e))?;
    let Some(envelope) = StoreEnvelope::find(&archive) else {
        return Ok(None);
    };
    read_envelope_entry(&mut archive, &envelope, entry)
}

fn read_envelope_entry<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    envelope: &StoreEnvelope,
    entry: &str,
) -> Result<Option<Vec<u8>>> {
    for i in 0..archive.len() {
        let mut file = archive
            .by_index(i)
            .map_err(|e| zip_err(Path::new("zip"), e))?;
        if envelope.inside(&file.name().replace('\\', "/")) != Some(entry) {
            continue;
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)
            .map_err(|e| zip_err(Path::new(entry), e))?;
        return Ok(Some(bytes));
    }
    Ok(None)
}

/// One folder or file of a tree being zipped, by its path under the tree's
/// root. Only that short path is kept, so a listing of many files stays small.
enum TreeEntry {
    Dir(PathBuf),
    File(PathBuf),
}

/// A folder listed once, in zip order: each folder's entries sorted by name,
/// a folder before what it holds. `bytes` adds up its files.
struct ZipTree<'a> {
    root: &'a Path,
    /// Where the tree sits in the zip.
    prefix: &'a Path,
    entries: Vec<TreeEntry>,
    bytes: u64,
}

impl<'a> ZipTree<'a> {
    /// Everything under `root` but the files `leave_out` names (paths below
    /// `root`), named under `prefix` in the zip. A symlink or a special file
    /// refuses the copy.
    fn list(root: &'a Path, prefix: &'a Path, leave_out: &HashSet<PathBuf>) -> Result<Self> {
        let mut tree = Self {
            root,
            prefix,
            entries: Vec::new(),
            bytes: 0,
        };
        tree.add_dir(Path::new(""), leave_out)?;
        Ok(tree)
    }

    fn add_dir(&mut self, rel: &Path, leave_out: &HashSet<PathBuf>) -> Result<()> {
        // `join("")` would add a trailing separator to a storage-access path.
        let dir = if rel.as_os_str().is_empty() {
            self.root.to_path_buf()
        } else {
            self.root.join(rel)
        };
        for (name, entry) in sorted_zip_entries(&dir)? {
            let child = rel.join(name);
            let ft = entry.file_type()?;
            if ft.is_symlink() {
                return Err(UprivError::VaultStoreInvalid {
                    path: entry.path(),
                    detail: "refusing to copy a symlink into a zip".into(),
                });
            }
            if ft.host_is_dir() {
                self.entries.push(TreeEntry::Dir(child.clone()));
                self.add_dir(&child, leave_out)?;
            } else if leave_out.contains(&child) {
                continue;
            } else if ft.host_is_file() {
                self.bytes = self.bytes.saturating_add(listed_file_len(&entry)?);
                self.entries.push(TreeEntry::File(child));
            } else {
                return Err(UprivError::VaultStoreInvalid {
                    path: entry.path(),
                    detail: "refusing to copy a special file into a zip".into(),
                });
            }
        }
        Ok(())
    }

    /// The zip path of `rel`, with `/` between folders on every system.
    fn zip_name(&self, rel: &Path) -> String {
        self.prefix.join(rel).to_string_lossy().replace('\\', "/")
    }

    /// Where the bytes of `rel` come from. The index copy of a store goes in
    /// as its primary index, the commit: the zip holds the committed tree in
    /// both files, as a backup's check requires, even when a seal stopped
    /// between them. The vault keeps its own copy for its next unlock.
    fn source_of(&self, rel: &Path) -> PathBuf {
        let index = Path::new(INDEX_DIR_NAME);
        if rel == index.join(INDEX_COPY_FILE_NAME) {
            let primary = self.root.join(index).join(INDEX_FILE_NAME);
            if primary.host_is_file() {
                return primary;
            }
        }
        self.root.join(rel)
    }

    /// Each entry into `zip`. A file is opened again without following a
    /// link, so one swapped in since the listing is refused.
    fn write<W: Write + Seek>(
        &self,
        zip: &mut ZipWriter<W>,
        options: FileOptions,
        job: &Job,
    ) -> Result<()> {
        let mut buf = vec![0u8; ZIP_COPY_BUFFER];
        for entry in &self.entries {
            job.ensure_running()?;
            match entry {
                TreeEntry::Dir(rel) => {
                    zip.add_directory(format!("{}/", self.zip_name(rel)), options)
                        .map_err(|e| zip_err(&self.root.join(rel), e))?;
                }
                TreeEntry::File(rel) => {
                    let path = self.source_of(rel);
                    let (input, metadata) = open_regular_nofollow(&path)?;
                    let large = entry_uses_large_file(metadata.len());
                    zip.start_file(self.zip_name(rel), options.large_file(large))
                        .map_err(|e| zip_err(&path, e))?;
                    let mut file = job.progress_reader(input);
                    copy_through(&mut file, zip, &mut buf).map_err(|e| zip_err(&path, e))?;
                }
            }
        }
        Ok(())
    }
}

fn entry_uses_large_file(len: u64) -> bool {
    len >= u64::from(u32::MAX)
}

pub(super) fn open_regular_nofollow(src: &Path) -> Result<(File, std::fs::Metadata)> {
    match crate::paths::open_nofollow_with_metadata(src, crate::paths::NofollowMode::Read) {
        Ok(file) => Ok(file),
        Err(error) => match crate::paths::nofollow_reject(&error) {
            Some(crate::paths::NofollowReject::NonFile) => Err(UprivError::VaultStoreInvalid {
                path: src.to_path_buf(),
                detail: "refusing to copy a non-regular file into a zip".into(),
            }),
            Some(crate::paths::NofollowReject::Symlink) => Err(UprivError::VaultStoreInvalid {
                path: src.to_path_buf(),
                detail: "refusing to copy a symlink into a zip".into(),
            }),
            None => Err(error.into()),
        },
    }
}

/// Never silently rename an entry through UTF-8 replacement or ZIP separator
/// normalization. The resulting archive could collide with a different path.
pub(super) fn sorted_zip_entries(dir: &Path) -> Result<Vec<(String, crate::host_fs::DirEntry)>> {
    let mut entries = Vec::new();
    for entry in crate::host_fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry
            .file_name()
            .into_string()
            .ok()
            .filter(|name| is_single_zip_segment(name))
            .ok_or_else(|| UprivError::VaultStoreInvalid {
                path: entry.path(),
                detail: "file name cannot be represented as a single ZIP path component".into(),
            })?;
        entries.push((name, entry));
    }
    entries.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    Ok(entries)
}

fn is_single_zip_segment(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.contains(['/', '\\', '\0'])
}

/// Stored zip whose entries sit under `<bundle_folder>/` and hold packaged
/// backups, streamed directly into each entry of `dest` without temp files or
/// buffering a full archive in RAM. Each `(entry_name, src, vault_id)` becomes
/// a valid Stored `.zip` holding `<entry_stem>/<vault_id>/{README.md,
/// config.toml, store/...}` and `<entry_stem>/.upriv-meta/upriv-backup.json`
/// ([`repackage_store_zip_to_path`]).
pub(super) fn zip_packaged_backups_to_path(
    bundle_folder: &str,
    entries: &[(String, PathBuf, String)],
    dest: &Path,
    created: File,
    job: &Job,
) -> Result<u64> {
    if !is_single_zip_segment(bundle_folder) {
        return Err(UprivError::VaultStoreInvalid {
            path: dest.to_path_buf(),
            detail: "refusing a backup bundle folder name that is not a single folder".into(),
        });
    }
    let mut planned = Vec::with_capacity(entries.len());
    let mut total_payload = 0u64;
    for (name, src, vault_id) in entries {
        if !is_single_zip_segment(name) {
            return Err(UprivError::VaultStoreInvalid {
                path: src.to_path_buf(),
                detail: "refusing a zip entry name that is not a single file".into(),
            });
        }
        let inner_stem = name.strip_suffix(".zip").unwrap_or(name);
        let plan = plan_repackaged_store_zip(src, &Package::new(inner_stem, vault_id))?;
        total_payload = total_payload.saturating_add(plan.payload_bytes);
        planned.push((name.as_str(), src.as_path(), plan));
    }
    job.set_total(total_payload);

    let mut zip = ZipWriter::new(store_zip_file(job, PacedFile::new(created))?);
    let options = FileOptions::default().compression_method(CompressionMethod::Stored);
    zip.add_directory(format!("{bundle_folder}/"), options)
        .map_err(|e| zip_err(dest, e))?;
    for (name, src, plan) in &planned {
        job.ensure_running()?;
        let large = entry_uses_large_file(plan.total_zip_bytes);
        let member = format!("{bundle_folder}/{name}");
        zip.start_file(member, options.large_file(large))
            .map_err(|e| zip_err(src, e))?;
        let written = write_repackaged_store_zip(src, plan, &mut zip, job)?;
        if written != plan.total_zip_bytes {
            return Err(zip_err(src, "packaged backup zip size mismatch"));
        }
    }
    finish_zip_file(zip, dest)
}

/// Repackage one backup store zip into `dest` inside `package`, streamed
/// directly with no temp files or plaintext: its vault folder, and the
/// `.upriv-meta/` beside it, which holds its `upriv-backup.json`.
/// Its progress counts the payload bytes copied from `src`.
pub(super) fn repackage_store_zip_to_path(
    src: &Path,
    package: &Package,
    dest: &Path,
    created: File,
    job: &Job,
) -> Result<u64> {
    let plan = plan_repackaged_store_zip(src, package)?;
    job.set_total(plan.payload_bytes);
    let mut out = job_zip_file(job, PacedFile::new(created));
    let written = write_repackaged_store_zip(src, &plan, &mut out, job)?;
    if written != plan.total_zip_bytes {
        return Err(zip_err(src, "packaged backup zip size mismatch"));
    }
    out.flush()?;
    written_len(out, dest)
}

const ZIP64_BYTES_THR: u64 = u32::MAX as u64;
const ZIP64_ENTRY_THR: usize = u16::MAX as usize;
const LOCAL_FILE_HEADER_SIG: u32 = 0x0403_4b50;
const CENTRAL_DIR_HEADER_SIG: u32 = 0x0201_4b50;
const ZIP64_EOCD_SIG: u32 = 0x0606_4b50;
const ZIP64_EOCD_LOCATOR_SIG: u32 = 0x0706_4b50;
const EOCD_SIG: u32 = 0x0605_4b50;
const DEFAULT_DOS_TIME: u16 = 0;
const DEFAULT_DOS_DATE: u16 = 0x0021;
const UNIX_SYSTEM: u16 = 3;

struct PlannedRepackEntry {
    name: String,
    is_dir: bool,
    src_index: Option<usize>,
    crc32: u32,
    size: u64,
    dos_time: u16,
    dos_date: u16,
    local_offset: u64,
}

struct RepackPlan {
    entries: Vec<PlannedRepackEntry>,
    payload_bytes: u64,
    cd_offset: u64,
    cd_size: u64,
    total_zip_bytes: u64,
}

fn plan_repackaged_store_zip(src: &Path, package: &Package) -> Result<RepackPlan> {
    let (file, _) = open_regular_nofollow(src)?;
    let mut archive = ZipArchive::new(buffered_zip_reader(file)?).map_err(|e| zip_err(src, e))?;
    let source_envelope = StoreEnvelope::find(&archive)
        .ok_or_else(|| zip_err(src, "zip holds no store/header/vault.header"))?;
    let dest_envelope = StoreEnvelope::export(package.clone());
    let mut entries = Vec::with_capacity(archive.len() + 1);
    for folder in dest_envelope.folders() {
        if u16::try_from(folder.len()).is_err() {
            return Err(zip_err(src, "zip entry name exceeds 65535 bytes"));
        }
        entries.push(PlannedRepackEntry {
            name: folder,
            is_dir: true,
            src_index: None,
            crc32: 0,
            size: 0,
            dos_time: DEFAULT_DOS_TIME,
            dos_date: DEFAULT_DOS_DATE,
            local_offset: 0,
        });
    }
    for i in 0..archive.len() {
        let raw = archive.by_index_raw(i).map_err(|e| zip_err(src, e))?;
        let name = raw.name().replace('\\', "/");
        let is_dir = raw.is_dir();
        let dest_name = if let Some(rest) = source_envelope.inside(&name) {
            if enclosed_path(rest).is_none() {
                return Err(zip_err(src, "refusing a zip path that leaves the archive"));
            }
            if is_dir {
                format!("{}/", dest_envelope.member(rest))
            } else {
                dest_envelope.member(rest)
            }
        } else if let Some(rest) = source_envelope.package().meta(&name).filter(|_| !is_dir) {
            if enclosed_path(rest).is_none() {
                return Err(zip_err(src, "refusing a zip path that leaves the archive"));
            }
            package.beside(&format!("{META_DIR}/{rest}"))
        } else {
            continue;
        };
        if u16::try_from(dest_name.len()).is_err() {
            return Err(zip_err(src, "zip entry name exceeds 65535 bytes"));
        }
        let (size, crc32) = if is_dir {
            (0, 0)
        } else {
            (raw.size(), raw.crc32())
        };
        let dt = raw.last_modified();
        entries.push(PlannedRepackEntry {
            name: dest_name,
            is_dir,
            src_index: (!is_dir).then_some(i),
            crc32,
            size,
            dos_time: dt.timepart(),
            dos_date: dt.datepart(),
            local_offset: 0,
        });
    }

    let mut offset = 0u64;
    let mut payload_bytes = 0u64;
    for entry in &mut entries {
        entry.local_offset = offset;
        let local_extra = if entry_uses_large_file(entry.size) {
            20
        } else {
            0
        };
        offset = offset
            .saturating_add(30)
            .saturating_add(entry.name.len() as u64)
            .saturating_add(local_extra)
            .saturating_add(entry.size);
        payload_bytes = payload_bytes.saturating_add(entry.size);
    }
    let cd_offset = offset;
    let mut cd_size = 0u64;
    for entry in &entries {
        let cd_extra = central_zip64_extra_len(entry.size, entry.local_offset);
        cd_size = cd_size
            .saturating_add(46)
            .saturating_add(entry.name.len() as u64)
            .saturating_add(cd_extra as u64);
    }
    let need_zip64 = entries.len() >= ZIP64_ENTRY_THR
        || cd_size >= ZIP64_BYTES_THR
        || cd_offset >= ZIP64_BYTES_THR;
    let zip64_eocd_bytes = if need_zip64 { 56 + 20 } else { 0 };
    let total_zip_bytes = cd_offset
        .saturating_add(cd_size)
        .saturating_add(zip64_eocd_bytes)
        .saturating_add(22);

    Ok(RepackPlan {
        entries,
        payload_bytes,
        cd_offset,
        cd_size,
        total_zip_bytes,
    })
}

fn central_zip64_extra_len(size: u64, local_offset: u64) -> u16 {
    let mut fields = 0u16;
    if size >= ZIP64_BYTES_THR {
        fields += 16;
    }
    if local_offset >= ZIP64_BYTES_THR {
        fields += 8;
    }
    if fields > 0 {
        4 + fields
    } else {
        0
    }
}

fn write_repackaged_store_zip<W: Write>(
    src: &Path,
    plan: &RepackPlan,
    out: &mut W,
    job: &Job,
) -> Result<u64> {
    let (file, _) = open_regular_nofollow(src)?;
    let mut archive = ZipArchive::new(buffered_zip_reader(file)?).map_err(|e| zip_err(src, e))?;
    let mut buf = vec![0u8; ZIP_COPY_BUFFER];
    let mut written = 0u64;

    for entry in &plan.entries {
        job.ensure_running()?;
        written += write_stored_local_header(out, entry).map_err(|e| zip_err(src, e))?;
        if let Some(src_index) = entry.src_index {
            let src_entry = archive.by_index(src_index).map_err(|e| zip_err(src, e))?;
            let mut reader = job.progress_reader(src_entry);
            let copied = copy_through(&mut reader, out, &mut buf).map_err(|e| zip_err(src, e))?;
            if copied != entry.size {
                return Err(zip_err(src, "backup zip entry size mismatch"));
            }
            written += copied;
        }
    }

    for entry in &plan.entries {
        job.ensure_running()?;
        written += write_stored_central_header(out, entry).map_err(|e| zip_err(src, e))?;
    }

    job.ensure_running()?;
    written += write_stored_eocd(out, plan.entries.len(), plan.cd_offset, plan.cd_size)
        .map_err(|e| zip_err(src, e))?;
    Ok(written)
}

fn write_stored_local_header<W: Write>(
    out: &mut W,
    entry: &PlannedRepackEntry,
) -> std::io::Result<u64> {
    let large = entry_uses_large_file(entry.size);
    let version: u16 = if large { 45 } else { 20 };
    let flags: u16 = if !entry.name.is_ascii() { 1 << 11 } else { 0 };
    let size_u32: u32 = if large { u32::MAX } else { entry.size as u32 };
    let extra_len: u16 = if large { 20 } else { 0 };

    let mut header = [0u8; 30];
    header[0..4].copy_from_slice(&LOCAL_FILE_HEADER_SIG.to_le_bytes());
    header[4..6].copy_from_slice(&version.to_le_bytes());
    header[6..8].copy_from_slice(&flags.to_le_bytes());
    header[8..10].copy_from_slice(&0u16.to_le_bytes()); // Stored
    header[10..12].copy_from_slice(&entry.dos_time.to_le_bytes());
    header[12..14].copy_from_slice(&entry.dos_date.to_le_bytes());
    header[14..18].copy_from_slice(&entry.crc32.to_le_bytes());
    header[18..22].copy_from_slice(&size_u32.to_le_bytes());
    header[22..26].copy_from_slice(&size_u32.to_le_bytes());
    header[26..28].copy_from_slice(&(entry.name.len() as u16).to_le_bytes());
    header[28..30].copy_from_slice(&extra_len.to_le_bytes());
    out.write_all(&header)?;
    out.write_all(entry.name.as_bytes())?;
    if large {
        let mut extra = [0u8; 20];
        extra[0..2].copy_from_slice(&0x0001u16.to_le_bytes());
        extra[2..4].copy_from_slice(&16u16.to_le_bytes());
        extra[4..12].copy_from_slice(&entry.size.to_le_bytes());
        extra[12..20].copy_from_slice(&entry.size.to_le_bytes());
        out.write_all(&extra)?;
    }
    Ok(30 + entry.name.len() as u64 + extra_len as u64)
}

fn write_stored_central_header<W: Write>(
    out: &mut W,
    entry: &PlannedRepackEntry,
) -> std::io::Result<u64> {
    let need_size = entry_uses_large_file(entry.size);
    let need_offset = entry.local_offset >= ZIP64_BYTES_THR;
    let extra_len = central_zip64_extra_len(entry.size, entry.local_offset);
    let version_needed: u16 = if extra_len > 0 { 45 } else { 20 };
    let version_made_by: u16 = (UNIX_SYSTEM << 8) | version_needed;
    let flags: u16 = if !entry.name.is_ascii() { 1 << 11 } else { 0 };
    let size_u32: u32 = if need_size {
        u32::MAX
    } else {
        entry.size as u32
    };
    let offset_u32: u32 = if need_offset {
        u32::MAX
    } else {
        entry.local_offset as u32
    };
    let external_attrs: u32 = if entry.is_dir {
        0o040_755 << 16
    } else {
        0o100_644 << 16
    };

    let mut header = [0u8; 46];
    header[0..4].copy_from_slice(&CENTRAL_DIR_HEADER_SIG.to_le_bytes());
    header[4..6].copy_from_slice(&version_made_by.to_le_bytes());
    header[6..8].copy_from_slice(&version_needed.to_le_bytes());
    header[8..10].copy_from_slice(&flags.to_le_bytes());
    header[10..12].copy_from_slice(&0u16.to_le_bytes()); // Stored
    header[12..14].copy_from_slice(&entry.dos_time.to_le_bytes());
    header[14..16].copy_from_slice(&entry.dos_date.to_le_bytes());
    header[16..20].copy_from_slice(&entry.crc32.to_le_bytes());
    header[20..24].copy_from_slice(&size_u32.to_le_bytes());
    header[24..28].copy_from_slice(&size_u32.to_le_bytes());
    header[28..30].copy_from_slice(&(entry.name.len() as u16).to_le_bytes());
    header[30..32].copy_from_slice(&extra_len.to_le_bytes());
    header[32..34].copy_from_slice(&0u16.to_le_bytes()); // comment len
    header[34..36].copy_from_slice(&0u16.to_le_bytes()); // disk start
    header[36..38].copy_from_slice(&0u16.to_le_bytes()); // internal attrs
    header[38..42].copy_from_slice(&external_attrs.to_le_bytes());
    header[42..46].copy_from_slice(&offset_u32.to_le_bytes());
    out.write_all(&header)?;
    out.write_all(entry.name.as_bytes())?;
    if extra_len > 0 {
        let mut extra = [0u8; 28];
        let mut pos = 4usize;
        if need_size {
            extra[pos..pos + 8].copy_from_slice(&entry.size.to_le_bytes());
            pos += 8;
            extra[pos..pos + 8].copy_from_slice(&entry.size.to_le_bytes());
            pos += 8;
        }
        if need_offset {
            extra[pos..pos + 8].copy_from_slice(&entry.local_offset.to_le_bytes());
            pos += 8;
        }
        extra[0..2].copy_from_slice(&0x0001u16.to_le_bytes());
        extra[2..4].copy_from_slice(&((pos - 4) as u16).to_le_bytes());
        out.write_all(&extra[..pos])?;
    }
    Ok(46 + entry.name.len() as u64 + extra_len as u64)
}

fn write_stored_eocd<W: Write>(
    out: &mut W,
    count: usize,
    cd_offset: u64,
    cd_size: u64,
) -> std::io::Result<u64> {
    let need_zip64 =
        count >= ZIP64_ENTRY_THR || cd_size >= ZIP64_BYTES_THR || cd_offset >= ZIP64_BYTES_THR;
    let mut written = 0u64;
    if need_zip64 {
        let mut eocd64 = [0u8; 56];
        eocd64[0..4].copy_from_slice(&ZIP64_EOCD_SIG.to_le_bytes());
        eocd64[4..12].copy_from_slice(&44u64.to_le_bytes());
        eocd64[12..14].copy_from_slice(&((UNIX_SYSTEM << 8) | 45u16).to_le_bytes());
        eocd64[14..16].copy_from_slice(&45u16.to_le_bytes());
        eocd64[16..20].copy_from_slice(&0u32.to_le_bytes());
        eocd64[20..24].copy_from_slice(&0u32.to_le_bytes());
        eocd64[24..32].copy_from_slice(&(count as u64).to_le_bytes());
        eocd64[32..40].copy_from_slice(&(count as u64).to_le_bytes());
        eocd64[40..48].copy_from_slice(&cd_size.to_le_bytes());
        eocd64[48..56].copy_from_slice(&cd_offset.to_le_bytes());
        out.write_all(&eocd64)?;

        let mut locator = [0u8; 20];
        locator[0..4].copy_from_slice(&ZIP64_EOCD_LOCATOR_SIG.to_le_bytes());
        locator[4..8].copy_from_slice(&0u32.to_le_bytes());
        locator[8..16].copy_from_slice(&(cd_offset + cd_size).to_le_bytes());
        locator[16..20].copy_from_slice(&1u32.to_le_bytes());
        out.write_all(&locator)?;
        written += 76;
    }

    let entries_u16 = count.min(ZIP64_ENTRY_THR) as u16;
    let cd_size_u32 = cd_size.min(ZIP64_BYTES_THR) as u32;
    let cd_offset_u32 = cd_offset.min(ZIP64_BYTES_THR) as u32;
    let mut eocd = [0u8; 22];
    eocd[0..4].copy_from_slice(&EOCD_SIG.to_le_bytes());
    eocd[4..6].copy_from_slice(&0u16.to_le_bytes());
    eocd[6..8].copy_from_slice(&0u16.to_le_bytes());
    eocd[8..10].copy_from_slice(&entries_u16.to_le_bytes());
    eocd[10..12].copy_from_slice(&entries_u16.to_le_bytes());
    eocd[12..16].copy_from_slice(&cd_size_u32.to_le_bytes());
    eocd[16..20].copy_from_slice(&cd_offset_u32.to_le_bytes());
    eocd[20..22].copy_from_slice(&0u16.to_le_bytes());
    out.write_all(&eocd)?;
    Ok(written + 22)
}

/// Return the remaining expansion allowance for carried backups.
/// Extract a `.zip` of `store/` into `dest`. Rejects path escape. Each read
/// fails once `job` is asked to stop.
pub fn unzip_store_bytes(bytes: &[u8], dest: &Path, job: &Job) -> Result<u64> {
    let len = bytes.len() as u64;
    job.set_total(len);
    unzip_store_reader(job.progress_reader(Cursor::new(bytes)), dest, len)
}

/// Return the remaining expansion allowance for carried backups.
/// Extract a zip file into `dest`, copying each entry without a second full
/// buffer. Each read fails once `job` is asked to stop.
pub fn unzip_store_path(path: &Path, dest: &Path, job: &Job) -> Result<u64> {
    let file =
        File::open(path).map_err(|error| super::import::map_archive_open_error(path, error))?;
    let len = file.metadata()?.len();
    job.set_total(len);
    unzip_store_reader(job.progress_reader(buffered_zip_reader(file)?), dest, len)
}

/// Ciphertext barely compresses. A much larger unpack is a zip bomb, not a store export.
const ZIP_EXPAND_FACTOR: u64 = 8;

fn ensure_created_dir<'a>(
    created: &mut HashSet<PathBuf>,
    dir: &'a Path,
    create: impl FnOnce(&'a Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    if created.contains(dir) {
        return Ok(());
    }
    create(dir)?;
    let mut current = Some(dir);
    while let Some(path) = current {
        if !created.insert(path.to_path_buf()) {
            break;
        }
        current = path.parent();
    }
    Ok(())
}

fn unzip_store_reader<R: Read + Seek>(reader: R, dest: &Path, source_len: u64) -> Result<u64> {
    let mut remaining = source_len.saturating_mul(ZIP_EXPAND_FACTOR);
    crate::host_fs::create_dir_all_private(dest)?;
    let mut archive = ZipArchive::new(reader).map_err(|e| zip_err(dest, e))?;
    let envelope = StoreEnvelope::find(&archive).ok_or_else(|| UprivError::VaultStoreInvalid {
        path: dest.to_path_buf(),
        detail: "zip holds no store/header/vault.header".into(),
    })?;
    let mut buf = vec![0u8; ZIP_COPY_BUFFER];
    let mut seen_files: HashSet<String> = HashSet::new();
    let mut seen_dirs: HashSet<String> = HashSet::new();
    let mut created_dirs: HashSet<PathBuf> = HashSet::from([dest.to_path_buf()]);
    for i in 0..archive.len() {
        let file = archive.by_index(i).map_err(|e| zip_err(dest, e))?;
        let name = file.name().replace('\\', "/");
        // The package folders, and what a system leaves beside them.
        let Some(rest) = envelope.inside(&name) else {
            continue;
        };
        let Some(enclosed) = enclosed_path(rest) else {
            return Err(UprivError::VaultStoreInvalid {
                path: dest.to_path_buf(),
                detail: "zip entry escapes destination".into(),
            });
        };
        let enclosed = match enclosed.strip_prefix(STORE_DIR_NAME) {
            // What `store/` holds beside the store's own files (its warning,
            // or a file a system or a sync tool put there) is no ciphertext:
            // unpack leaves it out, as the export copied it in.
            Ok(inner) if !store_entry_allowed(inner, file.is_dir()) => continue,
            Ok(inner) => inner.to_path_buf(),
            Err(_) if read_beside_store(&enclosed) => continue,
            Err(_) => {
                return Err(UprivError::VaultStoreInvalid {
                    path: dest.join(&enclosed),
                    detail: "zip entry is not part of store/".into(),
                });
            }
        };
        let out = dest.join(&enclosed);
        if !out.starts_with(dest) {
            return Err(UprivError::VaultStoreInvalid {
                path: out,
                detail: "zip entry escapes destination".into(),
            });
        }
        let norm_key = normalized_store_entry_key(&enclosed);
        if file.is_dir() {
            if seen_files.contains(&norm_key) {
                return Err(UprivError::VaultStoreInvalid {
                    path: out,
                    detail: "zip entry collides with an earlier file".into(),
                });
            }
            seen_dirs.insert(norm_key);
            ensure_created_dir(
                &mut created_dirs,
                &out,
                crate::host_fs::create_dir_all_private,
            )?;
            continue;
        }
        if seen_dirs.contains(&norm_key) || !seen_files.insert(norm_key) {
            return Err(UprivError::VaultStoreInvalid {
                path: out,
                detail: "zip holds duplicate store entry".into(),
            });
        }
        let entry_len = file.size();
        if entry_len > remaining {
            return Err(UprivError::VaultStoreInvalid {
                path: dest.to_path_buf(),
                detail: "zip expands beyond the archive".into(),
            });
        }
        if let Some(parent) = out.parent() {
            ensure_created_dir(
                &mut created_dirs,
                parent,
                crate::host_fs::create_dir_all_private,
            )?;
        }
        let mut dest_file = crate::host_fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&out)?;
        // Stated size only, and no zip checksum gate: a damaged blob is
        // copied as it is, so the rest of the vault still comes back. Its own
        // AEAD tag fails that one file when it is read (recovery B).
        let copied = copy_through(&mut file.take(entry_len), &mut dest_file, &mut buf)?;
        remaining -= copied;
    }
    Ok(remaining)
}

fn normalized_store_entry_key(path: &Path) -> String {
    path.components()
        .filter_map(|component| match component {
            std::path::Component::Normal(part) => Some(part.to_string_lossy().to_ascii_lowercase()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// A path under `store/` an unpack writes: in its header, index, or data
/// folder, or its positions list, a file at the store root. Import writes
/// the canonical `DANGER-DO-NOT-EDIT.md` into the new `store/` itself.
fn store_entry_allowed(path: &Path, is_dir: bool) -> bool {
    let name = path.to_string_lossy().replace('\\', "/");
    let top = name.split('/').next().unwrap_or("");
    matches!(top, "header" | "index" | "data") || (name == POSITIONS_FILE_NAME && !is_dir)
}

/// The vault folder itself, and `README.md` and `config.toml` beside
/// `store/`: import reads the settings on its own and writes its own
/// `config.toml` outside `store/`.
fn read_beside_store(path: &Path) -> bool {
    if path.as_os_str().is_empty() {
        return true;
    }
    let name = path.to_string_lossy().replace('\\', "/");
    name == ZIP_README_ENTRY || name == ZIP_CONFIG_ENTRY
}

/// Where a store zip keeps `README.md`, `config.toml`, and `store/`: the
/// vault folder of its package (`super::package`). A backup's is one folder
/// named after the vault's id when it was written (`notes/store/…`); an
/// export's sits in an outer folder named like the file
/// (`Notes-upriv/notes/store/…`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoreEnvelope {
    package: Package,
}

impl StoreEnvelope {
    /// A backup's: the folder `vault_id` at the zip root.
    pub(crate) fn backup(vault_id: &str) -> Self {
        Self {
            package: Package::single_folder(vault_id),
        }
    }

    /// An export's: the vault folder of `package`.
    pub(crate) fn export(package: Package) -> Self {
        Self { package }
    }

    /// The envelope of `archive`, from its central directory.
    pub(crate) fn find<R: Read + Seek>(archive: &ZipArchive<R>) -> Option<Self> {
        Self::find_in(archive.file_names())
    }

    /// The envelope zip entries `names` hold: a two-folder package
    /// (`<outer>/<vault>/store/header/vault.header`) or a single-folder one
    /// (`<vault>/store/header/vault.header`).
    pub(crate) fn find_in<'a>(names: impl IntoIterator<Item = &'a str>) -> Option<Self> {
        let names: Vec<String> = names
            .into_iter()
            .map(|name| name.replace('\\', "/"))
            .collect();
        let header = format!("{STORE_DIR_NAME}/{HEADER_DIR_NAME}/{HEADER_FILE_NAME}");
        let holds = |package: &Package| names.contains(&package.member(&header));
        Package::find_two_folder_in_zip(names.iter().map(String::as_str).filter(|name| {
            let mut parts = name.split('/');
            parts.next();
            parts.next() != Some(CARRIED_BACKUPS_DIR)
                || parts.next().is_none_or(|file| {
                    parts.next().is_some()
                        || (!file.is_empty() && !super::backup::is_zip_file_name(file))
                })
        }))
        .filter(holds)
        .or_else(|| Package::find_one_folder_in_zip(names.iter().map(String::as_str)).filter(holds))
        .map(Self::export)
    }

    /// Its package. The vault folder is the id of the vault the zip holds,
    /// when it was written.
    pub(crate) fn package(&self) -> &Package {
        &self.package
    }

    /// `rest`, a path in the envelope, as a zip member.
    pub(crate) fn member(&self, rest: &str) -> String {
        self.package.member(rest)
    }

    /// The path in the envelope that the member `name` is. `None` for the
    /// package folders and what a system leaves beside them.
    fn inside<'a>(&self, name: &'a str) -> Option<&'a str> {
        self.package.inside(name)
    }

    /// The package folders, as zip folder entries, outer first.
    fn folders(&self) -> Vec<String> {
        self.package.folders()
    }
}

/// `rest`, a path in the envelope, as a relative path with no part that
/// leaves it.
fn enclosed_path(rest: &str) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for part in rest.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return None;
        }
        out.push(part);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use crate::host_fs::HostFsQuery;
    use crate::store::STORE_DANGER_FILE_NAME;
    use std::io::Write;

    use super::*;

    /// Stored zip of `src` with its entries at the zip root.
    fn zip_dir(src: &Path) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        let options = FileOptions::default().compression_method(CompressionMethod::Stored);
        ZipTree::list(src, Path::new(""), &HashSet::new())
            .unwrap()
            .write(&mut zip, options, &Job::untracked())
            .unwrap();
        zip.finish().unwrap().into_inner()
    }

    /// Counts the reads that reach the file and the bytes they return.
    struct CountedReads<R> {
        inner: R,
        reads: usize,
        bytes: usize,
    }

    impl<R> CountedReads<R> {
        fn new(inner: R) -> Self {
            Self {
                inner,
                reads: 0,
                bytes: 0,
            }
        }
    }

    impl<R: Read> Read for CountedReads<R> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let read = self.inner.read(buf)?;
            self.reads += 1;
            self.bytes += read;
            Ok(read)
        }
    }

    impl<R: Seek> Seek for CountedReads<R> {
        fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
            self.inner.seek(pos)
        }
    }

    /// Read `size` bytes or up to the end from both readers and compare.
    fn read_both(plain: &mut Cursor<Vec<u8>>, buffered: &mut impl Read, size: usize, step: usize) {
        let mut want = vec![0u8; size];
        let n = plain.read(&mut want).unwrap();
        let mut got = vec![0u8; size];
        let mut filled = 0;
        while filled < n {
            let read = buffered.read(&mut got[filled..n]).unwrap();
            assert!(read > 0, "step {step}: ended early");
            filled += read;
        }
        assert_eq!(got[..n], want[..n], "step {step}, size {size}");
        if n < size {
            assert_eq!(
                buffered.read(&mut got[n..]).unwrap(),
                0,
                "step {step}: past the end"
            );
        }
    }

    #[test]
    fn the_buffered_zip_reader_reads_what_the_file_holds() {
        let data: Vec<u8> = (0..100_000u32).map(|i| (i * 7 % 251) as u8).collect();
        let len = data.len() as u64;
        let window = ZIP_READ_WINDOW as u64;
        let mut plain = Cursor::new(data.clone());
        plain.set_position(1_234);
        let mut inner = Cursor::new(data.clone());
        inner.set_position(1_234);
        let mut buffered = buffered_zip_reader(inner).unwrap();
        let sizes = [
            0,
            1,
            2,
            4,
            30,
            5_000,
            ZIP_READ_WINDOW - 1,
            ZIP_READ_WINDOW,
            40_000,
        ];
        // Fixed pseudo-random steps: seeks of every kind, near the window and
        // far from it, before the start of the data and past its end.
        let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut next = |bound: u64| {
            state = state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (state >> 33) % bound.max(1)
        };
        for step in 0..3_000 {
            let here = plain.position();
            let to = match next(7) {
                0 => SeekFrom::Start(next(len + window)),
                1 => SeekFrom::Current(-(next(window + 2) as i64)),
                2 => SeekFrom::Current(next(window * 3) as i64),
                3 => SeekFrom::Current(-(next(here.min(len) + 1) as i64)),
                4 => SeekFrom::End(-(next(len + 1) as i64)),
                5 => SeekFrom::Start(here.saturating_sub(next(4))),
                _ => SeekFrom::Current(0),
            };
            match (buffered.seek(to), plain.seek(to)) {
                (Ok(got), Ok(want)) => assert_eq!(got, want, "step {step}: {to:?}"),
                // Before the start of the data: both refuse and stay put.
                (Err(_), Err(_)) => {}
                (got, want) => panic!("step {step}: {to:?} gave {got:?}, want {want:?}"),
            }
            read_both(
                &mut plain,
                &mut buffered,
                sizes[next(sizes.len() as u64) as usize],
                step,
            );
            assert_eq!(buffered.stream_position().unwrap(), plain.position());
        }
        let before_start = -(plain.position() as i64) - 1;
        assert!(buffered.seek(SeekFrom::Current(before_start)).is_err());
    }

    #[test]
    fn a_backward_byte_by_byte_scan_reads_what_the_file_holds() {
        let data: Vec<u8> = (0..30_000u32).map(|i| (i * 13 % 241) as u8).collect();
        let mut plain = Cursor::new(data.clone());
        let mut buffered = buffered_zip_reader(Cursor::new(data.clone())).unwrap();
        let end = buffered.seek(SeekFrom::End(0)).unwrap();
        plain.seek(SeekFrom::End(0)).unwrap();
        // The zip reader's search for the end of the archive.
        for (step, at) in (0..end - 22).rev().enumerate() {
            assert_eq!(buffered.seek(SeekFrom::Start(at)).unwrap(), at);
            plain.seek(SeekFrom::Start(at)).unwrap();
            read_both(&mut plain, &mut buffered, 4, step);
        }
    }

    #[test]
    fn the_end_of_a_file_that_is_not_a_zip_is_read_about_once() {
        let mut counted = CountedReads::new(Cursor::new(vec![0xaa; 200_000]));
        assert!(ZipArchive::new(buffered_zip_reader(&mut counted).unwrap()).is_err());
        // The search covers the last 64 KiB + 22 bytes, one byte at a time.
        // Unbuffered that is 65,536 reads; refilling forward, 500 MB.
        assert!(counted.reads <= 16, "{} reads", counted.reads);
        assert!(
            counted.bytes <= 65_557 + 2 * ZIP_READ_WINDOW,
            "{} bytes",
            counted.bytes
        );
    }

    #[test]
    fn a_zip_with_the_longest_comment_opens_in_few_reads() {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        let options = FileOptions::default().compression_method(CompressionMethod::Stored);
        zip.start_file("store/header/vault.header", options)
            .unwrap();
        zip.write_all(b"header-bytes").unwrap();
        zip.set_comment("c".repeat(u16::MAX as usize));
        let zipped = zip.finish().unwrap().into_inner();
        let mut counted = CountedReads::new(Cursor::new(zipped.clone()));
        let mut archive = ZipArchive::new(buffered_zip_reader(&mut counted).unwrap()).unwrap();
        assert_eq!(archive.comment().len(), u16::MAX as usize);
        let mut body = Vec::new();
        archive.by_index(0).unwrap().read_to_end(&mut body).unwrap();
        assert_eq!(body, b"header-bytes");
        drop(archive);
        // The search reads the comment once and the parser once more.
        assert!(counted.reads <= 24, "{} reads", counted.reads);
        assert!(
            counted.bytes <= 2 * zipped.len() + 4 * ZIP_READ_WINDOW,
            "{} bytes of {}",
            counted.bytes,
            zipped.len()
        );
    }

    #[test]
    fn a_zip_of_small_files_is_read_in_few_calls() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join(crate::paths::STORE_DIR_NAME);
        for dir in 0..20 {
            let data = src.join("data").join(format!("{dir:02x}"));
            crate::host_fs::create_dir_all(&data).unwrap();
            for file in 0..10 {
                crate::host_fs::write(data.join(format!("{file}.blob")), vec![dir; 1_000]).unwrap();
            }
        }
        let zipped = zip_dir(&src);
        let mut counted = CountedReads::new(Cursor::new(zipped));
        let mut archive = ZipArchive::new(buffered_zip_reader(&mut counted).unwrap()).unwrap();
        let entries = archive.len();
        // `data/`, 20 folders, 200 files.
        assert_eq!(entries, 221);
        for index in 0..entries {
            let mut entry = archive.by_index(index).unwrap();
            std::io::copy(&mut entry, &mut std::io::sink()).unwrap();
        }
        drop(archive);
        // Unbuffered, each entry is a dozen reads of a few bytes.
        assert!(counted.reads < entries / 2, "{} reads", counted.reads);
    }

    #[test]
    fn a_store_zip_lists_each_folder_before_its_files_in_name_order() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join(crate::paths::STORE_DIR_NAME);
        crate::host_fs::create_dir_all(src.join("header")).unwrap();
        crate::host_fs::create_dir_all(src.join("data").join("b1")).unwrap();
        crate::host_fs::create_dir_all(src.join("data").join("0c")).unwrap();
        crate::host_fs::write(src.join("header").join("vault.header"), b"h").unwrap();
        crate::host_fs::write(src.join("data").join("b1").join("z.blob"), b"zz").unwrap();
        crate::host_fs::write(src.join("data").join("b1").join("a.blob"), b"aaa").unwrap();
        crate::host_fs::write(src.join("data").join("0c").join("c.blob"), b"c").unwrap();
        crate::host_fs::write(src.join(STORE_DANGER_FILE_NAME), b"notice").unwrap();
        let out = tmp.path().join("store.zip");
        let id = crate::test_support::test_job_id();
        let job = Job::start(&id).unwrap();
        zip_store_with_config_to_path(
            &src,
            &StoreEnvelope::backup("notes"),
            b"[vault]\n",
            "20260529120000",
            true,
            &[],
            &out,
            File::create(&out).unwrap(),
            &HashSet::new(),
            &job,
        )
        .unwrap();
        let status = crate::session::job_status(&id).unwrap();
        assert_eq!(status.bytes_total, 13);
        assert_eq!(status.bytes_done, 13);
        let envelope = [
            "README.md",
            "config.toml",
            "store/",
            &format!("store/{STORE_DANGER_FILE_NAME}"),
            "store/data/",
            "store/data/0c/",
            "store/data/0c/c.blob",
            "store/data/b1/",
            "store/data/b1/a.blob",
            "store/data/b1/z.blob",
            "store/header/",
            "store/header/vault.header",
        ];
        // A backup holds it in one folder named after the vault's id, and
        // when it was written beside that folder, first.
        let mut backup = vec![
            "notes/".to_string(),
            ".upriv-meta/upriv-backup.json".to_string(),
        ];
        backup.extend(envelope.iter().map(|name| format!("notes/{name}")));
        assert_eq!(zip_names(&out), backup);
        let mut archive = ZipArchive::new(File::open(&out).unwrap()).unwrap();
        let envelope_found = StoreEnvelope::find(&archive).unwrap();
        assert_eq!(
            backup_written_in(&mut archive, envelope_found.package())
                .unwrap()
                .as_deref(),
            Some("20260529120000")
        );
        assert_eq!(
            backup_written(&out).unwrap().as_deref(),
            Some("20260529120000")
        );

        // An export holds the same envelope in its package, and no
        // `.upriv-meta/`: it is no backup.
        let package = Package::new("Notes-upriv", "notes");
        zip_store_with_config_to_path(
            &src,
            &StoreEnvelope::export(package),
            b"[vault]\n",
            "20260529120000",
            false,
            &[],
            &out,
            File::create(&out).unwrap(),
            &HashSet::new(),
            &Job::untracked(),
        )
        .unwrap();
        let mut packaged = vec!["Notes-upriv/".to_string(), "Notes-upriv/notes/".to_string()];
        packaged.extend(
            envelope
                .iter()
                .map(|name| format!("Notes-upriv/notes/{name}")),
        );
        assert_eq!(zip_names(&out), packaged);
        assert_eq!(backup_written(&out).unwrap(), None);
    }

    fn zip_names(path: &Path) -> Vec<String> {
        let mut archive = ZipArchive::new(File::open(path).unwrap()).unwrap();
        (0..archive.len())
            .map(|index| archive.by_index(index).unwrap().name().to_string())
            .collect()
    }

    #[test]
    fn store_estimate_counts_nested_names_and_empty_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path();
        let envelope = StoreEnvelope::backup("notes");
        let prefix = envelope.member(STORE_DIR_NAME);
        crate::host_fs::create_dir_all(store.join("data/ab")).unwrap();
        crate::host_fs::create_dir_all(store.join("index")).unwrap();
        crate::host_fs::write(store.join("data/ab/é.blob"), [1; 17]).unwrap();
        let overhead: u64 = ["data", "data/ab", "data/ab/é.blob", "index"]
            .iter()
            .map(|name| zip_entry_overhead(&format!("{prefix}/{name}")))
            .sum();
        assert_eq!(
            store_zip_bytes(store, &envelope).unwrap(),
            ZIP_SLACK + 17 + overhead
        );
    }

    #[cfg(unix)]
    #[test]
    fn store_estimate_refuses_a_directory_link() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path().join("store");
        std::fs::create_dir(&store).unwrap();
        std::os::unix::fs::symlink(tmp.path(), store.join("data")).unwrap();
        assert!(matches!(
            store_zip_bytes(&store, &StoreEnvelope::backup("notes")),
            Err(UprivError::VaultStoreInvalid { .. })
        ));
    }

    #[cfg(unix)]
    #[test]
    fn zip_listing_refuses_names_that_would_change_on_restore() {
        use std::os::unix::ffi::OsStrExt;
        for bytes in [br"a\b".as_slice(), b"invalid-\xff"] {
            let tmp = tempfile::tempdir().unwrap();
            let name = std::ffi::OsStr::from_bytes(bytes);
            std::fs::write(tmp.path().join(name), []).unwrap();
            assert!(matches!(
                sorted_zip_entries(tmp.path()),
                Err(UprivError::VaultStoreInvalid { .. })
            ));
        }
    }

    #[test]
    fn unpack_never_truncates_an_existing_file() {
        let tmp = tempfile::tempdir().unwrap();
        let zip = tmp.path().join("store.zip");
        write_zip(
            &zip,
            &[("notes/store/header/vault.header".to_owned(), vec![1])],
        );
        let dest = tmp.path().join("unpacked");
        let header = dest.join("header/vault.header");
        crate::host_fs::create_dir_all(dest.join("header")).unwrap();
        crate::host_fs::write(&header, [2]).unwrap();
        assert!(unzip_store_path(&zip, &dest, &Job::untracked()).is_err());
        assert_eq!(crate::host_fs::read(header).unwrap(), [2]);
    }

    #[test]
    fn import_handles_siblings_and_revisited_directories_without_directory_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let zip = tmp.path().join("store.zip");
        let dest = tmp.path().join("unpacked");
        let entries = [
            ("notes/store/header/vault.header".to_owned(), vec![1]),
            ("notes/store/data/aa/a.blob".to_owned(), vec![2; 65537]),
            ("notes/store/data/aa/b.blob".to_owned(), vec![3]),
            ("notes/store/data/bb/c.blob".to_owned(), vec![4]),
            ("notes/store/data/aa/d.blob".to_owned(), vec![5]),
        ];
        write_zip(&zip, &entries);
        verify_store_zip_entries(&zip, &Job::untracked()).unwrap();
        unzip_store_path(&zip, &dest, &Job::untracked()).unwrap();
        for (name, expected) in entries {
            let path = dest.join(name.strip_prefix("notes/store/").unwrap());
            assert_eq!(crate::host_fs::read(path).unwrap(), expected);
        }
    }

    #[test]
    fn ensure_created_dir_skips_revisited_folders_and_ancestors() {
        let dest = PathBuf::from("/vault/store");
        let mut created = HashSet::from([dest.clone()]);
        let mut calls = Vec::new();
        let mut record = |path: &Path| {
            ensure_created_dir(&mut created, path, |dir| {
                calls.push(dir.to_path_buf());
                Ok(())
            })
            .unwrap();
        };

        record(&dest.join("data/aa"));
        record(&dest.join("data"));
        record(&dest.join("data/bb"));
        record(&dest.join("data/aa"));
        record(&dest);
        assert_eq!(calls, vec![dest.join("data/aa"), dest.join("data/bb")]);
    }

    /// Run with cargo test --release -p upriv-core --lib store_transfer_cost_report -- --ignored --nocapture
    #[test]
    #[ignore]
    fn store_transfer_cost_report() {
        use crate::test_support::{data_folder_with, quiet_config, test_job_id, FAST_KDF};
        use crate::vault::{
            close_vault, create_vault, export_store_zip, fs_read_file, fs_write_file,
            import_store_from_archive_path, open_vault, save_backup_now,
        };
        use std::time::Instant;

        const PW: &[u8] = b"pass-word-ok";
        for (files, size) in [(1000, 4096), (16, 4 * 1024 * 1024)] {
            let (_tmp, root) = data_folder_with(&[]);
            let out = tempfile::tempdir().unwrap();
            create_vault(&root, quiet_config("notes", "Notes"), PW, FAST_KDF).unwrap();
            open_vault(&root, "notes", PW).unwrap();
            let data = vec![42; size];
            for i in 0..files {
                fs_write_file(&root, "notes", &format!("/f{i}.bin"), &data).unwrap();
            }
            close_vault(&root, "notes").unwrap();
            for i in 0..3 {
                let start = Instant::now();
                save_backup_now(&root, "notes", &test_job_id()).unwrap();
                let backup = start.elapsed();
                let start = Instant::now();
                let zip = export_store_zip(
                    &root,
                    "notes",
                    Default::default(),
                    out.path(),
                    &test_job_id(),
                )
                .unwrap();
                let export = start.elapsed();
                let config = quiet_config(&format!("copy{i}"), &format!("Copy {i}"));
                let start = Instant::now();
                let id = import_store_from_archive_path(
                    &root,
                    config,
                    zip.path.to_str().unwrap(),
                    false,
                    &test_job_id(),
                )
                .unwrap();
                eprintln!(
                    "{files} x {size} bytes: backup {backup:?}, export {export:?}, import {:?}",
                    start.elapsed()
                );
                open_vault(&root, &id, PW).unwrap();
                assert_eq!(fs_read_file(&root, &id, "/f0.bin").unwrap(), data);
                close_vault(&root, &id).unwrap();
            }
        }
    }

    #[test]
    fn store_zip_progress_counts_the_store_bytes() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join(crate::paths::STORE_DIR_NAME);
        crate::host_fs::create_dir_all(src.join("header")).unwrap();
        crate::host_fs::create_dir_all(src.join("data")).unwrap();
        crate::host_fs::write(src.join("header").join("vault.header"), b"header-bytes").unwrap();
        crate::host_fs::write(src.join("data").join("a.blob"), vec![1u8; 300_000]).unwrap();
        let id = crate::test_support::test_job_id();
        let job = Job::start(&id).unwrap();
        let out = tmp.path().join("store.zip");
        zip_store_with_config_to_path(
            &src,
            &StoreEnvelope::backup("notes"),
            b"[vault]\n",
            "20260529120000",
            true,
            &[],
            &out,
            File::create(&out).unwrap(),
            &HashSet::new(),
            &job,
        )
        .unwrap();
        let status = crate::session::job_status(&id).unwrap();
        assert_eq!(status.bytes_total, 300_012);
        assert_eq!(status.bytes_done, 300_012);
    }

    #[test]
    fn a_backup_and_an_export_both_unzip_to_their_store() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join(crate::paths::STORE_DIR_NAME);
        crate::host_fs::create_dir_all(src.join("header")).unwrap();
        crate::host_fs::create_dir_all(src.join("data")).unwrap();
        crate::host_fs::write(src.join("header").join("vault.header"), b"header-bytes").unwrap();
        crate::host_fs::write(src.join("data").join("a.blob"), b"cipher").unwrap();
        let config = b"[vault]\ndisplay_name = \"Notes\"\n";
        for (envelope, out_dir, backup) in [
            (StoreEnvelope::backup("notes"), "backup", true),
            (
                StoreEnvelope::export(Package::new("Notes-upriv", "notes")),
                "export",
                false,
            ),
        ] {
            let out = tmp.path().join("store.zip");
            let job = Job::untracked();
            zip_store_with_config_to_path(
                &src,
                &envelope,
                config,
                "20260529120000",
                backup,
                &[],
                &out,
                File::create(&out).unwrap(),
                &HashSet::new(),
                &job,
            )
            .unwrap();
            let zipped = crate::host_fs::read(&out).unwrap();
            let archive = ZipArchive::new(Cursor::new(zipped.as_slice())).unwrap();
            let found = StoreEnvelope::find(&archive).unwrap();
            assert_eq!(found, envelope);
            assert_eq!(found.package().vault, "notes");
            assert_eq!(
                read_store_zip_entry(Cursor::new(zipped.as_slice()), ZIP_CONFIG_ENTRY)
                    .unwrap()
                    .unwrap(),
                config
            );
            let dest = tmp.path().join(out_dir);
            unzip_store_bytes(&zipped, &dest, &Job::untracked()).unwrap();
            assert_eq!(
                crate::host_fs::read(dest.join("header").join("vault.header")).unwrap(),
                b"header-bytes"
            );
            assert_eq!(
                crate::host_fs::read(dest.join("data").join("a.blob")).unwrap(),
                b"cipher"
            );
        }
    }

    /// A backup of a vault holding a file of four pieces and a small one,
    /// and the zip's path.
    fn backup_of_two_files() -> (tempfile::TempDir, crate::paths::DataFolder, PathBuf) {
        use crate::test_support::FAST_KDF;
        use crate::vault::{close_vault, create_vault, fs_write_file, open_vault};
        const PW: &[u8] = b"pass-word-ok";
        let (tmp, root) = crate::test_support::data_folder_with(&[]);
        create_vault(
            &root,
            crate::test_support::quiet_config("notes", "Notes"),
            PW,
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", PW).unwrap();
        let big = crate::test_support::patterned(3 * u64::from(crate::store::CHUNK_SIZE) + 300, 3);
        fs_write_file(&root, "notes", "/big.bin", &big).unwrap();
        fs_write_file(&root, "notes", "/small.txt", b"small").unwrap();
        close_vault(&root, "notes").unwrap();
        let mut config =
            crate::config::load_vault_config(root.vault_dir("notes").unwrap()).unwrap();
        config.backup.enabled = true;
        crate::config::save_vault_config(root.vault_dir("notes").unwrap(), &config).unwrap();
        let zip = super::super::backup::close_backup_zip(&root, "notes", &Job::untracked())
            .unwrap()
            .path;
        (tmp, root, zip)
    }

    /// Every entry of the zip at `path`, by name, with its bytes.
    fn zip_entries(path: &Path) -> Vec<(String, Vec<u8>)> {
        let mut archive = ZipArchive::new(File::open(path).unwrap()).unwrap();
        (0..archive.len())
            .map(|at| {
                let mut entry = archive.by_index(at).unwrap();
                let mut bytes = Vec::new();
                entry.read_to_end(&mut bytes).unwrap();
                (entry.name().to_string(), bytes)
            })
            .collect()
    }

    /// A Stored zip at `path` of `entries`.
    fn write_zip(path: &Path, entries: &[(String, Vec<u8>)]) {
        let mut zip = ZipWriter::new(std::fs::File::create(path).unwrap());
        let options = FileOptions::default().compression_method(CompressionMethod::Stored);
        for (name, bytes) in entries {
            if name.ends_with('/') {
                zip.add_directory(name.as_str(), options).unwrap();
            } else {
                zip.start_file(name.as_str(), options).unwrap();
                zip.write_all(bytes).unwrap();
            }
        }
        zip.finish().unwrap();
    }

    /// A delete with no key reaches in a backup its header, index, positions
    /// list, and settings whole, and in each blob its key copy, the block at
    /// the start of every slot, and every record, the bodies of its pieces
    /// left as they are.
    #[test]
    fn the_ranges_of_a_backup_are_its_keys_and_each_blob_by_its_slots() {
        const KEY_COPY: u64 = crate::store::KEY_COPY_LEN;
        let (_tmp, root, zip) = backup_of_two_files();
        let ranges = store_zip_ranges(&zip).unwrap();
        assert!(ranges.windows(2).all(|pair| pair[0].0 < pair[1].0));
        let covered = |at: u64| {
            ranges
                .iter()
                .any(|&(start, len)| start <= at && at < start + len)
        };

        let spacing = u64::from(crate::store::CHUNK_SIZE) + 40;
        let store = root.vault_store_dir("notes").unwrap();
        let mut archive = ZipArchive::new(File::open(&zip).unwrap()).unwrap();
        let mut blobs = 0;
        for at in 0..archive.len() {
            let entry = archive.by_index_raw(at).unwrap();
            if entry.is_dir() {
                continue;
            }
            // `.upriv-meta/upriv-backup.json` sits beside `notes/`: it holds
            // no key, so it stays untouched.
            let name = entry.name();
            let name = name.strip_prefix("notes/").unwrap_or(name).to_string();
            let (start, len) = (entry.data_start(), entry.size());
            let whole = name == ZIP_CONFIG_ENTRY
                || name.starts_with("store/header/")
                || name.starts_with("store/index/")
                || name == format!("store/{POSITIONS_FILE_NAME}");
            if let Some(blob) = name.strip_prefix("store/data/") {
                blobs += 1;
                let mut file = File::open(store.join("data").join(blob)).unwrap();
                let records = record_chain(&mut file, 0, len).unwrap();
                assert!((0..KEY_COPY).all(|byte| covered(start + byte)));
                let mut slot = KEY_COPY;
                while slot < records[0].0 {
                    assert!((slot..slot + 24).all(|byte| covered(start + byte)));
                    if slot + 2 * KEY_COPY < records[0].0 {
                        assert!(!covered(start + slot + 2 * KEY_COPY), "a body stays");
                    }
                    slot += spacing;
                }
                for (record, record_len) in records {
                    assert!((record..record + record_len).all(|byte| covered(start + byte)));
                }
            } else {
                assert_eq!(
                    (start..start + len).all(&covered),
                    whole,
                    "{name}: whole or untouched"
                );
                assert!(whole || !(start..start + len).any(&covered), "{name}");
            }
        }
        assert_eq!(blobs, crate::store::list_blobs(&store).unwrap().len());
    }

    /// Only the whole overwrite is sure for a zip with no positions list, one
    /// written for another index, or one that does not read.
    #[test]
    fn an_over_budget_positions_list_requires_a_whole_backup_overwrite() {
        let (_tmp, _root, zip) = backup_of_two_files();
        let size = zip_entries(&zip)
            .into_iter()
            .find(|(name, _)| name.ends_with(POSITIONS_FILE_NAME))
            .unwrap()
            .1
            .len() as u64;
        assert!(store_zip_ranges_with_ram(&zip, Some(size * 32)).is_some());
        assert!(store_zip_ranges_with_ram(&zip, Some(size * 32 - 1)).is_none());
        assert!(store_zip_ranges_with_ram(&zip, None).is_none());
    }

    #[test]
    fn a_backup_with_no_list_or_a_stale_one_gives_no_ranges() {
        let (tmp, _root, zip) = backup_of_two_files();
        let entries = zip_entries(&zip);
        let positions = format!("notes/store/{POSITIONS_FILE_NAME}");
        assert!(entries.iter().any(|(name, _)| *name == positions));

        let unlisted = tmp.path().join("unlisted.zip");
        let without: Vec<_> = entries
            .iter()
            .filter(|(name, _)| *name != positions)
            .cloned()
            .collect();
        write_zip(&unlisted, &without);
        assert_eq!(store_zip_ranges(&unlisted), None);

        let stale = tmp.path().join("stale.zip");
        let mut changed = entries.clone();
        let index = format!("notes/store/{INDEX_DIR_NAME}/{INDEX_FILE_NAME}");
        let (_, bytes) = changed.iter_mut().find(|(name, _)| *name == index).unwrap();
        bytes[0] ^= 1;
        write_zip(&stale, &changed);
        assert_eq!(store_zip_ranges(&stale), None);

        let rewritten = tmp.path().join("rewritten.zip");
        write_zip(&rewritten, &entries);
        assert!(store_zip_ranges(&rewritten).is_some());

        // A zip cut off before its central directory has no ranges to give.
        let bytes = crate::host_fs::read(&zip).unwrap();
        let cut = zip.with_extension("cut");
        crate::host_fs::write(&cut, &bytes[..bytes.len() / 2]).unwrap();
        assert_eq!(store_zip_ranges(&cut), None);
    }

    /// A store zip's positions list unpacks with its store, as a file; a
    /// folder of that name does not.
    #[test]
    fn the_positions_list_unpacks_with_its_store() {
        let (tmp, _root, zip) = backup_of_two_files();
        let dest = tmp.path().join("unpacked");
        unzip_store_path(&zip, &dest, &Job::untracked()).unwrap();
        assert_eq!(
            crate::host_fs::read(dest.join(POSITIONS_FILE_NAME)).unwrap(),
            zip_entries(&zip)
                .into_iter()
                .find(|(name, _)| *name == format!("notes/store/{POSITIONS_FILE_NAME}"))
                .unwrap()
                .1
        );
        assert!(store_entry_allowed(Path::new(POSITIONS_FILE_NAME), false));
        assert!(!store_entry_allowed(Path::new(POSITIONS_FILE_NAME), true));
        assert!(!store_entry_allowed(
            &Path::new(POSITIONS_FILE_NAME).join("x"),
            false
        ));
    }

    #[test]
    fn a_store_at_the_root_or_in_three_folders_is_no_store_zip() {
        for header in [
            "store/header/vault.header",
            "Top/Outer/notes/store/header/vault.header",
        ] {
            let mut cursor = Cursor::new(Vec::new());
            let mut zip = ZipWriter::new(&mut cursor);
            let options = FileOptions::default().compression_method(CompressionMethod::Stored);
            zip.start_file("config.toml", options).unwrap();
            zip.write_all(b"[vault]\n").unwrap();
            zip.start_file(header, options).unwrap();
            zip.write_all(b"header-bytes").unwrap();
            zip.finish().unwrap();
            drop(zip);
            let archive = ZipArchive::new(Cursor::new(cursor.into_inner())).unwrap();
            assert_eq!(StoreEnvelope::find(&archive), None, "{header}");
        }
    }

    #[test]
    fn store_zip_keeps_config_out_of_the_store_tree() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join(crate::paths::STORE_DIR_NAME);
        crate::host_fs::create_dir_all(src.join("header")).unwrap();
        crate::host_fs::write(src.join("header").join("vault.header"), b"header-bytes").unwrap();
        crate::host_fs::write(src.join(STORE_DANGER_FILE_NAME), b"notice").unwrap();
        let config = b"[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\norder = 3\n";
        let out = tmp.path().join("store.zip");
        zip_store_with_config_to_path(
            &src,
            &StoreEnvelope::backup("notes"),
            config,
            "20260529120000",
            true,
            &[],
            &out,
            File::create(&out).unwrap(),
            &HashSet::new(),
            &Job::untracked(),
        )
        .unwrap();
        let zipped = crate::host_fs::read(&out).unwrap();
        let read = read_store_zip_entry(Cursor::new(zipped.clone()), ZIP_CONFIG_ENTRY)
            .unwrap()
            .unwrap();
        assert_eq!(read, config);
        let mut archive = ZipArchive::new(Cursor::new(zipped.clone())).unwrap();
        let names: Vec<String> = (0..archive.len())
            .map(|index| archive.by_index(index).unwrap().name().to_string())
            .collect();
        let danger = format!(
            "notes/{}/{STORE_DANGER_FILE_NAME}",
            crate::paths::STORE_DIR_NAME
        );
        for member in [danger.as_str(), "notes/config.toml", "notes/README.md"] {
            assert_eq!(
                names.iter().filter(|name| name.as_str() == member).count(),
                1,
                "{member}"
            );
        }
        let readme = read_store_zip_entry(Cursor::new(zipped.clone()), "README.md")
            .unwrap()
            .unwrap();
        let readme = String::from_utf8(readme).unwrap();
        assert!(readme.contains("Created: 2026-05-29T12:00:00Z"));
        assert!(readme.contains("Size: 18 B"));
        assert!(readme.contains("The complete ZIP is slightly larger."));
        let dest = tmp.path().join("out");
        unzip_store_bytes(&zipped, &dest, &Job::untracked()).unwrap();
        assert!(!dest.join("config.toml").host_exists());
        assert!(!dest.join("README.md").host_exists());
        assert!(!dest.join(STORE_DANGER_FILE_NAME).host_exists());
        assert_eq!(
            crate::host_fs::read(dest.join("header").join("vault.header")).unwrap(),
            b"header-bytes"
        );
    }

    #[test]
    fn unzip_rejects_a_file_outside_the_store_tree() {
        let mut cursor = Cursor::new(Vec::new());
        let mut zip = ZipWriter::new(&mut cursor);
        let options = FileOptions::default().compression_method(CompressionMethod::Stored);
        zip.start_file("notes/store/header/vault.header", options)
            .unwrap();
        zip.write_all(b"header-bytes").unwrap();
        zip.start_file("notes/vault.header", options).unwrap();
        zip.write_all(b"not-under-header").unwrap();
        zip.start_file("notes/notes.txt", options).unwrap();
        zip.write_all(b"nope").unwrap();
        zip.finish().unwrap();
        drop(zip);
        let tmp = tempfile::tempdir().unwrap();
        let err = unzip_store_bytes(
            &cursor.into_inner(),
            &tmp.path().join("out"),
            &Job::untracked(),
        )
        .unwrap_err();
        assert!(matches!(err, UprivError::VaultStoreInvalid { .. }));
    }

    #[test]
    fn unzip_leaves_out_what_the_store_root_holds_beside_the_store() {
        let mut cursor = Cursor::new(Vec::new());
        let mut zip = ZipWriter::new(&mut cursor);
        let options = FileOptions::default().compression_method(CompressionMethod::Stored);
        zip.start_file("notes/store/header/vault.header", options)
            .unwrap();
        zip.write_all(b"header-bytes").unwrap();
        zip.start_file(format!("notes/store/{POSITIONS_FILE_NAME}"), options)
            .unwrap();
        zip.write_all(b"positions").unwrap();
        for stray in [
            "notes/store/WARNING-OF-ANOTHER-NAME.md",
            "notes/store/.DS_Store",
            "notes/store/positions.json.tmp.1.2",
            "notes/store/@eaDir/header",
        ] {
            zip.start_file(stray, options).unwrap();
            zip.write_all(b"not ciphertext").unwrap();
        }
        zip.add_directory("notes/store/.stfolder/", options)
            .unwrap();
        zip.finish().unwrap();
        drop(zip);
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("out");
        unzip_store_bytes(&cursor.into_inner(), &dest, &Job::untracked()).unwrap();
        let mut names: Vec<String> = crate::host_fs::read_dir(&dest)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, ["header", POSITIONS_FILE_NAME]);
        assert_eq!(
            crate::host_fs::read(dest.join("header").join("vault.header")).unwrap(),
            b"header-bytes"
        );
    }

    #[test]
    fn unzip_rejects_a_header_at_the_zip_root() {
        for name in ["vault.header", "vault.header.copy"] {
            let mut cursor = Cursor::new(Vec::new());
            let mut zip = ZipWriter::new(&mut cursor);
            let options = FileOptions::default().compression_method(CompressionMethod::Stored);
            zip.start_file(name, options).unwrap();
            zip.write_all(b"not-under-header").unwrap();
            zip.finish().unwrap();
            drop(zip);
            let tmp = tempfile::tempdir().unwrap();
            let err = unzip_store_bytes(
                &cursor.into_inner(),
                &tmp.path().join("out"),
                &Job::untracked(),
            )
            .unwrap_err();
            assert!(
                matches!(err, UprivError::VaultStoreInvalid { .. }),
                "{name}"
            );
        }
    }

    #[test]
    fn unzip_rejects_a_path_that_leaves_the_archive() {
        let mut cursor = Cursor::new(Vec::new());
        let mut zip = ZipWriter::new(&mut cursor);
        let options = FileOptions::default().compression_method(CompressionMethod::Stored);
        zip.start_file("../header/vault.header", options).unwrap();
        zip.write_all(b"outside").unwrap();
        zip.finish().unwrap();
        drop(zip);
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("out");
        let err = unzip_store_bytes(&cursor.into_inner(), &dest, &Job::untracked()).unwrap_err();
        assert!(matches!(err, UprivError::VaultStoreInvalid { .. }));
        assert!(!dest.join("header").join("vault.header").host_exists());
    }

    #[test]
    fn unzip_rejects_an_archive_that_expands_far_past_its_size() {
        let mut cursor = Cursor::new(Vec::new());
        let mut zip = ZipWriter::new(&mut cursor);
        let options = FileOptions::default().compression_method(CompressionMethod::Deflated);
        zip.start_file("notes/store/header/vault.header", options)
            .unwrap();
        zip.write_all(b"header-bytes").unwrap();
        zip.start_file("notes/store/data/zeros", options).unwrap();
        zip.write_all(&vec![0u8; 64 * 1024]).unwrap();
        zip.finish().unwrap();
        drop(zip);
        let bytes = cursor.into_inner();
        assert!(bytes.len() < 8 * 1024);
        let tmp = tempfile::tempdir().unwrap();
        let err =
            unzip_store_bytes(&bytes, &tmp.path().join("out"), &Job::untracked()).unwrap_err();
        assert!(matches!(err, UprivError::VaultStoreInvalid { .. }));
    }

    #[test]
    fn verification_checks_the_tail_of_a_blob_after_reusing_the_buffer() {
        let tmp = tempfile::tempdir().unwrap();
        let zip = tmp.path().join("store.zip");
        write_zip(
            &zip,
            &[
                ("notes/store/header/vault.header".to_owned(), vec![1]),
                ("notes/store/data/aa/a.blob".to_owned(), vec![2; 65537]),
            ],
        );
        let mut bytes = crate::host_fs::read(&zip).unwrap();
        let last = {
            let mut archive = ZipArchive::new(Cursor::new(&bytes)).unwrap();
            let blob = archive.by_index(1).unwrap();
            blob.data_start() + blob.size() - 1
        };
        bytes[last as usize] ^= 1;
        crate::host_fs::write(&zip, bytes).unwrap();
        assert!(verify_store_zip_entries(&zip, &Job::untracked()).is_err());
    }

    #[test]
    fn verify_requires_identical_index_copies() {
        let tmp = tempfile::tempdir().unwrap();
        let good = tmp.path().join("good.zip");
        write_index_pair(&good, b"sealed", b"sealed");
        let job = Job::untracked();
        verify_store_zip_copies(&good, &job).unwrap();

        let drifted = tmp.path().join("drifted.zip");
        write_index_pair(&drifted, b"sealed", b"other");
        assert!(verify_store_zip_copies(&drifted, &job).is_err());

        let missing = tmp.path().join("missing.zip");
        write_index_pair(&missing, b"sealed", b"");
        assert!(verify_store_zip_copies(&missing, &job).is_err());
    }

    #[test]
    fn verify_ends_at_a_stop() {
        let tmp = tempfile::tempdir().unwrap();
        let good = tmp.path().join("good.zip");
        write_index_pair(&good, b"sealed", b"sealed");
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let stopped = verify_store_zip_copies(&good, &Job::stopped_by(stop));
        assert!(matches!(stopped, Err(UprivError::JobStopped)));
    }

    fn write_index_pair(path: &Path, primary: &[u8], copy: &[u8]) {
        let file = File::create(path).unwrap();
        let mut zip = ZipWriter::new(file);
        let options = FileOptions::default().compression_method(CompressionMethod::Stored);
        let primary_name = format!(
            "notes/{}/{}/{}",
            crate::paths::STORE_DIR_NAME,
            crate::store::INDEX_DIR_NAME,
            crate::store::INDEX_FILE_NAME
        );
        let copy_name = format!(
            "notes/{}/{}/{}",
            crate::paths::STORE_DIR_NAME,
            crate::store::INDEX_DIR_NAME,
            crate::store::INDEX_COPY_FILE_NAME
        );
        zip.start_file("notes/store/header/vault.header", options)
            .unwrap();
        zip.write_all(b"header").unwrap();
        zip.start_file(&primary_name, options).unwrap();
        zip.write_all(primary).unwrap();
        if !copy.is_empty() {
            zip.start_file(&copy_name, options).unwrap();
            zip.write_all(copy).unwrap();
        }
        zip.start_file("notes/store/data/note.blob", options)
            .unwrap();
        zip.write_all(b"cipher").unwrap();
        zip.finish().unwrap();
    }

    #[test]
    fn a_stop_between_two_entries_ends_the_zip_without_a_panic() {
        let id = crate::test_support::test_job_id();
        let job = Job::start(&id).unwrap();
        let mut zip = ZipWriter::new(job_zip_file(&job, Cursor::new(Vec::new())));
        let options = FileOptions::default().compression_method(CompressionMethod::Stored);
        zip.start_file("a.txt", options).unwrap();
        zip.write_all(b"first entry").unwrap();
        crate::session::stop_job(&id).unwrap();
        // The next entry first finishes this one, and the stop refuses that.
        assert!(zip.start_file("b.txt", options).is_err());
        // The drop finishes the zip once more: that fails too.
        drop(zip);
    }

    #[test]
    fn a_stopped_store_zip_cannot_finish_a_buffered_header_on_drop() {
        let job = Job::untracked();
        let mut dest = Cursor::new(Vec::new());
        let (mut zip, skipped) = job.backup_step(|| {
            let mut zip = ZipWriter::new(store_zip_file(&job, &mut dest).unwrap());
            let options = FileOptions::default().compression_method(CompressionMethod::Stored);
            zip.start_file("first", options).unwrap();
            zip.write_all(b"payload").unwrap();
            job.stop_backup_alone();
            assert!(zip.start_file("second", options).is_err());
            zip
        });
        assert!(skipped);
        assert!(!job.halted());
        assert!(zip.finish().is_err());
        drop(zip);
        assert!(dest.into_inner().is_empty());
    }

    #[test]
    fn store_zip_seeks_match_an_unbuffered_cursor() {
        let job = Job::untracked();
        let mut expected = Cursor::new(vec![11; 17]);
        expected.set_position(7);
        let mut actual = expected.clone();
        let mut out = store_zip_file(&job, &mut actual).unwrap();
        let bytes = vec![9; ZIP_WRITE_BUFFER + 1];
        for (seek, n) in [
            (SeekFrom::Current(0), ZIP_WRITE_BUFFER - 1),
            (SeekFrom::Start(12), 3),
            (SeekFrom::Current(-2), 1),
            (SeekFrom::Start(7 + ZIP_WRITE_BUFFER as u64 - 1), 1),
            (SeekFrom::Current(-10), 12),
            (SeekFrom::End(-7), 4),
            (SeekFrom::Current(-2), ZIP_WRITE_BUFFER),
            (SeekFrom::Start(1), 17),
            (SeekFrom::Current(-9), ZIP_WRITE_BUFFER + 1),
            (SeekFrom::End(3), 0),
            (SeekFrom::Current(0), 19),
        ] {
            assert_eq!(out.seek(seek).unwrap(), expected.seek(seek).unwrap());
            out.write_all(&bytes[..n]).unwrap();
            expected.write_all(&bytes[..n]).unwrap();
            assert_eq!(out.stream_position().unwrap(), expected.position());
        }
        out.seek(SeekFrom::Current(-10)).unwrap();
        expected.seek(SeekFrom::Current(-10)).unwrap();
        out.flush().unwrap();
        assert!(out.buf.iter().all(|&byte| byte == 0));
        drop(out);
        assert_eq!(actual, expected);
    }

    #[test]
    fn readable_zip_seeks_wipe_the_previous_payload_immediately() {
        let job = Job::untracked();
        let mut dest = Cursor::new(Vec::new());
        let mut out = job_zip_file(&job, &mut dest);
        out.write_all(&[9; 1024]).unwrap();
        out.rewind().unwrap();
        assert!(out.buf.iter().all(|&byte| byte == 0));
        out.write_all(&[3; 8]).unwrap();
        out.flush().unwrap();
        assert!(out.buf.iter().all(|&byte| byte == 0));
    }

    /// A file that fails its `fail_at`-th write, then answers again, as a
    /// drive that drops one write.
    struct DropsOneWrite {
        inner: Cursor<Vec<u8>>,
        writes: usize,
        fail_at: usize,
    }

    impl Write for DropsOneWrite {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.writes += 1;
            if self.writes == self.fail_at {
                return Err(std::io::Error::other("the drive dropped a write"));
            }
            self.inner.write(buf)
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl Seek for DropsOneWrite {
        fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
            self.inner.seek(pos)
        }
    }

    #[test]
    fn buffered_store_headers_match_the_unbuffered_zip_in_one_write() {
        fn archive(out: impl Write + Seek) {
            let mut zip = ZipWriter::new(out);
            let options = FileOptions::default()
                .last_modified_time(zip::DateTime::default())
                .compression_method(CompressionMethod::Stored);
            for i in 0..64 {
                zip.start_file(format!("data/{i}.blob"), options.large_file(i == 1))
                    .unwrap();
                zip.write_all(&[i; 1024]).unwrap();
            }
            zip.finish().unwrap().flush().unwrap();
        }
        let mut expected = Cursor::new(Vec::new());
        archive(&mut expected);
        let mut file = DropsOneWrite {
            inner: Cursor::new(Vec::new()),
            writes: 0,
            fail_at: 2,
        };
        archive(store_zip_file(&Job::untracked(), &mut file).unwrap());
        assert_eq!(file.writes, 1);
        assert_eq!(file.inner, expected);
    }

    #[test]
    fn failed_flush_after_a_patch_wipes_the_tail_and_cannot_be_retried() {
        let job = Job::untracked();
        let mut file = DropsOneWrite {
            inner: Cursor::new(Vec::new()),
            writes: 0,
            fail_at: 1,
        };
        let mut out = store_zip_file(&job, &mut file).unwrap();
        out.write_all(&[7; 4096]).unwrap();
        out.rewind().unwrap();
        out.write_all(&[3; 8]).unwrap();
        assert!(out.flush().is_err());
        assert!(out.buf.iter().all(|&byte| byte == 0));
        assert!(out.write_all(b"retry").is_err());
        assert!(out.rewind().is_err());
        assert!(out.flush().is_err());
        drop(out);
        assert_eq!(file.writes, 1);
    }

    #[test]
    fn a_failed_store_header_patch_is_not_retried_on_drop() {
        let job = Job::untracked();
        let mut file = DropsOneWrite {
            inner: Cursor::new(Vec::new()),
            writes: 0,
            // Flush header, write unbuffered payload, then patch the header.
            fail_at: 3,
        };
        let mut zip = ZipWriter::new(store_zip_file(&job, &mut file).unwrap());
        let options = FileOptions::default().compression_method(CompressionMethod::Stored);
        zip.start_file("data/blob", options).unwrap();
        zip.write_all(&vec![7; ZIP_WRITE_BUFFER]).unwrap();
        assert!(zip.finish().is_err());
        drop(zip);
        assert_eq!(file.writes, 3);
    }

    #[test]
    fn an_interrupted_sync_retries_only_the_sync() {
        let mut calls = 0;
        let result = retry_interrupted(|| {
            calls += 1;
            if calls == 1 {
                return Err(std::io::Error::from(ErrorKind::Interrupted));
            }
            Err::<(), _>(std::io::Error::from(ErrorKind::PermissionDenied))
        });
        assert_eq!(result.unwrap_err().kind(), ErrorKind::PermissionDenied);
        assert_eq!(calls, 2);
    }

    #[test]
    fn a_failed_header_rewrite_ends_the_zip_without_a_panic() {
        // The first two writes carry the entry's header and its bytes; the
        // third, that header rewritten in place once the entry's size is known.
        let file = DropsOneWrite {
            inner: Cursor::new(Vec::new()),
            writes: 0,
            fail_at: 3,
        };
        let mut zip = ZipWriter::new(buffered_zip_file(file));
        let options = FileOptions::default().compression_method(CompressionMethod::Stored);
        zip.start_file("a.txt", options).unwrap();
        zip.write_all(b"first entry").unwrap();
        assert!(zip.finish().is_err());
        drop(zip);
    }

    #[test]
    fn a_paced_file_sends_each_window_and_keeps_every_byte() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Notes-upriv.zip.upriv-part");
        let mut file = PacedFile {
            window: 4096,
            ..PacedFile::new(File::create(&path).unwrap())
        };
        let body: Vec<u8> = (0..64 * 1024u32).map(|n| (n % 251) as u8).collect();
        for part in body.chunks(1000) {
            file.write_all(part).unwrap();
        }
        // A header rewritten in place, as the zip writer does, then more bytes.
        file.seek(SeekFrom::Start(10)).unwrap();
        file.write_all(b"header").unwrap();
        file.seek(SeekFrom::End(0)).unwrap();
        file.write_all(&body[..5000]).unwrap();
        #[cfg(target_os = "linux")]
        {
            assert!(file.ranges, "a local file takes ranges");
            assert!(file.sent_to >= 64 * 1024);
        }
        drop(file.into_file());
        crate::paths::sync_file_durable(&path).unwrap();
        let mut want = body.clone();
        want[10..16].copy_from_slice(b"header");
        want.extend_from_slice(&body[..5000]);
        assert_eq!(crate::host_fs::read(&path).unwrap(), want);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn only_a_file_that_cannot_send_a_range_is_flushed_instead() {
        let os = std::io::Error::from_raw_os_error;
        for code in [libc::ENOSYS, libc::EINVAL, libc::ESPIPE, libc::EOPNOTSUPP] {
            assert!(range_unsupported(&os(code)), "{code}");
        }
        // A write error fails the file.
        for code in [libc::EIO, libc::ENOSPC] {
            assert!(!range_unsupported(&os(code)), "{code}");
        }
    }

    #[test]
    fn the_zip_buffer_keeps_every_byte_in_order() {
        let mut out = buffered_zip_file(Cursor::new(Vec::new()));
        let big = vec![7u8; ZIP_WRITE_BUFFER + 1];
        out.write_all(b"small").unwrap();
        out.write_all(&big).unwrap();
        out.seek(SeekFrom::Start(1)).unwrap();
        out.write_all(b"M").unwrap();
        out.seek(SeekFrom::End(0)).unwrap();
        out.write_all(b"tail").unwrap();
        out.flush().unwrap();
        assert_eq!(out.len, 0);
        assert!(out.buf.iter().all(|&byte| byte == 0));
        let mut want = b"sMall".to_vec();
        want.extend_from_slice(&big);
        want.extend_from_slice(b"tail");
        assert_eq!(out.inner.into_inner(), want);
    }

    #[test]
    fn large_file_flag_triggers_at_4_gib_boundary() {
        assert!(!entry_uses_large_file(0));
        assert!(!entry_uses_large_file(u64::from(u32::MAX) - 1));
        assert!(entry_uses_large_file(u64::from(u32::MAX)));
        assert!(entry_uses_large_file(u64::from(u32::MAX) + 1));
    }

    #[test]
    fn unzip_store_rejects_duplicate_entries() {
        let mut raw = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut raw);
            let opts = FileOptions::default().compression_method(CompressionMethod::Stored);
            zip.start_file("notes/store/header/vault.header", opts)
                .unwrap();
            zip.write_all(b"first").unwrap();
            zip.start_file("notes/store/index/root.idx.enc", opts)
                .unwrap();
            zip.write_all(b"idx-1").unwrap();
            zip.start_file("notes/store/index/root.idx.enc", opts)
                .unwrap();
            zip.write_all(b"idx-2").unwrap();
            zip.finish().unwrap();
        }
        let dest = tempfile::tempdir().unwrap();
        let err = unzip_store_bytes(&raw.into_inner(), dest.path(), &Job::untracked()).unwrap_err();
        assert!(matches!(err, UprivError::VaultStoreInvalid { .. }));

        // Also reject case-colliding duplicate entries (e.g. for macOS/Windows).
        let mut raw_case = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut raw_case);
            let opts = FileOptions::default().compression_method(CompressionMethod::Stored);
            zip.start_file("notes/store/header/vault.header", opts)
                .unwrap();
            zip.write_all(b"first").unwrap();
            zip.start_file("notes/store/header/VAULT.HEADER", opts)
                .unwrap();
            zip.write_all(b"second").unwrap();
            zip.finish().unwrap();
        }
        let dest2 = tempfile::tempdir().unwrap();
        let err2 =
            unzip_store_bytes(&raw_case.into_inner(), dest2.path(), &Job::untracked()).unwrap_err();
        assert!(matches!(err2, UprivError::VaultStoreInvalid { .. }));
    }
}
