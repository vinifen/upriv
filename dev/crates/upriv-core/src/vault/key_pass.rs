//! The pass that brings every blob in line with the vault, where the keys
//! are.
//!
//! - **Key copies** ([`crate::store::pass_one`]). A header write that
//!   changes the top block seals `key_copies_due` on: no key copy is the new
//!   block's yet. The pass walks the blobs of the tree and of `unclaimed/`, writes
//!   the header's key copy over each one behind it, flushes it, and seals
//!   `key_copies_due` off once it reaches the end.
//! - **Sizes**, after an open. Each blob of the tree whose filler disagrees
//!   with the vault's Hide file sizes, as the open read it
//!   ([`crate::store::VaultIndex::hide_sizes`]), gets a filler and a new
//!   record ([`crate::store::append_record`]), or has its filler taken out
//!   ([`crate::store::drop_filler`]); then one seal names them. An unclaimed
//!   blob keeps its size.
//! - **Checks**, after an open. Each file holding data in a blob a close's
//!   rotation found changed on the disk outside Upriv (`persistence.json`
//!   `changed_blobs`, [`super::lost_data`]), and each file marked
//!   [`FileProblem::DiskError`], is read through, a part at a time, and let
//!   go: a part that does not open marks the file, as any read does, and the
//!   file manager shows it; a file that reads to its end loses its mark. A
//!   PDF, audio, or video is only ever read by range, so nothing else clears
//!   the mark a disk that failed once left on it. Once every one is read, the
//!   list goes.
//!
//! It runs in two places:
//!
//! - Inside a change ([`pass_closed`]): the job that holds the keys of a
//!   closed vault runs the key copies after its commit, on a local set of
//!   staged blobs.
//! - After an open ([`update_blobs`], `vault_blobs_update`): the key
//!   copies, then the sizes, then the checks, one blob or part at a time
//!   under the session's lock,
//!   through the session's staged blobs, so a read or a write waits at most
//!   for one blob's writes and their flushes. A close stops it, and none
//!   starts once a close began. Core decides whether anything is due.
//!
//! A stop ends a pass where it is, and the job after the next open resumes
//! it: a stop here is never a cancel. A blob of the tree whose flush fails is
//! copied to a new blob by the store's rule for a failed flush, and the copy
//! takes the vault's sizes; an unclaimed blob whose flush fails keeps the pass due.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use serde::Serialize;

use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::session::{is_vault_closing_at, with_open_session, Job, JobKind, JobStep, OpenSession};
use crate::store::{
    append_record, blob_path, drop_filler, pack_blob_waste, pass_one, pass_targets, BlobPackMode,
    FileProblem, PassStep, PassTarget, PutBackUnclaimed, Records, ReleasedBlob, StagedBlobs,
    VaultIndex, CHUNK_SIZE, KEY_COPY_LEN,
};

use super::closed_store::ClosedStore;
use super::persistence::{load_vault_persistence, update_vault_persistence};

/// Where the key copies stand once a pass ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum KeyCopies {
    /// Every key copy is the header's.
    Done,
    /// Some wait: the job after the next open finishes them.
    Waiting,
}

/// Where the blobs' sizes stand once the pass after an open ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Sizes {
    /// Every blob of the tree is padded, or not, as the vault says.
    Done,
    /// Some wait: the job after the next open finishes them.
    Waiting,
}

/// Where the checks of files whose blob changed outside Upriv, or that the
/// disk failed to read, stand once the pass after an open ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Checks {
    /// Every such file was read through, and the list of changed blobs is gone.
    Done,
    /// Some wait: the job after the next open reads them.
    Waiting,
}

/// What the pass after an open left ([`update_blobs`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobsUpdate {
    pub key_copies: KeyCopies,
    pub sizes: Sizes,
    pub checks: Checks,
}

/// How much of a file one step of a check reads under the session's lock.
const CHECK_STEP: u64 = 4 * CHUNK_SIZE as u64;

/// Run the pass over a closed vault's store as part of `job`, which counts
/// its blobs from zero ([`Job::start_over`]). A stop ends it with
/// [`KeyCopies::Waiting`].
pub(crate) fn pass_closed(store: &mut ClosedStore, job: &Job) -> Result<KeyCopies> {
    if !store.index.key_copies_due {
        return Ok(KeyCopies::Done);
    }
    job.start_over();
    let dir = store.store_dir();
    let targets = pass_targets(&dir, &store.index);
    job.begin(
        JobStep::UpdatingKeyCopies,
        targets.len() as u64 * KEY_COPY_LEN,
    );
    let mut staged = StagedBlobs::default();
    let mut failed = Failed::default();
    for target in &targets {
        if job.is_stopped() {
            log_pass_left(&store.vault_id, "stopped");
            return Ok(KeyCopies::Waiting);
        }
        store.anchor.recheck(true)?;
        let flushed = match pass_one(target, &store.keys) {
            Ok(PassStep::Wrote) => staged.flush_now(&target.path).is_ok(),
            Ok(PassStep::Good | PassStep::Skipped) => true,
            Err(_) => false,
        };
        if !flushed {
            failed.note(target);
        }
        job.advance(KEY_COPY_LEN);
    }
    let mut dropped = Vec::new();
    if !failed.tree.is_empty() {
        match copy_failed(store, &failed.tree) {
            Ok(superseded) => dropped = superseded,
            Err(_) => failed.unclaimed = true,
        }
    }
    store.index.key_copies_due = failed.unclaimed;
    store.seal(dropped)?;
    if failed.unclaimed {
        log_pass_left(&store.vault_id, "unflushed");
        return Ok(KeyCopies::Waiting);
    }
    Ok(KeyCopies::Done)
}

/// Blobs whose key copy did not reach the disk.
#[derive(Default)]
struct Failed {
    /// File ids of the tree's blobs: their files are copied.
    tree: Vec<String>,
    /// An unclaimed blob: the pass stays due for it.
    unclaimed: bool,
}

impl Failed {
    fn note(&mut self, target: &PassTarget) {
        if target.unclaimed {
            self.unclaimed = true;
        } else {
            self.tree.push(target.file_id.to_string());
        }
    }
}

/// Copy the files of the tree's blobs `file_ids`, whose flush failed, to new
/// blobs with the header's key copy, and flush the copies. Returns the old
/// blobs, for the seal that names the copies to release. A copy that does not
/// flush is undone, and the error returned.
fn copy_failed(store: &mut ClosedStore, file_ids: &[String]) -> Result<Vec<ReleasedBlob>> {
    let dir = store.store_dir();
    let packed = pack_blob_waste(
        &dir,
        &store.keys,
        &mut store.index,
        BlobPackMode::Rewrite,
        Some(file_ids),
    )?;
    let mut records = Records {
        keys: &store.keys,
        index: &mut store.index,
    };
    if let Err(error) = packed.mutation.sync_before_index(&mut records) {
        packed.mutation.restore_packed_nodes(&mut store.index);
        packed.mutation.discard_created();
        return Err(error);
    }
    Ok(packed.mutation.superseded_entries())
}

/// Run the pass after an open of the vault `vault_id` as the job `job_id`:
/// the call the UI makes after each open. The key copies come first, then
/// the sizes; each part answers `done` at once when nothing of it is due.
/// Refused with [`UprivError::JobStopped`] once a close began, and with
/// [`UprivError::VaultBusy`] while a pass already runs.
pub fn update_blobs(root: &DataFolder, vault_id: &str, job_id: &str) -> Result<BlobsUpdate> {
    let vault_dir = root.vault_dir(vault_id)?;
    Job::run(job_id, JobKind::BlobsUpdate, Some(vault_id), |job| {
        if is_vault_closing_at(&vault_dir) {
            return Err(UprivError::JobStopped);
        }
        let due = with_open_session(&vault_dir, |session| {
            let store = session.vault_dir.join(crate::paths::STORE_DIR_NAME);
            let keys = session
                .index
                .key_copies_due
                .then(|| pass_targets(&store, &session.index));
            let sizes = size_targets(&store, &session.index);
            let changed = load_vault_persistence(&session.vault_dir)
                .ok()
                .flatten()
                .map(|saved| saved.changed_blobs)
                .unwrap_or_default();
            let checks = check_targets(&session.index, &changed);
            if keys.is_none() && sizes.is_empty() && checks.is_empty() && changed.is_empty() {
                return Ok(None);
            }
            if session.blobs_update.is_some() {
                return Err(UprivError::VaultBusy);
            }
            session.blobs_update = Some(job.stop_flag());
            Ok(Some((keys, sizes, checks, changed)))
        })?;
        let Some((keys, sizes, checks, changed)) = due else {
            return Ok(BlobsUpdate {
                key_copies: KeyCopies::Done,
                sizes: Sizes::Done,
                checks: Checks::Done,
            });
        };
        let ended = (|| -> Result<BlobsUpdate> {
            let key_copies = match keys {
                Some(targets) => run_key_copies(&vault_dir, &targets, job)?,
                None => KeyCopies::Done,
            };
            let sizes = if sizes.is_empty() {
                Sizes::Done
            } else {
                run_sizes(&vault_dir, &sizes, job)?
            };
            let checks = if checks.is_empty() && changed.is_empty() {
                Checks::Done
            } else {
                run_checks(&vault_dir, vault_id, &checks, &changed, job)?
            };
            Ok(BlobsUpdate {
                key_copies,
                sizes,
                checks,
            })
        })();
        // The session may be gone: a close took it, and the next open resumes.
        let _ = with_open_session(&vault_dir, |session| {
            session.blobs_update = None;
            Ok(())
        });
        let ended = ended?;
        if ended.key_copies == KeyCopies::Waiting {
            log_pass_left(vault_id, "waiting");
        }
        if ended.sizes == Sizes::Waiting {
            log_event(LogLevel::Info, "vault_sizes_waiting", &[("id", vault_id)]);
        }
        if ended.checks == Checks::Waiting {
            log_event(LogLevel::Info, "vault_checks_waiting", &[("id", vault_id)]);
        }
        Ok(ended)
    })
}

/// The key copies of `targets`, then the seal that says none is behind. Only
/// a walk that reached every blob seals that: a password that no longer opens
/// the vault may still open a blob left behind.
fn run_key_copies(vault_dir: &Path, targets: &[PassTarget], job: &Job) -> Result<KeyCopies> {
    job.begin(
        JobStep::UpdatingKeyCopies,
        targets.len() as u64 * KEY_COPY_LEN,
    );
    let ended = walk_key_copies(vault_dir, targets, job).and_then(|all_updated| {
        if !all_updated {
            return Ok(KeyCopies::Waiting);
        }
        with_open_session(vault_dir, |session| {
            session.index.key_copies_due = false;
            super::fs::commit(session)
                .map(|_| KeyCopies::Done)
                .inspect_err(|_| session.index.key_copies_due = true)
        })
    });
    match ended {
        Err(error) if error.is_session_gone() => Ok(KeyCopies::Waiting),
        other => other,
    }
}

/// Visit `targets` one blob at a time under the session's lock. True once
/// every one has the header's key copy, or gets it at the next seal: a stop
/// or a close ends the walk early, and an unclaimed blob may keep its own.
fn walk_key_copies(vault_dir: &Path, targets: &[PassTarget], job: &Job) -> Result<bool> {
    let mut all_updated = true;
    for target in targets {
        if job.is_stopped() || is_vault_closing_at(vault_dir) {
            return Ok(false);
        }
        all_updated &= with_open_session(vault_dir, |session| {
            if let Some(file_id) = crate::store::blob_file_id(&target.path) {
                let _ = super::fs::flush_pending_file(session, file_id);
            }
            Ok(update_key_copy(session, target))
        })?;
        job.advance(KEY_COPY_LEN);
    }
    Ok(all_updated)
}

/// Give the blob of `target` the header's key copy, on the disk. A blob of
/// the tree it cannot reach is marked failed in the session, and its next
/// seal copies it. False when that is left undone: an unclaimed blob is never
/// copied.
fn update_key_copy(session: &mut OpenSession, target: &PassTarget) -> bool {
    let updated = match pass_one(target, &session.keys) {
        Ok(PassStep::Wrote) => session.staged_blobs.flush_now(&target.path).is_ok(),
        Ok(PassStep::Good | PassStep::Skipped) => true,
        Err(_) => {
            if !target.unclaimed {
                session.staged_blobs.note_failed(&target.path);
            }
            false
        }
    };
    updated || !target.unclaimed
}

/// The blobs `put_back` moved into the tree take the header's key copy while
/// a pass is due: one that runs now looks for them in `unclaimed/`, and finds
/// nothing there to update.
pub(crate) fn update_put_back(session: &mut OpenSession, put_back: &[PutBackUnclaimed]) {
    if !session.index.key_copies_due {
        return;
    }
    for one in put_back {
        if let Some(target) = PassTarget::of_blob(one.blob()) {
            update_key_copy(session, &target);
        }
    }
}

/// A file of the tree whose blob's filler disagrees with the vault's Hide
/// file sizes.
struct SizeTarget {
    /// Where the file was when the pass began: the pass finds it there, or
    /// leaves it for the next open.
    path: String,
    file_id: String,
    blob: PathBuf,
}

/// Every file of `index` with data whose blob has a filler while the vault
/// shows its sizes, or none while it hides them.
fn size_targets(store_dir: &Path, index: &VaultIndex) -> Vec<SizeTarget> {
    index
        .nodes()
        .iter()
        .filter(|node| node.filler_at.is_some() != index.hide_sizes)
        .filter_map(|node| {
            let (file_id, size, _) = node.as_file()?;
            if size == 0 {
                return None;
            }
            Some(SizeTarget {
                path: node.path.clone(),
                file_id: file_id.to_string(),
                blob: blob_path(store_dir, file_id).ok()?,
            })
        })
        .collect()
}

/// The sizes of `targets`, then one seal that names them; a close seals them
/// itself. A file the walk no longer finds as it was waits for the next
/// open.
fn run_sizes(vault_dir: &Path, targets: &[SizeTarget], job: &Job) -> Result<Sizes> {
    job.begin(JobStep::UpdatingSizes, targets.len() as u64 * KEY_COPY_LEN);
    let mut changed = false;
    for target in targets {
        if job.is_stopped() || is_vault_closing_at(vault_dir) {
            break;
        }
        match with_open_session(vault_dir, |session| Ok(fit_size(session, target))) {
            Ok(done) => changed |= done,
            Err(error) if error.is_session_gone() => return Ok(Sizes::Waiting),
            Err(error) => return Err(error),
        }
        job.advance(KEY_COPY_LEN);
    }
    let ended = with_open_session(vault_dir, |session| {
        if changed && !is_vault_closing_at(vault_dir) {
            super::fs::commit(session)?;
        }
        let store = session.vault_dir.join(crate::paths::STORE_DIR_NAME);
        Ok(if size_targets(&store, &session.index).is_empty() {
            Sizes::Done
        } else {
            Sizes::Waiting
        })
    });
    match ended {
        Err(error) if error.is_session_gone() => Ok(Sizes::Waiting),
        other => other,
    }
}

/// Bring the blob of `target` in line with the session's Hide file sizes:
/// a filler and a new record while it hides them, the filler taken out
/// while it shows them. Each write is flushed through the session's staged
/// blobs, so one whose flush fails is copied by the next seal, and the copy
/// takes the vault's sizes. True when the file's entry changed. A file moved,
/// replaced, or emptied since the pass began, a blob whose flush failed
/// before, and a write that fails are left as they are.
fn fit_size(session: &mut OpenSession, target: &SizeTarget) -> bool {
    if super::fs::flush_pending_file(session, &target.file_id).is_err() {
        return false;
    }
    let hide_sizes = session.index.hide_sizes;
    let Some(node) = session.index.find(&target.path) else {
        return false;
    };
    let current = node
        .as_file()
        .is_some_and(|(file_id, size, _)| file_id == target.file_id && size > 0);
    if !current
        || node.filler_at.is_some() == hide_sizes
        || session.staged_blobs.has_failed(&target.blob)
    {
        return false;
    }
    let filler_at = match node.filler_at {
        None => {
            let save = session.index.saves.saturating_add(1);
            let known = session.index.writes.records.get(&target.file_id).copied();
            let appended = append_record(&target.blob, &session.keys, node, save, known, true);
            let Ok(written) = appended else {
                return false;
            };
            let _ = session.staged_blobs.flush_now(&target.blob);
            if written.unlinked {
                session.index.list_rewritten(&target.file_id);
            }
            written.filler_at
        }
        Some(filler_at) => {
            let mut flush = || session.staged_blobs.flush_now(&target.blob);
            if drop_filler(&target.blob, filler_at, &mut flush).is_err() {
                return false;
            }
            None
        }
    };
    if let Some(node) = session.index.find_mut(&target.path) {
        node.filler_at = filler_at;
    }
    true
}

/// A file the checks read through: it holds data in a blob that changed, or
/// the disk failed to read it.
struct CheckTarget {
    path: String,
    file_id: String,
    size: u64,
}

/// Each file of `index` with data in a blob of `changed`, or marked as one
/// the disk could not read.
fn check_targets(index: &VaultIndex, changed: &[String]) -> Vec<CheckTarget> {
    index
        .nodes()
        .iter()
        .filter_map(|node| {
            let (file_id, size, _) = node.as_file()?;
            let due = node.problem == Some(FileProblem::DiskError)
                || changed.iter().any(|id| id == file_id);
            (size > 0 && due).then(|| CheckTarget {
                path: node.path.clone(),
                file_id: file_id.to_string(),
                size,
            })
        })
        .collect()
}

/// Read each file of `targets` through, [`CHECK_STEP`] at a time under the
/// session's lock, then take `changed`, the changed blobs among them, off the
/// list. A part that does not open marks its file and ends its read, and a
/// file read to its end loses its mark; a file moved, replaced, or deleted
/// since is not read.
fn run_checks(
    vault_dir: &Path,
    vault_id: &str,
    targets: &[CheckTarget],
    changed: &[String],
    job: &Job,
) -> Result<Checks> {
    job.begin(
        JobStep::CheckingFiles,
        targets.iter().map(|target| target.size).sum(),
    );
    let mut damaged = 0usize;
    for target in targets {
        let mut offset = 0;
        while offset < target.size {
            if job.is_stopped() || is_vault_closing_at(vault_dir) {
                return Ok(Checks::Waiting);
            }
            let len = (target.size - offset).min(CHECK_STEP);
            let last = offset + len == target.size;
            let part = with_open_session(vault_dir, |session| {
                let (path, file_id) = (&target.path, &target.file_id);
                super::fs::check_file_part(session, path, file_id, offset, len, last)
            });
            match part {
                Ok(Some(true)) => {
                    offset += len;
                    job.advance(len);
                }
                Ok(found) => {
                    damaged += usize::from(found == Some(false));
                    job.advance(target.size - offset);
                    break;
                }
                Err(error) if error.is_session_gone() => return Ok(Checks::Waiting),
                Err(error) => return Err(error),
            }
        }
    }
    let forgot = with_open_session(vault_dir, |session| {
        if changed.is_empty() {
            return Ok(());
        }
        update_vault_persistence(&session.vault_dir, vault_id, |saved| {
            saved.changed_blobs.retain(|id| !changed.contains(id));
        })
    });
    match forgot {
        Ok(()) => {}
        Err(error) if error.is_session_gone() => return Ok(Checks::Waiting),
        Err(error) => return Err(error),
    }
    log_event(
        LogLevel::Warn,
        "vault_files_checked",
        &[
            ("id", vault_id),
            ("files", targets.len().to_string().as_str()),
            ("damaged", damaged.to_string().as_str()),
        ],
    );
    Ok(Checks::Done)
}

/// Where an open vault's keys stand, for Info.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyStatus {
    /// Files with a chunk on a key below `since`: what Finish rewrites.
    pub files_waiting: u64,
    /// Some key copies are behind the header.
    pub key_copies_due: bool,
    /// The pass after the open runs now.
    pub key_copies_updating: bool,
}

/// Where the keys of the open vault `vault_id` stand; `None` while it has no
/// open session. Reads the session's tree in RAM and nothing on disk.
pub fn vault_key_status(root: &DataFolder, vault_id: &str) -> Result<Option<KeyStatus>> {
    let vault_dir = root.vault_dir(vault_id)?;
    let status = with_open_session(&vault_dir, |session| {
        let since = session.keys.since();
        Ok(KeyStatus {
            files_waiting: session.index.files_on_keys(|key| key < since),
            key_copies_due: session.index.key_copies_due,
            key_copies_updating: session.blobs_update.is_some(),
        })
    });
    match status {
        Ok(status) => Ok(Some(status)),
        Err(error) if error.is_session_gone() => Ok(None),
        Err(error) => Err(error),
    }
}

/// A close stops the pass running on the session of `vault_dir`.
pub(crate) fn stop_blobs_update(vault_dir: &Path) {
    let _ = with_open_session(vault_dir, |session| {
        if let Some(stop) = &session.blobs_update {
            stop.store(true, Ordering::Relaxed);
        }
        Ok(())
    });
}

fn log_pass_left(vault_id: &str, reason: &'static str) {
    log_event(
        LogLevel::Info,
        "vault_key_copies_waiting",
        &[("id", vault_id), ("reason", reason)],
    );
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::store::{open_store, read_prefix, VaultHeader, KEY_COPY_LEN};
    use crate::test_support::{
        data_folder_with, patterned, quiet_settings, test_job_id, FAST_KDF, OTHER_KDF,
    };
    use crate::vault::{
        change_vault_password, close_vault, create_vault, fs_delete, fs_read_file,
        fs_unclaimed_list, fs_unclaimed_put_back, fs_write_file, open_vault,
    };

    const PW: &[u8] = b"pass-word-ok";
    const NEXT: &[u8] = b"next-pass-ok";

    fn notes() -> (tempfile::TempDir, DataFolder) {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(&root, quiet_settings("notes", "Notes"), PW, FAST_KDF).unwrap();
        open_vault(&root, "notes", PW).unwrap();
        fs_write_file(&root, "notes", "/a.txt", b"first").unwrap();
        close_vault(&root, "notes").unwrap();
        (tmp, root)
    }

    fn store(root: &DataFolder) -> PathBuf {
        root.vault_store_dir("notes").unwrap()
    }

    /// Every blob of `data/` and `unclaimed/`.
    fn blobs(root: &DataFolder) -> Vec<PathBuf> {
        let store = store(root);
        let mut found: Vec<PathBuf> = crate::store::list_blobs(&store)
            .unwrap()
            .into_iter()
            .map(|(path, _)| path)
            .collect();
        found.extend(crate::store::unclaimed_blob_paths(&store));
        found
    }

    /// Put each blob's first `KEY_COPY_LEN` bytes back as `earlier` held them,
    /// and seal the pass due, as a pass that reached none of them leaves it.
    fn put_back_key_copies(root: &DataFolder, password: &[u8], earlier: &[(PathBuf, Vec<u8>)]) {
        for (blob, copy) in earlier {
            let mut bytes = crate::host_fs::read(blob).unwrap();
            bytes[..copy.len()].copy_from_slice(copy);
            crate::host_fs::write(blob, &bytes).unwrap();
        }
        let mut opened = open_store(store(root), password).unwrap();
        opened.index.key_copies_due = true;
        crate::store::flush_index(store(root), &mut opened).unwrap();
    }

    fn key_copies(root: &DataFolder) -> Vec<(PathBuf, Vec<u8>)> {
        blobs(root)
            .into_iter()
            .map(|blob| {
                let bytes = crate::host_fs::read(&blob).unwrap();
                (blob, bytes[..KEY_COPY_LEN as usize].to_vec())
            })
            .collect()
    }

    /// The blobs a header write put behind it: the keys of a new generation.
    fn behind(root: &DataFolder) {
        let earlier = key_copies(root);
        crate::vault::change_vault_kdf(root, "notes", PW, OTHER_KDF, &test_job_id()).unwrap();
        put_back_key_copies(root, PW, &earlier);
    }

    #[test]
    fn with_nothing_due_the_job_answers_at_once() {
        let (_tmp, root) = notes();
        open_vault(&root, "notes", PW).unwrap();
        let before = crate::test_support::dir_bytes(&store(&root));
        assert_eq!(
            update_blobs(&root, "notes", &test_job_id()).unwrap(),
            BlobsUpdate {
                key_copies: KeyCopies::Done,
                sizes: Sizes::Done,
                checks: Checks::Done,
            }
        );
        assert_eq!(crate::test_support::dir_bytes(&store(&root)), before);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn the_key_status_reads_the_open_session_and_nothing_of_a_closed_vault() {
        let (_tmp, root) = notes();
        assert_eq!(vault_key_status(&root, "notes").unwrap(), None);
        behind(&root);
        open_vault(&root, "notes", PW).unwrap();
        assert_eq!(
            vault_key_status(&root, "notes").unwrap(),
            Some(KeyStatus {
                files_waiting: 0,
                key_copies_due: true,
                key_copies_updating: false,
            })
        );
        update_blobs(&root, "notes", &test_job_id()).unwrap();
        let after = vault_key_status(&root, "notes").unwrap().unwrap();
        assert!(!after.key_copies_due);
        close_vault(&root, "notes").unwrap();
        assert_eq!(vault_key_status(&root, "notes").unwrap(), None);
    }

    #[test]
    fn a_closed_vault_runs_no_pass() {
        let (_tmp, root) = notes();
        assert!(matches!(
            update_blobs(&root, "notes", &test_job_id()),
            Err(UprivError::VaultNotOpen(_))
        ));
    }

    /// A blob whose key copy does not reach the disk in a session's pass is
    /// marked failed there, and the seal that ends the pass copies it.
    #[test]
    fn a_session_pass_whose_flush_fails_copies_the_blob_at_its_seal() {
        let (_tmp, root) = notes();
        behind(&root);
        let before = blobs(&root);
        open_vault(&root, "notes", PW).unwrap();
        crate::paths::fail_file_flushes(1);
        let done = update_blobs(&root, "notes", &test_job_id());
        crate::paths::fail_file_flushes(0);
        assert_eq!(done.unwrap().key_copies, KeyCopies::Done);
        assert_eq!(fs_read_file(&root, "notes", "/a.txt").unwrap(), b"first");
        close_vault(&root, "notes").unwrap();
        let after = blobs(&root);
        assert!(
            after.iter().any(|blob| !before.contains(blob)),
            "a copy was made"
        );
        let header = open_store(store(&root), PW).unwrap().header;
        for blob in &after {
            assert_eq!(
                read_prefix(blob).unwrap().unwrap().generation,
                header.top.generation
            );
        }
    }

    fn generations(root: &DataFolder) -> Vec<u32> {
        blobs(root)
            .iter()
            .map(|blob| read_prefix(blob).unwrap().unwrap().generation)
            .collect()
    }

    /// The close begins between two blobs: the pass ends there, and the next
    /// open finishes it.
    #[test]
    fn a_pass_a_close_cut_short_stays_due() {
        let (_tmp, root) = notes();
        behind(&root);
        open_vault(&root, "notes", PW).unwrap();
        let dir = root.vault_dir("notes").unwrap();
        let targets = with_open_session(&dir, |session| {
            Ok(pass_targets(&store(&root), &session.index))
        })
        .unwrap();
        let closing = crate::session::ClosingGuard::enter(&dir);
        assert_eq!(
            run_key_copies(&dir, &targets, &Job::untracked()).unwrap(),
            KeyCopies::Waiting
        );
        drop(closing);
        close_vault(&root, "notes").unwrap();
        let header = open_store(store(&root), PW).unwrap().header;
        assert!(generations(&root)
            .iter()
            .any(|generation| *generation < header.top.generation));

        open_vault(&root, "notes", PW).unwrap();
        assert_eq!(
            update_blobs(&root, "notes", &test_job_id())
                .unwrap()
                .key_copies,
            KeyCopies::Done
        );
        close_vault(&root, "notes").unwrap();
        assert!(generations(&root)
            .iter()
            .all(|generation| *generation == header.top.generation));
    }

    /// A blob whose key copy cannot be written where it is: the seal that
    /// ends the pass copies its file, so no blob keeps the earlier one.
    #[cfg(unix)]
    #[test]
    fn a_blob_the_pass_cannot_write_is_copied_at_its_seal() {
        use std::os::unix::fs::PermissionsExt;
        let (_tmp, root) = notes();
        behind(&root);
        let before = blobs(&root);
        for blob in &before {
            std::fs::set_permissions(blob, std::fs::Permissions::from_mode(0o400)).unwrap();
        }
        if std::fs::OpenOptions::new()
            .write(true)
            .open(&before[0])
            .is_ok()
        {
            return; // Root writes to any file.
        }
        open_vault(&root, "notes", PW).unwrap();
        let done = update_blobs(&root, "notes", &test_job_id()).unwrap();
        assert_eq!(done.key_copies, KeyCopies::Done);
        assert_eq!(fs_read_file(&root, "notes", "/a.txt").unwrap(), b"first");
        // Writable again, the blobs its files left go with the close.
        for blob in before.iter().filter(|blob| blob.exists()) {
            std::fs::set_permissions(blob, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        close_vault(&root, "notes").unwrap();
        let header = open_store(store(&root), PW).unwrap().header;
        assert!(generations(&root)
            .iter()
            .all(|generation| *generation == header.top.generation));
    }

    /// A file put back while the pass runs leaves `unclaimed/`, where the pass
    /// looks for its blob: it takes the header's key copy as it goes back.
    #[test]
    fn a_blob_put_back_during_the_pass_gets_the_headers_key_copy() {
        let (_tmp, root) = notes();
        let earlier = blobs(&root);
        let earlier_bytes: Vec<Vec<u8>> = earlier
            .iter()
            .map(|blob| crate::host_fs::read(blob).unwrap())
            .collect();
        open_vault(&root, "notes", PW).unwrap();
        fs_delete(&root, "notes", &["/a.txt".to_string()], None).unwrap();
        close_vault(&root, "notes").unwrap();
        crate::vault::change_vault_kdf(&root, "notes", PW, OTHER_KDF, &test_job_id()).unwrap();
        for (blob, bytes) in earlier.iter().zip(&earlier_bytes) {
            if !blob.exists() {
                crate::host_fs::create_dir_all(blob.parent().unwrap()).unwrap();
                crate::host_fs::write(blob, bytes).unwrap();
            }
        }
        open_vault(&root, "notes", PW).unwrap();
        let dir = root.vault_dir("notes").unwrap();
        let targets = with_open_session(&dir, |session| {
            assert!(session.index.key_copies_due);
            Ok(pass_targets(&store(&root), &session.index))
        })
        .unwrap();
        let names: Vec<String> = fs_unclaimed_list(&root, "notes")
            .unwrap()
            .into_iter()
            .map(|one| one.name)
            .collect();
        assert_eq!(names.len(), 1);
        fs_unclaimed_put_back(&root, "notes", &names).unwrap();
        assert_eq!(
            run_key_copies(&dir, &targets, &Job::untracked()).unwrap(),
            KeyCopies::Done
        );
        assert_eq!(fs_read_file(&root, "notes", "/a.txt").unwrap(), b"first");
        close_vault(&root, "notes").unwrap();
        let header = open_store(store(&root), PW).unwrap().header;
        assert!(generations(&root)
            .iter()
            .all(|generation| *generation == header.top.generation));
    }

    /// A blob put back from an older copy of the vault is unclaimed at the
    /// open, turns the pass on, and carries the header's key copy once the
    /// pass ends: it keeps neither the earlier key nor the earlier cost.
    #[test]
    fn a_blob_from_an_older_copy_gets_the_headers_key_copy() {
        let (_tmp, root) = notes();
        let earlier = blobs(&root);
        let earlier_bytes: Vec<Vec<u8>> = earlier
            .iter()
            .map(|blob| crate::host_fs::read(blob).unwrap())
            .collect();
        change_vault_password(&root, "notes", PW, NEXT, false, &test_job_id()).unwrap();
        // The change removed the folders its take-outs emptied; a copy of the
        // vault brings each blob back with its folder.
        for (blob, bytes) in earlier.iter().zip(&earlier_bytes) {
            crate::host_fs::create_dir_all(blob.parent().unwrap()).unwrap();
            crate::host_fs::write(blob, bytes).unwrap();
        }
        open_vault(&root, "notes", NEXT).unwrap();
        assert!(!fs_unclaimed_list(&root, "notes").unwrap().is_empty());
        assert_eq!(
            update_blobs(&root, "notes", &test_job_id())
                .unwrap()
                .key_copies,
            KeyCopies::Done
        );
        close_vault(&root, "notes").unwrap();
        let header: VaultHeader = open_store(store(&root), NEXT).unwrap().header;
        let unclaimed = crate::store::unclaimed_blob_paths(&store(&root));
        assert!(!unclaimed.is_empty());
        for blob in unclaimed {
            let prefix = read_prefix(&blob).unwrap().unwrap();
            assert_eq!(prefix.generation, header.top.generation);
            assert!(prefix.kdf.same_lock(&header.top.kdf));
        }
    }

    /// A vault written while it shows its sizes: two files with data and an
    /// empty one.
    fn shown_sizes() -> (tempfile::TempDir, DataFolder) {
        let (tmp, root) = data_folder_with(&[]);
        let mut settings = quiet_settings("notes", "Notes");
        settings.security.hide_sizes = false;
        create_vault(&root, settings, PW, FAST_KDF).unwrap();
        open_vault(&root, "notes", PW).unwrap();
        for (path, body) in files() {
            fs_write_file(&root, "notes", path, &body).unwrap();
        }
        close_vault(&root, "notes").unwrap();
        (tmp, root)
    }

    fn files() -> [(&'static str, Vec<u8>); 3] {
        [
            ("/a.txt", b"first".to_vec()),
            ("/b.bin", patterned(300_000, 7)),
            ("/empty.txt", Vec::new()),
        ]
    }

    /// Turn the vault's Hide file sizes `on` or off, for its next open.
    fn hide_sizes(root: &DataFolder, on: bool) {
        let vault_dir = root.vault_dir("notes").unwrap();
        let mut settings = crate::settings::load_vault_settings(&vault_dir).unwrap();
        settings.security.hide_sizes = on;
        crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();
    }

    /// How a file's blob ends, as the sealed index on disk names it.
    #[derive(Debug, Clone, PartialEq, Eq)]
    struct BlobEnd {
        filler_at: Option<u64>,
        len: u64,
        /// Where its newest record starts.
        record_at: u64,
        /// A Padmé length, with a filler that ends where that record starts.
        padded: bool,
        /// The records its footers chain, newest first.
        chain: usize,
        /// The bytes of its newest record, footer included.
        newest: Vec<u8>,
    }

    /// The blob of the file at `path`, as the sealed index on disk names it.
    fn blob_of(root: &DataFolder, path: &str) -> PathBuf {
        let opened = open_store(store(root), PW).unwrap();
        let (file_id, _, _) = opened.index.find(path).unwrap().as_file().unwrap();
        blob_path(store(root), file_id).unwrap()
    }

    /// The end of each file's blob with data, by path.
    fn ends(root: &DataFolder) -> std::collections::BTreeMap<String, BlobEnd> {
        let opened = open_store(store(root), PW).unwrap();
        let mut ends = std::collections::BTreeMap::new();
        for node in opened.index.nodes() {
            let Some((file_id, _, _)) = node.as_file().filter(|(_, size, _)| *size > 0) else {
                continue;
            };
            let blob = blob_path(store(root), file_id).unwrap();
            let mut file =
                crate::paths::open_nofollow(&blob, crate::paths::NofollowMode::Read).unwrap();
            let len = file.metadata().unwrap().len();
            let newest = crate::store::newest_record(&mut file, len).expect("a record");
            let padded = crate::store::padme(len) == len && newest.filler(node.filler_at).is_some();
            let chain = crate::store::record_chain(&mut file, 0, len).unwrap().len();
            let bytes = crate::host_fs::read(&blob).unwrap();
            let end = BlobEnd {
                filler_at: node.filler_at,
                len,
                record_at: newest.start,
                padded,
                chain,
                newest: bytes[newest.start as usize..].to_vec(),
            };
            ends.insert(node.path.clone(), end);
        }
        ends
    }

    /// Every file reads back as it was written.
    fn read_back(root: &DataFolder) {
        open_vault(root, "notes", PW).unwrap();
        for (path, body) in files() {
            assert_eq!(fs_read_file(root, "notes", path).unwrap(), body, "{path}");
        }
        close_vault(root, "notes").unwrap();
    }

    /// Once the vault hides its sizes, the pass after the open pads every
    /// blob, and its new record links to none written while the sizes
    /// showed, which the close overwrites, so nothing tells where the data
    /// ends. Once it shows them again, the pass takes each filler out, so
    /// each blob ends right after its newest record, where the filler
    /// started.
    #[test]
    fn the_pass_pads_each_blob_and_takes_the_filler_out_as_the_vault_says() {
        let (_tmp, root) = shown_sizes();
        let shown = ends(&root);
        assert!(shown.values().all(|end| end.filler_at.is_none()));

        hide_sizes(&root, true);
        open_vault(&root, "notes", PW).unwrap();
        let done = BlobsUpdate {
            key_copies: KeyCopies::Done,
            sizes: Sizes::Done,
            checks: Checks::Done,
        };
        assert_eq!(update_blobs(&root, "notes", &test_job_id()).unwrap(), done);
        close_vault(&root, "notes").unwrap();
        let padded = ends(&root);
        // The seed file the create wrote, and the two with data.
        assert_eq!(padded.len(), 3);
        for (path, end) in &padded {
            assert!(end.padded, "{path}");
            assert_eq!(end.chain, 1, "{path}");
            let old = &shown[path].newest;
            let blob = crate::host_fs::read(blob_of(&root, path)).unwrap();
            assert!(
                !blob
                    .windows(old.len())
                    .any(|window| window == old.as_slice()),
                "{path}: the record from before is overwritten"
            );
        }
        read_back(&root);

        hide_sizes(&root, false);
        open_vault(&root, "notes", PW).unwrap();
        assert_eq!(update_blobs(&root, "notes", &test_job_id()).unwrap(), done);
        close_vault(&root, "notes").unwrap();
        for (path, end) in ends(&root) {
            let was = &padded[&path];
            assert_eq!(end.filler_at, None, "{path}");
            assert_eq!(end.record_at, was.filler_at.unwrap(), "{path}");
            assert_eq!(end.len, end.record_at + (was.len - was.record_at), "{path}");
        }
        read_back(&root);

        // Nothing is left for the next open.
        open_vault(&root, "notes", PW).unwrap();
        let before = crate::test_support::dir_bytes(&store(&root));
        assert_eq!(update_blobs(&root, "notes", &test_job_id()).unwrap(), done);
        assert_eq!(crate::test_support::dir_bytes(&store(&root)), before);
        close_vault(&root, "notes").unwrap();
    }

    /// A pass stopped, or one whose record did not go in, leaves the sizes
    /// it did not reach for the next open, whose pass finishes them.
    #[cfg(unix)]
    #[test]
    fn a_pass_cut_short_leaves_the_sizes_for_the_next_open() {
        let (_tmp, root) = shown_sizes();
        hide_sizes(&root, true);
        open_vault(&root, "notes", PW).unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let targets = with_open_session(&vault_dir, |session| {
            Ok(size_targets(&store(&root), &session.index))
        })
        .unwrap();
        // The seed file the create wrote, and the two with data.
        assert_eq!(targets.len(), 3);
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        crate::session::stop_job(&id).unwrap();
        assert_eq!(
            run_sizes(&vault_dir, &targets, &job).unwrap(),
            Sizes::Waiting
        );
        drop(job);

        crate::store::fail_record_appends(1);
        let cut = update_blobs(&root, "notes", &test_job_id());
        crate::store::fail_record_appends(0);
        assert_eq!(cut.unwrap().sizes, Sizes::Waiting);
        close_vault(&root, "notes").unwrap();
        let padded = ends(&root).values().filter(|end| end.padded).count();
        assert_eq!(padded, 2);

        open_vault(&root, "notes", PW).unwrap();
        let rest = update_blobs(&root, "notes", &test_job_id()).unwrap();
        assert_eq!(rest.sizes, Sizes::Done);
        close_vault(&root, "notes").unwrap();
        assert!(ends(&root).values().all(|end| end.padded));
        read_back(&root);
    }

    /// Times the pass over 10,000 blobs, with nothing due and with every key
    /// copy behind. Run with `cargo test -p upriv-core pass_cost_report --
    /// --ignored --nocapture`.
    #[test]
    #[ignore]
    fn pass_cost_report() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_dir = tmp.path().join("notes");
        let dir = vault_dir.join(crate::paths::STORE_DIR_NAME);
        crate::store::create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        for at in 0..10_000 {
            let path = format!("{at}.txt");
            let (_, made) = crate::store::write_logical_file(
                &dir,
                &opened.keys,
                &mut opened.index,
                &path,
                b"x",
            )
            .unwrap();
            made.sync_before_index(&mut opened.records()).unwrap();
        }
        crate::store::flush_index(&dir, &mut opened).unwrap();
        let kek = opened.header.top.kdf.derive_kek(PW).unwrap();
        let mut closed = ClosedStore::new(
            &vault_dir,
            "notes",
            opened.header.clone(),
            opened.keys.clone(),
            kek.clone(),
            opened.index.clone(),
            None,
        );
        closed.settled = true;
        let timed = |label: &str, closed: &mut ClosedStore| {
            closed.index.key_copies_due = true;
            let started = std::time::Instant::now();
            let ended = pass_closed(closed, &Job::untracked()).unwrap();
            eprintln!("{label}: {:?} ({ended:?})", started.elapsed());
        };
        timed("nothing due", &mut closed);
        let next = closed
            .keys
            .draft()
            .seal(
                closed.header.top.generation + 1,
                closed.keys.block().kdf.clone(),
                &kek,
            )
            .unwrap();
        closed.keys = next;
        timed("every key copy behind", &mut closed);
    }
}
