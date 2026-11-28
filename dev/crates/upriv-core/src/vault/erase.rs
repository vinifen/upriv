//! The delete engine: how a delete removes a vault's files and its backup
//! zips with the mode the person chose ([`DeleteMode`]).
//!
//! `keys` overwrites what lets a password open data ([`Reach`]): the header
//! and index files, the key copy that starts every blob, `persistence.json`,
//! `config.toml`, and the same pieces inside each backup zip
//! ([`store_zip_key_ranges`]). `all` overwrites every byte, and `none`
//! removes the files as they are. The engine never unlocks a vault, never
//! reads a key, and never reads plain text: it overwrites by position and by
//! folder, so a missing or damaged piece never stops it. The take-out of an
//! open vault's released blobs hands it the ranges to overwrite in each
//! (`vault::release`), and a close hands it the waiting folder
//! ([`erase_waiting`]) and the dead spans of live blobs
//! ([`erase_dead_spans`]), with no key in RAM.
//!
//! An overwritten file joins a batch of files on one device. One flush makes
//! the batch durable ([`make_durable`]), then the names go and their folders
//! are flushed, so a file whose overwrite has not reached the disk keeps its
//! name, and what is left on disk is what is left to do. Delete now
//! ([`Job::hurried`]) removes the rest with no overwrite, and still makes
//! what was overwritten durable before its name goes. A stop ends the delete
//! where it is: the file it was overwriting keeps its name.

use std::cell::Cell;
use std::collections::{BTreeSet, HashMap};
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::host_fs as fs;
use crate::host_fs::HostFsQuery;
use crate::paths::{nofollow_reject, open_nofollow, NofollowMode};
use crate::session::{Job, JobStep};
use crate::store::{erasing_items, BlobSpans, KEY_COPY_LEN};

use super::backup::sync_dir;
use super::wipe::{
    make_durable, overwrite_contents_unflushed, OverwriteWatch, WipeOptions, BATCH_BYTES,
    BATCH_FILES,
};
use super::zip_io::store_zip_key_ranges;

/// How a delete removes its files (TS `DeleteMode`). Its own parse refuses a
/// value it does not know; where a mode is stored, an absent or unknown one
/// reads as `keys`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeleteMode {
    /// Remove the files as they are.
    None,
    /// Overwrite the key ranges, then remove the files.
    #[default]
    Keys,
    /// Overwrite every byte, then remove the files.
    All,
}

impl DeleteMode {
    /// The name `config.toml`, `persistence.json`, the wire, and the log use.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Keys => "keys",
            Self::All => "all",
        }
    }

    /// The mode overwrites before it removes.
    pub fn overwrites(self) -> bool {
        self != Self::None
    }

    /// The step a file erased in this mode shows.
    fn step(self) -> JobStep {
        match self {
            Self::None => JobStep::Removing,
            Self::Keys => JobStep::OverwritingKeys,
            Self::All => JobStep::OverwritingAll,
        }
    }
}

/// What `keys` mode overwrites in one file. `all` overwrites every file
/// whole, and `none` overwrites nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Reach {
    /// The whole file: a header or index file, `persistence.json`,
    /// `config.toml`.
    Whole,
    /// Its first [`KEY_COPY_LEN`] bytes, where every blob keeps its key copy.
    KeyCopy,
    /// The key ranges of a backup zip ([`store_zip_key_ranges`]); the whole
    /// file when they do not read.
    ZipKeys,
    /// Nothing: a file that holds no key.
    NoKeys,
}

/// What happens to a file's name once its overwrite is on the disk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Then {
    /// It goes.
    Remove,
    /// It stays, for the caller to take ([`Eraser::take_kept`]): a released
    /// blob that moves into the waiting folder once its strip is durable, or
    /// an item whose second pass is still to come. After Delete now it goes.
    Keep,
    /// It stays whatever happens: a live blob whose dead spans are
    /// overwritten. Delete now leaves it as it is.
    Stay,
}

/// Removes files with a mode, for the job `job`, by the rules of the module
/// documentation. Measure everything first, then [`Eraser::begin`], then
/// erase, then [`Eraser::settle`].
pub(crate) struct Eraser<'a> {
    opts: WipeOptions,
    job: &'a Job,
    /// One pass of the bytes the measured files overwrite.
    total: u64,
    /// The mode of the first file measured, whose step the bar starts in.
    first: Option<DeleteMode>,
    /// Each measured zip's key ranges, read once; `None` when they did not
    /// read, and the zip is overwritten whole.
    zips: HashMap<PathBuf, Option<Vec<(u64, u64)>>>,
    batch: Batch,
    /// Folders whose names changed since the last [`Eraser::settle`].
    folders: BTreeSet<PathBuf>,
    /// Overwritten names on the disk that the caller takes ([`Then::Keep`]).
    kept: Vec<PathBuf>,
}

/// Overwritten files whose names wait for the overwrite to reach the disk.
#[derive(Default)]
struct Batch {
    files: Vec<(PathBuf, fs::File, Then)>,
    bytes: u64,
    /// The device every file of the batch is on; `None` off Unix, where
    /// [`make_durable`] flushes each file.
    device: Option<u64>,
}

impl<'a> Eraser<'a> {
    pub(crate) fn new(opts: WipeOptions, job: &'a Job) -> Self {
        Self {
            opts,
            job,
            total: 0,
            first: None,
            zips: HashMap::new(),
            batch: Batch::default(),
            folders: BTreeSet::new(),
            kept: Vec::new(),
        }
    }

    /// Count what erasing `path` with `mode` overwrites, for the job's bar.
    pub(crate) fn measure(&mut self, path: &Path, reach: Reach, mode: DeleteMode) {
        if !self.counts(mode) {
            return;
        }
        if let Ok(meta) = fs::symlink_metadata(path) {
            if meta.host_is_file() {
                self.count(path, meta.len(), reach, mode);
            }
        }
    }

    /// [`Eraser::measure`] for every regular file under `dir`, each with the
    /// reach `reach_of` gives it. Lengths come from the listing, which a
    /// phone's storage-access listing carries, not from a call per file.
    pub(crate) fn measure_tree(
        &mut self,
        dir: &Path,
        reach_of: impl Fn(&Path) -> Reach,
        mode: DeleteMode,
    ) {
        if !self.counts(mode) {
            return;
        }
        match fs::symlink_metadata(dir) {
            Ok(meta) if meta.host_is_dir() => self.measure_in(dir, &reach_of, mode),
            Ok(meta) if meta.host_is_file() => self.count(dir, meta.len(), reach_of(dir), mode),
            _ => {}
        }
    }

    /// Start the job's bar with what was measured: one with no end when
    /// nothing is overwritten.
    pub(crate) fn begin(&self) {
        let step = if self.job.hurried() {
            JobStep::Removing
        } else {
            self.first.unwrap_or_default().step()
        };
        self.job.begin(step, self.total);
    }

    /// Overwrite what `reach` and `mode` cover in the file at `path`, then
    /// remove its name: at once when nothing was overwritten, otherwise once
    /// its batch is durable. A link or a special file loses only its name; a
    /// file already gone is done.
    pub(crate) fn file(&mut self, path: &Path, reach: Reach, mode: DeleteMode) -> Result<()> {
        self.job.ensure_running()?;
        if self.job.hurried() || !overwrites_any(reach, mode) {
            self.job.set_step(if self.job.hurried() {
                JobStep::Removing
            } else {
                mode.step()
            });
            return self.remove(path);
        }
        let file = match open_nofollow(path, NofollowMode::ReadWrite) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) if nofollow_reject(&error).is_some() => return self.remove(path),
            Err(error) => return Err(error.into()),
        };
        let len = file.metadata()?.len();
        let ranges = self.ranges_of(path, len, reach, mode);
        self.overwrite(path, file, &ranges, mode, Then::Remove)
    }

    /// Overwrite the `(offset, len)` ranges `ranges_of` gives the file at
    /// `path` from its length, as `keys` mode overwrites, then once its batch
    /// is durable do with its name what `then` says. Delete now removes the
    /// name at once with no overwrite, unless `then` is [`Then::Stay`], whose
    /// file it leaves as it is. A link or a special file loses only its name,
    /// or keeps it with [`Then::Stay`]; a file already gone is done.
    pub(crate) fn ranges(
        &mut self,
        path: &Path,
        ranges_of: impl FnOnce(u64) -> Vec<(u64, u64)>,
        then: Then,
    ) -> Result<()> {
        self.job.ensure_running()?;
        if self.job.hurried() {
            if then == Then::Stay {
                return Ok(());
            }
            self.job.set_step(JobStep::Removing);
            return self.remove(path);
        }
        let file = match open_nofollow(path, NofollowMode::ReadWrite) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) if nofollow_reject(&error).is_some() => {
                return match then {
                    Then::Stay => Ok(()),
                    Then::Remove | Then::Keep => self.remove(path),
                };
            }
            Err(error) => return Err(error.into()),
        };
        let len = file.metadata()?.len();
        let ranges = within(ranges_of(len), len);
        self.overwrite(path, file, &ranges, DeleteMode::Keys, then)
    }

    /// The names overwritten and on the disk since the last call that
    /// [`Then::Keep`] left to the caller.
    pub(crate) fn take_kept(&mut self) -> Vec<PathBuf> {
        std::mem::take(&mut self.kept)
    }

    /// Every regular file under `dir` with the reach `reach_of` gives it,
    /// then the folders left empty, `dir` included. A link or a special file
    /// loses only its name and is never followed. A `dir` that is not there
    /// is done.
    pub(crate) fn tree(
        &mut self,
        dir: &Path,
        reach_of: impl Fn(&Path) -> Reach,
        mode: DeleteMode,
    ) -> Result<()> {
        match fs::symlink_metadata(dir) {
            Ok(meta) if meta.host_is_dir() => {}
            Ok(meta) if meta.host_is_file() => return self.file(dir, reach_of(dir), mode),
            Ok(_) => {
                self.job.ensure_running()?;
                return self.remove(dir);
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        }
        let mut folders = Vec::new();
        self.tree_in(dir, &reach_of, mode, &mut folders)?;
        // The names go before the folders that hold them.
        self.settle()?;
        for folder in folders {
            match fs::remove_dir(&folder) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
            self.folders.remove(&folder);
            if let Some(parent) = folder.parent() {
                self.folders.insert(parent.to_path_buf());
            }
        }
        Ok(())
    }

    /// Make every overwritten file durable, then remove the names that wait
    /// for it, or keep them for the caller ([`Then`]), then flush the folders
    /// whose names changed. A flush that fails keeps every name of its batch.
    pub(crate) fn settle(&mut self) -> Result<()> {
        let batch = std::mem::take(&mut self.batch);
        if !batch.files.is_empty() {
            let durable = flush_batch(&batch.files);
            // Each file closes before its name goes: on Windows a file removed
            // while open can keep its name until it closes (on exFAT and FAT
            // always), and then its folder cannot go.
            let names: Vec<(PathBuf, Then)> = batch
                .files
                .into_iter()
                .map(|(path, _, then)| (path, then))
                .collect();
            durable?;
            for (path, then) in names {
                self.after_durable(path, then)?;
            }
        }
        for folder in std::mem::take(&mut self.folders) {
            if let Err(error) = sync_dir(&folder) {
                // A folder that went meanwhile has nothing to flush.
                if folder.host_is_dir() {
                    return Err(error);
                }
            }
        }
        Ok(())
    }

    /// Measuring counts only what is overwritten: nothing in `none` mode or
    /// after Delete now.
    fn counts(&mut self, mode: DeleteMode) -> bool {
        self.first.get_or_insert(mode);
        mode.overwrites() && !self.job.hurried()
    }

    fn measure_in(&mut self, dir: &Path, reach_of: &dyn Fn(&Path) -> Reach, mode: DeleteMode) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if kind.is_symlink() {
                continue;
            }
            if kind.host_is_dir() {
                self.measure_in(&path, reach_of, mode);
            } else if kind.host_is_file() {
                let len = match entry.known_len() {
                    Some(len) => len,
                    None => match entry.metadata() {
                        Ok(meta) => meta.len(),
                        Err(_) => continue,
                    },
                };
                self.count(&path, len, reach_of(&path), mode);
            }
        }
    }

    fn count(&mut self, path: &Path, len: u64, reach: Reach, mode: DeleteMode) {
        let bytes = match (mode, reach) {
            (DeleteMode::None, _) | (DeleteMode::Keys, Reach::NoKeys) => 0,
            (DeleteMode::All, _) | (DeleteMode::Keys, Reach::Whole) => len,
            (DeleteMode::Keys, Reach::KeyCopy) => len.min(KEY_COPY_LEN),
            (DeleteMode::Keys, Reach::ZipKeys) => {
                let ranges = store_zip_key_ranges(path).ok();
                let bytes = ranges
                    .as_ref()
                    .map_or(len, |ranges| ranges.iter().map(|&(_, len)| len).sum());
                self.zips.insert(path.to_path_buf(), ranges);
                bytes
            }
        };
        self.total = self.total.saturating_add(bytes);
    }

    /// The `(offset, len)` ranges to overwrite in a file of `len` bytes. A
    /// zip's are the ones its measure read; a range never grows the file.
    fn ranges_of(
        &mut self,
        path: &Path,
        len: u64,
        reach: Reach,
        mode: DeleteMode,
    ) -> Vec<(u64, u64)> {
        let ranges = match (mode, reach) {
            (DeleteMode::Keys, Reach::KeyCopy) => vec![(0, KEY_COPY_LEN)],
            (DeleteMode::Keys, Reach::ZipKeys) => self
                .zips
                .remove(path)
                .unwrap_or_else(|| store_zip_key_ranges(path).ok())
                .unwrap_or_else(|| vec![(0, len)]),
            _ => vec![(0, len)],
        };
        within(ranges, len)
    }

    /// Overwrite `ranges` of the open `file`, then hold it for its batch. A
    /// stop keeps its name, so a Continue overwrites it again; after Delete
    /// now what was written joins the batch and the name goes.
    fn overwrite(
        &mut self,
        path: &Path,
        mut file: fs::File,
        ranges: &[(u64, u64)],
        mode: DeleteMode,
        then: Then,
    ) -> Result<()> {
        let bytes: u64 = ranges.iter().map(|&(_, len)| len).sum();
        if bytes == 0 {
            drop(file);
            return self.after_durable(path.to_path_buf(), then);
        }
        self.job.set_step(mode.step());
        let progress = Progress::new(self.job, self.opts.passes);
        overwrite_contents_unflushed(&mut file, ranges, &self.opts, &progress)?;
        self.job.ensure_running()?;
        if self.job.hurried() {
            self.job.set_step(JobStep::Removing);
        }
        self.hold(path, file, bytes, then)
    }

    /// Put an overwritten file in the batch, which settles when it is full
    /// or the file is on another device. A storage-access file is flushed on
    /// its own, and its name is done with at once.
    fn hold(&mut self, path: &Path, file: fs::File, bytes: u64, then: Then) -> Result<()> {
        let Some(local) = file.as_local() else {
            file.sync_all()?;
            drop(file);
            return self.after_durable(path.to_path_buf(), then);
        };
        let device = device_of(local)?;
        if !self.batch.files.is_empty() && self.batch.device != device {
            self.settle()?;
        }
        self.batch.device = device;
        self.batch.bytes = self.batch.bytes.saturating_add(bytes);
        self.batch.files.push((path.to_path_buf(), file, then));
        if self.batch.files.len() >= BATCH_FILES || self.batch.bytes >= BATCH_BYTES {
            self.settle()?;
        }
        Ok(())
    }

    /// The overwrite of the file at `path` is on the disk: its name goes, is
    /// kept for the caller, or stays ([`Then`]).
    fn after_durable(&mut self, path: PathBuf, then: Then) -> Result<()> {
        match then {
            Then::Stay => Ok(()),
            Then::Keep if !self.job.hurried() => {
                self.kept.push(path);
                Ok(())
            }
            Then::Keep | Then::Remove => self.remove(&path),
        }
    }

    fn tree_in(
        &mut self,
        dir: &Path,
        reach_of: &dyn Fn(&Path) -> Reach,
        mode: DeleteMode,
        folders: &mut Vec<PathBuf>,
    ) -> Result<()> {
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries.collect::<io::Result<Vec<_>>>()?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        for entry in entries {
            let path = entry.path();
            let kind = entry.file_type()?;
            if kind.is_symlink() || !(kind.host_is_dir() || kind.host_is_file()) {
                // A link, pipe, socket, or device holds no vault bytes.
                self.job.ensure_running()?;
                self.remove(&path)?;
            } else if kind.host_is_dir() {
                self.tree_in(&path, reach_of, mode, folders)?;
            } else {
                self.file(&path, reach_of(&path), mode)?;
            }
        }
        folders.push(dir.to_path_buf());
        Ok(())
    }

    /// Remove the name `path`. A name already gone is done.
    fn remove(&mut self, path: &Path) -> Result<()> {
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            // Windows removes a link to a folder as a folder.
            #[cfg(windows)]
            Err(_) if fs::remove_dir(path).is_ok() => {}
            Err(error) => return Err(error.into()),
        }
        if let Some(folder) = path.parent() {
            self.folders.insert(folder.to_path_buf());
        }
        Ok(())
    }
}

/// What an erase of the waiting folder did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct WaitingErased {
    /// Items that were there when it began.
    pub items: usize,
    /// Items still there: an overwrite or a flush that failed keeps one, so
    /// it is never lost before its overwrite is on the disk.
    pub left: usize,
}

/// Overwrite `items`, the items of the waiting folder beside `store_dir`
/// ([`erasing_items`]), in full with `opts`, as the job `job`, in two passes:
/// the key copy of every item first, made durable, then every other byte,
/// durable before its name goes. A cut after the first pass leaves no key
/// copy. A hurry (Close now) removes what is not overwritten yet, with no
/// overwrite. Anything else in the folder is left alone.
pub(crate) fn erase_waiting(
    store_dir: &Path,
    items: Vec<PathBuf>,
    opts: WipeOptions,
    job: &Job,
) -> WaitingErased {
    if items.is_empty() {
        return WaitingErased::default();
    }
    let mut eraser = Eraser::new(opts, job);
    for item in &items {
        // A failure keeps the item for the next erase.
        let _ = eraser.ranges(item, |len| vec![(0, KEY_COPY_LEN.min(len))], Then::Keep);
    }
    let _ = eraser.settle();
    #[cfg(test)]
    if CUT_AFTER_FIRST_PASS.with(Cell::get) {
        return WaitingErased {
            items: items.len(),
            left: items.len(),
        };
    }
    for item in eraser.take_kept() {
        let _ = eraser.ranges(
            &item,
            |len| vec![(KEY_COPY_LEN, len.saturating_sub(KEY_COPY_LEN))],
            Then::Remove,
        );
    }
    let _ = eraser.settle();
    let left = erasing_items(store_dir).map_or(items.len(), |left| left.len());
    WaitingErased {
        items: items.len(),
        left,
    }
}

/// Overwrite the dead spans of each live blob of `spans` with `opts`, as the
/// job `job`, and make them durable. Every blob keeps its name and its live
/// bytes. A hurry stops the spans where they are. True when every span is
/// overwritten and on the disk.
pub(crate) fn erase_dead_spans(spans: &[BlobSpans], opts: WipeOptions, job: &Job) -> bool {
    let mut eraser = Eraser::new(opts, job);
    let mut done = true;
    for (blob, ranges) in spans {
        done &= eraser.ranges(blob, |_| ranges.clone(), Then::Stay).is_ok();
    }
    done &= eraser.settle().is_ok();
    done && !job.hurried()
}

/// The `ranges` that start inside a file of `len` bytes, each cut at its end,
/// so an overwrite never grows the file.
fn within(ranges: Vec<(u64, u64)>, len: u64) -> Vec<(u64, u64)> {
    ranges
        .into_iter()
        .filter(|&(start, _)| start < len)
        .map(|(start, range)| (start, range.min(len - start)))
        .collect()
}

/// True when `mode` overwrites some of a file `reach` describes.
fn overwrites_any(reach: Reach, mode: DeleteMode) -> bool {
    match mode {
        DeleteMode::None => false,
        DeleteMode::Keys => reach != Reach::NoKeys,
        DeleteMode::All => true,
    }
}

#[cfg(unix)]
fn device_of(file: &std::fs::File) -> io::Result<Option<u64>> {
    use std::os::unix::fs::MetadataExt;
    Ok(Some(file.metadata()?.dev()))
}

#[cfg(not(unix))]
fn device_of(_file: &std::fs::File) -> io::Result<Option<u64>> {
    Ok(None)
}

fn flush_batch(files: &[(PathBuf, fs::File, Then)]) -> io::Result<()> {
    #[cfg(test)]
    if take_failed_batch_flush() {
        return Err(io::Error::other("test: batch flush failed"));
    }
    let local: Vec<&std::fs::File> = files
        .iter()
        .filter_map(|(_, file, _)| file.as_local())
        .collect();
    make_durable(&local)
}

/// The bar of one file's overwrite: each byte of one pass counts once,
/// however many passes the wipe setting asks. It ends the overwrite on a
/// stop or on Delete now.
struct Progress<'a> {
    job: &'a Job,
    passes: u64,
    written: Cell<u64>,
    counted: Cell<u64>,
}

impl<'a> Progress<'a> {
    fn new(job: &'a Job, passes: u32) -> Self {
        Self {
            job,
            passes: u64::from(passes.max(1)),
            written: Cell::new(0),
            counted: Cell::new(0),
        }
    }
}

impl OverwriteWatch for Progress<'_> {
    fn halted(&self) -> bool {
        self.job.is_stopped() || self.job.hurried()
    }

    fn wrote(&self, bytes: u64) {
        let written = self.written.get().saturating_add(bytes);
        self.written.set(written);
        let due = written / self.passes;
        self.job.advance(due - self.counted.get());
        self.counted.set(due);
    }
}

#[cfg(test)]
thread_local! {
    /// Batch flushes still to fail on this thread.
    static FAILED_BATCH_FLUSHES: Cell<u32> = const { Cell::new(0) };
    /// An erase of the waiting folder on this thread ends after its first
    /// pass, as a power cut there would end it.
    static CUT_AFTER_FIRST_PASS: Cell<bool> = const { Cell::new(false) };
}

/// Make every erase of the waiting folder on this thread end after its first
/// pass, or not.
#[cfg(all(test, unix))]
pub(crate) fn cut_waiting_after_first_pass(on: bool) {
    CUT_AFTER_FIRST_PASS.with(|cut| cut.set(on));
}

/// Make the next `count` batch flushes on this thread fail.
#[cfg(test)]
pub(crate) fn fail_batch_flushes(count: u32) {
    FAILED_BATCH_FLUSHES.with(|left| left.set(count));
}

#[cfg(test)]
fn take_failed_batch_flush() -> bool {
    FAILED_BATCH_FLUSHES.with(|left| {
        let count = left.get();
        left.set(count.saturating_sub(1));
        count > 0
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::vault_config::VaultWipePattern;
    use crate::error::UprivError;
    use crate::session::cancel_job;
    use crate::test_support::test_job_id;

    /// The tests that read bytes through a second name of each file, which
    /// these build.
    #[cfg(unix)]
    use {
        crate::session::{hurry_job, job_status},
        std::io::Write,
        zip::write::FileOptions,
        zip::{CompressionMethod, ZipArchive, ZipWriter},
    };

    fn zeros(passes: u32) -> WipeOptions {
        WipeOptions {
            passes,
            pattern: VaultWipePattern::Zeros,
        }
    }

    /// A job a test drives by hand, with its id.
    fn job() -> (String, Job) {
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        (id, job)
    }

    fn write(path: &Path, bytes: &[u8]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    /// The entries a backup zip holds, a key copy longer than its data
    /// included.
    #[cfg(unix)]
    const BACKUP: &[(&str, u8, usize)] = &[
        ("README.md", b'r', 300),
        ("config.toml", b'c', 120),
        ("store/header/vault.header", b'h', 900),
        ("store/header/vault.header.copy", b'H', 900),
        ("store/index/root.idx.enc", b'i', 700),
        ("store/data/ab/one.blob", b'd', 9000),
        ("store/data/cd/two.blob", b'e', 1000),
        ("store/DANGER-DO-NOT-EDIT-PERMANENT-DATA-LOSS.md", b'x', 200),
    ];

    /// A Stored zip of [`BACKUP`] at `path`.
    #[cfg(unix)]
    fn backup_zip(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut zip = ZipWriter::new(std::fs::File::create(path).unwrap());
        let stored = FileOptions::default().compression_method(CompressionMethod::Stored);
        for &(name, byte, len) in BACKUP {
            zip.start_file(name, stored).unwrap();
            zip.write_all(&vec![byte; len]).unwrap();
        }
        zip.finish().unwrap();
    }

    /// The bytes of the zip at `path` once its key ranges are zeros: found
    /// by the zip crate, entry by entry.
    #[cfg(unix)]
    fn with_key_ranges_zeroed(path: &Path) -> Vec<u8> {
        let mut bytes = std::fs::read(path).unwrap();
        let mut archive = ZipArchive::new(std::fs::File::open(path).unwrap()).unwrap();
        for &(name, _, len) in BACKUP {
            let keys = match name {
                "config.toml" => len,
                _ if name.starts_with("store/header/") || name.starts_with("store/index/") => len,
                _ if name.starts_with("store/data/") => len.min(KEY_COPY_LEN as usize),
                _ => 0,
            };
            let start = archive.by_name(name).unwrap().data_start() as usize;
            bytes[start..start + keys].fill(0);
        }
        bytes
    }

    /// A second name for each of `files` in `into`, so a test reads what the
    /// erase left in their bytes after their names are gone.
    #[cfg(unix)]
    fn links(files: &[&Path], into: &Path) -> Vec<PathBuf> {
        fs::create_dir_all(into).unwrap();
        files
            .iter()
            .enumerate()
            .map(|(at, file)| {
                let link = into.join(at.to_string());
                std::fs::hard_link(file, &link).unwrap();
                link
            })
            .collect()
    }

    /// A vault folder: blobs in shard folders, one shorter than a key copy,
    /// a header file, a notice, and a backup folder with a zip and a cut-off
    /// zip.
    #[cfg(unix)]
    struct Fixture {
        _tmp: tempfile::TempDir,
        vault: PathBuf,
        blob: PathBuf,
        short_blob: PathBuf,
        header: PathBuf,
        notice: PathBuf,
        zip: PathBuf,
        partial: PathBuf,
        links: PathBuf,
    }

    #[cfg(unix)]
    impl Fixture {
        fn new() -> Self {
            let tmp = tempfile::tempdir().unwrap();
            let vault = tmp.path().join("vault");
            let fixture = Self {
                blob: vault.join("data/ab/one.blob"),
                short_blob: vault.join("data/cd/two.blob"),
                header: vault.join("header/vault.header"),
                notice: vault.join("notice.md"),
                zip: vault.join("backups/20260101000000-notes.zip"),
                partial: vault.join("backups/20260102000000-notes.zip.partial"),
                links: tmp.path().join("links"),
                vault,
                _tmp: tmp,
            };
            write(&fixture.blob, &[7; 10_000]);
            write(&fixture.short_blob, &[8; 100]);
            write(&fixture.header, &[9; 500]);
            write(&fixture.notice, &[6; 50]);
            backup_zip(&fixture.zip);
            write(&fixture.partial, &[5; 3000]);
            fixture
        }

        fn reach(&self) -> impl Fn(&Path) -> Reach + '_ {
            move |path: &Path| {
                if path.starts_with(self.vault.join("data")) {
                    Reach::KeyCopy
                } else if path.starts_with(self.vault.join("header")) {
                    Reach::Whole
                } else if path.starts_with(self.vault.join("backups")) {
                    Reach::ZipKeys
                } else {
                    Reach::NoKeys
                }
            }
        }

        fn erase(&self, opts: WipeOptions, mode: DeleteMode) -> (String, Job) {
            let (id, job) = job();
            let mut eraser = Eraser::new(opts, &job);
            eraser.measure_tree(&self.vault, self.reach(), mode);
            eraser.begin();
            eraser.tree(&self.vault, self.reach(), mode).unwrap();
            eraser.settle().unwrap();
            assert!(!self.vault.host_exists(), "every name and folder goes");
            (id, job)
        }
    }

    #[cfg(unix)]
    #[test]
    fn keys_overwrites_exactly_the_key_ranges_and_leaves_every_other_byte() {
        let fixture = Fixture::new();
        let zip_after = with_key_ranges_zeroed(&fixture.zip);
        let seen = links(
            &[
                &fixture.blob,
                &fixture.short_blob,
                &fixture.header,
                &fixture.notice,
                &fixture.zip,
                &fixture.partial,
            ],
            &fixture.links,
        );
        let (id, _job) = fixture.erase(zeros(1), DeleteMode::Keys);

        let mut blob = vec![0u8; KEY_COPY_LEN as usize];
        blob.resize(10_000, 7);
        assert_eq!(std::fs::read(&seen[0]).unwrap(), blob);
        assert_eq!(std::fs::read(&seen[1]).unwrap(), [0; 100]);
        assert_eq!(std::fs::read(&seen[2]).unwrap(), [0; 500]);
        assert_eq!(std::fs::read(&seen[3]).unwrap(), [6; 50]);
        assert_eq!(std::fs::read(&seen[4]).unwrap(), zip_after);
        // A zip whose central directory does not read goes whole.
        assert_eq!(std::fs::read(&seen[5]).unwrap(), [0; 3000]);

        let keys_in_zip = 120 + 900 + 900 + 700 + KEY_COPY_LEN + 1000;
        let status = job_status(&id).unwrap();
        assert_eq!(
            status.bytes_total,
            KEY_COPY_LEN + 100 + 500 + keys_in_zip + 3000
        );
        assert_eq!(status.bytes_done, status.bytes_total);
        assert_eq!(status.step, Some(JobStep::OverwritingKeys));
    }

    #[cfg(unix)]
    #[test]
    fn all_overwrites_every_byte_once_a_pass_and_none_leaves_every_byte() {
        let fixture = Fixture::new();
        let files = [&fixture.blob, &fixture.notice, &fixture.zip];
        let seen = links(&files.map(PathBuf::as_path), &fixture.links);
        let (id, _job) = fixture.erase(zeros(3), DeleteMode::All);
        for link in &seen {
            assert!(std::fs::read(link).unwrap().iter().all(|byte| *byte == 0));
        }
        let status = job_status(&id).unwrap();
        assert_eq!(status.bytes_done, status.bytes_total, "one pass counts");
        assert_eq!(status.step, Some(JobStep::OverwritingAll));

        let fixture = Fixture::new();
        let before = std::fs::read(&fixture.zip).unwrap();
        let seen = links(&[&fixture.blob, &fixture.zip], &fixture.links);
        let (id, _job) = fixture.erase(zeros(1), DeleteMode::None);
        assert_eq!(std::fs::read(&seen[0]).unwrap(), [7; 10_000]);
        assert_eq!(std::fs::read(&seen[1]).unwrap(), before);
        let status = job_status(&id).unwrap();
        assert_eq!(status.bytes_total, 0, "a bar with no end");
        assert_eq!(status.step, Some(JobStep::Removing));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_loses_only_its_name() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("outside");
        let target = outside.join("target.bin");
        write(&target, b"keep");
        let dir = tmp.path().join("vault");
        fs::create_dir_all(&dir).unwrap();
        std::os::unix::fs::symlink(&target, dir.join("file-link")).unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("folder-link")).unwrap();
        let named = tmp.path().join("named-link");
        std::os::unix::fs::symlink(&target, &named).unwrap();

        let (_id, job) = job();
        let mut eraser = Eraser::new(zeros(1), &job);
        eraser
            .tree(&dir, |_| Reach::Whole, DeleteMode::All)
            .unwrap();
        eraser.file(&named, Reach::Whole, DeleteMode::All).unwrap();
        eraser.settle().unwrap();
        assert!(!dir.host_exists());
        assert!(std::fs::symlink_metadata(&named).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"keep");
    }

    #[cfg(unix)]
    #[test]
    fn after_delete_now_nothing_more_is_overwritten_and_every_name_goes() {
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first.blob");
        let second = tmp.path().join("second.blob");
        write(&first, &[1; 5000]);
        write(&second, &[2; 5000]);
        let seen = links(&[&first, &second], &tmp.path().join("links"));
        let (id, job) = job();
        let mut eraser = Eraser::new(zeros(1), &job);
        eraser.file(&first, Reach::Whole, DeleteMode::Keys).unwrap();
        assert!(first.host_exists(), "its name waits for its batch");
        assert!(hurry_job(&id).unwrap());
        eraser
            .file(&second, Reach::Whole, DeleteMode::Keys)
            .unwrap();
        assert!(!second.host_exists());
        eraser.settle().unwrap();
        assert!(!first.host_exists());
        assert_eq!(std::fs::read(&seen[0]).unwrap(), [0; 5000]);
        assert_eq!(std::fs::read(&seen[1]).unwrap(), [2; 5000]);
        assert_eq!(job_status(&id).unwrap().step, Some(JobStep::Removing));
    }

    #[test]
    fn a_batch_that_does_not_reach_the_disk_keeps_every_name() {
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first.blob");
        let second = tmp.path().join("second.blob");
        write(&first, &[1; 5000]);
        write(&second, &[2; 5000]);
        let (_id, job) = job();
        let mut eraser = Eraser::new(zeros(1), &job);
        eraser
            .file(&first, Reach::KeyCopy, DeleteMode::Keys)
            .unwrap();
        eraser
            .file(&second, Reach::KeyCopy, DeleteMode::Keys)
            .unwrap();
        fail_batch_flushes(1);
        assert!(eraser.settle().is_err());
        assert!(first.host_exists() && second.host_exists());

        // Continue overwrites them again, and then they go.
        let mut eraser = Eraser::new(zeros(1), &job);
        eraser
            .tree(tmp.path(), |_| Reach::KeyCopy, DeleteMode::Keys)
            .unwrap();
        assert!(!tmp.path().host_exists());
    }

    #[test]
    fn a_stop_keeps_the_name_of_the_file_it_was_overwriting() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("blob");
        write(&path, &[4; 10]);
        let (id, job) = job();
        let mut eraser = Eraser::new(zeros(1), &job);
        let open = open_nofollow(&path, NofollowMode::ReadWrite).unwrap();
        cancel_job(&id).unwrap();
        let stopped = eraser.overwrite(&path, open, &[(0, 10)], DeleteMode::All, Then::Remove);
        assert!(matches!(stopped, Err(UprivError::JobCancelled)));
        assert_eq!(fs::read(&path).unwrap(), [4; 10]);
        // The next file is not even opened.
        assert!(matches!(
            eraser.file(&path, Reach::Whole, DeleteMode::All),
            Err(UprivError::JobCancelled)
        ));
        assert!(path.host_exists());
    }

    /// The waiting folder beside a store in `tmp`, with two items and a file
    /// of another name, each with a second name in `links`.
    #[cfg(unix)]
    fn waiting(tmp: &Path) -> (PathBuf, Vec<PathBuf>, PathBuf) {
        let store = tmp.join("vault").join(crate::paths::STORE_DIR_NAME);
        let dir = tmp.join("vault").join(crate::paths::ERASING_DIR_NAME);
        let first = dir.join(format!("{}.blob", uuid::Uuid::new_v4()));
        let second = dir.join(format!("{}.2.blob", uuid::Uuid::new_v4()));
        write(&first, &[1; 9000]);
        write(&second, &[2; 100]);
        let stray = dir.join("stray.txt");
        write(&stray, b"keep");
        let seen = links(&[&first, &second], &tmp.join("links"));
        (store, seen, stray)
    }

    /// Each item loses its key copy in a first pass made durable before any
    /// other byte is written, so a cut there leaves no key copy and every
    /// body; the next erase finishes it.
    #[cfg(unix)]
    #[test]
    fn the_waiting_folder_loses_every_key_copy_first_then_every_byte() {
        let tmp = tempfile::tempdir().unwrap();
        let (store, seen, stray) = waiting(tmp.path());
        let (_id, job) = job();
        cut_waiting_after_first_pass(true);
        let cut = erase_waiting(&store, erasing_items(&store).unwrap(), zeros(1), &job);
        cut_waiting_after_first_pass(false);
        assert_eq!(cut, WaitingErased { items: 2, left: 2 });
        let mut first = vec![0u8; KEY_COPY_LEN as usize];
        first.resize(9000, 1);
        assert_eq!(std::fs::read(&seen[0]).unwrap(), first);
        assert_eq!(std::fs::read(&seen[1]).unwrap(), [0; 100]);

        let done = erase_waiting(&store, erasing_items(&store).unwrap(), zeros(1), &job);
        assert_eq!(done, WaitingErased { items: 2, left: 0 });
        assert_eq!(std::fs::read(&seen[0]).unwrap(), [0; 9000]);
        assert!(stray.host_exists(), "a file of another name is no item");
    }

    /// Close now removes what waits with no overwrite.
    #[cfg(unix)]
    #[test]
    fn a_hurried_erase_removes_what_waits_with_no_overwrite() {
        let tmp = tempfile::tempdir().unwrap();
        let (store, seen, _) = waiting(tmp.path());
        let (id, job) = job();
        assert!(hurry_job(&id).unwrap());
        let done = erase_waiting(&store, erasing_items(&store).unwrap(), zeros(1), &job);
        assert_eq!(done, WaitingErased { items: 2, left: 0 });
        assert_eq!(std::fs::read(&seen[0]).unwrap(), [1; 9000]);
        assert_eq!(std::fs::read(&seen[1]).unwrap(), [2; 100]);
    }

    /// A batch whose flush fails keeps every item it held, for the next erase.
    #[test]
    fn an_item_whose_overwrite_is_not_on_the_disk_keeps_its_name() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path().join("vault").join(crate::paths::STORE_DIR_NAME);
        let item = tmp
            .path()
            .join("vault")
            .join(crate::paths::ERASING_DIR_NAME)
            .join(format!("{}.blob", uuid::Uuid::new_v4()));
        write(&item, &[3; 5000]);
        let (_id, job) = job();
        fail_batch_flushes(1);
        let failed = erase_waiting(&store, erasing_items(&store).unwrap(), zeros(1), &job);
        assert_eq!(failed, WaitingErased { items: 1, left: 1 });
        assert!(item.host_exists());
    }

    /// Dead spans are overwritten in place, cut to the file, and the blob
    /// keeps its name and every other byte. A hurry stops them.
    #[cfg(unix)]
    #[test]
    fn dead_spans_are_overwritten_in_place_and_a_hurry_stops_them() {
        let tmp = tempfile::tempdir().unwrap();
        let blob = tmp.path().join("live.blob");
        write(&blob, &[7; 10_000]);
        let spans = vec![(blob.clone(), vec![(100, 50), (9000, 2000)])];
        let (_id, running) = job();
        assert!(erase_dead_spans(&spans, zeros(1), &running));
        let mut expected = vec![7u8; 10_000];
        expected[100..150].fill(0);
        expected[9000..].fill(0);
        assert_eq!(std::fs::read(&blob).unwrap(), expected);

        write(&blob, &[7; 10_000]);
        let (id, hurried) = job();
        assert!(hurry_job(&id).unwrap());
        assert!(!erase_dead_spans(&spans, zeros(1), &hurried));
        assert_eq!(std::fs::read(&blob).unwrap(), [7; 10_000]);
    }

    #[test]
    fn a_stored_mode_parses_strictly_and_reads_by_its_wire_name() {
        for mode in [DeleteMode::None, DeleteMode::Keys, DeleteMode::All] {
            let wire = serde_json::to_value(mode).unwrap();
            assert_eq!(wire, serde_json::json!(mode.as_str()));
            assert_eq!(serde_json::from_value::<DeleteMode>(wire).unwrap(), mode);
        }
        assert!(serde_json::from_str::<DeleteMode>("\"shred\"").is_err());
        assert_eq!(DeleteMode::default(), DeleteMode::Keys);
        assert!(!DeleteMode::None.overwrites());
    }
}
