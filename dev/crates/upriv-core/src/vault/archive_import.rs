//! What the imports of a chosen archive share.
//!
//! A `.zip` of files (`super::files_zip`) and a `.7z` (`super::seven_zip`) make
//! a new vault from what the archive's own list of files says. Before the
//! vault exists, [`ready_to_unpack`] asks about the files that cannot go in,
//! checks the room for the rest, and asks about an archive that unpacks to far
//! more than its size.
//!
//! Reading a `.zip`, a vault's too (`super::zip_io`), [`zip_entries`] lists
//! its entries whatever state each is in; [`NotedSource`] tells a failure of
//! the archive's own file, which ends the import, from damage in one entry,
//! which costs that entry; and [`SizedEntry`] holds each entry to the size it
//! declares.

use std::cell::Cell;
use std::collections::HashSet;
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::path::Path;

use zip::read::ZipFile;
use zip::result::ZipError;
use zip::ZipArchive;

use crate::error::{ImportBlockReason, Result, UprivError};
use crate::host_fs::{File, HostFsQuery};
use crate::paths::DataFolder;

use super::os_import::{ensure_import_room, Blocked, BlockedItems};
use super::unread::GapReader;

/// More files than this in one archive asks first. The new vault's index
/// holds a node for each in RAM: about 1.1 GB for this many.
const LARGE_ARCHIVE_FILES: u64 = 500_000;
/// Files that unpack to more than this many times the archive's size, and to
/// more than [`LARGE_ARCHIVE_BYTES`], ask first. Text, logs, and database
/// dumps stay far below it.
const LARGE_ARCHIVE_FACTOR: u64 = 64;
const LARGE_ARCHIVE_BYTES: u64 = 1_000_000_000;

const S_IFMT: u32 = 0o170000;
const S_IFLNK: u32 = 0o120000;

/// What the person already answered about a chosen archive.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ArchiveAnswers {
    /// Its files that cannot be imported.
    pub blocked_items: BlockedItems,
    /// Import it although it unpacks to far more than its size
    /// (`ImportUnpacksLarge`).
    pub allow_large: bool,
}

pub(super) fn archive_invalid(detail: impl Into<String>) -> UprivError {
    UprivError::ImportArchiveInvalid {
        detail: detail.into(),
    }
}

/// The chosen `.zip` at `path`, an absolute path, open, and its size. A part
/// of it the disk does not read gives zeros, which fail the checksum of the
/// entry they are in and cost no other.
pub(super) fn open_archive(path: &Path) -> Result<(GapReader, u64)> {
    if !path.is_absolute() || !path.host_is_file() {
        return Err(UprivError::ImportArchiveNotFound(path.to_path_buf()));
    }
    let file = File::open(path).map_err(|error| open_error(path, error))?;
    let len = file.metadata()?.len();
    Ok((GapReader::of_chosen(file, len, path), len))
}

/// Why the archive at `path` did not open. One that is gone, or that the
/// system does not let this user read, is the chosen archive's failure, never
/// the data folder's (`io_error`).
pub(super) fn open_error(path: &Path, error: std::io::Error) -> UprivError {
    match crate::paths::nofollow_reject(&error) {
        Some(crate::paths::NofollowReject::Symlink) => UprivError::VaultStoreInvalid {
            path: path.to_path_buf(),
            detail: "refusing a symlink".into(),
        },
        Some(crate::paths::NofollowReject::NonFile) => UprivError::VaultStoreInvalid {
            path: path.to_path_buf(),
            detail: "refusing a non-file".into(),
        },
        None => match error.kind() {
            ErrorKind::NotFound | ErrorKind::PermissionDenied => {
                UprivError::ImportArchiveNotFound(path.to_path_buf())
            }
            _ => error.into(),
        },
    }
}

/// What the files that go into the vault come to, by the archive's own list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Unpacked {
    /// The archive's own size.
    pub packed: u64,
    pub bytes: u64,
    pub files: u64,
}

impl Unpacked {
    /// An archive of `packed` bytes whose files declare `sizes`.
    pub(super) fn of(packed: u64, sizes: impl IntoIterator<Item = u64>) -> Self {
        let mut unpacked = Self {
            packed,
            bytes: 0,
            files: 0,
        };
        for size in sizes {
            unpacked.bytes = unpacked.bytes.saturating_add(size);
            unpacked.files += 1;
        }
        unpacked
    }

    /// Whether to ask before unpacking it, with [`LARGE_ARCHIVE_FILES`] as
    /// `max_files`.
    fn is_large(self, max_files: u64) -> bool {
        self.files > max_files
            || (self.bytes > LARGE_ARCHIVE_BYTES
                && self.bytes > self.packed.saturating_mul(LARGE_ARCHIVE_FACTOR))
    }
}

/// The questions and the room, before anything is made, in the order the
/// person hears them: the files that cannot go in (`ImportBlocked`), the room
/// for the rest (`ImportSpaceShort`), and a size far past the archive's
/// (`ImportUnpacksLarge`). A question `answers` already settled is not asked
/// again, unless no file would be left.
pub(super) fn ready_to_unpack(
    root: &DataFolder,
    blocked: &mut Blocked,
    unpacked: Unpacked,
    answers: ArchiveAnswers,
) -> Result<()> {
    blocked.whole |= unpacked.files == 0;
    blocked.ask(answers.blocked_items)?;
    ensure_import_room(root, unpacked.bytes, unpacked.files)?;
    if unpacked.is_large(LARGE_ARCHIVE_FILES) && !answers.allow_large {
        return Err(UprivError::ImportUnpacksLarge {
            packed: unpacked.packed,
            bytes: unpacked.bytes,
            files: unpacked.files,
        });
    }
    Ok(())
}

/// One entry of a `.zip`, as the archive's own lists show it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ZipEntryMeta {
    pub index: usize,
    /// Its path, with `/` between its parts and none at its ends. Empty when
    /// its header is damaged and no name is left for it ([`zip_entries`]).
    pub name: String,
    pub is_dir: bool,
    pub declared_size: u64,
    pub symlink: bool,
    /// Why its data cannot be read.
    pub blocked: Option<ImportBlockReason>,
}

impl ZipEntryMeta {
    fn of(index: usize, file: &ZipFile<'_>, blocked: Option<ImportBlockReason>) -> Self {
        let (name, is_dir) = listed_name(file.name());
        let mode = file.unix_mode().unwrap_or(0);
        Self {
            index,
            name,
            is_dir,
            declared_size: file.size(),
            symlink: mode & S_IFMT == S_IFLNK,
            blocked,
        }
    }
}

/// The path a `.zip` lists as `listed`, with `/` between its parts and none at
/// its ends, and whether it is a folder's.
pub(super) fn listed_name(listed: &str) -> (String, bool) {
    let name = listed.replace('\\', "/").trim_matches('/').to_string();
    (name, listed.ends_with(['/', '\\']))
}

/// Every entry of `archive`, in its order. One the zip reader does not open
/// comes with why (`blocked`), and the listing goes on; only a failure of the
/// archive's own file (`source_failed`, [`NotedSource`]) ends it.
pub(super) fn zip_entries<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    source_failed: &Cell<bool>,
) -> Result<Vec<ZipEntryMeta>> {
    let mut entries = Vec::with_capacity(archive.len());
    // The entries whose own header is damaged.
    let mut unnamed = Vec::new();
    for index in 0..archive.len() {
        let opened = archive
            .by_index(index)
            .map(|file| ZipEntryMeta::of(index, &file, None));
        // An entry the reader refuses still has a header that names it.
        let listed = match opened {
            Err(error) if !source_failed.get() => {
                let reason = block_reason(&error);
                archive
                    .by_index_raw(index)
                    .map(|file| ZipEntryMeta::of(index, &file, Some(reason)))
            }
            opened => opened,
        };
        match listed {
            Ok(entry) => entries.push(entry),
            Err(error) if source_failed.get() => return Err(zip_error(error, source_failed)),
            Err(_) => unnamed.push(index),
        }
    }
    if unnamed.is_empty() {
        return Ok(entries);
    }
    // Their names are the ones the archive lists that no other entry took:
    // fewer than the entries when a path is there twice.
    let taken: HashSet<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
    let mut left: Vec<(String, bool)> = archive
        .file_names()
        .map(listed_name)
        .filter(|(name, _)| !taken.contains(name.as_str()))
        .collect();
    left.sort_unstable();
    let mut left = left.into_iter();
    entries.extend(unnamed.into_iter().map(|index| {
        let (name, is_dir) = left.next().unwrap_or_default();
        ZipEntryMeta {
            index,
            name,
            is_dir,
            declared_size: 0,
            symlink: false,
            blocked: Some(ImportBlockReason::Damaged),
        }
    }));
    Ok(entries)
}

/// What a failure of the zip reader answers: the failure of the archive's own
/// file when that file failed below it (`source_failed`, [`NotedSource`]),
/// else the archive's fault.
pub(super) fn zip_error(error: ZipError, source_failed: &Cell<bool>) -> UprivError {
    match error {
        ZipError::Io(io) if source_failed.get() => UprivError::Io(io),
        error => archive_invalid(error.to_string()),
    }
}

/// Why an entry the zip reader refused with `error` cannot be read.
fn block_reason(error: &ZipError) -> ImportBlockReason {
    match error {
        ZipError::UnsupportedArchive(ZipError::PASSWORD_REQUIRED) => ImportBlockReason::Locked,
        ZipError::UnsupportedArchive(_) => ImportBlockReason::Unsupported,
        _ => ImportBlockReason::Damaged,
    }
}

/// The archive's own file, noting a read or a seek of it that fails: a
/// failure of the zip reader after it, in the directory, an entry's header,
/// or an entry's data, is that failure, not damage. An interrupted read is
/// tried again by its caller, so it is no failure.
pub(super) struct NotedSource<'n, R> {
    inner: R,
    failed: &'n Cell<bool>,
}

impl<'n, R> NotedSource<'n, R> {
    pub(super) fn new(inner: R, failed: &'n Cell<bool>) -> Self {
        Self { inner, failed }
    }

    fn note<T>(&self, result: std::io::Result<T>) -> std::io::Result<T> {
        if is_failure(&result) {
            self.failed.set(true);
        }
        result
    }
}

impl<R: Read> Read for NotedSource<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let read = self.inner.read(buf);
        self.note(read)
    }
}

impl<R: Seek> Seek for NotedSource<'_, R> {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        let sought = self.inner.seek(pos);
        self.note(sought)
    }
}

/// The bytes of one file to copy, held to the size it was listed with. One
/// that holds more fails, so the room checked before the vault existed holds,
/// and so does one that ends early. Its end is still read, so the zip reader
/// checks an entry's checksum.
pub(super) struct SizedEntry<R> {
    inner: R,
    /// Bytes it still has to give.
    left: u64,
    failed: bool,
}

impl<R> SizedEntry<R> {
    pub(super) fn new(inner: R, size: u64) -> Self {
        Self {
            inner,
            left: size,
            failed: false,
        }
    }

    /// A read failed: the file's data, or what was chosen below it, not where
    /// the bytes were going.
    pub(super) fn failed(&self) -> bool {
        self.failed
    }
}

impl<R: Read> SizedEntry<R> {
    fn read_sized(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        if self.left == 0 {
            return match self.inner.read(&mut buf[..1])? {
                0 => Ok(0),
                _ => Err(std::io::Error::new(
                    ErrorKind::InvalidData,
                    "a file holds more than its size",
                )),
            };
        }
        let max = buf
            .len()
            .min(usize::try_from(self.left).unwrap_or(usize::MAX));
        let n = self.inner.read(&mut buf[..max])?;
        if n == 0 {
            return Err(ErrorKind::UnexpectedEof.into());
        }
        self.left -= n as u64;
        Ok(n)
    }
}

impl<R: Read> Read for SizedEntry<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let read = self.read_sized(buf);
        self.failed |= is_failure(&read);
        read
    }
}

/// An error that ends a read, not an interruption its caller tries again.
fn is_failure<T>(result: &std::io::Result<T>) -> bool {
    result
        .as_ref()
        .is_err_and(|error| error.kind() != ErrorKind::Interrupted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::stored_bytes;
    use crate::test_support::data_folder_with;
    use crate::vault::os_import::with_free_bytes;

    fn unpacked(packed: u64, bytes: u64, files: u64) -> Unpacked {
        Unpacked {
            packed,
            bytes,
            files,
        }
    }

    fn locked() -> Blocked {
        let mut blocked = Blocked::default();
        blocked.add("a.txt".into(), ImportBlockReason::Locked);
        blocked
    }

    #[test]
    fn an_archive_adds_up_the_files_that_go_in() {
        assert_eq!(Unpacked::of(10, [1, 2, 3]), unpacked(10, 6, 3));
        // Sizes no drive holds stay the largest number, which none has free.
        assert_eq!(Unpacked::of(10, [u64::MAX, 5]), unpacked(10, u64::MAX, 2));
    }

    #[test]
    fn a_large_archive_unpacks_far_past_its_size_or_holds_too_many_files() {
        let packed = 100_000_000;
        let at_factor = packed * LARGE_ARCHIVE_FACTOR;
        assert!(!unpacked(packed, at_factor, 1).is_large(10));
        assert!(unpacked(packed, at_factor + 1, 1).is_large(10));
        // A small archive that unpacks to a normal size, whatever its ratio.
        assert!(!unpacked(1_000, LARGE_ARCHIVE_BYTES, 1).is_large(10));
        assert!(unpacked(1_000, LARGE_ARCHIVE_BYTES + 1, 1).is_large(10));

        assert!(!unpacked(packed, 5, 10).is_large(10));
        assert!(unpacked(packed, 5, 11).is_large(10));
    }

    #[test]
    fn the_blocked_files_come_first_then_the_room_then_the_size() {
        let (_tmp, root) = data_folder_with(&[]);
        let huge = unpacked(1_000, 2 * LARGE_ARCHIVE_BYTES, 3);
        let needed = stored_bytes(huge.bytes, huge.files);
        let leave_out = ArchiveAnswers {
            blocked_items: BlockedItems::LeaveOut,
            allow_large: false,
        };
        let short = |answers| {
            with_free_bytes(needed - 1, || {
                ready_to_unpack(&root, &mut locked(), huge, answers)
            })
        };
        let roomy = |answers| {
            with_free_bytes(needed, || {
                ready_to_unpack(&root, &mut locked(), huge, answers)
            })
        };

        let asked = short(ArchiveAnswers::default());
        assert!(
            matches!(
                asked,
                Err(UprivError::ImportBlocked {
                    count: 1,
                    whole: false,
                    ..
                })
            ),
            "{asked:?}"
        );
        let asked = short(leave_out);
        assert!(
            matches!(asked, Err(UprivError::ImportSpaceShort { needed: asked, .. }) if asked == needed),
            "{asked:?}"
        );
        let asked = roomy(leave_out);
        assert!(
            matches!(
                asked,
                Err(UprivError::ImportUnpacksLarge { packed: 1_000, bytes, files: 3 })
                    if bytes == huge.bytes
            ),
            "{asked:?}"
        );
        roomy(ArchiveAnswers {
            allow_large: true,
            ..leave_out
        })
        .unwrap();
    }

    #[test]
    fn leaving_out_every_file_asks_again_and_no_file_at_all_asks_nothing() {
        let (_tmp, root) = data_folder_with(&[]);
        let leave_out = ArchiveAnswers {
            blocked_items: BlockedItems::LeaveOut,
            allow_large: false,
        };
        let none = unpacked(1_000, 0, 0);
        let asked = ready_to_unpack(&root, &mut locked(), none, leave_out);
        assert!(
            matches!(asked, Err(UprivError::ImportBlocked { whole: true, .. })),
            "{asked:?}"
        );
        // An archive of empty folders brings them in.
        ready_to_unpack(&root, &mut Blocked::default(), none, leave_out).unwrap();
    }

    /// A reader that answers each of `ends` once, then `Ok(0)`.
    struct Scripted(Vec<ErrorKind>);

    impl Read for Scripted {
        fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
            match self.0.pop() {
                Some(kind) => Err(kind.into()),
                None => Ok(0),
            }
        }
    }

    #[test]
    fn an_interrupted_read_is_no_failure_of_the_entry_or_of_its_archive() {
        let mut buf = [0u8; 4];
        for (kind, fails) in [(ErrorKind::Interrupted, false), (ErrorKind::Other, true)] {
            let failed = Cell::new(false);
            let mut entry = SizedEntry::new(NotedSource::new(Scripted(vec![kind]), &failed), 4);
            assert_eq!(entry.read(&mut buf).unwrap_err().kind(), kind);
            assert_eq!((entry.failed(), failed.get()), (fails, fails));
        }
    }

    #[test]
    fn an_entry_reads_exactly_the_size_it_was_listed_with() {
        for data in [&b"alpha"[..], b""] {
            let mut held = SizedEntry::new(data, data.len() as u64);
            let mut read = Vec::new();
            held.read_to_end(&mut read).unwrap();
            assert_eq!((read.as_slice(), held.failed()), (data, false));
        }
        for (data, size, kind) in [
            (&b"alpha"[..], 4, ErrorKind::InvalidData),
            (b"a", 0, ErrorKind::InvalidData),
            (b"alpha", 6, ErrorKind::UnexpectedEof),
        ] {
            let mut entry = SizedEntry::new(data, size);
            let error = entry.read_to_end(&mut Vec::new()).unwrap_err();
            assert_eq!((error.kind(), entry.failed()), (kind, true), "{size}");
        }
    }
}
