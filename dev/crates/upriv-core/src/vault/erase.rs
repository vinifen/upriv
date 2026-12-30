//! The delete engine: how a delete removes a vault's files, its backup zips,
//! what an open vault let go of, and the waiting folder, with a mode
//! ([`DeleteMode`]).
//!
//! `none` removes the files as they are. `keys` overwrites what opens data
//! ([`Reach`]): the header and index files, the positions list,
//! `persistence.json`, and in each blob its key copy, the block that holds
//! each piece's nonce, and every record, by the slot rule with the vault's
//! positions list (`store::slot_ranges`), or the whole blob when the list
//! cannot place it; inside each backup zip the same pieces, with the zip's
//! own list ([`store_zip_ranges`]). `all` overwrites every
//! byte, in two passes ([`Eraser::passes`]): the `keys` ranges of every file
//! of the erase first, made durable, then every other byte, so an erase cut
//! short anywhere leaves nothing that opens. The engine never unlocks a
//! vault, never reads a key, and never reads plain text: it overwrites by
//! position, by footer, and by folder, so a missing or damaged piece never
//! stops it. The take-out of an open vault's released blobs hands it the
//! ranges to overwrite in each (`vault::release`), and a close hands it the
//! waiting folder ([`erase_waiting`]) and the dead spans of live blobs
//! ([`erase_dead_spans`]), with no key in RAM.
//!
//! An overwritten file joins a batch of files on one device. One flush makes
//! the batch durable ([`make_durable`]), then the names go and their folders
//! are flushed, so a file whose overwrite has not reached the disk keeps its
//! name, and what is left on disk is what is left to do. Delete now
//! ([`Job::hurried`]) removes the rest with no overwrite, in either pass, and
//! still makes what was overwritten durable before its name goes. A stop
//! ends the delete where it is: the file it was overwriting keeps its name.

#[cfg(test)]
use std::cell::Cell;
use std::collections::{BTreeSet, HashMap};
use std::io::{self, Read, Seek};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{Result, UprivError};
use crate::host_fs as fs;
use crate::host_fs::HostFsQuery;
use crate::paths::{nofollow_reject, open_nofollow, sync_dir, NofollowMode};
use crate::session::{Job, JobStep};
use crate::store::{
    erasing_items, record_chain, slot_ranges, BlobSpans, StoreAnchor, KEY_COPY_LEN,
};

use super::wipe::{
    make_durable, overwrite_contents_unflushed, OverwriteWatch, BATCH_BYTES, BATCH_FILES,
};
use super::zip_io::store_zip_ranges;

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
    /// The name `vault_settings.toml`, `persistence.json`, the wire, and the log use.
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

/// What `keys` mode overwrites in one file, and what the first pass of `all`
/// overwrites. `all` overwrites every file whole in the end, and `none`
/// overwrites nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Reach<'a> {
    /// The whole file: a header or index file, the positions list,
    /// `persistence.json`, a blob the slot rule cannot place.
    Whole,
    /// Its first [`KEY_COPY_LEN`] bytes, where every blob keeps its key copy:
    /// what the first pass reaches in an item of the waiting folder
    /// ([`erase_waiting`]).
    KeyCopy,
    /// A blob by the slot rule, from where its runs start in the positions
    /// list (`store::slot_ranges`); the whole file when its last bytes are
    /// not a footer that reads.
    Pieces(&'a [u64]),
    /// A backup zip ([`store_zip_ranges`]); the whole file when its ranges
    /// do not read.
    ZipPieces,
    /// Nothing: a file that holds no key.
    NoKeys,
    /// Only its name, in every mode: a file that holds nothing left to
    /// hide, such as `vault_settings.toml` once a delete wrote it down to its mark.
    Name,
}

/// What happens to a file's name once its overwrite is on the disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Then {
    /// It goes.
    Remove,
    /// It stays, for the caller to take ([`Eraser::take_kept`]): a released
    /// blob that moves into the waiting folder once its strip is durable.
    /// After Delete now it goes.
    Keep,
    /// It stays whatever happens: a live blob whose dead spans are
    /// overwritten. Delete now leaves it as it is.
    Stay,
    /// It stays for the second pass of `all`, which overwrites every byte
    /// these ranges, the first pass's, leave out. After Delete now it goes.
    Again(Vec<(u64, u64)>),
}

/// Which pass of [`Eraser::passes`] runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum Pass {
    /// The only one: each file as its mode says.
    #[default]
    Only,
    /// The first of two: a file of `all` loses its `keys` ranges and keeps
    /// its name; any other file goes as in [`Pass::Only`].
    Keys,
    /// The second of two: a file of `all` whose first pass is on the disk
    /// loses every other byte, then its name.
    Rest,
}

/// Removes files with a mode, for the job `job`, by the rules of the module
/// documentation. Measure everything first, then [`Eraser::begin`], then
/// erase ([`Eraser::passes`]), then [`Eraser::settle`].
pub(crate) struct Eraser<'a> {
    job: &'a Job,
    /// One pass of the bytes the measured files overwrite.
    total: u64,
    /// The mode of the first file measured, whose step the bar starts in.
    first: Option<DeleteMode>,
    /// The `keys` ranges a measure read from a file itself (a blob's footers,
    /// a zip's entries), so its erase reads them no more; `None` when they
    /// did not read, and the file is overwritten whole.
    planned: HashMap<PathBuf, Option<Vec<(u64, u64)>>>,
    pass: Pass,
    /// The files of `all` whose first pass is on the disk, with the ranges it
    /// overwrote.
    again: HashMap<PathBuf, Vec<(u64, u64)>>,
    batch: Batch,
    /// Folders whose names changed since the last [`Eraser::settle`].
    folders: BTreeSet<PathBuf>,
    /// Overwritten names on the disk that the caller takes ([`Then::Keep`]).
    kept: Vec<PathBuf>,
    /// Keep erasing remaining files when an individual file or folder fails
    /// with an I/O error, collecting failed paths in `left` while erasure continues.
    /// `JobStopped` still ends the job immediately.
    go_on: bool,
    /// Paths that could not be overwritten, flushed, or removed while `go_on`
    /// is set.
    left: BTreeSet<PathBuf>,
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
    pub(crate) fn new(job: &'a Job) -> Self {
        Self {
            job,
            total: 0,
            first: None,
            planned: HashMap::new(),
            pass: Pass::Only,
            again: HashMap::new(),
            batch: Batch::default(),
            folders: BTreeSet::new(),
            kept: Vec::new(),
            go_on: false,
            left: BTreeSet::new(),
        }
    }

    /// Continue past per-file / per-folder I/O errors, recording failed paths
    /// in `left` so one stuck file never prevents overwriting the rest.
    pub(crate) fn going_on(mut self) -> Self {
        self.go_on = true;
        self
    }

    /// Count of files or folders that could not be erased while `going_on`.
    pub(crate) fn left_count(&self) -> usize {
        self.left.len()
    }

    /// Temporarily disable `going_on` for work whose own failures are handled
    /// separately (e.g. outside backup zips, which report `outsideKept` rather
    /// than keeping `.upriv/deleting.json`).
    pub(crate) fn without_going_on<T>(
        &mut self,
        f: impl FnOnce(&mut Self) -> Result<T>,
    ) -> Result<T> {
        let was = self.go_on;
        self.go_on = false;
        let result = f(self);
        self.go_on = was;
        result
    }

    fn note_left(&mut self, path: PathBuf, error: UprivError) -> Result<()> {
        if !self.go_on || matches!(error, UprivError::JobStopped) {
            return Err(error);
        }
        self.left.insert(path);
        Ok(())
    }

    fn note_folder_left(&mut self, dir: &Path, error: UprivError) -> Result<()> {
        if !self.go_on || matches!(error, UprivError::JobStopped) {
            return Err(error);
        }
        if !self.left.iter().any(|p| p.starts_with(dir) && p != dir) {
            self.left.insert(dir.to_path_buf());
        }
        Ok(())
    }

    /// The folder `dir` failed with `error` before its files were reached:
    /// the erase ends with it, or with [`Eraser::going_on`] the folder is
    /// left.
    pub(crate) fn leave_folder(&mut self, dir: &Path, error: UprivError) -> Result<()> {
        self.note_folder_left(dir, error)
    }

    /// True while a path under `dir`, or `dir` itself, is left.
    pub(crate) fn holds_left(&self, dir: &Path) -> bool {
        self.left.iter().any(|path| path.starts_with(dir))
    }

    /// What the folder `dir` holds besides `handled`; nothing when it is gone.
    /// In `going_on` mode an unreadable `dir` records itself in `left` instead
    /// of ending the erase.
    pub(crate) fn entries_besides(
        &mut self,
        dir: &Path,
        handled: &[PathBuf],
    ) -> Result<Vec<PathBuf>> {
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => {
                self.note_folder_left(dir, error.into())?;
                return Ok(Vec::new());
            }
        };
        let mut rest = Vec::new();
        for entry in entries {
            match entry {
                Ok(entry) => {
                    let path = entry.path();
                    if !handled.contains(&path) {
                        rest.push(path);
                    }
                }
                Err(error) => self.note_folder_left(dir, error.into())?,
            }
        }
        Ok(rest)
    }

    /// Count what erasing `path` with `mode` overwrites, for the job's bar.
    pub(crate) fn measure(&mut self, path: &Path, reach: Reach<'_>, mode: DeleteMode) {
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
    pub(crate) fn measure_tree<'r>(
        &mut self,
        dir: &Path,
        reach_of: impl Fn(&Path) -> Reach<'r>,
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

    /// Run `erase`, the caller's sequence of [`Eraser::file`],
    /// [`Eraser::tree`], and [`Eraser::folder`] calls, once, or twice when
    /// `two` (a file of the erase is in `all`): the first time each file of
    /// `all` loses its `keys` ranges and keeps its name, every other file
    /// goes as its mode says, and all of it is made durable; the second time
    /// each file of `all` loses every other byte, and its name goes once that
    /// is on the disk. A failure in the first pass ends the erase before the
    /// second, so no byte past the `keys` ranges of one file is overwritten
    /// before those of every file are on the disk. Every name is settled at
    /// the end.
    pub(crate) fn passes(
        &mut self,
        two: bool,
        mut erase: impl FnMut(&mut Self) -> Result<()>,
    ) -> Result<()> {
        if !two {
            self.pass = Pass::Only;
            erase(self)?;
            return self.settle();
        }
        self.pass = Pass::Keys;
        let first = erase(self).and_then(|()| self.settle());
        if let Err(error) = first {
            self.pass = Pass::Only;
            return Err(error);
        }
        #[cfg(test)]
        if cut_after_first_pass() {
            self.pass = Pass::Only;
            return Err(io::Error::other("test: cut after the first pass").into());
        }
        self.pass = Pass::Rest;
        let rest = erase(self).and_then(|()| self.settle());
        self.pass = Pass::Only;
        rest
    }

    /// Overwrite what `reach` and `mode` cover in the file at `path` in this
    /// pass, then remove its name: at once when nothing was overwritten,
    /// otherwise once its batch is durable. In the first of two passes a file
    /// of `all` keeps its name; in the second only such a file whose first
    /// pass is on the disk has anything left, and one the first pass did not
    /// reach keeps its name. A link or a special file loses only its name; a
    /// file already gone is done.
    pub(crate) fn file(&mut self, path: &Path, reach: Reach<'_>, mode: DeleteMode) -> Result<()> {
        self.job.ensure_running()?;
        if self.job.hurried() {
            self.job.set_step(JobStep::Removing);
            return self.remove(path);
        }
        let done = match self.pass {
            Pass::Rest => match self.again.remove(path) {
                Some(done) => Some(done),
                None => return Ok(()),
            },
            Pass::Only | Pass::Keys => None,
        };
        if done.is_none() && !overwrites_any(reach, mode) {
            self.job.set_step(mode.step());
            return self.remove(path);
        }
        let mut file = match open_nofollow(path, NofollowMode::ReadWrite) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) if nofollow_reject(&error).is_some() => return self.remove(path),
            Err(error) => return self.note_left(path.to_path_buf(), error.into()),
        };
        let has_links = match file.has_other_links() {
            Ok(links) => links,
            Err(error) => return self.note_left(path.to_path_buf(), error.into()),
        };
        if has_links {
            drop(file);
            return self.remove(path);
        }
        let len = match file.metadata() {
            Ok(meta) => meta.len(),
            Err(error) => return self.note_left(path.to_path_buf(), error.into()),
        };
        let (ranges, then) = match done {
            Some(done) => (complement(&done, len), Then::Remove),
            None if mode == DeleteMode::All && self.pass == Pass::Only => {
                (vec![(0, len)], Then::Remove)
            }
            None if mode == DeleteMode::All => {
                let ranges = self.keys_ranges(path, &mut file, len, reach);
                (ranges.clone(), Then::Again(ranges))
            }
            None => (self.keys_ranges(path, &mut file, len, reach), Then::Remove),
        };
        if let Err(error) = self.overwrite(path, file, &ranges, mode, then) {
            return self.note_left(path.to_path_buf(), error);
        }
        Ok(())
    }

    /// Overwrite the `(offset, len)` ranges `ranges_of` gives the file at
    /// `path` from the file, open, and its length, as `keys` mode overwrites,
    /// then once its batch is durable do with its name what `then` says.
    /// Delete now removes the name at once with no overwrite, unless `then`
    /// is [`Then::Stay`], whose file it leaves as it is. A link or a special
    /// file loses only its name, or keeps it with [`Then::Stay`]; a file
    /// already gone is done. One pass, outside [`Eraser::passes`].
    pub(crate) fn ranges(
        &mut self,
        path: &Path,
        ranges_of: impl FnOnce(&mut fs::File, u64) -> Vec<(u64, u64)>,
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
        let mut file = match open_nofollow(path, NofollowMode::ReadWrite) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) if nofollow_reject(&error).is_some() => {
                return match then {
                    Then::Stay => Ok(()),
                    _ => self.remove(path),
                };
            }
            Err(error) => return Err(error.into()),
        };
        if file.has_other_links()? {
            drop(file);
            return match then {
                Then::Stay => Ok(()),
                _ => self.remove(path),
            };
        }
        let len = file.metadata()?.len();
        let ranges = within(ranges_of(&mut file, len), len);
        self.overwrite(path, file, &ranges, DeleteMode::Keys, then)
    }

    /// The names overwritten and on the disk since the last call that
    /// [`Then::Keep`] left to the caller.
    pub(crate) fn take_kept(&mut self) -> Vec<PathBuf> {
        std::mem::take(&mut self.kept)
    }

    /// Every regular file under `dir` with the reach `reach_of` gives it,
    /// then, in the last pass, the folders left empty, `dir` included. A link
    /// or a special file loses only its name and is never followed. A `dir`
    /// that is not there is done.
    pub(crate) fn tree<'r>(
        &mut self,
        dir: &Path,
        reach_of: impl Fn(&Path) -> Reach<'r>,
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
            Err(error) => return self.note_folder_left(dir, error.into()),
        }
        let mut folders = Vec::new();
        self.tree_in(dir, &reach_of, mode, &mut folders)?;
        // The names go before the folders that hold them.
        self.settle()?;
        if self.pass == Pass::Keys {
            return Ok(());
        }
        for folder in folders {
            self.remove_folder(&folder)?;
        }
        Ok(())
    }

    /// Remove the folder `dir` in the last pass, once what it held is gone:
    /// what is left of a folder after its files and folders went. A folder
    /// already gone is done.
    pub(crate) fn folder(&mut self, dir: &Path) -> Result<()> {
        if self.pass == Pass::Keys {
            return Ok(());
        }
        self.settle()?;
        self.remove_folder(dir)
    }

    /// Make every overwritten file durable, then remove the names that wait
    /// for it, or keep them for the caller ([`Then`]), then flush the folders
    /// whose names changed. A flush that fails keeps every name of its batch.
    pub(crate) fn settle(&mut self) -> Result<()> {
        let batch = std::mem::take(&mut self.batch);
        if !batch.files.is_empty() {
            let durable = flush_batch(&batch.files);
            match durable {
                Ok(()) => {
                    // Each file closes before its name goes: on Windows a file removed
                    // while open can keep its name until it closes (on exFAT and FAT
                    // always), and then its folder cannot go.
                    let names: Vec<(PathBuf, Then)> = batch
                        .files
                        .into_iter()
                        .map(|(path, _, then)| (path, then))
                        .collect();
                    for (path, then) in names {
                        self.after_durable(path, then)?;
                    }
                }
                Err(error) if !self.go_on => {
                    drop(batch.files);
                    return Err(error.into());
                }
                Err(_) => {
                    // In `going_on` mode, fall back to flushing each file
                    // individually so one failing file never stalls the rest
                    // of the batch.
                    for (path, file, then) in batch.files {
                        let flushed = match file.as_local() {
                            Some(local) => make_durable(&[local]),
                            None => file.sync_all(),
                        };
                        drop(file);
                        if flushed.is_ok() {
                            self.after_durable(path, then)?;
                        } else {
                            self.left.insert(path);
                        }
                    }
                }
            }
        }
        for folder in std::mem::take(&mut self.folders) {
            if let Err(error) = sync_dir(&folder) {
                // A folder that went meanwhile has nothing to flush.
                if folder.host_is_dir() {
                    self.note_folder_left(&folder, error)?;
                }
            }
        }
        Ok(())
    }

    /// Drop the in-flight batch without flushing and clear queued folder syncs,
    /// returning the batch's paths so a stopped delete can remove them at once.
    pub(crate) fn discard_batch(&mut self) -> Vec<PathBuf> {
        let batch = std::mem::take(&mut self.batch);
        self.folders.clear();
        batch.files.into_iter().map(|(path, _, _)| path).collect()
    }

    /// Measuring counts only what is overwritten: nothing in `none` mode or
    /// after Delete now.
    fn counts(&mut self, mode: DeleteMode) -> bool {
        self.first.get_or_insert(mode);
        mode.overwrites() && !self.job.hurried()
    }

    fn measure_in<'r>(
        &mut self,
        dir: &Path,
        reach_of: &dyn Fn(&Path) -> Reach<'r>,
        mode: DeleteMode,
    ) {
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

    /// Count a file of `len` bytes. In `keys` mode the ranges a blob's
    /// footers or a zip's entries give are read now, once, for its erase; in
    /// `all` every byte counts, both passes together.
    fn count(&mut self, path: &Path, len: u64, reach: Reach<'_>, mode: DeleteMode) {
        let bytes = match (mode, reach) {
            (_, Reach::Name) | (DeleteMode::None, _) | (DeleteMode::Keys, Reach::NoKeys) => 0,
            (DeleteMode::All, _) | (DeleteMode::Keys, Reach::Whole) => len,
            (DeleteMode::Keys, Reach::KeyCopy) => len.min(KEY_COPY_LEN),
            (DeleteMode::Keys, Reach::Pieces(_) | Reach::ZipPieces) => {
                let ranges = read_ranges(path, len, reach);
                let bytes = ranges.as_ref().map_or(len, |ranges| {
                    within(ranges.clone(), len)
                        .iter()
                        .map(|&(_, len)| len)
                        .sum()
                });
                self.planned.insert(path.to_path_buf(), ranges);
                bytes
            }
        };
        self.total = self.total.saturating_add(bytes);
    }

    /// The `keys` ranges of the open `file` at `path`, `len` bytes long, by
    /// `reach`: the ones its measure read, or read now; the whole file when
    /// they do not read. A range never grows the file.
    fn keys_ranges(
        &mut self,
        path: &Path,
        file: &mut fs::File,
        len: u64,
        reach: Reach<'_>,
    ) -> Vec<(u64, u64)> {
        let ranges = match reach {
            Reach::Whole => None,
            Reach::KeyCopy => Some(vec![(0, KEY_COPY_LEN)]),
            Reach::NoKeys | Reach::Name => Some(Vec::new()),
            Reach::Pieces(runs) => self
                .planned
                .remove(path)
                .unwrap_or_else(|| slot_pieces(file, runs, len)),
            Reach::ZipPieces => self
                .planned
                .remove(path)
                .unwrap_or_else(|| store_zip_ranges(path)),
        };
        within(ranges.unwrap_or_else(|| vec![(0, len)]), len)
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
        overwrite_contents_unflushed(&mut file, ranges, &Progress(self.job))?;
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
    /// kept for the caller or the second pass, or stays ([`Then`]).
    fn after_durable(&mut self, path: PathBuf, then: Then) -> Result<()> {
        match then {
            Then::Stay => Ok(()),
            Then::Keep if !self.job.hurried() => {
                self.kept.push(path);
                Ok(())
            }
            Then::Again(ranges) if !self.job.hurried() => {
                self.again.insert(path, ranges);
                Ok(())
            }
            Then::Keep | Then::Again(_) | Then::Remove => self.remove(&path),
        }
    }

    fn tree_in<'r>(
        &mut self,
        dir: &Path,
        reach_of: &dyn Fn(&Path) -> Reach<'r>,
        mode: DeleteMode,
        folders: &mut Vec<PathBuf>,
    ) -> Result<()> {
        let entries = match fs::read_dir(dir) {
            Ok(entries) => {
                let mut list = Vec::new();
                for entry in entries {
                    match entry {
                        Ok(item) => list.push(item),
                        Err(error) => self.note_folder_left(dir, error.into())?,
                    }
                }
                list
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return self.note_folder_left(dir, error.into()),
        };
        for entry in entries {
            let path = entry.path();
            let kind = match entry.file_type() {
                Ok(kind) => kind,
                Err(error) => {
                    self.note_left(path, error.into())?;
                    continue;
                }
            };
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
            Err(error) => return self.note_left(path.to_path_buf(), error.into()),
        }
        if let Some(folder) = path.parent() {
            self.folders.insert(folder.to_path_buf());
        }
        Ok(())
    }

    /// Remove the empty folder `dir`. A folder already gone is done.
    fn remove_folder(&mut self, dir: &Path) -> Result<()> {
        match fs::remove_dir(dir) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return self.note_folder_left(dir, error.into()),
        }
        self.folders.remove(dir);
        if let Some(parent) = dir.parent() {
            self.folders.insert(parent.to_path_buf());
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
/// ([`erasing_items`]), in full, as the job `job`, in the two
/// passes of `all`: the key copy of every item first, made durable, then
/// every other byte, durable before its name goes. A cut after the first
/// pass leaves no key copy. A hurry (Close now) removes what is not
/// overwritten yet, with no overwrite. Anything else in the folder is left
/// alone, and so is every item once the store is no longer the one `anchor`
/// holds.
pub(crate) fn erase_waiting(anchor: &StoreAnchor, items: Vec<PathBuf>, job: &Job) -> WaitingErased {
    if items.is_empty() {
        return WaitingErased::default();
    }
    let mut eraser = Eraser::new(job);
    // A failure keeps its item for the next erase.
    let _ = eraser.passes(true, |eraser| {
        for item in &items {
            if anchor.recheck(true).is_err() {
                break;
            }
            let _ = eraser.file(item, Reach::KeyCopy, DeleteMode::All);
        }
        Ok(())
    });
    let left =
        erasing_items(anchor.store()).map_or(items.len(), |left| left.map_or(0, |left| left.len()));
    WaitingErased {
        items: items.len(),
        left,
    }
}

/// Overwrite the dead spans of each live blob of `spans`, as the job `job`,
/// and make them durable. Every blob keeps its name and its live bytes. A
/// hurry stops the spans where they are, and so does a store that is no
/// longer the one `anchor` holds: in an older one those bytes are live. True
/// when every span is overwritten and on the disk.
pub(crate) fn erase_dead_spans(anchor: &StoreAnchor, spans: &[BlobSpans], job: &Job) -> bool {
    let mut eraser = Eraser::new(job);
    let mut done = true;
    for (blob, ranges) in spans {
        if anchor.recheck(true).is_err() {
            done = false;
            break;
        }
        done &= eraser
            .ranges(blob, |_, _| ranges.clone(), Then::Stay)
            .is_ok();
    }
    done &= eraser.settle().is_ok();
    done && !job.hurried()
}

/// The `keys` ranges `reach` reads from the file at `path`, `len` bytes
/// long, itself: a blob's from its footers, a zip's from its entries. `None`
/// when they do not read: only the whole overwrite is sure.
fn read_ranges(path: &Path, len: u64, reach: Reach<'_>) -> Option<Vec<(u64, u64)>> {
    match reach {
        Reach::Pieces(runs) => {
            let mut file = open_nofollow(path, NofollowMode::Read).ok()?;
            slot_pieces(&mut file, runs, len)
        }
        Reach::ZipPieces => store_zip_ranges(path),
        Reach::Whole | Reach::KeyCopy | Reach::NoKeys | Reach::Name => None,
    }
}

/// A blob's ranges by the slot rule, from where its runs start and the
/// records its footers chain; `None` when its last bytes are not a footer
/// that reads, or the runs do not fit it.
fn slot_pieces<R: Read + Seek>(file: &mut R, runs: &[u64], len: u64) -> Option<Vec<(u64, u64)>> {
    let records = record_chain(file, 0, len)?;
    slot_ranges(runs, &records, len)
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

/// The parts of a file of `len` bytes that `ranges` leave out, in order.
fn complement(ranges: &[(u64, u64)], len: u64) -> Vec<(u64, u64)> {
    let mut covered = ranges.to_vec();
    covered.sort_unstable();
    let mut gaps = Vec::new();
    let mut at = 0u64;
    for (start, range) in covered {
        let start = start.min(len);
        if start > at {
            gaps.push((at, start - at));
        }
        at = at.max(start.saturating_add(range).min(len));
    }
    if at < len {
        gaps.push((at, len - at));
    }
    gaps
}

/// True when `mode` overwrites some of a file `reach` describes.
fn overwrites_any(reach: Reach<'_>, mode: DeleteMode) -> bool {
    match mode {
        _ if reach == Reach::Name => false,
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

/// The bar of one file's overwrite: each byte written counts once. It ends
/// the overwrite on a stop or on Delete now.
struct Progress<'a>(&'a Job);

impl OverwriteWatch for Progress<'_> {
    fn halted(&self) -> bool {
        self.0.is_stopped() || self.0.hurried()
    }

    fn wrote(&self, bytes: u64) {
        self.0.advance(bytes);
    }
}

#[cfg(test)]
thread_local! {
    /// Batch flushes still to fail on this thread.
    static FAILED_BATCH_FLUSHES: Cell<u32> = const { Cell::new(0) };
    /// What the next erase in two passes on this thread runs once its first
    /// pass is on the disk.
    static AFTER_FIRST_PASS: std::cell::RefCell<Option<Box<dyn FnOnce() -> bool>>> =
        const { std::cell::RefCell::new(None) };
}

/// Run `run` once the first pass of the next erase in two passes on this
/// thread is on the disk. When it answers true, that erase ends there with
/// an error, as a power cut there would end it.
#[cfg(test)]
pub(crate) fn after_first_pass(run: impl FnOnce() -> bool + 'static) {
    AFTER_FIRST_PASS.with(|slot| *slot.borrow_mut() = Some(Box::new(run)));
}

/// End the next erase in two passes on this thread in its second pass, once
/// it reached the start of every zip of the backup folder `dir`.
#[cfg(test)]
pub(crate) fn cut_in_the_second_pass(dir: PathBuf) {
    after_first_pass(move || {
        for zips in ["rotating", "saves"] {
            let Ok(entries) = std::fs::read_dir(dir.join(zips)) else {
                continue;
            };
            for zip in entries.map(|entry| entry.unwrap().path()) {
                let mut file = std::fs::OpenOptions::new().write(true).open(zip).unwrap();
                io::Write::write_all(&mut file, &[0; 2048]).unwrap();
            }
        }
        true
    });
}

#[cfg(test)]
fn cut_after_first_pass() -> bool {
    let run = AFTER_FIRST_PASS.with(|slot| slot.borrow_mut().take());
    run.is_some_and(|run| run())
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
    use crate::error::UprivError;
    use crate::session::stop_job;
    use crate::test_support::test_job_id;

    /// The tests that read bytes through a second name of each file, which
    /// these build.
    #[cfg(unix)]
    use {
        crate::session::{hurry_job, job_status},
        crate::store::fake_record,
        std::io::Write,
        zip::write::FileOptions,
        zip::{CompressionMethod, ZipArchive, ZipWriter},
    };

    /// A job a test drives by hand, with its id. Overwrites on this thread
    /// write zeros from then on, so a test reads what they reached.
    fn job() -> (String, Job) {
        crate::vault::wipe::overwrite_with_zeros();
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        (id, job)
    }

    fn write(path: &Path, bytes: &[u8]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    /// Where the one run of [`blob_bytes`] starts.
    #[cfg(unix)]
    const RUNS: &[u64] = &[KEY_COPY_LEN];
    /// The live piece of [`blob_bytes`]: shorter than a full one.
    #[cfg(unix)]
    const PIECE: u64 = 10_000;
    /// The older record of [`blob_bytes`], footer included.
    #[cfg(unix)]
    const OLD_RECORD: u64 = 120;
    /// Its newest record, footer included.
    #[cfg(unix)]
    const NEW_RECORD: u64 = 200;

    /// A blob of one run: its key copy, one piece, an older record, and the
    /// newest one, each of its own byte so a test sees what an overwrite
    /// reached.
    #[cfg(unix)]
    fn blob_bytes() -> Vec<u8> {
        let mut bytes = vec![b'k'; KEY_COPY_LEN as usize];
        bytes.extend(std::iter::repeat_n(b'p', PIECE as usize));
        let old_end = KEY_COPY_LEN + PIECE + OLD_RECORD;
        bytes.extend(fake_record(1, (OLD_RECORD - 20) as u32, 0));
        bytes.extend(fake_record(2, (NEW_RECORD - 20) as u32, old_end));
        bytes
    }

    /// [`blob_bytes`] once the slot rule overwrote it with zeros: the key
    /// copy, the block of its only slot, and both records; the rest of the
    /// piece stays.
    #[cfg(unix)]
    fn blob_by_slots() -> Vec<u8> {
        let mut bytes = blob_bytes();
        let block = (2 * KEY_COPY_LEN) as usize;
        bytes[..block].fill(0);
        bytes[(KEY_COPY_LEN + PIECE) as usize..].fill(0);
        bytes
    }

    /// The index file of [`BACKUP`] and its positions list, which places its
    /// first blob by its runs.
    #[cfg(unix)]
    const INDEX: &[u8] = &[b'i'; 700];
    #[cfg(unix)]
    const LISTED: &str = "0f5c6a5e-1d8b-4c3a-9a57-6c1b7c0f2a11";
    #[cfg(unix)]
    const UNLISTED: &str = "7a9e4e1c-55a2-4b0d-8e1f-3d2c9b8a7f60";

    #[cfg(unix)]
    fn positions_json() -> Vec<u8> {
        let hash = crate::store::index_file_hash(INDEX);
        format!(
            r#"{{"format_version":1,"index":"{hash}","blobs":{{"{LISTED}":{{"runs":[4096]}}}}}}"#
        )
        .into_bytes()
    }

    /// The entries a backup zip holds: settings, header, index, and
    /// positions list, a blob the list places, one it does not, a notice,
    /// and a readme.
    #[cfg(unix)]
    fn backup_entries() -> Vec<(String, Vec<u8>)> {
        [
            ("README.md".into(), vec![b'r'; 300]),
            ("vault_settings.toml".into(), vec![b'c'; 120]),
            ("store/header/vault.header".into(), vec![b'h'; 900]),
            ("store/header/vault.header.copy".into(), vec![b'H'; 900]),
            ("store/index/root.idx.enc".into(), INDEX.to_vec()),
            ("store/positions.json".into(), positions_json()),
            (format!("store/data/0f/{LISTED}.blob"), blob_bytes()),
            (format!("store/data/7a/{UNLISTED}.blob"), vec![b'e'; 1000]),
            ("store/DANGER-DO-NOT-EDIT.md".into(), vec![b'x'; 200]),
        ]
        .into_iter()
        .map(|(name, bytes): (String, Vec<u8>)| (format!("notes/{name}"), bytes))
        .collect()
    }

    /// A Stored zip of [`backup_entries`] at `path`.
    #[cfg(unix)]
    fn backup_zip(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut zip = ZipWriter::new(std::fs::File::create(path).unwrap());
        let stored = FileOptions::default().compression_method(CompressionMethod::Stored);
        for (name, bytes) in backup_entries() {
            zip.start_file(name, stored).unwrap();
            zip.write_all(&bytes).unwrap();
        }
        zip.finish().unwrap();
    }

    /// The bytes of the zip at `path` once its `keys` ranges are zeros, found
    /// by the zip crate entry by entry: the settings, header, index, and
    /// positions list whole, the placed blob by its slots, the other blob
    /// whole.
    #[cfg(unix)]
    fn with_key_ranges_zeroed(path: &Path) -> Vec<u8> {
        let mut bytes = std::fs::read(path).unwrap();
        let mut archive = ZipArchive::new(std::fs::File::open(path).unwrap()).unwrap();
        for (name, entry) in backup_entries() {
            let start = archive.by_name(&name).unwrap().data_start() as usize;
            let inner = name.strip_prefix("notes/").unwrap();
            let after = if inner.ends_with(&format!("{LISTED}.blob")) {
                blob_by_slots()
            } else if inner == "vault_settings.toml"
                || inner.starts_with("store/header/")
                || inner.starts_with("store/index/")
                || inner == "store/positions.json"
                || inner.starts_with("store/data/")
            {
                vec![0; entry.len()]
            } else {
                entry
            };
            bytes[start..start + after.len()].copy_from_slice(&after);
        }
        bytes
    }

    /// Open handles to each of `files`, so a test reads what the erase left in
    /// their bytes after their names are gone without bumping `nlink`.
    #[cfg(unix)]
    fn links(files: &[&Path], _into: &Path) -> Vec<crate::test_support::KeptFile> {
        files
            .iter()
            .map(|file| crate::test_support::keep_file(file))
            .collect()
    }

    /// A tree of the eraser's own: a blob the positions list places, one
    /// shorter than a key copy, a header file, a notice, and a folder of zips
    /// with a backup and a cut-off one.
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
                zip: vault.join("zips/20260101000000-notes.zip"),
                partial: vault.join("zips/20260102000000-notes.zip.partial"),
                links: tmp.path().join("links"),
                vault,
                _tmp: tmp,
            };
            write(&fixture.blob, &blob_bytes());
            write(&fixture.short_blob, &[8; 100]);
            write(&fixture.header, &[9; 500]);
            write(&fixture.notice, &[6; 50]);
            backup_zip(&fixture.zip);
            write(&fixture.partial, &[5; 3000]);
            fixture
        }

        fn reach(&self) -> impl Fn(&Path) -> Reach<'static> + '_ {
            move |path: &Path| {
                if path.starts_with(self.vault.join("data")) {
                    Reach::Pieces(RUNS)
                } else if path.starts_with(self.vault.join("header")) {
                    Reach::Whole
                } else if path.starts_with(self.vault.join("zips")) {
                    Reach::ZipPieces
                } else {
                    Reach::NoKeys
                }
            }
        }

        fn erase(&self, mode: DeleteMode) -> (String, Job) {
            let (id, job) = job();
            let mut eraser = Eraser::new(&job);
            eraser.measure_tree(&self.vault, self.reach(), mode);
            eraser.begin();
            eraser
                .passes(mode == DeleteMode::All, |eraser| {
                    eraser.tree(&self.vault, self.reach(), mode)
                })
                .unwrap();
            assert!(!self.vault.host_exists(), "every name and folder goes");
            (id, job)
        }

        fn all_files(&self) -> [&Path; 6] {
            [
                &self.blob,
                &self.short_blob,
                &self.header,
                &self.notice,
                &self.zip,
                &self.partial,
            ]
        }
    }

    #[cfg(unix)]
    #[test]
    fn keys_overwrites_exactly_the_key_ranges_and_leaves_every_other_byte() {
        let fixture = Fixture::new();
        let zip_after = with_key_ranges_zeroed(&fixture.zip);
        let seen = links(&fixture.all_files(), &fixture.links);
        let (id, _job) = fixture.erase(DeleteMode::Keys);

        assert_eq!(seen[0].read(), blob_by_slots());
        // No footer ends it: the whole file.
        assert_eq!(seen[1].read(), [0; 100]);
        assert_eq!(seen[2].read(), [0; 500]);
        assert_eq!(seen[3].read(), [6; 50]);
        assert_eq!(seen[4].read(), zip_after);
        // A zip whose central directory does not read goes whole.
        assert_eq!(seen[5].read(), [0; 3000]);

        let by_slots = 2 * KEY_COPY_LEN + OLD_RECORD + NEW_RECORD;
        let keys_in_zip = 120 + 900 + 900 + 700 + positions_json().len() as u64 + by_slots + 1000;
        let status = job_status(&id).unwrap();
        assert_eq!(
            status.bytes_total,
            by_slots + 100 + 500 + keys_in_zip + 3000
        );
        assert_eq!(status.bytes_done, status.bytes_total);
        assert_eq!(status.step, Some(JobStep::OverwritingKeys));
    }

    #[cfg(unix)]
    #[test]
    fn all_overwrites_every_byte_and_none_leaves_every_byte() {
        let fixture = Fixture::new();
        let seen = links(&fixture.all_files(), &fixture.links);
        let (id, _job) = fixture.erase(DeleteMode::All);
        for link in &seen {
            assert!(link.read().iter().all(|byte| *byte == 0));
        }
        let status = job_status(&id).unwrap();
        assert_eq!(status.bytes_done, status.bytes_total);
        assert_eq!(status.step, Some(JobStep::OverwritingAll));

        let fixture = Fixture::new();
        let before = std::fs::read(&fixture.zip).unwrap();
        let seen = links(&[&fixture.blob, &fixture.zip], &fixture.links);
        let (id, _job) = fixture.erase(DeleteMode::None);
        assert_eq!(seen[0].read(), blob_bytes());
        assert_eq!(seen[1].read(), before);
        let status = job_status(&id).unwrap();
        assert_eq!(status.bytes_total, 0, "a bar with no end");
        assert_eq!(status.step, Some(JobStep::Removing));
    }

    /// Overwrite everything overwrites the `keys` ranges of every file and
    /// makes them durable before any other byte: cut there, every file keeps
    /// its name and every byte outside those ranges. The next erase in two
    /// passes finishes them.
    #[cfg(unix)]
    #[test]
    fn all_overwrites_the_keys_ranges_of_every_file_before_any_other_byte() {
        let fixture = Fixture::new();
        let files = fixture.all_files();
        let seen = links(&files, &fixture.links);
        let zip_after = with_key_ranges_zeroed(&fixture.zip);
        let checked = std::rc::Rc::new(Cell::new(false));
        let at_cut = std::rc::Rc::clone(&checked);
        let (blob, zip, notice) = (seen[0].clone(), seen[4].clone(), seen[3].clone());
        after_first_pass(move || {
            assert_eq!(blob.read(), blob_by_slots());
            assert_eq!(zip.read(), zip_after);
            assert_eq!(notice.read(), [6; 50]);
            at_cut.set(true);
            true
        });
        let (_id, job) = job();
        let mut eraser = Eraser::new(&job);
        let cut = eraser.passes(true, |eraser| {
            eraser.tree(&fixture.vault, fixture.reach(), DeleteMode::All)
        });
        assert!(cut.is_err());
        assert!(checked.get(), "the cut came after the first pass");
        assert!(files.iter().all(|file| file.host_is_file()));

        let mut eraser = Eraser::new(&job);
        eraser
            .passes(true, |eraser| {
                eraser.tree(&fixture.vault, fixture.reach(), DeleteMode::All)
            })
            .unwrap();
        assert!(!fixture.vault.host_exists());
        for link in &seen {
            assert!(link.read().iter().all(|byte| *byte == 0));
        }
    }

    /// Delete now after the first pass of Overwrite everything removes every
    /// name with no more overwrite: what opens data is gone, the bodies stay.
    #[cfg(unix)]
    #[test]
    fn delete_now_in_the_second_pass_removes_what_is_left_with_no_overwrite() {
        let fixture = Fixture::new();
        let seen = links(&fixture.all_files(), &fixture.links);
        let zip_after = with_key_ranges_zeroed(&fixture.zip);
        let (id, job) = job();
        let hurried = id.clone();
        after_first_pass(move || {
            assert!(hurry_job(&hurried).unwrap());
            false
        });
        let mut eraser = Eraser::new(&job);
        eraser
            .passes(true, |eraser| {
                eraser.tree(&fixture.vault, fixture.reach(), DeleteMode::All)
            })
            .unwrap();
        assert!(!fixture.vault.host_exists());
        assert_eq!(seen[0].read(), blob_by_slots());
        assert_eq!(seen[3].read(), [6; 50]);
        assert_eq!(seen[4].read(), zip_after);
        assert_eq!(job_status(&id).unwrap().step, Some(JobStep::Removing));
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
        let mut eraser = Eraser::new(&job);
        eraser
            .passes(true, |eraser| {
                eraser.tree(&dir, |_| Reach::Whole, DeleteMode::All)?;
                eraser.file(&named, Reach::Whole, DeleteMode::All)
            })
            .unwrap();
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
        let mut eraser = Eraser::new(&job);
        eraser.file(&first, Reach::Whole, DeleteMode::Keys).unwrap();
        assert!(first.host_exists(), "its name waits for its batch");
        assert!(hurry_job(&id).unwrap());
        eraser
            .file(&second, Reach::Whole, DeleteMode::Keys)
            .unwrap();
        assert!(!second.host_exists());
        eraser.settle().unwrap();
        assert!(!first.host_exists());
        assert_eq!(seen[0].read(), [0; 5000]);
        assert_eq!(seen[1].read(), [2; 5000]);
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
        let mut eraser = Eraser::new(&job);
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
        let mut eraser = Eraser::new(&job);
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
        let mut eraser = Eraser::new(&job);
        let open = open_nofollow(&path, NofollowMode::ReadWrite).unwrap();
        stop_job(&id).unwrap();
        let stopped = eraser.overwrite(&path, open, &[(0, 10)], DeleteMode::All, Then::Remove);
        assert!(matches!(stopped, Err(UprivError::JobStopped)));
        assert_eq!(fs::read(&path).unwrap(), [4; 10]);
        // The next file is not even opened.
        assert!(matches!(
            eraser.file(&path, Reach::Whole, DeleteMode::All),
            Err(UprivError::JobStopped)
        ));
        assert!(path.host_exists());
    }

    #[test]
    fn the_complement_of_some_ranges_is_every_byte_they_leave_out() {
        assert_eq!(
            complement(&[(10, 5), (0, 4), (12, 10)], 30),
            [(4, 6), (22, 8)]
        );
        assert_eq!(complement(&[], 7), [(0, 7)]);
        assert!(complement(&[(0, 50)], 30).is_empty());
    }

    /// The waiting folder beside a store in `tmp`, with two items and a file
    /// of another name, each with a second name in `links`.
    #[cfg(unix)]
    fn waiting(tmp: &Path) -> (PathBuf, Vec<crate::test_support::KeptFile>, PathBuf) {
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
        after_first_pass(|| true);
        let cut = erase_waiting(
            &StoreAnchor::open(&store),
            erasing_items(&store).unwrap().unwrap(),
            &job,
        );
        assert_eq!(cut, WaitingErased { items: 2, left: 2 });
        let mut first = vec![0u8; KEY_COPY_LEN as usize];
        first.resize(9000, 1);
        assert_eq!(seen[0].read(), first);
        assert_eq!(seen[1].read(), [0; 100]);

        let done = erase_waiting(
            &StoreAnchor::open(&store),
            erasing_items(&store).unwrap().unwrap(),
            &job,
        );
        assert_eq!(done, WaitingErased { items: 2, left: 0 });
        assert_eq!(seen[0].read(), [0; 9000]);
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
        let done = erase_waiting(
            &StoreAnchor::open(&store),
            erasing_items(&store).unwrap().unwrap(),
            &job,
        );
        assert_eq!(done, WaitingErased { items: 2, left: 0 });
        assert_eq!(seen[0].read(), [1; 9000]);
        assert_eq!(seen[1].read(), [2; 100]);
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
        let failed = erase_waiting(
            &StoreAnchor::open(&store),
            erasing_items(&store).unwrap().unwrap(),
            &job,
        );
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
        let anchor = StoreAnchor::open(tmp.path());
        let (_id, running) = job();
        assert!(erase_dead_spans(&anchor, &spans, &running));
        let mut expected = vec![7u8; 10_000];
        expected[100..150].fill(0);
        expected[9000..].fill(0);
        assert_eq!(std::fs::read(&blob).unwrap(), expected);

        write(&blob, &[7; 10_000]);
        let (id, hurried) = job();
        assert!(hurry_job(&id).unwrap());
        assert!(!erase_dead_spans(&anchor, &spans, &hurried));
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

    #[test]
    fn eraser_unlinks_hardlink_without_overwriting_target() {
        let tmp = tempfile::tempdir().unwrap();
        let victim = tmp.path().join("victim.bin");
        write(&victim, &[9; 4096]);
        let link = tmp.path().join("blob.bin");
        std::fs::hard_link(&victim, &link).unwrap();

        let (_id, job) = job();
        let mut eraser = Eraser::new(&job);
        eraser.file(&link, Reach::Whole, DeleteMode::All).unwrap();
        eraser.settle().unwrap();

        assert!(!link.exists());
        assert_eq!(std::fs::read(&victim).unwrap(), vec![9u8; 4096]);
    }

    #[test]
    fn dead_spans_skip_hardlinked_file() {
        let tmp = tempfile::tempdir().unwrap();
        let victim = tmp.path().join("victim.blob");
        write(&victim, &[7; 10_000]);
        let link = tmp.path().join("live.blob");
        std::fs::hard_link(&victim, &link).unwrap();

        let spans = vec![(link.clone(), vec![(100, 50), (9000, 500)])];
        let anchor = StoreAnchor::open(tmp.path());
        let (_id, running) = job();
        assert!(erase_dead_spans(&anchor, &spans, &running));
        assert!(link.exists(), "Then::Stay keeps the link name");
        assert_eq!(std::fs::read(&victim).unwrap(), vec![7u8; 10_000]);
    }
}
