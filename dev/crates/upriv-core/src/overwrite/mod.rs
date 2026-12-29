//! Explicitly selected originals outside Upriv. The preview binds the ordered
//! tree, file identities, sizes, change times and content. No path is persisted.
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

use std::collections::HashSet;
use std::fs::File;
use std::io::{self, Read, Seek, Write};
use std::path::{Path, PathBuf};

use crate::session::{Job, JobKind, JobStep};
use crate::vault::wipe::{overwrite_contents, Overwrite, OverwriteWatch};
use crate::{Result, UprivError};
use serde::Serialize;
use sha2::{Digest, Sha256};

#[derive(Serialize)]
pub struct Report {
    confirmation: String,
    files: usize,
    bytes: u64,
    removed: usize,
    failures: Vec<Failure>,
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
}

#[derive(Serialize)]
struct Item {
    folder: bool,
    bytes: u64,
}

#[derive(Serialize, PartialEq)]
struct Stamp {
    id: Vec<u8>,
    modified: Option<std::time::SystemTime>,
    size: Option<u64>,
}

fn refused() -> io::Error {
    io::Error::from(io::ErrorKind::PermissionDenied)
}

fn file_stamp(file: &File) -> io::Result<Stamp> {
    let meta = file.metadata()?;
    #[cfg(unix)]
    let links = std::os::unix::fs::MetadataExt::nlink(&meta);
    #[cfg(windows)]
    let links = crate::host_fs::windows_file_info(file)?.links;
    if !meta.is_file() || links != 1 {
        return Err(refused());
    }
    Ok(Stamp {
        id: crate::host_fs::opened_identity(file)?,
        modified: Some(meta.modified()?),
        size: Some(meta.len()),
    })
}

#[derive(Serialize)]
struct Entry {
    root: usize,
    path: PathBuf,
    stamp: Stamp,
    content: Option<[u8; 32]>,
    #[cfg(windows)]
    streams: Vec<desktop::windows::Stream>,
}

#[derive(Default)]
struct Plan {
    seen: HashSet<Vec<u8>>,
    entries: Vec<Entry>,
    files: usize,
    bytes: u64,
}

impl Plan {
    fn visit(&mut self, job: &Job, root: usize, path: PathBuf, depth: usize) -> io::Result<bool> {
        if job.is_stopped() || depth > 128 || !path.is_absolute() || path.to_str().is_none() {
            return Err(refused());
        }
        check_original(&path, Some(depth))?;
        let (stamp, mut children) = platform::inspect(&path)?;
        if !self.seen.insert(stamp.id.clone()) {
            return Err(refused());
        }
        let folder = stamp.size.is_none();
        #[cfg(windows)]
        let streams = desktop::windows::measure(&path, &stamp, job, &mut self.bytes)?;
        let content = if let Some(len) = stamp.size {
            let mut file = platform::open(&path)?;
            let hash = fingerprint(&mut file, &stamp, job)?;
            self.files += 1;
            self.bytes = self.bytes.checked_add(len).ok_or_else(refused)?;
            Some(hash)
        } else {
            children.sort_unstable();
            for child in children {
                if child.parent() != Some(&path) {
                    return Err(refused());
                }
                self.visit(job, root, child, depth + 1)?;
            }
            None
        };
        self.entries.push(Entry {
            root,
            path,
            stamp,
            content,
            #[cfg(windows)]
            streams,
        });
        Ok(folder)
    }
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
        if paths.is_empty() {
            return Err(UprivError::OverwriteRefused);
        }
        // Reserve the whole-data-folder job slot before checking which
        // folder is active. Hold it through the last removal.
        let mut data_folder = None;
        for path in paths.iter().filter(|path| is_upriv(path)) {
            let parent = path.parent().ok_or(UprivError::OverwriteRefused)?;
            if data_folder.is_none() {
                data_folder = Some(crate::session::DataFolderJobGuard::enter(
                    parent,
                    crate::session::DataFolderJob::Delete,
                )?);
            }
            if let Some(active) = crate::vault::active_data_folder_root() {
                platform::ensure_inactive(path, &active)
                    .map_err(|_| UprivError::OverwriteRefused)?;
            }
        }
        let mut plan = Plan::default();
        let mut items = Vec::new();
        for (root, path) in paths.iter().enumerate() {
            let before = plan.bytes;
            let folder = plan
                .visit(job, root, path.clone(), 0)
                .map_err(|_| UprivError::OverwriteRefused)?;
            items.push(Item {
                folder,
                bytes: plan.bytes - before,
            });
        }
        let mut digest = Sha256::new();
        for entry in &plan.entries {
            digest.update(serde_json::to_vec(entry).map_err(|_| UprivError::OverwriteRefused)?);
        }
        let mut report = Report {
            confirmation: crate::store::sha256_hex(digest),
            files: plan.files,
            bytes: plan.bytes,
            items,
            removed: 0,
            failures: Vec::new(),
            stopped: false,
        };
        let Some(expected) = confirmation else {
            job.ensure_running()?;
            return Ok(report);
        };
        if expected != report.confirmation {
            return Err(UprivError::OverwriteRefused);
        }
        job.begin(JobStep::OverwritingAll, plan.bytes);
        for entry in plan.entries {
            if job.is_stopped() {
                break;
            }
            let mut retained = None;
            match entry.erase(job, &mut retained) {
                Ok(()) if entry.stamp.size.is_some() => {
                    job.file_done();
                    report.removed += 1;
                }
                Ok(()) => {}
                Err(_) if job.is_stopped() && retained.is_none() => break,
                Err(_) => report.failures.push(Failure {
                    root: entry.root,
                    relative: entry
                        .path
                        .strip_prefix(&paths[entry.root])
                        .expect("selected descendant")
                        .to_string_lossy()
                        .into_owned(),
                    folder: entry.stamp.size.is_none(),
                    retained,
                }),
            }
        }
        if job.final_step().is_err() {
            job.end_as_stopped();
            report.stopped = true;
        }
        Ok(report)
    })
}

fn is_upriv(path: &Path) -> bool {
    path.file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case(crate::paths::UPRIV_DIR_NAME))
}

#[cfg(any(windows, target_os = "android"))]
fn selected_upriv_depth(path: &Path) -> Option<usize> {
    path.ancestors().position(is_upriv)
}

/// Only a directly selected .upriv may be erased. An enclosing selection,
/// an individual vault component or an alias must not grant that consent.
fn check_original(path: &Path, selected_depth: Option<usize>) -> io::Result<()> {
    if path.file_name().is_none() {
        return Err(refused());
    }
    let mut header = false;
    let mut whole_tree = false;
    for (depth, part) in path.ancestors().enumerate() {
        let Some(name) = part.file_name() else {
            continue;
        };
        let name = name.to_string_lossy();
        let component = name.trim_end_matches([' ', '.']);
        if crate::paths::path_is_under_reserved_upriv_tree(Path::new(component)) {
            if !is_upriv(part) || selected_depth != Some(depth) {
                return Err(refused());
            }
            whole_tree = true;
        }
        match component.to_ascii_lowercase().as_str() {
            "vault.header" => header = true,
            ".upriv-data-folders.toml"
            | "upriv-backups"
            | "upriv-unlocked"
            | ".upriv-plain"
            | ".upriv-unlocked-id" => return Err(refused()),
            _ => {}
        }
    }
    if header && !whole_tree {
        return Err(refused());
    }
    Ok(())
}

impl Entry {
    fn erase(&self, job: &Job, retained: &mut Option<String>) -> io::Result<()> {
        if job.is_stopped() {
            return Err(refused());
        }
        #[cfg(windows)]
        {
            let _ = retained;
            desktop::windows::erase(self, job)
        }
        #[cfg(not(windows))]
        {
            if let Some(expected) = self.content {
                let mut file = platform::open(&self.path)?;
                if fingerprint(&mut file, &self.stamp, job)? != expected {
                    return Err(refused());
                }
                let len = self.stamp.size.ok_or_else(refused)?;
                let current = verify_overwrite(&mut file, len, job)?;
                if current.id != self.stamp.id || job.is_stopped() {
                    return Err(refused());
                }
                platform::remove(&self.path, &current, retained)
            } else {
                platform::remove(&self.path, &self.stamp, retained)
            }
        }
    }
}

fn fingerprint(file: &mut File, stamp: &Stamp, job: &Job) -> io::Result<[u8; 32]> {
    if file_stamp(file)? != *stamp {
        return Err(refused());
    }
    let digest = read_digest(file, stamp.size.ok_or_else(refused)?, job)?;
    if file_stamp(file)? != *stamp {
        return Err(refused());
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

fn verify_overwrite(file: &mut File, len: u64, job: &Job) -> io::Result<Stamp> {
    let expected = write_pass(file, len, job)?;
    let current = file_stamp(file)?;
    if current.size != Some(len) || fingerprint(file, &current, job)? != expected {
        return Err(refused());
    }
    Ok(current)
}

fn write_pass(file: &mut File, len: u64, job: &Job) -> io::Result<[u8; 32]> {
    let mut writer = CheckedWriter {
        file,
        digest: Sha256::new(),
    };
    overwrite_contents(&mut writer, len, job)?;
    Ok(writer.digest.finalize().into())
}

fn read_digest(file: &mut File, len: u64, job: &Job) -> io::Result<[u8; 32]> {
    file.rewind()?;
    let mut actual = Sha256::new();
    let mut buffer = zeroize::Zeroizing::new(vec![0; 64 * 1024]);
    let mut left = len;
    while left > 0 {
        if job.is_stopped() {
            return Err(refused());
        }
        let count = left.min(buffer.len() as u64) as usize;
        file.read_exact(&mut buffer[..count])?;
        actual.update(&buffer[..count]);
        left -= count as u64;
    }
    Ok(actual.finalize().into())
}

#[cfg(all(test, not(target_os = "android")))]
mod tests;
