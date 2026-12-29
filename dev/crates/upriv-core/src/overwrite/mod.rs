//! Files and folders the person chose to overwrite and delete, wherever they
//! are and whatever they are named. Only what stands in the way of the work
//! itself keeps an item as it is ([`Reason`]): each such item is named with
//! why, and the rest goes. The preview binds the ordered tree, file
//! identities, sizes, change times and content. No path is persisted.
#[cfg(target_os = "android")]
mod android;
#[cfg(not(target_os = "android"))]
mod desktop;
#[cfg(unix)]
mod unix;
#[cfg(target_os = "android")]
use android as platform;
#[cfg(not(target_os = "android"))]
use desktop as platform;

use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, Read, Seek, Write};
use std::path::{Path, PathBuf};

use crate::session::{DataFolderJob, DataFolderJobGuard, Job, JobKind, JobStep};
use crate::vault::wipe::{overwrite_ranges, Overwrite, OverwriteWatch};
use crate::{Result, UprivError};
use serde::{Serialize, Serializer};
use sha2::{Digest, Sha256};

#[derive(Serialize)]
pub struct Report {
    confirmation: String,
    /// Everything the pass deletes: files, folders, and names.
    entries: usize,
    /// Files whose content is overwritten.
    files: usize,
    bytes: u64,
    /// Links, sockets, and pipes, which have no content: only the name goes.
    names: usize,
    /// Files that also have a name outside the selection, which loses its
    /// content too.
    linked: usize,
    removed: usize,
    /// What stays as it is, with why.
    failures: Vec<Failure>,
    /// Where the selection holds vaults or backups of Upriv.
    upriv: Vec<Place>,
    stopped: bool,
    items: Vec<Item>,
}

/// Paths stay in the response only. Root indices let the phone display
/// the original selection instead of an internal storage-access address.
#[derive(Serialize)]
struct Failure {
    root: usize,
    relative: String,
    folder: bool,
    retained: Option<String>,
    reason: Reason,
}

#[derive(Serialize)]
struct Place {
    root: usize,
    relative: String,
}

#[derive(Serialize)]
struct Item {
    folder: bool,
    bytes: u64,
}

/// Why an item stays as it is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Reason {
    Permission,
    /// The drive takes no writes.
    ReadOnly,
    Missing,
    /// Another program holds it.
    InUse,
    /// Upriv itself works on it now: the data folder in use, an open vault's
    /// unlocked folder, or a backup a copy reads.
    InUseByUpriv,
    /// A device or another object that is neither a file, a folder, nor a link.
    #[cfg(not(target_os = "android"))]
    Special,
    /// Another drive shows its files here. Chosen on its own, they go.
    #[cfg(not(target_os = "android"))]
    OtherDrive,
    /// The person's whole home folder, or a folder or drive that holds it.
    #[cfg(not(target_os = "android"))]
    Home,
    Changed,
    /// The drive has no room for what the pass or the delete writes.
    NoSpace,
    /// The drive did not read it, or did not keep what was written.
    Unreadable,
}

impl std::fmt::Display for Reason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for Reason {}

impl From<Reason> for io::Error {
    fn from(reason: Reason) -> Self {
        Self::other(reason)
    }
}

impl Reason {
    fn of(error: &io::Error) -> Self {
        use io::ErrorKind as Kind;
        let known = error.get_ref().and_then(|inner| inner.downcast_ref());
        if let Some(reason) = known {
            return *reason;
        }
        match error.kind() {
            _ if crate::host_fs::is_held(error) => Self::InUse,
            _ if is_new_link(error) => Self::Changed,
            Kind::NotADirectory | Kind::DirectoryNotEmpty => Self::Changed,
            Kind::StorageFull | Kind::QuotaExceeded => Self::NoSpace,
            Kind::PermissionDenied => Self::Permission,
            Kind::ReadOnlyFilesystem => Self::ReadOnly,
            Kind::NotFound => Self::Missing,
            Kind::ExecutableFileBusy | Kind::ResourceBusy => Self::InUse,
            _ => Self::Unreadable,
        }
    }
}

fn changed() -> io::Error {
    Reason::Changed.into()
}

/// A link stands where the walk resolved or met none.
fn is_new_link(error: &io::Error) -> bool {
    #[cfg(unix)]
    {
        error.raw_os_error() == Some(libc::ELOOP)
    }
    #[cfg(not(unix))]
    {
        let _ = error;
        false
    }
}

#[derive(Clone, Copy, PartialEq, Serialize)]
enum Kind {
    File {
        size: u64,
        #[serde(serialize_with = "time_parts")]
        modified: std::time::SystemTime,
    },
    Folder,
    /// A link, a socket, a pipe, or a further name of a file the pass already
    /// overwrites.
    Name,
}

/// A file may carry a date before 1970.
fn time_parts<S: Serializer>(
    time: &std::time::SystemTime,
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    let parts = match time.duration_since(std::time::UNIX_EPOCH) {
        Ok(after) => (true, after),
        Err(before) => (false, before.duration()),
    };
    parts.serialize(serializer)
}

/// What one path leads to, never through a link.
#[derive(PartialEq, Serialize)]
struct Stamp {
    /// Not in the confirmation: Linux numbers a file or folder of a FAT or
    /// exFAT drive anew each time it leaves the memory.
    #[serde(skip)]
    id: Vec<u8>,
    kind: Kind,
}

/// One item as the walk found it.
struct Seen {
    stamp: Stamp,
    /// Names the file has, this one included.
    links: u64,
    children: Vec<PathBuf>,
    /// The folder is a drive's own top: its contents go and it stays.
    drive: bool,
    /// Where the item is, comparable with what [`platform::InUse`] holds.
    place: PathBuf,
}

fn file_stamp(file: &File) -> io::Result<Stamp> {
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(changed());
    }
    Ok(Stamp {
        id: crate::host_fs::opened_identity(file)?,
        kind: Kind::File {
            size: meta.len(),
            modified: meta.modified()?,
        },
    })
}

fn link_count(file: &File) -> io::Result<u64> {
    #[cfg(unix)]
    {
        Ok(std::os::unix::fs::MetadataExt::nlink(&file.metadata()?))
    }
    #[cfg(windows)]
    {
        Ok(crate::host_fs::windows_file_info(file)?.links.into())
    }
}

#[derive(Serialize)]
struct Entry {
    root: usize,
    #[serde(serialize_with = "name_bytes")]
    path: PathBuf,
    stamp: Stamp,
    content: Option<[u8; 32]>,
    #[cfg(windows)]
    streams: Vec<desktop::windows::Stream>,
}

/// A name another program made need not be Unicode.
fn name_bytes<S: Serializer>(path: &Path, serializer: S) -> std::result::Result<S::Ok, S::Error> {
    serializer.serialize_bytes(path.as_os_str().as_encoded_bytes())
}

#[derive(Default)]
struct Plan {
    entries: Vec<Entry>,
    stays: Vec<Failure>,
    /// Folders that keep something, so they stay too.
    kept: HashSet<PathBuf>,
    paths: HashSet<PathBuf>,
    folders: HashSet<Vec<u8>>,
    /// Each file by its identity, with how many of its names the walk has not
    /// met.
    unmet: HashMap<Vec<u8>, u64>,
    /// Items with the identity of one the walk met before: the same item
    /// reached another way, or a drive that tells its files apart badly.
    twins: Vec<(usize, PathBuf, bool)>,
    upriv: Vec<(PathBuf, Place)>,
    in_use: platform::InUse,
    /// Each `.upriv` the selection reaches, with whether another Upriv has a
    /// vault of it open.
    trees: HashMap<PathBuf, bool>,
    /// Held while the selection holds a `.upriv`: no data folder is entered
    /// until the pass ends.
    data_folder: Option<DataFolderJobGuard>,
    files: usize,
    bytes: u64,
}

impl Plan {
    fn new() -> io::Result<Self> {
        Ok(Self {
            in_use: platform::InUse::now()?,
            ..Self::default()
        })
    }

    /// Plan `path` with everything in it. An item that cannot go is noted and
    /// the walk goes on.
    fn add(&mut self, job: &Job, root: usize, path: &Path) -> Result<Item> {
        let (first, bytes) = (self.entries.len(), self.bytes);
        let mut folder = false;
        let mut waiting = vec![path.to_path_buf()];
        while let Some(at) = waiting.pop() {
            job.ensure_running()?;
            if !self.paths.insert(at.clone()) {
                continue;
            }
            let is_root = at == path;
            let seen = match platform::inspect(&at, is_root) {
                Ok(seen) => seen,
                Err(error) => {
                    let is_folder = platform::is_folder(&at);
                    folder |= is_root && is_folder;
                    let reason = if self.in_use.holds_path(&at) {
                        Reason::InUseByUpriv
                    } else {
                        Reason::of(&error)
                    };
                    self.leave(root, path, &at, is_folder, reason);
                    continue;
                }
            };
            let is_folder = seen.stamp.kind == Kind::Folder;
            folder |= is_root && is_folder;
            if self.is_in_use(&at, &seen)? {
                self.leave(root, path, &at, is_folder, Reason::InUseByUpriv);
                continue;
            }
            self.note_upriv(root, path, &at, &seen.place);
            match self.take(job, root, &at, seen) {
                Ok(mut children) => {
                    children.sort_unstable_by(|a, b| b.cmp(a));
                    waiting.append(&mut children);
                }
                Err(error) => {
                    job.ensure_running()?;
                    self.leave(root, path, &at, is_folder, Reason::of(&error));
                }
            }
        }
        // A folder goes after everything in it.
        self.entries[first..].reverse();
        Ok(Item {
            folder,
            bytes: self.bytes - bytes,
        })
    }

    /// Whether Upriv works on this item now. Once the selection reaches a
    /// `.upriv` that is not in use, no switch may enter it before the end.
    fn is_in_use(&mut self, at: &Path, seen: &Seen) -> Result<bool> {
        if self.in_use.holds(seen) {
            return Ok(true);
        }
        if !seen.place.iter().any(is_upriv) {
            return Ok(false);
        }
        let tree = at
            .ancestors()
            .find(|part| part.file_name().is_some_and(is_upriv));
        if self.data_folder.is_none() {
            let root = tree.and_then(Path::parent).unwrap_or(at);
            let Ok(guard) = DataFolderJobGuard::enter(root, DataFolderJob::Delete) else {
                // A data folder is being copied or deleted.
                return Ok(true);
            };
            // A switch may have landed there since the walk began.
            self.in_use = platform::InUse::now()?;
            if self.in_use.holds(seen) {
                return Ok(true);
            }
            self.data_folder = Some(guard);
        }
        Ok(tree.is_some_and(|tree| match self.trees.get(tree) {
            Some(held) => *held,
            None => {
                let held = is_open_elsewhere(tree);
                self.trees.insert(tree.to_path_buf(), held);
                held
            }
        }))
    }

    /// Note where the selection reaches vaults or backups, once for each tree.
    fn note_upriv(&mut self, root: usize, chosen: &Path, at: &Path, place: &Path) {
        let holds = |name: &OsStr| is_upriv(name) || is_backups(name);
        let here = if at == chosen {
            place.iter().any(holds)
        } else {
            at.file_name().is_some_and(holds)
        };
        if here && !self.upriv.iter().any(|(known, _)| at.starts_with(known)) {
            let relative = relative_text(chosen, at);
            self.upriv
                .push((at.to_path_buf(), Place { root, relative }));
        }
    }

    /// Plan one item and answer what is in it.
    fn take(&mut self, job: &Job, root: usize, at: &Path, seen: Seen) -> io::Result<Vec<PathBuf>> {
        let Seen {
            mut stamp,
            links,
            children,
            drive,
            ..
        } = seen;
        let mut content = None;
        #[cfg(windows)]
        let mut streams = Vec::new();
        match stamp.kind {
            Kind::Name => {}
            Kind::Folder => {
                if !self.folders.insert(stamp.id.clone()) {
                    self.twins.push((root, at.to_path_buf(), true));
                    return Ok(Vec::new());
                }
                if drive {
                    return Ok(children);
                }
                #[cfg(windows)]
                {
                    streams = desktop::windows::measure(at, &stamp, job, &mut self.bytes)?;
                }
            }
            Kind::File { size, .. } => match self.unmet.get_mut(&stamp.id) {
                Some(0) => {
                    self.twins.push((root, at.to_path_buf(), false));
                    return Ok(Vec::new());
                }
                Some(unmet) => {
                    *unmet -= 1;
                    stamp.kind = Kind::Name;
                }
                None => {
                    let mut file = platform::open(at, false)?;
                    let hash = fingerprint(&mut file, stamp.kind, job)?;
                    #[cfg(windows)]
                    {
                        streams = desktop::windows::measure(at, &stamp, job, &mut self.bytes)?;
                    }
                    self.unmet.insert(stamp.id.clone(), links.saturating_sub(1));
                    self.files += 1;
                    self.bytes += size;
                    content = Some(hash);
                }
            },
        }
        self.entries.push(Entry {
            root,
            path: at.to_path_buf(),
            stamp,
            content,
            #[cfg(windows)]
            streams,
        });
        Ok(children)
    }

    /// `at` stays as it is, and so does the folder it is in.
    fn leave(&mut self, root: usize, chosen: &Path, at: &Path, folder: bool, reason: Reason) {
        self.stays.push(Failure {
            root,
            relative: relative_text(chosen, at),
            folder,
            retained: None,
            reason,
        });
        self.keep_parent(at);
    }

    /// Take out the folders that stay because of what they hold. What is in a
    /// folder comes before it.
    fn drop_kept(&mut self) {
        let kept = &mut self.kept;
        self.entries.retain(|entry| {
            let goes = !kept.contains(&entry.path);
            if !goes {
                kept.extend(entry.path.parent().map(Path::to_path_buf));
            }
            goes
        });
    }

    fn keep_parent(&mut self, at: &Path) {
        self.kept.extend(at.parent().map(Path::to_path_buf));
    }
}

/// What Upriv works on now: the `.upriv` of the data folder in use, the
/// unlocked folders of open vaults, and the backups a copy reads.
fn paths_in_use() -> Vec<PathBuf> {
    let mut paths = crate::session::backups_read();
    if let Some(root) = crate::vault::active_data_folder_root() {
        paths.push(root.join(crate::paths::UPRIV_DIR_NAME));
        let root = crate::paths::DataFolder::new(root);
        paths.extend(crate::vault::folders_in_use(&root));
    }
    paths
}

fn is_upriv(name: &OsStr) -> bool {
    name.eq_ignore_ascii_case(crate::paths::UPRIV_DIR_NAME)
}

/// `upriv-backups`, or the `upriv-<folder id>-backups` of a vault's own list.
fn is_backups(name: &OsStr) -> bool {
    let name = name.to_string_lossy().to_ascii_lowercase();
    name == "upriv-backups" || (name.starts_with("upriv-") && name.ends_with("-backups"))
}

/// Whether another Upriv has a vault of the `.upriv` at `tree` open.
fn is_open_elsewhere(tree: &Path) -> bool {
    let locks = std::fs::read_dir(tree.join("runtime"))
        .into_iter()
        .flatten();
    locks
        .flatten()
        .map(|lock| lock.path())
        .filter(|path| path.extension().is_some_and(|end| end == "lock"))
        .any(|path| crate::lockfile::lock_held_elsewhere(&path))
}

/// An encoded document ID (`primary%3ADocuments%2FUpriv`) as a path. Shared
/// storage ignores case, and Android 9 also names the phone's Documents folder
/// as a storage of its own, `home:`.
#[cfg(any(target_os = "android", test))]
fn document_place(document: &str) -> PathBuf {
    let document = document.to_ascii_lowercase();
    let place = document.replacen("%3a", "/", 1).replace("%2f", "/");
    match place.strip_prefix("home/") {
        Some(rest) => Path::new("primary/documents").join(rest),
        None => PathBuf::from(place),
    }
}

fn relative_text(chosen: &Path, at: &Path) -> String {
    let relative = at.strip_prefix(chosen).unwrap_or(Path::new(""));
    relative.to_string_lossy().into_owned()
}

/// Omitting confirmation only measures. An execution rechecks the whole
/// selection before the first write, then each opened object before use.
pub fn run(id: &str, paths: Vec<PathBuf>, confirmation: Option<String>) -> Result<Report> {
    Job::run(id, JobKind::ExternalOverwrite, None, |job| {
        // Two windows must never write different passes into one original.
        static WRITER: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _writer = if confirmation.is_some() {
            Some(
                WRITER
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner),
            )
        } else {
            None
        };
        job.set_step(JobStep::CheckingFiles);
        let mut plan = Plan::new()?;
        let mut chosen = Vec::new();
        let mut items = Vec::new();
        for (root, path) in paths.into_iter().enumerate() {
            let (path, item) = match platform::locate(&path) {
                Ok(found) => {
                    let item = plan.add(job, root, &found)?;
                    (found, item)
                }
                Err(error) => {
                    let folder = platform::is_folder(&path);
                    plan.leave(root, &path, &path, folder, Reason::of(&error));
                    (path, Item { folder, bytes: 0 })
                }
            };
            chosen.push(path);
            items.push(item);
        }
        plan.drop_kept();
        let confirmed = plan.digest()?;
        let mut report = Report {
            confirmation: confirmed,
            entries: plan.entries.len(),
            files: plan.files,
            bytes: plan.bytes,
            names: plan
                .entries
                .iter()
                .filter(|entry| entry.stamp.kind == Kind::Name)
                .filter(|entry| !plan.unmet.contains_key(&entry.stamp.id))
                .count(),
            linked: plan.unmet.values().filter(|unmet| **unmet > 0).count(),
            items,
            removed: 0,
            failures: std::mem::take(&mut plan.stays),
            upriv: std::mem::take(&mut plan.upriv)
                .into_iter()
                .map(|(_, place)| place)
                .collect(),
            stopped: false,
        };
        let Some(expected) = confirmation else {
            job.ensure_running()?;
            return Ok(report);
        };
        if expected != report.confirmation {
            return Err(UprivError::OverwriteChanged);
        }
        job.begin(JobStep::OverwritingAll, plan.bytes);
        for entry in std::mem::take(&mut plan.entries) {
            if job.is_stopped() {
                break;
            }
            if plan.kept.contains(&entry.path) {
                plan.keep_parent(&entry.path);
                continue;
            }
            let mut retained = None;
            match entry.erase(job, &mut retained) {
                Ok(()) if entry.content.is_some() => {
                    job.file_done();
                    report.removed += 1;
                }
                Ok(()) => {}
                Err(_) if job.is_stopped() && retained.is_none() => break,
                Err(error) => {
                    plan.keep_parent(&entry.path);
                    report.failures.push(Failure {
                        root: entry.root,
                        relative: relative_text(&chosen[entry.root], &entry.path),
                        folder: entry.stamp.kind == Kind::Folder,
                        retained,
                        reason: Reason::of(&error),
                    });
                }
            }
        }
        if !job.is_stopped() {
            for (root, path, folder) in std::mem::take(&mut plan.twins) {
                if platform::is_there(&path) {
                    report.failures.push(Failure {
                        root,
                        relative: relative_text(&chosen[root], &path),
                        folder,
                        retained: None,
                        reason: Reason::Changed,
                    });
                }
            }
        }
        if job.final_step().is_err() {
            job.end_as_stopped();
            report.stopped = true;
        }
        Ok(report)
    })
}

impl Plan {
    /// What the person confirms: everything that goes, and everything that
    /// stays.
    fn digest(&self) -> Result<String> {
        let mut digest = Sha256::new();
        let mut add = |row: serde_json::Result<Vec<u8>>| {
            row.map(|bytes| digest.update(bytes))
                .map_err(|error| UprivError::Io(error.into()))
        };
        for entry in &self.entries {
            add(serde_json::to_vec(entry))?;
        }
        for stays in &self.stays {
            add(serde_json::to_vec(stays))?;
        }
        Ok(crate::store::sha256_hex(digest))
    }
}

impl Entry {
    fn erase(&self, job: &Job, retained: &mut Option<String>) -> io::Result<()> {
        #[cfg(windows)]
        {
            let _ = retained;
            desktop::windows::erase(self, job)
        }
        #[cfg(not(windows))]
        {
            let (Some(expected), Kind::File { size, .. }) = (self.content, self.stamp.kind) else {
                return platform::remove(&self.path, &self.stamp, retained);
            };
            let check = |file: &mut File| {
                if fingerprint(file, self.stamp.kind, job)? != expected {
                    return Err(changed());
                }
                Ok(())
            };
            let pass = |file: &mut File| {
                let current = verify_overwrite(file, size, job)?;
                if job.is_stopped() {
                    return Err(changed());
                }
                Ok(current)
            };
            platform::erase_file(&self.path, check, pass, retained)
        }
    }
}

/// The digest of the whole file, which must be the file `kind` tells before
/// and after it is read.
fn fingerprint(file: &mut File, kind: Kind, job: &Job) -> io::Result<[u8; 32]> {
    let Kind::File { size, .. } = kind else {
        return Err(changed());
    };
    digest_unchanged(file, kind, &[(0, size)], job)
}

fn digest_unchanged(
    file: &mut File,
    kind: Kind,
    ranges: &[(u64, u64)],
    job: &Job,
) -> io::Result<[u8; 32]> {
    if file_stamp(file)?.kind != kind {
        return Err(changed());
    }
    let digest = read_digest(file, ranges, job)?;
    if file_stamp(file)?.kind != kind {
        return Err(changed());
    }
    Ok(digest)
}

impl OverwriteWatch for Job {
    fn halted(&self) -> bool {
        self.is_stopped()
    }
    fn wrote(&self, bytes: u64) {
        self.advance(bytes);
    }
}

/// Hash only bytes accepted by the writer. A short write, failed sync, stop
/// or mismatch leaves the name in place.
struct CheckedWriter<'a> {
    file: &'a mut File,
    digest: Sha256,
}
impl Write for CheckedWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.file.write(buf)?;
        self.digest.update(&buf[..n]);
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}
impl Seek for CheckedWriter<'_> {
    fn seek(&mut self, pos: io::SeekFrom) -> io::Result<u64> {
        self.file.seek(pos)
    }
}
impl Overwrite for CheckedWriter<'_> {
    fn flush_to_disk(&self) -> io::Result<()> {
        self.file.sync_all()
    }
}

/// One pass over the parts of the file that take room on the drive: writing
/// its holes too would fill the drive.
fn verify_overwrite(file: &mut File, len: u64, job: &Job) -> io::Result<Stamp> {
    #[cfg(unix)]
    let ranges = unix::data_ranges(file, len);
    #[cfg(not(unix))]
    let ranges = [(0, len)];
    let expected = write_pass(file, &ranges, job)?;
    job.advance(len - ranges.iter().map(|(_, len)| len).sum::<u64>());
    let current = file_stamp(file)?;
    if !matches!(current.kind, Kind::File { size, .. } if size == len) {
        return Err(changed());
    }
    if digest_unchanged(file, current.kind, &ranges, job)? != expected {
        return Err(Reason::Unreadable.into());
    }
    Ok(current)
}

fn write_pass(file: &mut File, ranges: &[(u64, u64)], job: &Job) -> io::Result<[u8; 32]> {
    let mut writer = CheckedWriter {
        file,
        digest: Sha256::new(),
    };
    overwrite_ranges(&mut writer, ranges, job)?;
    Ok(writer.digest.finalize().into())
}

/// The digest of each `(offset, length)` of `ranges`, one after another.
fn read_digest(file: &mut File, ranges: &[(u64, u64)], job: &Job) -> io::Result<[u8; 32]> {
    let mut actual = Sha256::new();
    let mut buffer = zeroize::Zeroizing::new(vec![0; 64 * 1024]);
    for &(start, len) in ranges {
        file.seek(io::SeekFrom::Start(start))?;
        let mut left = len;
        while left > 0 {
            if job.is_stopped() {
                return Err(changed());
            }
            let count = left.min(buffer.len() as u64) as usize;
            file.read_exact(&mut buffer[..count])?;
            actual.update(&buffer[..count]);
            left -= count as u64;
        }
    }
    Ok(actual.finalize().into())
}

#[cfg(all(test, not(target_os = "android")))]
mod tests;
