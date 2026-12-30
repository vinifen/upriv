//! Session-backed logical file operations. Mutations seal the index.
//! An import puts its files on the disk in groups before the index names them
//! ([`confirm_imports`]), and seals files and folders in waves, paced by how
//! long a seal takes; see [`stage_imports`]. A crash keeps the last sealed
//! wave. A range write into an existing file coalesces sequential sub-chunk
//! writes in RAM up to [`CHUNK_SIZE`] and waits for the next seal; see
//! [`fs_write_range`]. So do a resize, a new file, a new folder, an unlink,
//! and an empty-folder removal made through the unlocked folder
//! ([`fs_set_len`], [`fs_create_named_file`], [`fs_mkdir`], [`fs_unlink`],
//! [`fs_rmdir`]), and the file-manager layout; see [`fs_write_file`].

use crate::host_fs::File;
use crate::host_fs::HostFsQuery;
use std::collections::HashSet;
use std::io::Read;
use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::time::{Duration, Instant};

use zeroize::{Zeroize, Zeroizing};

use crate::error::{ImportBlockReason, Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::session::{
    vault_gone, with_open_session, AttachState, DeferredWrites, Job, JobKind, OpenSession,
};
use crate::store::{
    blobs_need_pack, child_logical_path, delete_empty_directory, delete_logical_path,
    ensure_folder, file_name, first_free, flush_index_parts, from_ui_path, is_meta_folder,
    is_plain_internal, is_reserved_logical, is_upriv_name, join_name, list_folders, mkdir_logical,
    move_logical_path, mutation_blob_ids, pack_blob_waste, portable_name, problem_count,
    problem_files, put_back_unclaimed, read_logical_file, read_logical_range,
    read_logical_range_keeping, record_imported_file, relocate_logical_path, relocate_replacing,
    rename_logical_path, require_parent_dir, seal_import_chunk, search_tree, stat_paths,
    to_ui_path, truncate_logical_file, undo_put_back, unique_file_name, unique_folder_name,
    write_logical_file, write_logical_range, BlobPackMode, ChunkBlobMutation, ChunkList,
    FileProblem, FileTreeNode, FolderListing, FolderMarks, ImportBlob, KnownShards, PathStat,
    ProblemFile, RecordsDue, ReleasedBlob, RetiredFileChunks, Sealed, VaultIndex, CHUNK_SIZE,
    INTERNAL_WORKSPACE_FILE, VAULT_FS_MAX_INLINE_BYTES, VAULT_FS_TEXT_MAX_BYTES,
};
use crate::sys_memory::mem_available_bytes;

use super::erase::DeleteMode;
use super::import_slots::in_import_slot;
use super::lost_writes::{ensure_written, keep_saved_entries};
use super::new_files::{flush_files, start_writing, ClosedTogether, GoOn};
use super::release::{overwrite_mode, take_out_released};
use super::wipe::PreviousCopies;

fn store_dir(session: &OpenSession) -> std::path::PathBuf {
    session.anchor.store().to_path_buf()
}

/// Seal the index. An open plaintext folder is told the store changed, so the
/// change reaches the folder too.
///
/// An error means the previous index is still the one on disk, so the caller
/// may undo its change and delete the blobs it made. Any `Ok` means the new
/// index is in place: keep the change. A blob the change dropped goes only
/// through the released list ([`VaultIndex::list_released`]), listed before
/// the seal and taken out once a seal flushes ([`take_out`]).
pub(crate) fn commit(session: &mut OpenSession) -> Result<Sealed> {
    commit_as(session, &Job::untracked())
}

/// [`commit`], whose take-out runs as `job`: the file manager's delete, whose
/// Stop ends the take-out's overwrite.
fn commit_as(session: &mut OpenSession, job: &Job) -> Result<Sealed> {
    let sealed = seal_index(session, job)?;
    if session.plain.is_some() {
        super::plain::store_changed(&session.vault_dir);
    }
    Ok(sealed)
}

/// Record mutations produced by flushing buffered sequential writes into the
/// session's staged blobs and deferred batch.
fn record_pending_mutations(session: &mut OpenSession, mutations: &[ChunkBlobMutation]) {
    for mutation in mutations {
        session.staged_blobs.add(mutation);
        if let Some(pending) = session.deferred.as_mut() {
            pending.blob_ids.extend(mutation_blob_ids(mutation));
        }
    }
}

/// Flush every in-RAM sequential write buffer and close cached blob handles.
pub(crate) fn flush_pending_writes(session: &mut OpenSession) -> Result<()> {
    if session.pending_writes.is_empty() {
        return Ok(());
    }
    let store = store_dir(session);
    let mut mutations = Vec::new();
    let mut marked = false;
    let res = session.pending_writes.flush_all(
        &store,
        &session.keys,
        &mut session.index,
        &mut mutations,
        |index, path, problem| {
            if let Some(node) = index.find_mut(path) {
                if node.problem != Some(problem) {
                    node.problem = Some(problem);
                    marked = true;
                }
            }
        },
    );
    if marked {
        session.tree_revision = session.tree_revision.saturating_add(1);
    }
    record_pending_mutations(session, &mutations);
    res
}

/// Flush the in-RAM sequential write buffer for `file_id`, if any.
pub(crate) fn flush_pending_file(session: &mut OpenSession, file_id: &str) -> Result<()> {
    if !session.pending_writes.has_file(file_id) {
        return Ok(());
    }
    let store = store_dir(session);
    if let Some(mutation) =
        session
            .pending_writes
            .flush_file(file_id, &store, &session.keys, &mut session.index)?
    {
        record_pending_mutations(session, &[mutation]);
    }
    Ok(())
}

/// Flush the in-RAM sequential write buffer for the file at `logical_path`, if any.
fn flush_pending_path(session: &mut OpenSession, logical_path: &str) -> Result<()> {
    if session.pending_writes.is_empty() {
        return Ok(());
    }
    let file_id = session
        .index
        .find(logical_path)
        .and_then(|node| node.as_file())
        .map(|(id, _, _)| id.to_string());
    if let Some(file_id) = file_id {
        flush_pending_file(session, &file_id)?;
    }
    Ok(())
}

/// Forget staged blob tracking and drop any cached write buffer for blobs
/// retired by a mount unlink.
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
fn drop_retired_buffers_and_staging(session: &mut OpenSession, retired: &[RetiredFileChunks]) {
    let store = store_dir(session);
    for entry in retired {
        session.pending_writes.discard_file(&entry.file_id);
        if let Ok(path) = crate::store::blob_path(&store, &entry.file_id) {
            session.staged_blobs.forget(&path);
        }
    }
}

/// Seal the index; after a seal that flushed, take out what it released as
/// `job` ([`take_out`]).
fn seal_index(session: &mut OpenSession, job: &Job) -> Result<Sealed> {
    let started = Instant::now();
    flush_pending_writes(session)?;
    let layout = stage_pending_layout(session);
    let copied = match sync_staged(session, RecordsDue::Made) {
        Ok(copied) => copied,
        Err(error) => {
            settle_staged_layout(session, layout, None);
            return Err(error);
        }
    };
    // What this seal drops is listed in the index it writes, so a crash
    // between its two index writes leaves those blobs named or released.
    let mut dropped = copied
        .as_ref()
        .map(ChunkBlobMutation::superseded_entries)
        .unwrap_or_default();
    if let Some(layout) = &layout {
        dropped.extend(layout.dropped());
    }
    let listed = session.index.list_released(dropped);
    // The vault's Overwriting mode as `vault_settings.toml` says now: what the seal
    // does with the index files it replaces, and how its take-out lets blobs
    // go.
    let mode = overwrite_mode(&session.vault_dir);
    let sealed = match flush_index_parts(
        &session.anchor,
        &session.keys,
        &mut session.index,
        PreviousCopies::of(mode),
    ) {
        Ok((_, sealed)) => sealed,
        Err(error) => {
            session.index.unlist_released(&listed);
            undo_copy(session, copied);
            settle_staged_layout(session, layout, None);
            return Err(error);
        }
    };
    settle_staged_layout(session, layout, Some(sealed));
    session.staged_blobs.clear();
    session.unsealed_imports = 0;
    session.next_paced_seal = Some(paced_after(started, Instant::now()));
    session.deferred = None;
    session.dirty = false;
    session.tree_revision = session.tree_revision.saturating_add(1);
    if sealed == Sealed::Flushed {
        // No index on disk names the spans a rewrite left behind any more.
        session.index.clear_unsealed_holes();
        take_out(session, mode, job);
    }
    Ok(sealed)
}

/// Record and flush what the session staged for its next seal
/// ([`StagedBlobs`]); a close asks for every record still `due`. The files of
/// a blob whose flush failed are first copied to a new blob, so the seal
/// names bytes a flush of their own covers; a file the copy finds unreadable
/// is marked instead. A file whose staged pieces are gone goes back to its
/// saved entry first ([`keep_saved_entries`]), and a plain-text folder's copy
/// of it is read again. Returns that copy of the blobs: undo it when the seal
/// fails ([`undo_copy`]); the seal lists the old blobs it drops in
/// `released`.
///
/// [`StagedBlobs`]: crate::store::StagedBlobs
pub(crate) fn sync_staged(
    session: &mut OpenSession,
    due: RecordsDue,
) -> Result<Option<ChunkBlobMutation>> {
    let lost = keep_saved_entries(session)?;
    let failed = session.staged_blobs.failed_ids();
    let copied = if failed.is_empty() {
        None
    } else {
        let packed = pack_blob_waste(
            &store_dir(session),
            &session.keys,
            &mut session.index,
            BlobPackMode::Rewrite,
            Some(&failed),
        )?;
        if packed.marked {
            session.tree_revision = session.tree_revision.saturating_add(1);
        }
        session.staged_blobs.add(&packed.mutation);
        Some(packed.mutation)
    };
    super::plain::read_copies_again(session, &lost);
    if let Err(error) = session.sync_staged_blobs(due) {
        if copied.is_some() {
            session.staged_blobs.note_copy_failed();
            log_event(
                LogLevel::Warn,
                "vault_blob_copy_unflushed",
                &[("id", session.vault_id.as_str())],
            );
        }
        undo_copy(session, copied);
        return Err(error);
    }
    Ok(copied)
}

/// The seal after [`sync_staged`] failed: the files point at their old blobs
/// again, which stay failed for the next seal, and the copies are deleted.
pub(crate) fn undo_copy(session: &mut OpenSession, copied: Option<ChunkBlobMutation>) {
    if let Some(copied) = copied {
        copied.restore_packed_nodes(&mut session.index);
        copied.discard_created();
    }
}

/// After a seal that flushed: take out the blobs the index lists as released,
/// by this session or by one that ended before a seal flushed, by `mode`,
/// as `job` ([`take_out_released`]). The file manager's delete is the one
/// job whose stop ends it; a close of the vault told to hurry ends any. A
/// seal that does not flush keeps them listed, so a session that ends first
/// hands them to the next one.
pub(crate) fn take_out(session: &mut OpenSession, mode: DeleteMode, job: &Job) {
    if !session.index.has_released_to_take_out() {
        return;
    }
    take_out_released(
        &session.anchor,
        &mut session.index,
        &session.keys,
        mode,
        job,
    );
}

/// The released entries of the blobs `retired` holds.
fn released(retired: impl IntoIterator<Item = RetiredFileChunks>) -> Vec<ReleasedBlob> {
    retired
        .into_iter()
        .map(RetiredFileChunks::released)
        .collect()
}

/// The layout the file manager writes in the vault's top folder. A layout file in a
/// folder below is reserved too, but nothing writes it, so it is not held.
fn is_root_layout(path: &str) -> bool {
    path == INTERNAL_WORKSPACE_FILE
}

/// A held layout written into the index for the seal about to run.
pub(crate) struct StagedLayout {
    bytes: Zeroizing<Vec<u8>>,
    retired: Option<RetiredFileChunks>,
    superseded: ChunkBlobMutation,
}

impl StagedLayout {
    /// The blobs the seal of this layout drops: the layout's previous blob.
    pub(crate) fn dropped(&self) -> Vec<ReleasedBlob> {
        let mut entries = self.superseded.superseded_entries();
        entries.extend(released(self.retired.iter().cloned()));
        entries
    }
}

/// Write the held layout into the index and stage its blob with the others,
/// so the seal syncs it. A layout that cannot be written stays held, and the
/// seal goes on without it: layout must not fail a save.
pub(crate) fn stage_pending_layout(session: &mut OpenSession) -> Option<StagedLayout> {
    let bytes = session.pending_layout.take()?;
    match write_logical_file(
        store_dir(session),
        &session.keys,
        &mut session.index,
        INTERNAL_WORKSPACE_FILE,
        &bytes,
    ) {
        Ok((retired, mutation)) => {
            session.staged_blobs.add(&mutation);
            Some(StagedLayout {
                bytes,
                retired,
                superseded: mutation,
            })
        }
        Err(_error) => {
            log_event(
                LogLevel::Warn,
                "vault_layout_stage_failed",
                &[("id", session.vault_id.as_str())],
            );
            session.pending_layout = Some(bytes);
            None
        }
    }
}

/// After a seal (`Some`), the layout is in place, and its previous blob was
/// listed as released before that seal ([`StagedLayout::dropped`]). After
/// a failed seal (`None`) the layout is held again for the next one; its new
/// blob is unclaimed at the next open if no index ever names it.
pub(crate) fn settle_staged_layout(
    session: &mut OpenSession,
    staged: Option<StagedLayout>,
    sealed: Option<Sealed>,
) {
    let Some(staged) = staged else {
        return;
    };
    if sealed.is_none() {
        session.pending_layout = Some(staged.bytes);
    }
}

fn commit_or_restore(session: &mut OpenSession, before: VaultIndex) -> Result<()> {
    match commit(session) {
        Ok(_) => Ok(()),
        Err(error) => {
            session.index = before;
            Err(error)
        }
    }
}

/// Seal `session.index` with the `retired` blobs listed as released. A failed
/// seal restores the previous index, list included, and leaves blobs in
/// place. After a seal the logical delete has landed and counts as done; the
/// first seal that flushes takes the blobs out, this one as `job`.
fn commit_releasing(
    session: &mut OpenSession,
    before: VaultIndex,
    retired: Vec<RetiredFileChunks>,
    job: &Job,
) -> Result<()> {
    session.index.list_released(released(retired));
    match commit_as(session, job) {
        Ok(_) => Ok(()),
        Err(error) => {
            session.index = before;
            Err(error)
        }
    }
}

/// Seal a mutation that wrote blobs, with the blobs it drops listed as
/// released. A failed seal leaves the previous index on disk, so the change
/// is undone and its new blobs deleted. Once the new index is in place
/// nothing it names is ever taken out, flushed or not.
///
/// Its blobs are flushed with the session's staged ones, so a blob that is
/// also staged and fails to flush here is copied before the next seal, not
/// flushed again. One that is gone already fails the change
/// ([`ensure_written`]).
fn commit_mutation(
    session: &mut OpenSession,
    before: VaultIndex,
    mutation: ChunkBlobMutation,
    retired: Option<RetiredFileChunks>,
) -> Result<()> {
    session.staged_blobs.add(&mutation);
    let mut dropped = mutation.superseded_entries();
    dropped.extend(released(retired));
    session.index.list_released(dropped);
    match ensure_written(session, &mutation).and_then(|()| commit(session)) {
        Ok(sealed) => {
            if sealed == Sealed::Flushed {
                pack_sealed_waste(session, &mutation_blob_ids(&mutation));
            }
            Ok(())
        }
        Err(error) => {
            session.index = before;
            mutation.discard_created();
            Err(error)
        }
    }
}

/// Set or clear the problem mark of the file at `path`. A change shows in the
/// explorer at once and is sealed with the next change, or at close.
fn mark_file(session: &mut OpenSession, path: &str, problem: Option<FileProblem>) {
    if session.index.mark_problem(path, problem) {
        session.tree_revision = session.tree_revision.saturating_add(1);
    }
}

/// A read that hit missing or damaged data marks that file, so the person can
/// find it. The result is handed back as it was.
fn noting_unreadable<T>(session: &mut OpenSession, read: Result<T>) -> Result<T> {
    if let Err(UprivError::VaultFileUnreadable { path, problem }) = &read {
        mark_file(session, path, Some(*problem));
    }
    read
}

/// Read `len` bytes of the file at `path` from `offset` and let them go, to
/// check that they still open: a part that does not marks the file, as any
/// read does, and the `last` part of a file whose others all opened clears its
/// mark. `None` when `path` no longer holds the file `file_id` (moved,
/// replaced, or deleted since), else whether the part opened.
pub(super) fn check_file_part(
    session: &mut OpenSession,
    path: &str,
    file_id: &str,
    offset: u64,
    len: u64,
    last: bool,
) -> Result<Option<bool>> {
    let current = session
        .index
        .find(path)
        .and_then(|node| node.as_file())
        .is_some_and(|(id, _, _)| id == file_id);
    if !current {
        return Ok(None);
    }
    flush_pending_path(session, path)?;
    let read = read_logical_range(
        store_dir(session),
        &session.keys,
        &session.index,
        path,
        offset,
        len,
    )
    .map(Zeroizing::new);
    match noting_unreadable(session, read) {
        Ok(_) => {
            if last {
                mark_file(session, path, None);
            }
            Ok(Some(true))
        }
        Err(UprivError::VaultFileUnreadable { .. }) => Ok(Some(false)),
        Err(error) => Err(error),
    }
}

/// After a seal, pack any of these blobs that holds enough dead ciphertext.
fn pack_sealed_waste(session: &mut OpenSession, ids: &[String]) {
    let store = store_dir(session);
    if !blobs_need_pack(
        &store,
        &session.index,
        BlobPackMode::SessionWaste,
        Some(ids),
    ) {
        return;
    }
    let packed = pack_blob_waste(
        &store,
        &session.keys,
        &mut session.index,
        BlobPackMode::SessionWaste,
        Some(ids),
    );
    if packed.as_ref().is_ok_and(|packed| packed.marked) {
        session.tree_revision = session.tree_revision.saturating_add(1);
    }
    match packed.map(|packed| packed.mutation) {
        Ok(packed) if packed.created.is_empty() => {}
        Ok(packed) => {
            let listed = session.index.list_released(packed.superseded_entries());
            if seal_packed(session, &packed).is_err() {
                session.index.unlist_released(&listed);
                packed.restore_packed_nodes(&mut session.index);
                packed.discard_created();
                log_event(
                    LogLevel::Warn,
                    "vault_blob_pack_failed",
                    &[("id", session.vault_id.as_str())],
                );
            }
        }
        Err(_error) => {
            log_event(
                LogLevel::Warn,
                "vault_blob_pack_failed",
                &[("id", session.vault_id.as_str())],
            );
        }
    }
}

/// Record and flush the blobs a pack made, then seal the tree that names them.
fn seal_packed(session: &mut OpenSession, packed: &ChunkBlobMutation) -> Result<Sealed> {
    packed.sync_before_index(&mut session.records())?;
    commit(session)
}

pub(super) fn require_open(root: &DataFolder, vault_id: &str) -> Result<std::path::PathBuf> {
    let dir = root.vault_dir(vault_id)?;
    if !dir.host_is_dir() {
        return Err(vault_gone(&dir));
    }
    Ok(dir)
}

/// A plaintext-folder name is never addressable from the app, so the confirmed
/// place cannot be read or replaced through a file call. Neither is the settings
/// folder of an export: a vault never holds it.
fn logical(ui_path: &str) -> Result<String> {
    let path = from_ui_path(ui_path)?;
    if is_plain_internal(&path) || is_meta_folder(&path) {
        return Err(reserved_path(&path));
    }
    Ok(path)
}

fn reserved_path(path: &str) -> UprivError {
    UprivError::VaultStoreInvalid {
        path: std::path::PathBuf::from(path),
        detail: "reserved internal path".into(),
    }
}

/// Missing layout file is “start clean”, not a user-visible path error (SDD).
fn is_missing_internal_workspace(err: &UprivError, logical: &str) -> bool {
    matches!(err, UprivError::VaultPathNotFound(_)) && file_name(logical) == INTERNAL_WORKSPACE_FILE
}

/// Explorer/FUSE/create/rename/delete must not touch reserved internal files.
/// Reads/writes of `.upriv-workspace.json` stay allowed for layout persistence.
fn require_user_visible_logical(path: &str) -> Result<()> {
    if is_reserved_logical(path) {
        return Err(reserved_path(path));
    }
    Ok(())
}

pub fn fs_tree_revision(root: &DataFolder, vault_id: &str) -> Result<u64> {
    let dir = require_open(root, vault_id)?;
    with_open_session(&dir, |session| Ok(session.tree_revision))
}

/// How the file manager shows a file, which sets the RAM its preview holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PreviewKind {
    Text,
    Image,
    Pdf,
    /// Audio or video, played by range.
    Media,
}

/// RAM a player holds ahead of where it plays: the phone's player buffers at
/// most this much (`UprivMediaView`), and the desktop's keeps a window of the
/// same order.
const MEDIA_STREAM_RAM_BYTES: u64 = 32 * 1024 * 1024;

impl PreviewKind {
    /// RAM a preview of a file of `size` bytes holds. Text and images: the
    /// base64 on its way to the UI and the UTF-16 text or data URL the viewer
    /// keeps, four bytes per byte. A PDF: the one buffer of the file's length
    /// the viewer fills by range. Audio and video: the player's window,
    /// whatever the file's size.
    fn ram_needed(self, size: u64) -> u64 {
        match self {
            Self::Text | Self::Image => size.saturating_mul(4),
            Self::Pdf => size,
            Self::Media => MEDIA_STREAM_RAM_BYTES,
        }
    }
}

/// RAM left to the rest of the system after a preview.
const PREVIEW_RAM_SPARE: u64 = 64 * 1024 * 1024;

fn preview_fits(size: u64, kind: PreviewKind, available: Option<u64>) -> bool {
    let needed = kind.ram_needed(size).saturating_add(PREVIEW_RAM_SPARE);
    available.is_none_or(|free| needed <= free)
}

/// `vault_fs_preview_fits`: whether free RAM can hold a preview of the file,
/// with its size and its stamp (the same stamp, the same bytes; empty for a
/// path that holds no file).
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
pub struct PreviewFit {
    pub fits: bool,
    pub size: u64,
    pub stamp: String,
}

/// `vault_fs_preview_fits`. A system that does not report free RAM gets the read.
pub fn fs_preview_fits(
    root: &DataFolder,
    vault_id: &str,
    ui_path: &str,
    kind: PreviewKind,
) -> Result<PreviewFit> {
    let dir = require_open(root, vault_id)?;
    let path = logical(ui_path)?;
    let (size, stamp) = with_open_session(&dir, |session| {
        flush_pending_path(session, &path)?;
        Ok(session
            .index
            .find(&path)
            .and_then(|node| Some((node.as_file()?.1, node.storage_tag()?)))
            .unwrap_or_default())
    })?;
    Ok(PreviewFit {
        fits: preview_fits(size, kind, mem_available_bytes()),
        size,
        stamp,
    })
}

/// `vault_fs_list`: the direct children of each folder the explorer shows,
/// and how many files cannot be read, from one snapshot of the index.
#[derive(Debug, serde::Serialize)]
pub struct FsListing {
    pub revision: u64,
    pub problems: usize,
    pub folders: Vec<FolderListing>,
}

/// `vault_fs_search`: the entries whose name holds the query and the folders
/// that lead to them; `truncated` when more matched than it names.
#[derive(Debug, serde::Serialize)]
pub struct FsSearch {
    pub revision: u64,
    pub tree: FileTreeNode,
    pub truncated: bool,
}

/// `vault_fs_problems`: every file that cannot be read in full.
#[derive(Debug, serde::Serialize)]
pub struct FsProblems {
    pub revision: u64,
    pub files: Vec<ProblemFile>,
}

/// `vault_fs_stat`: whether each path is a file, a folder, or gone.
#[derive(Debug, serde::Serialize)]
pub struct FsStat {
    pub revision: u64,
    pub entries: Vec<PathStat>,
}

/// Runs `read` with the plain-text folder's marks of a vault of chosen files,
/// or none for any other vault.
fn with_folder_marks<T>(session: &OpenSession, read: impl FnOnce(FolderMarks<'_>) -> T) -> T {
    match session.plain.as_ref().and_then(super::plain::folder_marks) {
        Some(in_folder) => read(Some(&in_folder)),
        None => read(None),
    }
}

pub fn fs_list(root: &DataFolder, vault_id: &str, ui_paths: &[String]) -> Result<FsListing> {
    let dir = require_open(root, vault_id)?;
    with_open_session(&dir, |session| {
        let folders = with_folder_marks(session, |marks| {
            list_folders(&session.index, &session.display_name, ui_paths, marks)
        });
        Ok(FsListing {
            revision: session.tree_revision,
            problems: problem_count(&session.index),
            folders,
        })
    })
}

pub fn fs_search(root: &DataFolder, vault_id: &str, query: &str) -> Result<FsSearch> {
    let dir = require_open(root, vault_id)?;
    with_open_session(&dir, |session| {
        let (tree, truncated) = with_folder_marks(session, |marks| {
            search_tree(&session.index, &session.display_name, query, marks)
        });
        Ok(FsSearch {
            revision: session.tree_revision,
            tree,
            truncated,
        })
    })
}

pub fn fs_problems(root: &DataFolder, vault_id: &str) -> Result<FsProblems> {
    let dir = require_open(root, vault_id)?;
    with_open_session(&dir, |session| {
        Ok(FsProblems {
            revision: session.tree_revision,
            files: problem_files(&session.index),
        })
    })
}

pub fn fs_stat(root: &DataFolder, vault_id: &str, ui_paths: &[String]) -> Result<FsStat> {
    let dir = require_open(root, vault_id)?;
    with_open_session(&dir, |session| {
        Ok(FsStat {
            revision: session.tree_revision,
            entries: stat_paths(&session.index, ui_paths),
        })
    })
}

/// The whole tree of an open vault, listed folder by folder. Tests only: the
/// explorer never asks for it.
#[cfg(test)]
pub(crate) fn fs_full_tree(root: &DataFolder, vault_id: &str) -> Result<FileTreeNode> {
    fn fill(
        index: &VaultIndex,
        root_name: &str,
        marks: FolderMarks<'_>,
        ui_path: &str,
    ) -> FileTreeNode {
        let listing = list_folders(index, root_name, &[ui_path.to_string()], marks)
            .pop()
            .expect("one listing");
        let children = listing.children.map(|entries| {
            entries
                .into_iter()
                .map(|entry| {
                    let path = if ui_path == "/" {
                        format!("/{}", entry.name)
                    } else {
                        format!("{ui_path}/{}", entry.name)
                    };
                    if entry.node_type == "folder" {
                        fill(index, root_name, marks, &path)
                    } else {
                        FileTreeNode {
                            name: entry.name,
                            node_type: entry.node_type,
                            children: None,
                            in_folder: entry.in_folder,
                            presence: None,
                            problem: entry.problem,
                        }
                    }
                })
                .collect()
        });
        FileTreeNode {
            name: listing.name,
            node_type: "folder",
            children,
            in_folder: listing.in_folder,
            presence: listing.presence,
            problem: None,
        }
    }
    let dir = require_open(root, vault_id)?;
    with_open_session(&dir, |session| {
        Ok(with_folder_marks(session, |marks| {
            fill(&session.index, &session.display_name, marks, "/")
        }))
    })
}

pub fn fs_read_file(root: &DataFolder, vault_id: &str, ui_path: &str) -> Result<Vec<u8>> {
    let dir = require_open(root, vault_id)?;
    let path = logical(ui_path)?;
    with_open_session(&dir, |session| {
        if is_root_layout(&path) {
            if let Some(layout) = &session.pending_layout {
                return Ok(layout.to_vec());
            }
        }
        flush_pending_path(session, &path)?;
        let mut marked = false;
        if let Some(node) = session.index.find(&path) {
            if let Some((_, size, _)) = node.as_file() {
                if size > VAULT_FS_MAX_INLINE_BYTES {
                    return Err(UprivError::VaultFileTooLarge {
                        path: std::path::PathBuf::from(&path),
                        size,
                        max: VAULT_FS_MAX_INLINE_BYTES,
                    });
                }
            }
            marked = node.problem.is_some();
        }
        let read = read_logical_file(store_dir(session), &session.keys, &session.index, &path);
        let bytes = match noting_unreadable(session, read) {
            Ok(bytes) => bytes,
            Err(err) if is_missing_internal_workspace(&err, &path) => return Ok(Vec::new()),
            Err(err) => return Err(err),
        };
        // The whole file read: whatever was missing or damaged is back.
        if marked {
            mark_file(session, &path, None);
        }
        if bytes.len() as u64 > VAULT_FS_MAX_INLINE_BYTES {
            return Err(UprivError::VaultFileTooLarge {
                path: std::path::PathBuf::from(&path),
                size: bytes.len() as u64,
                max: VAULT_FS_MAX_INLINE_BYTES,
            });
        }
        Ok(bytes)
    })
}

pub fn fs_read_range(
    root: &DataFolder,
    vault_id: &str,
    ui_path: &str,
    offset: u64,
    len: u64,
) -> Result<Vec<u8>> {
    let dir = require_open(root, vault_id)?;
    let path = logical(ui_path)?;
    if len == 0 {
        return with_open_session(&dir, |session| match session.index.find(&path) {
            Some(node) if node.as_file().is_some() => Ok(Vec::new()),
            Some(_) => Err(UprivError::VaultStoreInvalid {
                path: std::path::PathBuf::from(&path),
                detail: "logical path is a directory".into(),
            }),
            None if is_missing_internal_workspace(
                &UprivError::VaultPathNotFound(path.clone()),
                &path,
            ) =>
            {
                Ok(Vec::new())
            }
            None => Err(UprivError::VaultPathNotFound(path)),
        });
    }
    if len > VAULT_FS_MAX_INLINE_BYTES {
        return Err(UprivError::VaultFileTooLarge {
            path: std::path::PathBuf::from(&path),
            size: len,
            max: VAULT_FS_MAX_INLINE_BYTES,
        });
    }
    with_open_session(&dir, |session| {
        if is_root_layout(&path) {
            if let Some(layout) = &session.pending_layout {
                let start = usize::try_from(offset).map_or(layout.len(), |at| at.min(layout.len()));
                let end = usize::try_from(len).map_or(layout.len(), |len| {
                    start.saturating_add(len).min(layout.len())
                });
                return Ok(layout[start..end].to_vec());
            }
        }
        flush_pending_path(session, &path)?;
        let read = read_logical_range(
            store_dir(session),
            &session.keys,
            &session.index,
            &path,
            offset,
            len,
        );
        match noting_unreadable(session, read) {
            Ok(bytes) => Ok(bytes),
            Err(err) if is_missing_internal_workspace(&err, &path) => Ok(Vec::new()),
            Err(err) => Err(err),
        }
    })
}

/// Replace a whole file, up to [`VAULT_FS_TEXT_MAX_BYTES`], and seal the index.
///
/// The root layout file is held in RAM instead (reads return it) and reaches
/// `store/` with the next seal of any change, or at close. A crash loses the
/// layout written since then, never a file.
pub fn fs_write_file(root: &DataFolder, vault_id: &str, ui_path: &str, data: &[u8]) -> Result<u64> {
    if data.len() as u64 > VAULT_FS_TEXT_MAX_BYTES {
        return Err(UprivError::VaultFileTooLarge {
            path: std::path::PathBuf::from(ui_path),
            size: data.len() as u64,
            max: VAULT_FS_TEXT_MAX_BYTES,
        });
    }
    let dir = require_open(root, vault_id)?;
    let path = logical(ui_path)?;
    with_open_session(&dir, |session| {
        if is_root_layout(&path) {
            session.pending_layout = Some(Zeroizing::new(data.to_vec()));
            return Ok(session.tree_revision);
        }
        // A folder deleted meanwhile refuses the write, so no file outlives it.
        require_parent_dir(&session.index, &path)?;
        flush_pending_writes(session)?;
        session.dirty = true;
        let before = session.index.clone();
        let (retired, mutation) = write_logical_file(
            store_dir(session),
            &session.keys,
            &mut session.index,
            &path,
            data,
        )?;
        commit_mutation(session, before, mutation, retired)?;
        Ok(session.tree_revision)
    })
}

/// Write `data` at `offset`. A write past the end fills the gap with zeros.
///
/// In an existing file the chunks land in its blob now and the index entry
/// waits for the next seal: [`fs_flush`] (an `fsync` through the unlocked
/// folder), any other committed change, [`DEFERRED_SEAL_BYTES`] of pending
/// writes, [`DEFERRED_SEAL_AFTER`], or close. Until then the sealed index
/// still names the previous bytes, which no later write overwrites, so a crash
/// loses at most that batch. A write that creates the file, which is how the
/// file manager starts a large save, seals at once. When the size cap seals
/// and that seal fails, the error is returned and the batch, this write
/// included, stays pending for the next seal.
pub fn fs_write_range(
    root: &DataFolder,
    vault_id: &str,
    ui_path: &str,
    offset: u64,
    data: &[u8],
) -> Result<u64> {
    if data.len() as u64 > VAULT_FS_MAX_INLINE_BYTES {
        return Err(UprivError::VaultFileTooLarge {
            path: std::path::PathBuf::from(ui_path),
            size: data.len() as u64,
            max: VAULT_FS_MAX_INLINE_BYTES,
        });
    }
    let dir = require_open(root, vault_id)?;
    let path = logical(ui_path)?;
    with_open_session(&dir, |session| {
        // A range lands on the stored layout, which a held one would replace at the seal.
        if is_root_layout(&path) {
            session.pending_layout = None;
        }
        if session.index.find(&path).is_none() {
            // A folder deleted meanwhile refuses the write, so no file outlives it.
            require_parent_dir(&session.index, &path)?;
            flush_pending_writes(session)?;
            // A file the file manager names is sealed before it is shown, as
            // its saves are. The unlocked folder makes its files first.
            session.dirty = true;
            let before = session.index.clone();
            let mutation = write_logical_range(
                store_dir(session),
                &session.keys,
                &mut session.index,
                &path,
                offset,
                data,
            )?;
            commit_mutation(session, before, mutation, None)?;
            return Ok(session.tree_revision);
        }
        // Fast path: coalesce sequential sub-chunk writes into 256 KiB chunks
        // in RAM and keep the `.blob` handle open across consecutive chunks.
        let store = store_dir(session);
        let mut mutations = Vec::new();
        let mut marked = false;
        let buffered = session.pending_writes.write_sequential(
            &store,
            &session.keys,
            &mut session.index,
            &path,
            offset,
            data,
            &mut mutations,
            |index, bad_path, problem| {
                if let Some(node) = index.find_mut(bad_path) {
                    if node.problem != Some(problem) {
                        node.problem = Some(problem);
                        marked = true;
                    }
                }
            },
        );
        if marked {
            session.tree_revision = session.tree_revision.saturating_add(1);
        }
        let handled = match buffered {
            Ok(handled) => {
                if !mutations.is_empty() {
                    record_pending_mutations(session, &mutations);
                }
                handled
            }
            Err(error) => {
                if !mutations.is_empty() {
                    record_pending_mutations(session, &mutations);
                }
                return Err(noting_unreadable::<()>(session, Err(error)).unwrap_err());
            }
        };
        if handled {
            defer_buffered_write(session, &mutations, data.len() as u64)?;
            return Ok(session.tree_revision);
        }
        flush_pending_path(session, &path)?;
        // A failed range write leaves the index as it was, so no copy is kept.
        let written = write_logical_range(
            store_dir(session),
            &session.keys,
            &mut session.index,
            &path,
            offset,
            data,
        );
        let mutation = noting_unreadable(session, written)?;
        defer_write(session, &mutation, data.len() as u64)?;
        Ok(session.tree_revision)
    })
}

/// Pending range writes past this many plaintext bytes seal at once. This
/// also caps the dead ciphertext a batch of rewrites keeps until its seal.
const DEFERRED_SEAL_BYTES: u64 = 64 * 1024 * 1024;

/// A batch no `fsync` or other change sealed first is sealed this long after
/// its first change made through the unlocked folder or range write, and no
/// sooner than this after its first staged import ([`stage_imports`]). Tests
/// wait longer, so a slow machine does not seal a batch while a test still
/// expects it pending.
const DEFERRED_SEAL_AFTER: Duration = if cfg!(test) {
    Duration::from_secs(600)
} else {
    Duration::from_secs(2)
};

/// Longest pause between retries of a timed seal that failed.
const DEFERRED_RETRY_MAX: Duration = Duration::from_secs(32);

/// Batch numbers are unique in the process, so a timer left from a closed
/// session never matches a batch of a session opened later.
static DEFERRED_BATCH: AtomicU64 = AtomicU64::new(0);

/// Queue a write whose chunks already landed in their blobs, `len` bytes of
/// them new, for the next seal: a range write into an existing file, or a
/// resize through the unlocked folder ([`fs_set_len`]).
fn defer_write(session: &mut OpenSession, mutation: &ChunkBlobMutation, len: u64) -> Result<()> {
    session.dirty = true;
    session.staged_blobs.add(mutation);
    let ids = mutation_blob_ids(mutation);
    let pending = join_pending_batch(session, Instant::now() + DEFERRED_SEAL_AFTER);
    pending.bytes = pending.bytes.saturating_add(len);
    pending.blob_ids.extend(ids);
    if pending.bytes >= DEFERRED_SEAL_BYTES {
        return seal_deferred(session);
    }
    Ok(())
}

/// Queue a sequential buffered write whose mutations (if any) are already
/// recorded in `session.staged_blobs`.
fn defer_buffered_write(
    session: &mut OpenSession,
    mutations: &[ChunkBlobMutation],
    len: u64,
) -> Result<()> {
    session.dirty = true;
    let pending = join_pending_batch(session, Instant::now() + DEFERRED_SEAL_AFTER);
    pending.bytes = pending.bytes.saturating_add(len);
    for mutation in mutations {
        pending.blob_ids.extend(mutation_blob_ids(mutation));
    }
    if pending.bytes >= DEFERRED_SEAL_BYTES {
        return seal_deferred(session);
    }
    Ok(())
}

/// Stage a file or folder made through the unlocked folder for the next
/// seal. It shows at once; the batch's timer seals it within
/// [`DEFERRED_SEAL_AFTER`], unless an `fsync`, another change, or close does
/// first.
fn defer_tree_change(session: &mut OpenSession) {
    session.dirty = true;
    session.tree_revision = session.tree_revision.saturating_add(1);
    join_pending_batch(session, Instant::now() + DEFERRED_SEAL_AFTER);
}

/// The batch waiting for the next seal, which its timer seals by `due` at the
/// latest: a new batch is started with its timer, and an earlier `due` brings
/// a batch's timer forward. A later one never puts it off.
fn join_pending_batch(session: &mut OpenSession, due: Instant) -> &mut DeferredWrites {
    let vault_dir = &session.vault_dir;
    match &mut session.deferred {
        Some(pending) => {
            if due < pending.due {
                pending.due = due;
                schedule_deferred_seal(vault_dir.clone(), pending.batch, due);
            }
            pending
        }
        empty => {
            let batch = DEFERRED_BATCH.fetch_add(1, Ordering::Relaxed) + 1;
            schedule_deferred_seal(vault_dir.clone(), batch, due);
            empty.insert(DeferredWrites {
                batch,
                due,
                bytes: 0,
                blob_ids: HashSet::new(),
            })
        }
    }
}

/// Seal the pending batch with the rest of the index, then pack the blobs it
/// wrote that now hold enough dead ciphertext. A failed seal keeps the batch.
fn seal_deferred(session: &mut OpenSession) -> Result<()> {
    let ids: Vec<String> = session
        .deferred
        .as_ref()
        .map(|pending| pending.blob_ids.iter().cloned().collect())
        .unwrap_or_default();
    if commit(session)? == Sealed::Flushed {
        pack_sealed_waste(session, &ids);
    }
    Ok(())
}

/// Seal the changes still waiting for the index. A mount calls this on an
/// `fsync`: of a file, of a folder, or of the whole volume. With nothing
/// pending it touches no disk.
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
pub fn fs_flush(root: &DataFolder, vault_id: &str) -> Result<u64> {
    let dir = require_open(root, vault_id)?;
    with_open_session(&dir, |session| {
        if session.deferred.is_some() {
            seal_deferred(session)?;
        } else {
            flush_pending_writes(session)?;
        }
        Ok(session.tree_revision)
    })
}

/// One timed seal: the newest batch of one vault.
struct DeferredDue {
    dir: PathBuf,
    batch: u64,
    at: Instant,
    /// Wait before the next try once a seal failed.
    retry: Duration,
    failed: bool,
}

/// Timed seals for every vault, served by one worker thread that exits when
/// none is left. A vault has at most one entry: its newest batch.
struct DeferredTimers {
    due: Vec<DeferredDue>,
    worker_alive: bool,
}

static DEFERRED_TIMERS: LazyLock<(Mutex<DeferredTimers>, Condvar)> = LazyLock::new(|| {
    let timers = DeferredTimers {
        due: Vec::new(),
        worker_alive: false,
    };
    (Mutex::new(timers), Condvar::new())
});

fn deferred_timers() -> std::sync::MutexGuard<'static, DeferredTimers> {
    DEFERRED_TIMERS
        .0
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Seal `batch` at `at`, unless something sealed it first. Without the worker
/// thread the batch still seals on an `fsync` through the unlocked folder,
/// another change, the size cap, a full import wave, or close.
fn schedule_deferred_seal(dir: PathBuf, batch: u64, at: Instant) {
    let mut timers = deferred_timers();
    timers.due.retain(|due| due.dir != dir);
    timers.due.push(DeferredDue {
        dir,
        batch,
        at,
        retry: DEFERRED_SEAL_AFTER,
        failed: false,
    });
    if timers.worker_alive {
        // The worker may be waiting for a later retry; this one comes first.
        DEFERRED_TIMERS.1.notify_one();
        return;
    }
    timers.worker_alive = true;
    let spawned = std::thread::Builder::new()
        .name("upriv-deferred-seal".into())
        .spawn(run_deferred_timers);
    if spawned.is_err() {
        timers.worker_alive = false;
        log_event(LogLevel::Warn, "vault_fs_deferred_timer_skipped", &[]);
    }
}

fn run_deferred_timers() {
    let (_, wake) = &*DEFERRED_TIMERS;
    let mut timers = deferred_timers();
    loop {
        let Some(next) = timers.due.iter().map(|due| due.at).min() else {
            timers.worker_alive = false;
            return;
        };
        let now = Instant::now();
        if next > now {
            timers = wake
                .wait_timeout(timers, next - now)
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
            continue;
        }
        let (ready, waiting) = std::mem::take(&mut timers.due)
            .into_iter()
            .partition(|due: &DeferredDue| due.at <= now);
        timers.due = waiting;
        drop(timers);
        let mut retries = Vec::new();
        for mut due in ready {
            // A panic breaks that session, not the one thread every vault's
            // timer runs on.
            let step = std::panic::catch_unwind(AssertUnwindSafe(|| {
                seal_deferred_batch(&due.dir, due.batch, !due.failed)
            }));
            if matches!(step, Ok(DeferredTimer::Retry)) {
                due.failed = true;
                due.retry = (due.retry * 2).min(DEFERRED_RETRY_MAX);
                due.at = Instant::now() + due.retry;
                retries.push(due);
            }
        }
        timers = deferred_timers();
        for due in retries {
            // A newer batch of the same vault replaces the retry; its seal
            // covers these writes too.
            if !timers.due.iter().any(|other| other.dir == due.dir) {
                timers.due.push(due);
            }
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum DeferredTimer {
    /// Sealed, sealed by something else, replaced by a newer batch, or closed.
    Done,
    /// The seal failed and the batch is still pending.
    Retry,
}

/// One timer step. Only the first failure of a batch is logged. Once a copy
/// of blobs whose flush failed could not be flushed either, the timer does
/// not copy them again: the next change that seals (a save, an `fsync`
/// through the unlocked folder, the size cap) or close does.
fn seal_deferred_batch(dir: &Path, batch: u64, log_failure: bool) -> DeferredTimer {
    let step = with_open_session(dir, |session| {
        if session.deferred.as_ref().map(|pending| pending.batch) != Some(batch) {
            return Ok(DeferredTimer::Done);
        }
        if session.staged_blobs.copy_failed() {
            return Ok(DeferredTimer::Retry);
        }
        if seal_deferred(session).is_ok() {
            return Ok(DeferredTimer::Done);
        }
        if log_failure {
            log_event(
                LogLevel::Warn,
                "vault_fs_deferred_seal_failed",
                &[("id", session.vault_id.as_str())],
            );
        }
        Ok(DeferredTimer::Retry)
    });
    // A closed vault was sealed by its close, or by recovery after a crash.
    step.unwrap_or(DeferredTimer::Done)
}

/// Start small for short files and empty streams. A full first read still
/// belongs to the same encrypted chunk, regardless of the source's stated size.
const INITIAL_IMPORT_BUFFER: usize = 8 * 1024;

fn read_full_chunk(
    reader: &mut (impl Read + ?Sized),
    buf: &mut Zeroizing<Vec<u8>>,
) -> std::io::Result<usize> {
    let mut filled = 0;
    while filled < CHUNK_SIZE as usize {
        if filled == buf.len() {
            // Growing a Vec could release plaintext without wiping the old allocation.
            let mut full = Zeroizing::new(vec![0; CHUNK_SIZE as usize]);
            full[..filled].copy_from_slice(buf);
            *buf = full;
        }
        match reader.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(filled)
}

/// Ciphertext for one file, sealed before the vault index is touched.
/// Drop removes an owned, unpublished blob when the destination permits it.
struct PreparedImport {
    /// The handle that wrote the blob, held until the file is named.
    writer: ImportBlob,
    mutation: ChunkBlobMutation,
    chunks: ChunkList,
    size: u64,
    /// Digest of the plaintext read, when the session tracks digests.
    sha256: Option<String>,
    /// Where the filler starts that the blob's first record, written by the
    /// import, put before it ([`crate::store::VaultNode::filler_at`]).
    filler_at: Option<u64>,
}

impl Drop for PreparedImport {
    fn drop(&mut self) {
        self.writer.discard(&self.mutation);
    }
}

/// Read, encrypt, and write this file's blob. The session lock stays free so
/// other imports can do the same work at the same time. `None` is an empty file.
/// When the session keeps digests, the plaintext digest is taken from the same
/// buffer. The blob holds no record, and nothing flushed it.
fn seal_into_new_blob(
    store: &Path,
    keys: &ImportKeys,
    file_id: &str,
    reader: &mut (impl Read + ?Sized),
    map_read: impl FnOnce(std::io::Error) -> UprivError,
    size_hint: u64,
) -> Result<Option<PreparedImport>> {
    use sha2::Digest;
    // A listing may be stale or omit the size. It only selects the first
    // allocation, never the number of bytes read or authenticated.
    let capacity = if size_hint >= INITIAL_IMPORT_BUFFER as u64 {
        CHUNK_SIZE as usize
    } else {
        INITIAL_IMPORT_BUFFER
    };
    let mut buf = Zeroizing::new(vec![0u8; capacity]);
    let mut blob: Option<ImportBlob> = None;
    let mut chunks = ChunkList::default();
    let mut size = 0u64;
    let mut index = 0u32;
    let mut hasher = keys.hash.then(sha2::Sha256::new);
    let outcome = loop {
        let n = match read_full_chunk(reader, &mut buf) {
            Ok(0) => break Ok(()),
            Ok(n) => n,
            Err(error) => break Err(map_read(error)),
        };
        if let Some(hasher) = hasher.as_mut() {
            hasher.update(&buf[..n]);
        }
        let piece = match seal_import_chunk(&keys.keys, file_id, index, &buf[..n]) {
            Ok(piece) => piece,
            Err(error) => break Err(error),
        };
        buf[..n].zeroize();
        if blob.is_none() {
            match ImportBlob::create(store, file_id, &keys.keys, &keys.shards) {
                Ok(created) => blob = Some(created),
                Err(error) => break Err(error),
            }
        }
        let Some(open) = blob.as_mut() else {
            break Err(UprivError::VaultStoreInvalid {
                path: store.to_path_buf(),
                detail: "import blob missing".into(),
            });
        };
        match open.append(&piece.bytes) {
            Ok(offset) => {
                chunks.push(piece.version, piece.key, offset);
                size += u64::from(piece.plaintext_len);
            }
            Err(error) => break Err(error),
        }
        index = index.saturating_add(1);
    };
    drop(buf);
    let Some(blob) = blob else {
        outcome?;
        return Ok(None);
    };
    let prepared = PreparedImport {
        mutation: blob.mutation(),
        writer: blob,
        chunks,
        size,
        sha256: hasher.map(crate::store::sha256_hex),
        filler_at: None,
    };
    outcome?;
    Ok(Some(prepared))
}

/// What an import takes from its session to seal a file without holding the
/// session lock: a copy of its keyring, wiped when the import ends, and the
/// session's shard folders whose names are on the disk.
struct ImportKeys {
    keys: crate::store::Keyring,
    /// The number the session's next seal had when the import took its keys,
    /// for a blob's first record. Any seal that lands meanwhile (another
    /// group's or import's wave, the batch's timer, a flush, any other change
    /// the session commits) leaves it below the seal that names the blob,
    /// never above.
    next_save: u64,
    /// The session keeps plaintext digests.
    hash: bool,
    /// The session hides file sizes: a blob's first record is padded.
    hide_sizes: bool,
    /// The session's shard folders whose names are on the disk, which the
    /// import's flushes leave `data/` alone for and add to.
    shards: KnownShards,
}

impl ImportKeys {
    fn of(session: &OpenSession) -> Self {
        Self {
            keys: session.keys.clone(),
            next_save: session.index.saves.saturating_add(1),
            hash: session.index.writes.track_digests,
            hide_sizes: session.index.hide_sizes,
            shards: session.staged_blobs.shards().clone(),
        }
    }
}

/// A file of an import, written into a blob of its own and not in the vault
/// yet: [`confirm_imports`] puts it there. Dropped before that, its blob goes
/// with it.
pub(super) struct WrittenImport {
    /// The folder it goes into.
    parent: String,
    /// The name it takes there, or a number of it when that is taken.
    name: String,
    file_id: String,
    /// `None` for an empty file, which has no blob.
    blob: Option<PreparedImport>,
    /// The session it was written for, the only one that names it.
    session: KnownShards,
    /// Another program wrote to its source while it was read, so it may hold
    /// parts of two versions. Whoever read it says so
    /// ([`super::os_import::SourceStamp`]).
    pub(super) changed: bool,
}

impl WrittenImport {
    /// The bytes of its blob.
    pub(super) fn bytes(&self) -> u64 {
        self.blob.as_ref().map_or(0, |blob| blob.writer.written())
    }

    /// Refuse a session other than the one it was written for: the vault was
    /// closed and opened again meanwhile.
    fn check_session(&self, session: &OpenSession) -> Result<()> {
        if self.session.same_session(session.staged_blobs.shards()) {
            Ok(())
        } else {
            Err(UprivError::VaultBusy)
        }
    }
}

/// Read, encrypt, and write one file of an import into a blob of its own,
/// with its first record. It goes into the folder `parent` as `name`, a name
/// [`portable_name`] gave. The session lock is not held meanwhile, so other
/// files can be written at the same time. A folder deleted before this begins
/// refuses the file before any byte is encrypted. `map_read` tells what a read
/// that fails means. `size_hint` only selects the first read buffer; `0`
/// starts at [`INITIAL_IMPORT_BUFFER`].
pub(super) fn write_import(
    dir: &Path,
    parent: &str,
    name: &str,
    reader: &mut (impl Read + ?Sized),
    size_hint: u64,
    map_read: impl FnOnce(std::io::Error) -> UprivError,
) -> Result<WrittenImport> {
    // The record names the file where it is asked to go; a free name picked
    // when it is named leaves that path stale, which a record allows.
    let planned = child_logical_path(parent, name)?;
    if is_plain_internal(&planned) {
        return Err(reserved_path(&planned));
    }
    let keys = with_open_session(dir, |session| {
        require_parent_dir(&session.index, &planned)?;
        Ok(ImportKeys::of(session))
    })?;
    let file_id = uuid::Uuid::new_v4().to_string();
    let store = dir.join(crate::paths::STORE_DIR_NAME);
    let mut blob = seal_into_new_blob(&store, &keys, &file_id, reader, map_read, size_hint)?;
    if let Some(blob) = &mut blob {
        let node = crate::store::imported_node(
            &planned,
            file_id.clone(),
            blob.size,
            blob.chunks.clone(),
            blob.sha256.clone(),
        );
        blob.filler_at = blob
            .writer
            .record(&keys.keys, &node, keys.next_save, keys.hide_sizes)?;
        start_writing(blob.writer.file(), blob.writer.written())?;
    }
    Ok(WrittenImport {
        parent: parent.to_string(),
        name: name.to_string(),
        file_id,
        blob,
        session: keys.shards,
        changed: false,
    })
}

/// A group of imported files the vault took ([`confirm_imports`]).
pub(super) struct ConfirmedGroup {
    /// The path each file took, in the group's order, or why the vault did
    /// not take that one.
    pub(super) files: Vec<Result<String>>,
    /// The tree revision after them.
    pub(super) revision: u64,
    /// How the seal they made due ended. One that failed leaves them staged
    /// for the batch's timer, which tries again and logs.
    pub(super) seal: Result<()>,
}

/// Put the files of `group`, all written for one session, in the vault at
/// `dir`. First they reach the disk: each blob, with its first record, and the
/// folders that name it, many flushed at once. Only then does the index name
/// each file, and they wait together for the next seal ([`stage_imports`]).
/// A flush that fails, a vault closed meanwhile, or `go_on` ends the group,
/// and none of its files is named.
pub(super) fn confirm_imports(
    dir: &Path,
    group: Vec<WrittenImport>,
    go_on: &GoOn<'_>,
) -> Result<ConfirmedGroup> {
    let mut group = ClosedTogether(group);
    flush_imports(&group.0, go_on)?;
    with_open_session(dir, |session| {
        let files = group.0.iter_mut();
        let files: Vec<_> = files.map(|file| name_import(session, file)).collect();
        let named = files.iter().filter(|file| file.is_ok()).count();
        if named > 0 {
            stage_imports(session, named as u64);
        }
        let seal = seal_due_wave(session);
        Ok(ConfirmedGroup {
            files,
            revision: session.tree_revision,
            seal,
        })
    })
}

/// Put the blobs of `group` on the disk, then the folders that name them. An
/// empty file has none.
fn flush_imports(group: &[WrittenImport], go_on: &GoOn<'_>) -> Result<()> {
    let Some(first) = group.first() else {
        return Ok(());
    };
    let blobs = group.iter().filter_map(|file| file.blob.as_ref());
    let blobs: Vec<&ImportBlob> = blobs.map(|blob| &blob.writer).collect();
    let files: Vec<&File> = blobs.iter().map(|blob| blob.file()).collect();
    flush_files(&files, go_on)?;
    go_on()?;
    ImportBlob::flush_folders(&blobs, &first.session)
}

/// Name `file`, whose blob is on the disk, in the index: in its folder, under
/// its name or the first free one there ([`unique_file_name`]), since an
/// import never replaces a file. Refused when its folder was deleted
/// meanwhile, when its blob is not the one it wrote any more, and when
/// `session` is not the one it was written for.
fn name_import(session: &mut OpenSession, file: &mut WrittenImport) -> Result<String> {
    file.check_session(session)?;
    let name = unique_file_name(&session.index, &file.parent, &file.name);
    let path = join_name(&file.parent, &name);
    require_user_visible_logical(&path)?;
    let Some(blob) = &mut file.blob else {
        require_parent_dir(&session.index, &path)?;
        write_logical_file(
            store_dir(session),
            &session.keys,
            &mut session.index,
            &path,
            b"",
        )?;
        return Ok(path);
    };
    blob.writer.verify()?;
    record_imported_file(
        &mut session.index,
        &path,
        std::mem::take(&mut file.file_id),
        blob.size,
        std::mem::take(&mut blob.chunks),
        blob.sha256.take(),
        blob.filler_at,
    )?;
    // The blob is the vault's from here, before any seal: a panic in one can
    // leave either index on the disk, and the drop must not take out a blob
    // the new one names.
    blob.mutation = ChunkBlobMutation::default();
    Ok(path)
}

/// Write a file and put it in the vault, in a group of its own.
#[cfg(test)]
pub(crate) fn fs_write_staged(
    root: &DataFolder,
    vault_id: &str,
    ui_path: &str,
    reader: &mut (impl Read + ?Sized),
    size_hint: u64,
) -> Result<u64> {
    let dir = require_open(root, vault_id)?;
    let path = logical(ui_path)?;
    let (parent, name) = path.rsplit_once('/').unwrap_or(("", &path));
    let written = write_import(&dir, parent, name, reader, size_hint, UprivError::from)?;
    let confirmed = confirm_imports(&dir, vec![written], &|| Ok(()))?;
    confirmed.files.into_iter().collect::<Result<Vec<_>>>()?;
    Ok(confirmed.revision)
}

/// `count` imported files and folders are listed in RAM; each file's blob,
/// with its recovery record, is already durable on disk. The sealed index
/// names them at the next seal: a full wave ([`seal_due_wave`]), the batch's
/// timer ([`import_timer_due`]), any other committed change, a flush, or
/// close. A crash before then leaves them out of the tree; the next open moves
/// each blob to `unclaimed/`, named by its record, for the person to put back.
fn stage_imports(session: &mut OpenSession, count: u64) {
    session.dirty = true;
    session.unsealed_imports = session.unsealed_imports.saturating_add(count);
    session.tree_revision = session.tree_revision.saturating_add(1);
    let due = import_timer_due(session, Instant::now());
    join_pending_batch(session, due);
}

/// How many staged files and folders of an import make a full wave, which a
/// seal names. A crash keeps every sealed wave in the index.
pub(super) const STAGED_IMPORT_WAVE: u64 = 32;

/// After a seal, an import's next seal waits this many times as long as that
/// seal took, so sealing takes at most a tenth of an import's time. Each seal
/// writes the whole index, which grows with every file, so a fixed wave would
/// make an import of many files spend most of its time, and most of what it
/// writes to the drive, rewriting the index.
const SEAL_PACE: u32 = 9;

/// The longest an import's next seal waits after a seal, so one slow seal (a
/// drive that stalled) never leaves a long stretch of an import for a crash
/// to cut off. It spaces the seals only: the import itself has no time limit.
const SEAL_PACE_MAX: Duration = Duration::from_secs(5 * 60);

/// When a paced seal may run after a seal that ran from `started` to `ended`.
fn paced_after(started: Instant, ended: Instant) -> Instant {
    let rest = ended
        .duration_since(started)
        .saturating_mul(SEAL_PACE)
        .min(SEAL_PACE_MAX);
    ended + rest
}

/// The staged imports make a full wave and the pace allows a seal.
fn import_wave_due(session: &OpenSession, now: Instant) -> bool {
    session.unsealed_imports >= STAGED_IMPORT_WAVE
        && session.next_paced_seal.is_none_or(|paced| now >= paced)
}

/// When the timer seals a batch an import starts at `now`: after
/// [`DEFERRED_SEAL_AFTER`], and not before the pace allows. A crash leaves
/// out of the tree at most what was staged since the last seal.
fn import_timer_due(session: &OpenSession, now: Instant) -> Instant {
    let floor = now + DEFERRED_SEAL_AFTER;
    session
        .next_paced_seal
        .map_or(floor, |paced| paced.max(floor))
}

/// Seal the open import wave once it is due ([`import_wave_due`]). The rest
/// stays staged until the batch's timer or [`fs_seal_staged_imports`], and so
/// does a wave whose seal fails.
fn seal_due_wave(session: &mut OpenSession) -> Result<()> {
    if import_wave_due(session, Instant::now()) {
        seal_deferred(session)?;
    }
    Ok(())
}

/// [`seal_due_wave`], for an import that staged folders
/// ([`fs_ensure_folder_path_staged`]).
pub(crate) fn fs_seal_staged_wave(root: &DataFolder, vault_id: &str) -> Result<()> {
    let dir = require_open(root, vault_id)?;
    with_open_session(&dir, seal_due_wave)
}

/// Flush the blobs staged since the last seal, then write the index once.
pub(crate) fn fs_seal_staged_imports(root: &DataFolder, vault_id: &str) -> Result<u64> {
    let dir = require_open(root, vault_id)?;
    with_open_session(&dir, |session| {
        if session.unsealed_imports == 0 {
            return Ok(session.tree_revision);
        }
        commit(session)?;
        Ok(session.tree_revision)
    })
}

/// Create `logical` and its missing parents without sealing the index.
/// [`fs_seal_staged_imports`] seals them with the staged files. `known` holds
/// folders this batch already ensured, so a deep tree does not rescan the
/// index for every file or folder it is called for.
pub(crate) fn fs_ensure_folder_path_staged(
    root: &DataFolder,
    vault_id: &str,
    logical: &str,
    known: &mut HashSet<String>,
) -> Result<()> {
    let logical = logical.trim_matches('/');
    if logical.is_empty() || known.contains(logical) {
        return Ok(());
    }
    let dir = require_open(root, vault_id)?;
    with_open_session(&dir, |session| {
        let mut parent = String::new();
        for part in logical.split('/').filter(|part| !part.is_empty()) {
            let path = child_logical_path(&parent, part)?;
            if !known.contains(&path) {
                require_user_visible_logical(&path)?;
                match session.index.find(&path) {
                    Some(node) if node.is_dir() => {}
                    Some(_) => return Err(UprivError::VaultPathExists(path)),
                    None => {
                        mkdir_logical(&mut session.index, &path)?;
                        session.dirty = true;
                        session.unsealed_imports = session.unsealed_imports.saturating_add(1);
                    }
                }
                known.insert(path.clone());
            }
            parent = path;
        }
        Ok(())
    })
}

/// A file an import put in the vault in a call of its own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportedFile {
    /// Where it is, as the file manager shows it.
    pub path: String,
    /// The tree revision after it.
    pub revision: u64,
    /// Another program wrote to its source while it was read, so it may hold
    /// parts of two versions.
    pub changed: bool,
}

/// Put the file `write` writes in the open vault at `dir`, for an import whose
/// files each come in a call of their own, `job`. The calls that run at once
/// write a few files at a time ([`in_import_slot`]) and confirm them together
/// ([`super::import_line::CallLine`]).
fn import_in_call(
    dir: &Path,
    job: &Job,
    write: impl FnOnce() -> Result<WrittenImport>,
) -> Result<ImportedFile> {
    let file = in_import_slot(job, write)?;
    let changed = file.changed;
    let line = with_open_session(dir, |session| {
        // A line holds the files of its own session only.
        file.check_session(session)?;
        Ok(Arc::clone(&session.import_line))
    })?;
    let (path, revision) = line.confirm(dir, file, job)?;
    super::os_import::log_count("import_changed", usize::from(changed));
    Ok(ImportedFile {
        path: to_ui_path(&path),
        revision,
        changed,
    })
}

/// Stream `reader`, a document a phone import reads by its content URI, into
/// the open vault as `job`: under `name` made portable ([`portable_name`]) in
/// the folder `parent_ui`, or the first free name there. `changed` tells, once
/// it was read, whether another program wrote to it meanwhile. See
/// [`import_in_call`].
#[allow(clippy::too_many_arguments)]
pub(crate) fn fs_import_reader<R: Read>(
    root: &DataFolder,
    vault_id: &str,
    parent_ui: &str,
    name: &str,
    size_hint: u64,
    mut reader: R,
    changed: impl FnOnce(&R) -> bool,
    job: &Job,
) -> Result<ImportedFile> {
    let dir = require_open(root, vault_id)?;
    let parent = logical(parent_ui)?;
    let name = portable_name(name);
    let source = PathBuf::from(join_name(&parent, &name));
    import_in_call(&dir, job, || {
        let mut file = job.progress_reader(&mut reader);
        let mut written = write_import(&dir, &parent, &name, &mut file, size_hint, |error| {
            reject_unreadable(&source, super::os_import::read_reason(&error))
        })?;
        written.changed = changed(&reader);
        Ok(written)
    })
}

/// Stream plaintext into the open session without the NDJSON inline size cap.
pub fn fs_write_from_reader(
    root: &DataFolder,
    vault_id: &str,
    ui_path: &str,
    reader: &mut (impl Read + ?Sized),
) -> Result<u64> {
    let dir = require_open(root, vault_id)?;
    let path = logical(ui_path)?;
    with_open_session(&dir, |session| {
        // A folder deleted meanwhile refuses the write, so no file outlives it.
        require_parent_dir(&session.index, &path)?;
        flush_pending_writes(session)?;
        session.dirty = true;
        let before = session.index.clone();
        let mut mutation = ChunkBlobMutation::default();
        let mut retired_acc: Option<RetiredFileChunks> = None;
        let mut buf = vec![0u8; VAULT_FS_MAX_INLINE_BYTES as usize];
        let mut offset = 0u64;
        let mut first = true;
        let streamed: Result<()> = (|| {
            loop {
                let n = reader.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                let piece = if first {
                    let (retired, piece) = write_logical_file(
                        store_dir(session),
                        &session.keys,
                        &mut session.index,
                        &path,
                        &buf[..n],
                    )?;
                    retired_acc = retired;
                    first = false;
                    piece
                } else {
                    write_logical_range(
                        store_dir(session),
                        &session.keys,
                        &mut session.index,
                        &path,
                        offset,
                        &buf[..n],
                    )?
                };
                mutation.merge(piece);
                offset += n as u64;
            }
            if first {
                let (retired, piece) = write_logical_file(
                    store_dir(session),
                    &session.keys,
                    &mut session.index,
                    &path,
                    b"",
                )?;
                retired_acc = retired;
                mutation.merge(piece);
            }
            Ok(())
        })();
        let outcome = match streamed {
            Ok(()) => commit_mutation(session, before, mutation, retired_acc)
                .map(|_| session.tree_revision),
            Err(error) => {
                session.index = before;
                mutation.discard_created();
                Err(error)
            }
        };
        buf.zeroize();
        outcome
    })
}

/// Stream an OS file into the open vault without pulling bytes through JSON-RPC.
///
/// The source must be an absolute regular file (no symlink). The opened path
/// is canonicalized, and ciphertext under this vault's `store/` is refused so
/// a directory symlink cannot re-encrypt our own store.
/// The file lands under `base_name` made portable ([`portable_name`]) in
/// `parent_ui`, or the first free name there, which the answer gives (see
/// [`import_in_call`]). Runs as the job `job_id`: a stop fails the next read,
/// and the file never enters the index. A file that cannot be opened or read
/// is `ImportSourceUnreadable`, unless `source_folder`, the folder it came
/// from (the chosen folder, or the folder a chosen file sits in), no longer
/// answers either: then the batch's source is gone (`ImportSourceGone`).
pub fn fs_import_from_os_path(
    root: &DataFolder,
    vault_id: &str,
    parent_ui: &str,
    base_name: &str,
    os_path: &Path,
    source_folder: &Path,
    job_id: &str,
) -> Result<ImportedFile> {
    Job::run(job_id, JobKind::FileImport, Some(vault_id), |job| {
        let imported = (|| {
            let dir = require_open(root, vault_id)?;
            let parent = logical(parent_ui)?;
            let name = portable_name(base_name);
            import_in_call(&dir, job, || {
                let os_path = &crate::host_fs::exact_path(os_path);
                let (path, size_hint) = validate_import_os_path(root, vault_id, os_path)?;
                let (mut source, before) = open_import_source(&path)?;
                let mut file = job.progress_reader(&mut source);
                let written = write_import(&dir, &parent, &name, &mut file, size_hint, |error| {
                    reject_unreadable(&path, super::os_import::read_reason(&error))
                });
                let mut written = written?;
                written.changed = before.changed(source.metadata());
                Ok(written)
            })
        })();
        match imported {
            Err(UprivError::ImportSourceUnreadable { reason, .. })
                if super::os_import::source_gone(source_folder, reason) =>
            {
                Err(UprivError::ImportSourceGone)
            }
            Err(error @ UprivError::ImportSourceUnreadable { .. }) => Err(error),
            other => job.import_write(other),
        }
    })
}

/// A link swapped in after the path was checked is refused on every system,
/// including a Windows reparse point.
fn open_import_source(path: &Path) -> Result<(File, super::os_import::SourceStamp)> {
    super::os_import::open_to_copy(path).map_err(|reason| reject_unreadable(path, reason))
}

fn reject_unreadable(path: &Path, reason: ImportBlockReason) -> UprivError {
    UprivError::ImportSourceUnreadable {
        path: path.to_path_buf(),
        reason,
    }
}

/// Real path of `path`, after directory symlinks. Fail closed when the OS
/// cannot resolve it.
fn canonical_file(path: &Path) -> Result<PathBuf> {
    crate::host_fs::canonicalize(path)
        .map_err(|error| reject_unreadable(path, super::os_import::read_reason(&error)))
}

fn validate_import_os_path(
    root: &DataFolder,
    vault_id: &str,
    os_path: &Path,
) -> Result<(PathBuf, u64)> {
    if !os_path.is_absolute() {
        return Err(reject_unreadable(os_path, ImportBlockReason::Unreadable));
    }
    let meta = crate::host_fs::symlink_metadata(os_path)
        .map_err(|error| reject_unreadable(os_path, super::os_import::read_reason(&error)))?;
    if meta.file_type().is_symlink() {
        return Err(reject_unreadable(os_path, ImportBlockReason::Link));
    }
    if !meta.host_is_file() {
        let reason = if meta.host_is_dir() {
            ImportBlockReason::Unreadable
        } else {
            ImportBlockReason::Special
        };
        return Err(reject_unreadable(os_path, reason));
    }
    let canonical = canonical_file(os_path)?;
    if let Ok(store) = root.vault_store_dir(vault_id) {
        if store.host_exists() {
            let store = canonical_file(&store)
                .map_err(|_| reject_unreadable(os_path, ImportBlockReason::Unreadable))?;
            if canonical.starts_with(&store) {
                return Err(reject_unreadable(os_path, ImportBlockReason::Unreadable));
            }
        }
    }
    Ok((canonical, meta.len()))
}

/// Resize the file at `ui_path` and seal the index. The file manager ends a
/// large save with it, at the size it wrote in parts ([`fs_write_range`]), so
/// that save is sealed before it returns. The unlocked folder resizes through
/// [`fs_set_len`], which waits for the next seal.
pub fn fs_truncate(root: &DataFolder, vault_id: &str, ui_path: &str, size: u64) -> Result<u64> {
    let dir = require_open(root, vault_id)?;
    let path = logical(ui_path)?;
    with_open_session(&dir, |session| {
        // Same as a range write: the stored layout is the one being cut.
        if is_root_layout(&path) {
            session.pending_layout = None;
        }
        flush_pending_writes(session)?;
        session.dirty = true;
        let before = session.index.clone();
        let truncated = truncate_logical_file(
            store_dir(session),
            &session.keys,
            &mut session.index,
            &path,
            size,
        );
        let mutation = noting_unreadable(session, truncated)?;
        commit_mutation(session, before, mutation, None)?;
        Ok(session.tree_revision)
    })
}

/// Resize the file at `ui_path` through the unlocked folder: a truncate, an
/// open that empties the file, or a Windows end-of-file change. Like a range
/// write into the file ([`fs_write_range`]), a growth's zeros land in its blob
/// now and the index waits for the next seal; the same size changes nothing.
/// A blob that a cut to zero drops is listed as released at once: the seal
/// that flushes takes it out, unless the file was written again under its id
/// first ([`VaultIndex::take_released`]).
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
pub fn fs_set_len(root: &DataFolder, vault_id: &str, ui_path: &str, size: u64) -> Result<u64> {
    let dir = require_open(root, vault_id)?;
    let path = logical(ui_path)?;
    require_user_visible_logical(&path)?;
    with_open_session(&dir, |session| {
        flush_pending_path(session, &path)?;
        let old_size = file_size(&session.index, &path)?;
        if size == old_size {
            return Ok(session.tree_revision);
        }
        let truncated = truncate_logical_file(
            store_dir(session),
            &session.keys,
            &mut session.index,
            &path,
            size,
        );
        let mutation = noting_unreadable(session, truncated)?;
        session.index.list_released(mutation.superseded_entries());
        defer_write(session, &mutation, size.saturating_sub(old_size))?;
        Ok(session.tree_revision)
    })
}

/// The size of the file at `path`. A folder or a missing path is an error.
fn file_size(index: &VaultIndex, path: &str) -> Result<u64> {
    let node = index
        .find(path)
        .ok_or_else(|| UprivError::VaultPathNotFound(path.into()))?;
    node.as_file()
        .map(|(_, size, _)| size)
        .ok_or_else(|| UprivError::VaultStoreInvalid {
            path: PathBuf::from(path),
            detail: "logical path is a directory".into(),
        })
}

/// Create the folder `ui_path` through the unlocked folder, staged for the
/// next seal ([`defer_tree_change`]). The file manager's "New folder" is
/// [`fs_create_folder`], which seals.
pub fn fs_mkdir(root: &DataFolder, vault_id: &str, ui_path: &str) -> Result<u64> {
    let dir = require_open(root, vault_id)?;
    let path = logical(ui_path)?;
    require_user_visible_logical(&path)?;
    with_open_session(&dir, |session| {
        // Refuses a taken path, a bad name, or a missing parent before it
        // changes the index.
        mkdir_logical(&mut session.index, &path)?;
        defer_tree_change(session);
        Ok(session.tree_revision)
    })
}

/// Create an empty file under `base_name` made portable ([`portable_name`])
/// in `parent_ui`, or the first free name there, and seal the index: the
/// file manager's New file, and a file an import writes in parts after it.
/// Answers the path it took and the tree revision.
pub fn fs_create_file(
    root: &DataFolder,
    vault_id: &str,
    parent_ui: &str,
    base_name: &str,
) -> Result<(String, u64)> {
    let dir = require_open(root, vault_id)?;
    let parent = logical(parent_ui)?;
    let base_name = portable_name(base_name);
    with_open_session(&dir, |session| {
        let path = join_name(
            &parent,
            &unique_file_name(&session.index, &parent, &base_name),
        );
        require_user_visible_logical(&path)?;
        // A folder deleted meanwhile refuses the file, as a folder create does.
        require_parent_dir(&session.index, &path)?;
        flush_pending_writes(session)?;
        session.dirty = true;
        let before = session.index.clone();
        let (_retired, mutation) = write_logical_file(
            store_dir(session),
            &session.keys,
            &mut session.index,
            &path,
            b"",
        )?;
        commit_mutation(session, before, mutation, None)?;
        Ok((to_ui_path(&path), session.tree_revision))
    })
}

/// Create the empty file `parent/name` exactly, through the unlocked folder,
/// staged for the next seal ([`defer_tree_change`]). The file manager's
/// "New file" is [`fs_create_file`], which picks a free name and seals.
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
pub fn fs_create_named_file(
    root: &DataFolder,
    vault_id: &str,
    parent_ui: &str,
    name: &str,
) -> Result<(String, u64)> {
    let dir = require_open(root, vault_id)?;
    let parent = logical(parent_ui)?;
    let path = child_logical_path(&parent, name)?;
    require_user_visible_logical(&path)?;
    with_open_session(&dir, |session| {
        if session.index.find(&path).is_some() {
            return Err(UprivError::VaultPathExists(path));
        }
        // A folder deleted meanwhile refuses the file, so no file outlives it.
        require_parent_dir(&session.index, &path)?;
        // An empty file has no blob, so only the index changes, and nothing
        // fails after it does.
        write_logical_file(
            store_dir(session),
            &session.keys,
            &mut session.index,
            &path,
            b"",
        )?;
        defer_tree_change(session);
        Ok((to_ui_path(&path), session.tree_revision))
    })
}

pub fn fs_create_folder(
    root: &DataFolder,
    vault_id: &str,
    parent_ui: &str,
    base_name: &str,
) -> Result<(String, u64)> {
    let dir = require_open(root, vault_id)?;
    let parent = logical(parent_ui)?;
    with_open_session(&dir, |session| {
        let name = unique_folder_name(&session.index, &parent, base_name);
        let path = if parent.is_empty() {
            name
        } else {
            format!("{parent}/{name}")
        };
        require_user_visible_logical(&path)?;
        flush_pending_writes(session)?;
        session.dirty = true;
        let before = session.index.clone();
        mkdir_logical(&mut session.index, &path)?;
        commit_or_restore(session, before)?;
        Ok((to_ui_path(&path), session.tree_revision))
    })
}

/// The folder an import writes into for `name` in `parent_ui`: `name` made
/// portable ([`portable_name`]). The folder of that name is reused; a file,
/// or one of Upriv's names, there takes the folder to the first free number
/// (`Photos_2`); a missing folder is staged with the import (see
/// [`stage_imports`]). Answers the folder's path and the tree revision.
pub fn fs_ensure_folder(
    root: &DataFolder,
    vault_id: &str,
    parent_ui: &str,
    name: &str,
) -> Result<(String, u64)> {
    let dir = require_open(root, vault_id)?;
    let parent = logical(parent_ui)?;
    let name = portable_name(name);
    with_open_session(&dir, |session| {
        let index = &session.index;
        let leaf = first_free(&name, true, |candidate| {
            let path = join_name(&parent, candidate);
            is_upriv_name(&path) || index.find(&path).is_some_and(|node| !node.is_dir())
        });
        let path = child_logical_path(&parent, &leaf)?;
        require_user_visible_logical(&path)?;
        if session.index.find(&path).is_some() {
            return Ok((to_ui_path(&path), session.tree_revision));
        }
        // Fails before it touches the index, or adds this one folder.
        let created = ensure_folder(&mut session.index, &parent, &leaf)?;
        stage_imports(session, 1);
        // A failed seal keeps the batch for its timer, which retries and logs.
        let _ = seal_due_wave(session);
        Ok((to_ui_path(&created), session.tree_revision))
    })
}

/// What a delete of an open vault's files did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FsDeleted {
    /// The tree revision after it.
    pub revision: u64,
    /// The person's Stop ended its overwrite: what that had not reached was
    /// removed as it was.
    pub stopped: bool,
}

/// Run `work`, a delete that answers the tree revision, as the file
/// manager's delete `job_id` ([`JobKind::FileDelete`]), whose Stop ends the
/// overwrite of what the delete let go of; with no id, as a mount's delete,
/// which nobody stops. A close of the vault told to hurry ends the overwrite
/// of either.
fn as_file_delete(
    job_id: Option<&str>,
    vault_id: &str,
    work: impl FnOnce(&Job) -> Result<u64>,
) -> Result<FsDeleted> {
    let delete = |job: &Job| -> Result<FsDeleted> {
        let revision = work(job)?;
        Ok(FsDeleted {
            revision,
            stopped: job.ends_as_stopped(),
        })
    };
    match job_id {
        Some(id) => Job::run(id, JobKind::FileDelete, Some(vault_id), delete),
        None => delete(&Job::untracked()),
    }
}

/// The files and folders of `ui_paths` as logical paths, each a path a person
/// may change: never the root or a reserved path. A path under another one
/// of the list goes with that folder, so each is named once, in order.
fn top_most_changes(ui_paths: &[String]) -> Result<Vec<String>> {
    let mut paths = Vec::with_capacity(ui_paths.len());
    for ui_path in ui_paths {
        let path = logical(ui_path)?;
        if path.is_empty() {
            return Err(UprivError::VaultStoreInvalid {
                path: std::path::PathBuf::from("/"),
                detail: "cannot change the vault's top folder".into(),
            });
        }
        require_user_visible_logical(&path)?;
        paths.push(path);
    }
    if paths.is_empty() {
        return Err(UprivError::VaultStoreInvalid {
            path: std::path::PathBuf::from("/"),
            detail: "no path given".into(),
        });
    }
    let under_another = |path: &str| {
        paths
            .iter()
            .any(|other| path.starts_with(other.as_str()) && path[other.len()..].starts_with('/'))
    };
    let mut top = Vec::with_capacity(paths.len());
    for path in &paths {
        if !under_another(path) && !top.contains(path) {
            top.push(path.clone());
        }
    }
    Ok(top)
}

/// Discard in-RAM sequential write buffers for `path` (or any file under
/// `path` when it is a folder) before deleting it from the index.
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
fn discard_pending_tree(session: &mut OpenSession, path: &str) {
    if session.pending_writes.is_empty() {
        return;
    }
    let prefix = format!("{path}/");
    let ids: Vec<String> = session
        .index
        .nodes()
        .iter()
        .filter(|node| node.path == path || node.path.starts_with(&prefix))
        .filter_map(|node| node.as_file().map(|(id, _, _)| id.to_string()))
        .collect();
    for id in ids {
        session.pending_writes.discard_file(&id);
    }
}

/// Delete the files and folders at `ui_paths` of the open vault `vault_id`
/// in one seal, as the job `job_id` when the file manager names one
/// ([`as_file_delete`]). A path already gone is skipped; when every path is,
/// the answer is [`UprivError::VaultPathNotFound`]. The delete is sealed
/// first; then what it let go of leaves the disk by the vault's Overwriting
/// setting.
pub fn fs_delete(
    root: &DataFolder,
    vault_id: &str,
    ui_paths: &[String],
    job_id: Option<&str>,
) -> Result<FsDeleted> {
    let dir = require_open(root, vault_id)?;
    let paths = top_most_changes(ui_paths)?;
    as_file_delete(job_id, vault_id, |job| {
        with_open_session(&dir, |session| {
            let present: Vec<&String> = paths
                .iter()
                .filter(|path| session.index.find(path).is_some())
                .collect();
            if present.is_empty() {
                return Err(UprivError::VaultPathNotFound(paths[0].clone()));
            }
            flush_pending_writes(session)?;
            session.dirty = true;
            let before = session.index.clone();
            let mut retired = Vec::new();
            for path in present {
                match delete_logical_path(&mut session.index, path) {
                    Ok(dropped) => retired.extend(dropped),
                    Err(error) => {
                        session.index = before;
                        return Err(error);
                    }
                }
            }
            commit_releasing(session, before, retired, job)?;
            Ok(session.tree_revision)
        })
    })
}

/// Delete one file or folder through the unlocked folder, staged for the next
/// seal ([`defer_tree_change`]). Its retired blobs are listed as released and
/// taken out once the batch seals, so OS file-manager deletes of many items
/// seal once per batch rather than once per file.
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
pub fn fs_unlink(root: &DataFolder, vault_id: &str, ui_path: &str) -> Result<u64> {
    let dir = require_open(root, vault_id)?;
    let path = logical(ui_path)?;
    if path.is_empty() {
        return Err(UprivError::VaultStoreInvalid {
            path: std::path::PathBuf::from("/"),
            detail: "cannot change the vault's top folder".into(),
        });
    }
    require_user_visible_logical(&path)?;
    with_open_session(&dir, |session| {
        if session.index.find(&path).is_none() {
            return Err(UprivError::VaultPathNotFound(path));
        }
        discard_pending_tree(session, &path);
        let retired = delete_logical_path(&mut session.index, &path)?;
        drop_retired_buffers_and_staging(session, &retired);
        session.index.list_released(released(retired));
        defer_tree_change(session);
        Ok(session.tree_revision)
    })
}

/// Remove an empty folder through the unlocked folder, staged for the next
/// seal ([`defer_tree_change`]).
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
pub fn fs_rmdir(root: &DataFolder, vault_id: &str, ui_path: &str) -> Result<u64> {
    let dir = require_open(root, vault_id)?;
    let path = logical(ui_path)?;
    if path.is_empty() {
        return Err(UprivError::VaultStoreInvalid {
            path: std::path::PathBuf::from("/"),
            detail: "cannot delete the vault's top folder".into(),
        });
    }
    require_user_visible_logical(&path)?;
    with_open_session(&dir, |session| {
        delete_empty_directory(&mut session.index, &path)?;
        defer_tree_change(session);
        Ok(session.tree_revision)
    })
}

pub fn fs_rename(
    root: &DataFolder,
    vault_id: &str,
    ui_path: &str,
    new_name: &str,
) -> Result<(String, u64)> {
    let dir = require_open(root, vault_id)?;
    let path = logical(ui_path)?;
    require_user_visible_logical(&path)?;
    require_user_visible_logical(new_name)?;
    with_open_session(&dir, |session| {
        flush_pending_writes(session)?;
        session.dirty = true;
        let before = session.index.clone();
        let next = rename_logical_path(&mut session.index, &path, new_name)?;
        commit_or_restore(session, before)?;
        Ok((to_ui_path(&next), session.tree_revision))
    })
}

/// Where a file or folder a move took went, as UI paths.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct FsMoved {
    pub from: String,
    pub to: String,
}

/// Move the files and folders at `from_ui` into the folder `to_folder_ui`
/// in one seal. A path under another one of the list moves with that folder.
/// Every item is placed before anything is sealed, and the first that cannot
/// go (gone, the target inside it, its name taken there) refuses the whole
/// move, so the tree stays as it was. Answers each top-most item's new path,
/// in order (the same path when it already was in that folder).
pub fn fs_move(
    root: &DataFolder,
    vault_id: &str,
    from_ui: &[String],
    to_folder_ui: &str,
) -> Result<(Vec<FsMoved>, u64)> {
    let dir = require_open(root, vault_id)?;
    let from = top_most_changes(from_ui)?;
    let to_folder = logical(to_folder_ui)?;
    with_open_session(&dir, |session| {
        flush_pending_writes(session)?;
        let before = session.index.clone();
        let mut moved = Vec::with_capacity(from.len());
        for path in &from {
            match move_logical_path(&mut session.index, path, &to_folder) {
                Ok(next) => moved.push(FsMoved {
                    from: to_ui_path(path),
                    to: to_ui_path(&next),
                }),
                Err(error) => {
                    session.index = before;
                    return Err(error);
                }
            }
        }
        session.dirty = true;
        commit_or_restore(session, before)?;
        Ok((moved, session.tree_revision))
    })
}

#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
pub fn fs_relocate(
    root: &DataFolder,
    vault_id: &str,
    from_ui: &str,
    to_folder_ui: &str,
    new_name: &str,
    replace_existing: bool,
) -> Result<(String, u64)> {
    let dir = require_open(root, vault_id)?;
    let from = logical(from_ui)?;
    let to_folder = logical(to_folder_ui)?;
    require_user_visible_logical(&from)?;
    require_user_visible_logical(new_name)?;
    with_open_session(&dir, |session| {
        flush_pending_writes(session)?;
        session.dirty = true;
        let before = session.index.clone();
        let relocated = if replace_existing {
            relocate_replacing(&mut session.index, &from, &to_folder, new_name)
        } else {
            relocate_logical_path(&mut session.index, &from, &to_folder, new_name)
                .map(|next| (next, Vec::new()))
        };
        let (next, retired) = match relocated {
            Ok(value) => value,
            Err(error) => {
                session.index = before;
                return Err(error);
            }
        };
        commit_releasing(session, before, retired, &Job::untracked())?;
        Ok((to_ui_path(&next), session.tree_revision))
    })
}

/// A folder file encrypted into a new blob of this vault, not yet named in
/// the index. Dropping it deletes the blob.
pub(super) struct SealedFile {
    file_id: String,
    /// `None` for an empty file, which has no blob.
    prepared: Option<PreparedImport>,
}

/// Encrypt `reader` into a new blob without holding the session lock. The
/// blob is flushed with the next index seal, like a range write.
pub(super) fn seal_reader(
    dir: &Path,
    reader: &mut (impl Read + ?Sized),
    size_hint: u64,
    map_read: impl FnOnce(std::io::Error) -> UprivError,
) -> Result<SealedFile> {
    let keys = with_open_session(dir, |session| Ok(ImportKeys::of(session)))?;
    let file_id = uuid::Uuid::new_v4().to_string();
    let store = dir.join(crate::paths::STORE_DIR_NAME);
    let prepared = seal_into_new_blob(&store, &keys, &file_id, reader, map_read, size_hint)?;
    Ok(SealedFile { file_id, prepared })
}

/// Name `sealed` at `path`, replacing a file there. The replaced blob is
/// listed as released, for whichever seal comes next: one of the file manager
/// can come before the sync's own.
pub(super) fn stage_sealed(
    session: &mut OpenSession,
    path: &str,
    mut sealed: SealedFile,
) -> Result<()> {
    let (size, chunks, mutation, sha256, filler_at) = match sealed.prepared.as_mut() {
        Some(prepared) => (
            prepared.size,
            std::mem::take(&mut prepared.chunks),
            std::mem::take(&mut prepared.mutation),
            prepared.sha256.take(),
            prepared.filler_at,
        ),
        None => {
            let empty = session
                .index
                .writes
                .track_digests
                .then(|| crate::store::sha256_hex(<sha2::Sha256 as sha2::Digest>::new()));
            (
                0,
                ChunkList::default(),
                ChunkBlobMutation::default(),
                empty,
                None,
            )
        }
    };
    match record_imported_file(
        &mut session.index,
        path,
        std::mem::take(&mut sealed.file_id),
        size,
        chunks,
        sha256,
        filler_at,
    ) {
        Ok(retired) => {
            session.staged_blobs.add(&mutation);
            session.index.list_released(released(retired));
            session.dirty = true;
            Ok(())
        }
        Err(error) => {
            mutation.discard_created();
            Err(error)
        }
    }
}

/// Add an empty folder. Its parent must already be a folder.
pub(super) fn stage_mkdir(session: &mut OpenSession, path: &str) -> Result<()> {
    mkdir_logical(&mut session.index, path)?;
    session.dirty = true;
    Ok(())
}

/// Drop `path` (and anything under it), its blobs listed as released.
pub(super) fn stage_delete(session: &mut OpenSession, path: &str) -> Result<()> {
    let retired = delete_logical_path(&mut session.index, path)?;
    session.index.list_released(released(retired));
    session.dirty = true;
    Ok(())
}

/// Drop one folder that holds nothing.
pub(super) fn stage_remove_empty_dir(session: &mut OpenSession, path: &str) -> Result<()> {
    delete_empty_directory(&mut session.index, path)?;
    session.dirty = true;
    Ok(())
}

/// Rename or move one file. No ciphertext is rewritten.
pub(super) fn stage_move(session: &mut OpenSession, from: &str, to: &str) -> Result<()> {
    let parent = crate::store::parent_logical(to).unwrap_or("");
    relocate_logical_path(&mut session.index, from, parent, file_name(to))?;
    session.dirty = true;
    Ok(())
}

/// Seal every staged change. The blobs it drops stay listed as released when
/// the seal fails: the tree in RAM keeps the change, so the next seal is the
/// one that drops them. The folder is not poked: these changes came from it.
pub(super) fn seal_staged_sync(session: &mut OpenSession) -> Result<()> {
    seal_index(session, &Job::untracked())?;
    Ok(())
}

/// Plaintext of `len` bytes of one store file, for the plaintext folder, which
/// keeps every file: missing or damaged parts read as zeros, so the copy keeps
/// its size and the person still finds it there, and the file is marked in the
/// vault. True when some of these bytes are such zeros.
pub(super) fn read_store_range(
    session: &mut OpenSession,
    path: &str,
    offset: u64,
    len: u64,
) -> Result<(Vec<u8>, bool)> {
    let (bytes, problem) = read_logical_range_keeping(
        &store_dir(session),
        &session.keys,
        &session.index,
        path,
        offset,
        len,
    )?;
    if let Some(problem) = problem {
        mark_file(session, path, Some(problem));
    }
    Ok((bytes, problem.is_some()))
}

/// Join a validated logical path (`notes/a.txt`, or `""` for the mount root)
/// onto an OS mount point. Rejects `.` / `..` / empty components.
pub(crate) fn join_logical_under_mount(mount: &Path, logical: &str) -> Result<PathBuf> {
    if logical.is_empty() {
        return Ok(mount.to_path_buf());
    }
    let mut out = mount.to_path_buf();
    for part in logical.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return Err(UprivError::VaultStoreInvalid {
                path: PathBuf::from(logical),
                detail: "invalid mount relative path".into(),
            });
        }
        out.push(part);
    }
    Ok(out)
}

/// A blob the vault keeps in its `unclaimed/` folder because no file of the
/// tree names it ([`crate::store::UnclaimedBlob`]), as the file manager lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnclaimedItem {
    /// Its name in `unclaimed/`: what put back and delete take.
    pub name: String,
    /// Bytes it takes on disk.
    pub size: u64,
    /// When the unlock found it unclaimed, in Unix epoch milliseconds.
    pub found_at: u64,
    /// The file it holds; `None` for a piece no index names.
    pub file: Option<UnclaimedFile>,
}

/// The file an unclaimed blob holds, as an index of this vault named it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnclaimedFile {
    /// Where it was, as a file manager path.
    pub path: String,
    pub size: u64,
    pub modified_at: u64,
    /// When the file the tree holds at that path was last changed; `None`
    /// when no file is there.
    pub current_modified_at: Option<u64>,
}

/// The unclaimed blobs of the open vault: files first, most recently changed
/// first, then pieces, largest first.
pub fn fs_unclaimed_list(root: &DataFolder, vault_id: &str) -> Result<Vec<UnclaimedItem>> {
    let dir = require_open(root, vault_id)?;
    with_open_session(&dir, |session| {
        let mut items: Vec<UnclaimedItem> = session
            .index
            .unclaimed
            .iter()
            .map(|unclaimed| UnclaimedItem {
                name: unclaimed.name.clone(),
                size: unclaimed.size,
                found_at: unclaimed.found_at,
                file: unclaimed.file.as_ref().and_then(|file| {
                    let (_, size, _) = file.as_file()?;
                    Some(UnclaimedFile {
                        path: to_ui_path(&file.path),
                        size,
                        modified_at: file.modified_at,
                        current_modified_at: session
                            .index
                            .find(&file.path)
                            .filter(|now| !now.is_dir())
                            .map(|now| now.modified_at),
                    })
                }),
            })
            .collect();
        items.sort_by(|a, b| match (&a.file, &b.file) {
            (Some(a), Some(b)) => b.modified_at.cmp(&a.modified_at),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => b.size.cmp(&a.size),
        });
        Ok(items)
    })
}

/// Put the unclaimed files `names` back into the tree and seal it. Each comes
/// back at its own path, or at a free name beside it when that path is taken.
/// Returns where each one is now, as file manager paths, and the tree
/// revision. A failed seal leaves every one unclaimed.
pub fn fs_unclaimed_put_back(
    root: &DataFolder,
    vault_id: &str,
    names: &[String],
) -> Result<(Vec<String>, u64)> {
    let dir = require_open(root, vault_id)?;
    with_open_session(&dir, |session| {
        // What the mounted folder took is in the tree the undo goes back to.
        flush_pending_writes(session)?;
        session.dirty = true;
        let before = session.index.clone();
        let put_back = match put_back_unclaimed(&store_dir(session), &mut session.index, names) {
            Ok(put_back) => put_back,
            Err(error) => {
                session.index = before;
                return Err(error);
            }
        };
        super::key_pass::update_put_back(session, &put_back);
        if let Err(error) = commit(session) {
            undo_put_back(&put_back);
            session.index = before;
            return Err(error);
        }
        // Only once the seal stands: an undo moves the blobs back into it.
        crate::store::remove_empty_unclaimed(&store_dir(session));
        let paths = put_back.iter().map(|one| to_ui_path(&one.path)).collect();
        Ok((paths, session.tree_revision))
    })
}

/// Delete the unclaimed blobs `names` for good, by the vault's Overwriting
/// mode as `vault_settings.toml` says now ([`super::release::delete_unclaimed`]), as
/// the job `job_id` when the file manager names one ([`as_file_delete`]).
pub fn fs_unclaimed_delete(
    root: &DataFolder,
    vault_id: &str,
    names: &[String],
    job_id: Option<&str>,
) -> Result<FsDeleted> {
    let dir = require_open(root, vault_id)?;
    as_file_delete(job_id, vault_id, |job| {
        with_open_session(&dir, |session| {
            let unclaimed = session.index.unclaimed.len();
            let deleted = super::release::delete_unclaimed(
                &session.anchor,
                &mut session.index,
                &session.keys,
                names,
                overwrite_mode(&session.vault_dir),
                job,
            );
            if session.index.unclaimed.len() != unclaimed {
                session.dirty = true;
                session.tree_revision = session.tree_revision.saturating_add(1);
            }
            deleted.map(|()| session.tree_revision)
        })
    })
}

/// Where a logical item is in the OS, for Show in unlocked folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OsFolder {
    /// In the plaintext folder of an open `plain_text` vault, or on the
    /// vault's mounted unlocked folder.
    Path(PathBuf),
    /// The unlocked folder attach still runs.
    Attaching,
    /// The vault has no unlocked folder now: the UI offers none.
    None,
}

/// [`OsFolder`] of a logical item of an open vault. Creates nothing, and
/// never extracts plaintext.
pub fn fs_os_path(root: &DataFolder, vault_id: &str, ui_path: &str) -> Result<OsFolder> {
    let dir = require_open(root, vault_id)?;
    let logical = logical(ui_path)?;
    with_open_session(&dir, |session| {
        if let Some(folder) = session.plain.as_ref().map(|plain| plain.folder()) {
            return join_logical_under_mount(folder, &logical).map(OsFolder::Path);
        }
        if let Some(mount) = session.mount.as_ref() {
            return join_logical_under_mount(mount.mount_point(), &logical).map(OsFolder::Path);
        }
        Ok(match &session.attach {
            AttachState::Running(_) => OsFolder::Attaching,
            AttachState::Idle => OsFolder::None,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::host_fs::HostFsQuery;
    use crate::store::open_store;
    use crate::test_support::{data_folder_with, open_vault_files, test_job_id, FAST_KDF};
    use crate::vault::{close_vault, create_vault, open_vault};

    #[test]
    fn a_preview_needs_room_for_itself_and_the_rest_of_the_system() {
        const MIB: u64 = 1024 * 1024;
        assert!(preview_fits(MIB, PreviewKind::Text, Some(68 * MIB)));
        assert!(!preview_fits(MIB, PreviewKind::Text, Some(68 * MIB - 1)));
        assert!(!preview_fits(MIB, PreviewKind::Image, Some(68 * MIB - 1)));
        assert!(!preview_fits(0, PreviewKind::Text, Some(63 * MIB)));
        assert!(!preview_fits(
            u64::MAX,
            PreviewKind::Text,
            Some(u64::MAX - 1)
        ));
    }

    #[test]
    fn a_pdf_preview_weighs_one_byte_of_ram_per_byte() {
        const MIB: u64 = 1024 * 1024;
        assert!(preview_fits(4 * MIB, PreviewKind::Pdf, Some(68 * MIB)));
        assert!(!preview_fits(4 * MIB, PreviewKind::Pdf, Some(68 * MIB - 1)));
        assert!(!preview_fits(4 * MIB, PreviewKind::Text, Some(68 * MIB)));
    }

    #[test]
    fn a_media_preview_needs_the_players_window_whatever_the_size() {
        const GIB: u64 = 1024 * 1024 * 1024;
        let needed = MEDIA_STREAM_RAM_BYTES + PREVIEW_RAM_SPARE;
        for size in [0, 1, 64 * GIB, u64::MAX] {
            assert!(
                preview_fits(size, PreviewKind::Media, Some(needed)),
                "{size}"
            );
            assert!(
                !preview_fits(size, PreviewKind::Media, Some(needed - 1)),
                "{size}"
            );
        }
    }

    #[test]
    fn a_preview_kind_reads_its_lowercase_name() {
        for (name, kind) in [
            ("text", PreviewKind::Text),
            ("image", PreviewKind::Image),
            ("pdf", PreviewKind::Pdf),
            ("media", PreviewKind::Media),
        ] {
            let read: PreviewKind = serde_json::from_value(serde_json::json!(name)).unwrap();
            assert_eq!(read, kind);
        }
        assert!(serde_json::from_value::<PreviewKind>(serde_json::json!("video")).is_err());
    }

    #[test]
    fn a_system_that_hides_free_ram_gets_the_read() {
        assert!(preview_fits(u64::MAX, PreviewKind::Pdf, None));
        assert!(preview_fits(u64::MAX, PreviewKind::Media, None));
    }

    #[test]
    fn a_preview_fit_names_the_size_and_a_stamp_that_follows_the_bytes() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/a.pdf", b"%PDF-1.7").unwrap();
        let first = fs_preview_fits(&root, "notes", "/a.pdf", PreviewKind::Pdf).unwrap();
        assert_eq!(first.size, 8);
        assert!(first.stamp.starts_with("sha256:"));
        let again = fs_preview_fits(&root, "notes", "/a.pdf", PreviewKind::Text).unwrap();
        assert_eq!(again.stamp, first.stamp, "same bytes, same stamp");

        fs_write_file(&root, "notes", "/a.pdf", b"%PDF-2.0").unwrap();
        let changed = fs_preview_fits(&root, "notes", "/a.pdf", PreviewKind::Pdf).unwrap();
        assert_eq!(changed.size, 8);
        assert_ne!(changed.stamp, first.stamp);

        fs_create_folder(&root, "notes", "/", "docs").unwrap();
        for path in ["/docs", "/gone.pdf"] {
            let none = fs_preview_fits(&root, "notes", path, PreviewKind::Pdf).unwrap();
            assert_eq!((none.size, none.stamp.as_str()), (0, ""), "{path}");
        }
        close_vault(&root, "notes").unwrap();
    }

    struct ByteAtATime<'a> {
        rest: &'a [u8],
    }

    impl std::io::Read for ByteAtATime<'_> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.rest.is_empty() || buf.is_empty() {
                return Ok(0);
            }
            buf[0] = self.rest[0];
            self.rest = &self.rest[1..];
            Ok(1)
        }
    }

    fn sample_settings(id: &str, name: &str) -> crate::settings::VaultSettings {
        toml::from_str(&format!(
            r#"
[vault]
id = "{id}"
display_name = "{name}"
order = 1
[storage]
mode = "encrypted"
"#
        ))
        .expect("settings")
    }

    #[test]
    fn missing_workspace_snapshot_reads_as_empty() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(fs_read_file(&root, "notes", "/.upriv-workspace.json")
            .unwrap()
            .is_empty());
        assert!(
            fs_read_range(&root, "notes", "/.upriv-workspace.json", 0, 64)
                .unwrap()
                .is_empty()
        );
        let missing = fs_read_file(&root, "notes", "/gone.txt").unwrap_err();
        assert!(matches!(missing, UprivError::VaultPathNotFound(_)));
        fs_write_file(
            &root,
            "notes",
            "/.upriv-workspace.json",
            b"{\"format_version\":1}\n",
        )
        .unwrap();
        let got = fs_read_file(&root, "notes", "/.upriv-workspace.json").unwrap();
        assert_eq!(got, b"{\"format_version\":1}\n");
        close_vault(&root, "notes").unwrap();
    }

    fn root_file_names(tree: &FileTreeNode) -> Vec<String> {
        tree.children
            .iter()
            .flatten()
            .map(|child| child.name.clone())
            .collect()
    }

    #[test]
    fn scratch_create_seals_welcome_readme_and_layout() {
        let (_tmp, root) = data_folder_with(&[]);
        let readme = "# Welcome-note-plaintext\n";
        let workspace = "{\"format_version\":1,\"open_tabs\":[\"/README.md\"]}\n";
        crate::vault::create::create_vault_with_welcome(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
            Some(crate::vault::VaultWelcome { readme, workspace }),
            crate::vault::create::NewVault::Complete,
        )
        .unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        for entry in walkdir_files(&vault_dir) {
            let bytes = crate::host_fs::read(&entry).unwrap_or_default();
            assert!(
                !bytes
                    .windows(b"Welcome-note-plaintext".len())
                    .any(|w| w == b"Welcome-note-plaintext"),
                "plaintext leaked at {}",
                entry.display()
            );
        }
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let tree = fs_full_tree(&root, "notes").unwrap();
        assert_eq!(root_file_names(&tree), vec!["README.md".to_string()]);
        assert_eq!(
            fs_read_file(&root, "notes", "/README.md").unwrap(),
            readme.as_bytes()
        );
        assert_eq!(
            fs_read_file(&root, "notes", "/.upriv-workspace.json").unwrap(),
            workspace.as_bytes()
        );
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn plain_create_has_no_welcome_readme() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let tree = fs_full_tree(&root, "notes").unwrap();
        assert!(root_file_names(&tree).is_empty());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_listing_holds_one_snapshot_with_the_session_revision() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        fs_mkdir(&root, "notes", "/docs").unwrap();
        fs_write_file(&root, "notes", "/docs/a.md", b"hi").unwrap();
        let listed = fs_list(
            &root,
            "notes",
            &["/".into(), "/docs".into(), "/gone".into()],
        )
        .unwrap();
        assert_eq!(listed.revision, fs_tree_revision(&root, "notes").unwrap());
        assert_eq!(listed.problems, 0);
        let names = |at: usize| -> Vec<String> {
            listed.folders[at]
                .children
                .iter()
                .flatten()
                .map(|entry| entry.name.clone())
                .collect()
        };
        assert_eq!(listed.folders[0].name, "Notes");
        assert_eq!(names(0), ["docs"]);
        assert_eq!(names(1), ["a.md"]);
        assert!(listed.folders[2].children.is_none());
        let stat = fs_stat(&root, "notes", &["/docs/a.md".into(), "/gone".into()]).unwrap();
        assert_eq!(stat.entries[0].node_type, Some("file"));
        assert_eq!(stat.entries[1].node_type, None);
        let found = fs_search(&root, "notes", "A.M").unwrap();
        assert!(!found.truncated);
        assert_eq!(found.tree.children.as_ref().unwrap()[0].name, "docs");
        assert!(fs_problems(&root, "notes").unwrap().files.is_empty());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn oversized_welcome_is_refused_before_the_folder_exists() {
        let (_tmp, root) = data_folder_with(&[]);
        let readme = "x".repeat(crate::vault::WELCOME_FILE_MAX_BYTES + 1);
        let err = crate::vault::create::create_vault_with_welcome(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
            Some(crate::vault::VaultWelcome {
                readme: &readme,
                workspace: "{}",
            }),
            crate::vault::create::NewVault::Complete,
        )
        .unwrap_err();
        assert!(matches!(err, UprivError::VaultFileTooLarge { .. }));
        assert!(!root.vault_dir("notes").unwrap().host_exists());
    }

    #[test]
    fn write_is_durable_before_close() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        fs_write_file(&root, "notes", "/hello.txt", b"hello-from-session").unwrap();
        let store = root.vault_store_dir("notes").unwrap();
        let data_dir = store.join("data");
        assert!(
            crate::host_fs::read_dir(&data_dir).unwrap().count() >= 1,
            "ciphertext must land before close"
        );
        // No plaintext next to store/.
        let vault_dir = root.vault_dir("notes").unwrap();
        for entry in walkdir_files(&vault_dir) {
            let bytes = crate::host_fs::read(&entry).unwrap_or_default();
            assert!(
                !bytes
                    .windows(b"hello-from-session".len())
                    .any(|w| w == b"hello-from-session"),
                "plaintext leaked at {}",
                entry.display()
            );
        }
        close_vault(&root, "notes").unwrap();
        let opened = open_store(&store, b"pass-word-ok").unwrap();
        let got = crate::store::read_logical_file(&store, &opened.keys, &opened.index, "hello.txt")
            .unwrap();
        assert_eq!(got, b"hello-from-session");
    }

    fn walkdir_files(root: &std::path::Path) -> Vec<std::path::PathBuf> {
        let mut out = Vec::new();
        fn rec(path: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            let Ok(entries) = crate::host_fs::read_dir(path) else {
                return;
            };
            for entry in entries.flatten() {
                let p = entry.path();
                if p.host_is_dir() {
                    rec(&p, out);
                } else {
                    out.push(p);
                }
            }
        }
        rec(root, &mut out);
        out
    }

    #[test]
    fn a_named_create_takes_its_exact_name_and_the_next_seal_names_it() {
        let (_tmp, root) = open_notes();
        let (created, _) = fs_create_named_file(&root, "notes", "/", "exact.txt").unwrap();
        assert_eq!(created, "/exact.txt");
        assert!(!sealed_has(&root, "exact.txt"));
        let err = fs_create_named_file(&root, "notes", "/", "exact.txt").unwrap_err();
        assert!(matches!(err, UprivError::VaultPathExists(_)));

        // The file manager's create takes the next free name and seals, the
        // staged file with it.
        let unique = fs_create_file(&root, "notes", "/", "exact.txt").unwrap();
        assert_eq!(unique.0, "/exact_2.txt");
        assert!(sealed_has(&root, "exact.txt"));
        assert_eq!(pending_batch(&root), None);

        fs_mkdir(&root, "notes", "/inbox").unwrap();
        let moved =
            fs_relocate(&root, "notes", "/exact.txt", "/inbox", "renamed.txt", false).unwrap();
        assert_eq!(moved.0, "/inbox/renamed.txt");
        assert!(sealed_has(&root, "inbox/renamed.txt"), "a move seals");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_file_and_a_folder_made_through_the_folder_show_at_once_and_wait_for_the_seal() {
        let (_tmp, root) = open_notes();
        let sealed_revision = fs_tree_revision(&root, "notes").unwrap();
        let after_mkdir = fs_mkdir(&root, "notes", "/inbox").unwrap();
        let (_, after_create) = fs_create_named_file(&root, "notes", "/inbox", "a.txt").unwrap();
        assert!(after_mkdir > sealed_revision && after_create > after_mkdir);

        let listed = fs_list(&root, "notes", &["/inbox".into()]).unwrap();
        let children = listed.folders[0].children.as_ref().expect("a folder");
        assert!(children.iter().any(|entry| entry.name == "a.txt"));
        assert!(!sealed_has(&root, "inbox"));
        assert!(!sealed_has(&root, "inbox/a.txt"));
        assert!(pending_batch(&root).is_some());

        fs_flush(&root, "notes").unwrap();
        assert!(sealed_has(&root, "inbox"));
        assert!(sealed_has(&root, "inbox/a.txt"));
        assert_eq!(pending_batch(&root), None);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_refused_mkdir_or_create_through_the_folder_stages_nothing() {
        let (_tmp, root) = open_notes();
        fs_create_folder(&root, "notes", "/", "docs").unwrap();
        assert!(matches!(
            fs_mkdir(&root, "notes", "/docs").unwrap_err(),
            UprivError::VaultPathExists(_)
        ));
        assert!(fs_mkdir(&root, "notes", "/missing/inner").is_err());
        assert!(fs_mkdir(&root, "notes", "/docs/.upriv-workspace.json").is_err());
        assert!(fs_create_named_file(&root, "notes", "/", "docs").is_err());
        assert!(fs_create_named_file(&root, "notes", "/missing", "a.txt").is_err());
        assert_eq!(pending_batch(&root), None);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_folder_deleted_meanwhile_refuses_a_file_from_the_folder() {
        let (_tmp, root) = open_notes();
        fs_create_folder(&root, "notes", "/", "docs").unwrap();
        fs_write_file(&root, "notes", "/docs/kept.txt", b"kept").unwrap();
        // A program still in the folder, after the file manager deleted it.
        fs_delete(&root, "notes", &["/docs".into()], None).unwrap();
        assert!(matches!(
            fs_create_named_file(&root, "notes", "/docs", "x.txt").unwrap_err(),
            UprivError::VaultPathNotFound(_)
        ));
        for resize in [fs_set_len, fs_truncate] {
            assert!(matches!(
                resize(&root, "notes", "/docs/kept.txt", 2).unwrap_err(),
                UprivError::VaultPathNotFound(_)
            ));
        }
        with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            assert_eq!(session.index.check_tree(), Ok(()));
            Ok(())
        })
        .unwrap();
        close_vault(&root, "notes").unwrap();
        // The tree a later unlock reads keeps its rules.
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn the_close_seals_what_the_folder_made() {
        let (_tmp, root) = open_notes();
        fs_mkdir(&root, "notes", "/inbox").unwrap();
        fs_create_named_file(&root, "notes", "/inbox", "empty.txt").unwrap();
        fs_create_named_file(&root, "notes", "/", "note.txt").unwrap();
        fs_write_range(&root, "notes", "/note.txt", 0, b"kept by the close").unwrap();
        assert!(pending_batch(&root).is_some());
        close_vault(&root, "notes").unwrap();

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(
            fs_read_file(&root, "notes", "/note.txt").unwrap(),
            b"kept by the close"
        );
        assert!(fs_read_file(&root, "notes", "/inbox/empty.txt")
            .unwrap()
            .is_empty());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_crash_before_the_seal_drops_a_new_file_and_sets_its_blob_aside_unnamed() {
        let (_tmp, root) = open_notes();
        fs_create_named_file(&root, "notes", "/", "lost.txt").unwrap();
        fs_write_range(&root, "notes", "/lost.txt", 0, b"written, never sealed").unwrap();
        let dir = root.vault_dir("notes").unwrap();
        assert!(
            crate::session::abandon_session(&dir),
            "the process dies before any seal"
        );

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(matches!(
            fs_read_file(&root, "notes", "/lost.txt").unwrap_err(),
            UprivError::VaultPathNotFound(_)
        ));
        let unclaimed = fs_unclaimed_list(&root, "notes").unwrap();
        assert_eq!(unclaimed.len(), 1, "its blob is unclaimed");
        assert!(
            unclaimed[0].file.is_none(),
            "no record names it before a seal"
        );
        close_vault(&root, "notes").unwrap();
    }

    /// A save that answers an error is undone for good, and one that answers
    /// well stays, whichever of the two index writes the disk refused. The
    /// change is a new version of one file and the delete of another.
    #[cfg(unix)]
    #[test]
    fn a_crash_after_a_refused_index_write_keeps_what_the_save_answered() {
        for through in 0..2 {
            let (_tmp, root) = open_notes();
            fs_write_file(&root, "notes", "/a.txt", b"generation-one").unwrap();
            fs_write_file(&root, "notes", "/b.txt", b"kept").unwrap();
            crate::paths::write_aside(true);
            crate::paths::fail_aside_place_after(through);
            let saved = fs_write_file(&root, "notes", "/a.txt", b"generation-two").is_ok();
            crate::paths::fail_aside_place_after(through);
            let deleted = fs_delete(&root, "notes", &ui(&["/b.txt"]), None).is_ok();
            crate::paths::write_aside(false);
            assert_eq!((saved, deleted), (through == 1, through == 1));
            assert!(crate::session::abandon_session(
                &root.vault_dir("notes").unwrap()
            ));

            open_vault(&root, "notes", b"pass-word-ok").unwrap();
            let kept: &[u8] = if saved {
                b"generation-two"
            } else {
                b"generation-one"
            };
            assert_eq!(fs_read_file(&root, "notes", "/a.txt").unwrap(), kept);
            assert_eq!(fs_read_file(&root, "notes", "/b.txt").is_err(), deleted);
            assert!(fs_unclaimed_list(&root, "notes").unwrap().is_empty());
            close_vault(&root, "notes").unwrap();
        }
    }

    #[test]
    fn a_file_copied_in_and_closed_is_one_batch_the_timer_seals() {
        let (_tmp, root) = open_notes();
        fs_create_named_file(&root, "notes", "/", "copied.txt").unwrap();
        let batch = pending_batch(&root).expect("the create waits");
        fs_write_range(&root, "notes", "/copied.txt", 0, b"through the folder").unwrap();
        // The program closes the file: the folder calls nothing.
        assert_eq!(pending_batch(&root), Some(batch));
        assert!(!sealed_has(&root, "copied.txt"));

        // The create scheduled its seal for the test window; bring it forward.
        let dir = root.vault_dir("notes").unwrap();
        schedule_deferred_seal(dir, batch, Instant::now() + Duration::from_millis(100));
        let deadline = Instant::now() + Duration::from_secs(10);
        while pending_batch(&root).is_some() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(pending_batch(&root), None, "the timer sealed the batch");
        assert_eq!(sealed_bytes(&root, "copied.txt"), b"through the folder");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_resize_through_the_folder_waits_for_the_next_seal() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/a.bin", b"0123456789").unwrap();
        let sealed_revision = fs_tree_revision(&root, "notes").unwrap();

        assert_eq!(
            fs_set_len(&root, "notes", "/a.bin", 10).unwrap(),
            sealed_revision
        );
        assert_eq!(pending_batch(&root), None, "the same size changes nothing");

        fs_set_len(&root, "notes", "/a.bin", 4).unwrap();
        assert_eq!(fs_read_file(&root, "notes", "/a.bin").unwrap(), b"0123");
        fs_set_len(&root, "notes", "/a.bin", 8).unwrap();
        assert_eq!(
            fs_read_file(&root, "notes", "/a.bin").unwrap(),
            b"0123\0\0\0\0"
        );
        assert_eq!(sealed_bytes(&root, "a.bin"), b"0123456789");
        assert!(pending_batch(&root).is_some());

        fs_flush(&root, "notes").unwrap();
        assert_eq!(sealed_bytes(&root, "a.bin"), b"0123\0\0\0\0");
        assert_eq!(pending_batch(&root), None);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_file_cut_to_zero_and_written_again_keeps_its_blob() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/log.txt", b"the first version of the log").unwrap();
        let blob = blob_of(&root, "log.txt");
        // An open that empties the file, then the program's new content.
        fs_set_len(&root, "notes", "/log.txt", 0).unwrap();
        fs_write_range(&root, "notes", "/log.txt", 0, b"second").unwrap();
        assert_eq!(
            blob_of(&root, "log.txt"),
            blob,
            "written again under its id"
        );

        fs_flush(&root, "notes").unwrap();
        assert!(blob.host_exists(), "a file with data still names it");
        assert_eq!(sealed_bytes(&root, "log.txt"), b"second");
        close_vault(&root, "notes").unwrap();

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(fs_read_file(&root, "notes", "/log.txt").unwrap(), b"second");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_file_cut_to_zero_lets_its_blob_go_at_the_seal() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/gone.txt", b"to be emptied").unwrap();
        let blob = blob_of(&root, "gone.txt");
        fs_set_len(&root, "notes", "/gone.txt", 0).unwrap();
        assert!(blob.host_exists(), "the sealed index still names it");
        assert_eq!(sealed_bytes(&root, "gone.txt"), b"to be emptied");

        fs_flush(&root, "notes").unwrap();
        assert!(!blob.host_exists(), "the seal that flushed took it out");
        assert!(sealed_bytes(&root, "gone.txt").is_empty());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_resize_through_the_folder_needs_a_file() {
        let (_tmp, root) = open_notes();
        fs_create_folder(&root, "notes", "/", "docs").unwrap();
        assert!(matches!(
            fs_set_len(&root, "notes", "/missing.txt", 0).unwrap_err(),
            UprivError::VaultPathNotFound(_)
        ));
        assert!(matches!(
            fs_set_len(&root, "notes", "/docs", 0).unwrap_err(),
            UprivError::VaultStoreInvalid { .. }
        ));
        assert!(fs_set_len(&root, "notes", "/.upriv-workspace.json", 0).is_err());
        assert_eq!(pending_batch(&root), None);
        close_vault(&root, "notes").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn an_import_flushes_data_once_for_each_shard_folder_of_the_session() {
        let (_tmp, root) = open_notes();
        let data = root
            .vault_store_dir("notes")
            .unwrap()
            .join(crate::store::DATA_DIR_NAME);
        let files = names("s", 300);
        crate::paths::take_name_flushes();
        import_files(&root, &files);
        let flushes = crate::paths::take_name_flushes();

        let shards: HashSet<PathBuf> = files
            .iter()
            .map(|name| blob_of(&root, name).parent().unwrap().to_path_buf())
            .collect();
        let data_flushes = flushes.iter().filter(|folder| **folder == data).count();
        assert_eq!(data_flushes, shards.len(), "once for each shard folder");
        assert!(data_flushes < files.len());
        assert_eq!(
            flushes.len() - data_flushes,
            files.len(),
            "each new blob's shard folder is flushed"
        );
        fs_seal_staged_imports(&root, "notes").unwrap();
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn the_file_managers_truncate_seals_its_save() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/big.bin", b"generation-one").unwrap();
        // A large save writes its parts, then sets the size it wrote.
        fs_write_range(&root, "notes", "/big.bin", 0, b"generation-two").unwrap();
        assert!(pending_batch(&root).is_some());
        fs_truncate(&root, "notes", "/big.bin", 14).unwrap();
        assert_eq!(pending_batch(&root), None);
        assert_eq!(sealed_bytes(&root, "big.bin"), b"generation-two");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_folder_created_beside_a_taken_name_takes_the_next_number_after_an_underscore() {
        let (_tmp, root) = open_notes();
        let create = |name: &str| fs_create_folder(&root, "notes", "/", name).unwrap().0;
        assert_eq!(create("inbox"), "/inbox");
        assert_eq!(create("inbox"), "/inbox_2");
        assert_eq!(create("inbox"), "/inbox_3");
        assert_eq!(create("v1.0"), "/v1.0");
        assert_eq!(create("v1.0"), "/v1.0_2");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn write_from_reader_accepts_what_no_whole_write_takes() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let size = (VAULT_FS_TEXT_MAX_BYTES as usize) + 64;
        let data = vec![0x5Au8; size];
        fs_write_from_reader(&root, "notes", "/big.bin", &mut data.as_slice()).unwrap();
        fs_write_file(&root, "notes", "/text.txt", &data[64..]).unwrap();
        for path in ["/text.txt", "/new.txt"] {
            let whole = fs_write_file(&root, "notes", path, &data).unwrap_err();
            assert!(matches!(whole, UprivError::VaultFileTooLarge { .. }));
        }
        let store = root.vault_store_dir("notes").unwrap();
        crate::session::with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            let got =
                crate::store::read_logical_file(&store, &session.keys, &session.index, "big.bin")
                    .unwrap();
            assert_eq!(got, data);
            Ok(())
        })
        .unwrap();
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn write_from_reader_restores_index_when_a_later_read_fails() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        fs_write_file(&root, "notes", "/notes.txt", b"generation-one").unwrap();

        struct FailAfterFirst {
            first: &'static [u8],
            sent: bool,
        }
        impl Read for FailAfterFirst {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if !self.sent {
                    self.sent = true;
                    let n = self.first.len().min(buf.len());
                    buf[..n].copy_from_slice(&self.first[..n]);
                    return Ok(n);
                }
                Err(std::io::Error::other("injected read failure"))
            }
        }

        let err = fs_write_from_reader(
            &root,
            "notes",
            "/notes.txt",
            &mut FailAfterFirst {
                first: b"generation-two",
                sent: false,
            },
        )
        .unwrap_err();
        assert!(matches!(err, UprivError::Io(_)));
        let got = fs_read_file(&root, "notes", "/notes.txt").unwrap();
        assert_eq!(got, b"generation-one");
        close_vault(&root, "notes").unwrap();
        let store = root.vault_store_dir("notes").unwrap();
        let opened = open_store(&store, b"pass-word-ok").unwrap();
        let durable =
            crate::store::read_logical_file(&store, &opened.keys, &opened.index, "notes.txt")
                .unwrap();
        assert_eq!(durable, b"generation-one");
    }

    fn open_notes() -> (tempfile::TempDir, DataFolder) {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        (tmp, root)
    }

    /// What a crash now would keep: the file as the sealed index on disk names
    /// it, read with the session keys so no unlock runs.
    fn sealed_bytes(root: &DataFolder, path: &str) -> Vec<u8> {
        with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            let store = store_dir(session);
            let sealed = crate::store::open_index_under(&store, &session.keys)?;
            read_logical_file(&store, &session.keys, &sealed, path)
        })
        .unwrap()
    }

    fn pending_batch(root: &DataFolder) -> Option<u64> {
        with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            Ok(session.deferred.as_ref().map(|pending| pending.batch))
        })
        .unwrap()
    }

    /// Whether the sealed index on disk names `path`: what a crash now keeps.
    fn sealed_has(root: &DataFolder, path: &str) -> bool {
        with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            let sealed = crate::store::open_index_under(&store_dir(session), &session.keys)?;
            Ok(sealed.find(path).is_some())
        })
        .unwrap()
    }

    fn ui(paths: &[&str]) -> Vec<String> {
        paths.iter().map(|path| path.to_string()).collect()
    }

    #[test]
    fn a_delete_of_several_paths_is_one_seal_and_takes_a_nested_path_once() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/a.txt", b"a").unwrap();
        fs_create_folder(&root, "notes", "/", "docs").unwrap();
        fs_write_file(&root, "notes", "/docs/b.txt", b"b").unwrap();
        fs_write_file(&root, "notes", "/c.txt", b"c").unwrap();
        let before = saves(&root);

        fs_delete(
            &root,
            "notes",
            &ui(&["/a.txt", "/docs/b.txt", "/docs"]),
            None,
        )
        .unwrap();
        assert_eq!(saves(&root), before + 1);
        for gone in ["a.txt", "docs", "docs/b.txt"] {
            assert!(!sealed_has(&root, gone), "{gone} stays");
        }
        assert!(sealed_has(&root, "c.txt"));
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_delete_skips_a_gone_path_and_refuses_when_every_path_is_gone() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/a.txt", b"a").unwrap();
        fs_delete(&root, "notes", &ui(&["/gone.txt", "/a.txt"]), None).unwrap();
        assert!(!sealed_has(&root, "a.txt"));
        let before = saves(&root);
        let err = fs_delete(&root, "notes", &ui(&["/gone.txt", "/a.txt"]), None).unwrap_err();
        assert!(matches!(err, UprivError::VaultPathNotFound(_)));
        assert_eq!(saves(&root), before, "nothing sealed");
        assert!(fs_delete(&root, "notes", &ui(&["/"]), None).is_err());
        assert!(fs_delete(&root, "notes", &[], None).is_err());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_move_of_several_paths_is_one_seal_and_answers_where_each_went() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/a.txt", b"a").unwrap();
        fs_create_folder(&root, "notes", "/", "docs").unwrap();
        fs_write_file(&root, "notes", "/docs/b.txt", b"b").unwrap();
        fs_create_folder(&root, "notes", "/", "shelf").unwrap();
        let before = saves(&root);

        let (moved, _) = fs_move(
            &root,
            "notes",
            &ui(&["/a.txt", "/docs", "/docs/b.txt"]),
            "/shelf",
        )
        .unwrap();
        assert_eq!(saves(&root), before + 1);
        assert_eq!(
            moved,
            vec![
                FsMoved {
                    from: "/a.txt".into(),
                    to: "/shelf/a.txt".into()
                },
                FsMoved {
                    from: "/docs".into(),
                    to: "/shelf/docs".into()
                },
            ]
        );
        assert!(sealed_has(&root, "shelf/docs/b.txt"));
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_move_with_one_name_taken_or_a_folder_into_itself_changes_nothing() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/a.txt", b"a").unwrap();
        fs_write_file(&root, "notes", "/b.txt", b"b").unwrap();
        fs_create_folder(&root, "notes", "/", "shelf").unwrap();
        fs_write_file(&root, "notes", "/shelf/b.txt", b"taken").unwrap();
        let before = saves(&root);
        let revision = fs_tree_revision(&root, "notes").unwrap();

        let err = fs_move(&root, "notes", &ui(&["/a.txt", "/b.txt"]), "/shelf").unwrap_err();
        assert!(matches!(err, UprivError::VaultPathExists(_)));
        let err = fs_move(&root, "notes", &ui(&["/a.txt", "/shelf"]), "/shelf").unwrap_err();
        assert!(matches!(err, UprivError::VaultStoreInvalid { .. }));
        assert_eq!(saves(&root), before);
        assert_eq!(fs_tree_revision(&root, "notes").unwrap(), revision);
        with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            assert!(
                session.index.find("a.txt").is_some(),
                "the first item stays"
            );
            assert!(session.index.find("shelf/a.txt").is_none());
            Ok(())
        })
        .unwrap();
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_range_write_waits_for_flush_and_a_crash_keeps_the_sealed_bytes() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/notes.txt", b"generation-one").unwrap();
        let sealed_revision = fs_tree_revision(&root, "notes").unwrap();

        let revision = fs_write_range(&root, "notes", "/notes.txt", 0, b"generation-two").unwrap();
        assert_eq!(revision, sealed_revision, "nothing was sealed");
        assert_eq!(
            fs_read_file(&root, "notes", "/notes.txt").unwrap(),
            b"generation-two"
        );
        assert_eq!(sealed_bytes(&root, "notes.txt"), b"generation-one");
        assert!(pending_batch(&root).is_some());

        assert!(fs_flush(&root, "notes").unwrap() > sealed_revision);
        assert_eq!(sealed_bytes(&root, "notes.txt"), b"generation-two");
        assert_eq!(pending_batch(&root), None);
        // Nothing pending: no seal, so the revision stays.
        let flushed = fs_tree_revision(&root, "notes").unwrap();
        assert_eq!(fs_flush(&root, "notes").unwrap(), flushed);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn unsealed_rewrites_never_reuse_space_the_sealed_index_names() {
        let (_tmp, root) = open_notes();
        // Three chunks, the last one partial.
        let original: Vec<u8> = (0..600 * 1024).map(|i| (i % 251) as u8).collect();
        fs_write_file(&root, "notes", "/big.bin", &original).unwrap();
        let mut expected = original.clone();
        // Each rewrite of chunk 0 abandons a span the sealed index still names.
        for round in 0..6u8 {
            let patch = vec![round; 1000];
            fs_write_range(&root, "notes", "/big.bin", 10, &patch).unwrap();
            expected[10..1010].copy_from_slice(&patch);
            assert_eq!(sealed_bytes(&root, "big.bin"), original, "round {round}");
        }
        let tail = vec![0xEE; 300 * 1024];
        fs_write_range(&root, "notes", "/big.bin", 500 * 1024, &tail).unwrap();
        expected.truncate(500 * 1024);
        expected.extend_from_slice(&tail);
        assert_eq!(sealed_bytes(&root, "big.bin"), original);
        assert_eq!(
            fs_read_range(&root, "notes", "/big.bin", 0, expected.len() as u64).unwrap(),
            expected
        );

        fs_flush(&root, "notes").unwrap();
        assert_eq!(sealed_bytes(&root, "big.bin"), expected);

        // After the seal the older spans are free again, and these rewrites may
        // land in them. The bytes the new seal names stay intact.
        let sealed = expected.clone();
        for round in 0..6u8 {
            let patch = vec![0x80 | round; 2000];
            fs_write_range(&root, "notes", "/big.bin", 300 * 1024, &patch).unwrap();
            expected[300 * 1024..300 * 1024 + 2000].copy_from_slice(&patch);
            assert_eq!(sealed_bytes(&root, "big.bin"), sealed, "round {round}");
        }
        fs_flush(&root, "notes").unwrap();
        assert_eq!(sealed_bytes(&root, "big.bin"), expected);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_range_write_that_creates_a_file_seals_at_once() {
        let (_tmp, root) = open_notes();
        let before = fs_tree_revision(&root, "notes").unwrap();
        let revision = fs_write_range(&root, "notes", "/fresh.txt", 0, b"fresh").unwrap();
        assert!(revision > before);
        assert_eq!(sealed_bytes(&root, "fresh.txt"), b"fresh");
        assert_eq!(pending_batch(&root), None);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn any_committed_change_seals_the_pending_range_writes() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/notes.txt", b"generation-one").unwrap();
        fs_write_range(&root, "notes", "/notes.txt", 0, b"generation-two").unwrap();
        fs_create_folder(&root, "notes", "/", "inbox").unwrap();
        assert_eq!(sealed_bytes(&root, "notes.txt"), b"generation-two");
        assert_eq!(pending_batch(&root), None);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn close_seals_the_pending_range_writes() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/notes.txt", b"generation-one").unwrap();
        fs_write_range(&root, "notes", "/notes.txt", 0, b"generation-two").unwrap();
        close_vault(&root, "notes").unwrap();
        let store = root.vault_store_dir("notes").unwrap();
        let opened = open_store(&store, b"pass-word-ok").unwrap();
        let durable = read_logical_file(&store, &opened.keys, &opened.index, "notes.txt").unwrap();
        assert_eq!(durable, b"generation-two");
    }

    /// The size the newest record of `path`'s blob gives, read the way a
    /// rebuild reads it.
    fn recorded_size(root: &DataFolder, path: &str) -> u64 {
        with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            let (file_id, _, _) = session.index.find(path).unwrap().as_file().unwrap();
            let blob = crate::store::blob_path(store_dir(session), file_id)?;
            let record =
                crate::store::read_record(&blob, file_id, &session.keys, true).expect("a record");
            Ok(record.node.as_file().unwrap().1)
        })
        .unwrap()
    }

    #[test]
    fn a_seal_records_the_blobs_it_makes_and_the_close_records_the_rest() {
        let (_tmp, root) = open_notes();
        let chunk = crate::store::CHUNK_SIZE as usize;
        fs_write_file(&root, "notes", "/untouched.txt", b"as written").unwrap();
        fs_write_file(&root, "notes", "/rewritten.txt", b"generation-one").unwrap();
        fs_write_file(&root, "notes", "/appended.bin", &vec![1u8; chunk]).unwrap();
        // Grown with zeros past the size a close packs, so the chunks a later
        // cut drops stay as they are.
        fs_write_file(&root, "notes", "/trimmed.bin", b"").unwrap();
        fs_truncate(&root, "notes", "/trimmed.bin", 36 * chunk as u64).unwrap();
        assert_eq!(recorded_size(&root, "appended.bin"), chunk as u64);

        // Range writes and a cut: each blob keeps the record its first seal
        // wrote until the close.
        fs_write_range(&root, "notes", "/rewritten.txt", 0, b"generation-two").unwrap();
        fs_write_range(&root, "notes", "/appended.bin", chunk as u64, b"tail").unwrap();
        fs_truncate(&root, "notes", "/trimmed.bin", 34 * chunk as u64).unwrap();
        fs_flush(&root, "notes").unwrap();
        assert_eq!(recorded_size(&root, "appended.bin"), chunk as u64);
        assert_eq!(recorded_size(&root, "trimmed.bin"), 36 * chunk as u64);
        close_vault(&root, "notes").unwrap();
        assert!(every_file_ends_with_its_record(&root) >= 4);
    }

    /// Check that the newest record of every file of the closed vault
    /// describes it as its index does; returns how many files were checked.
    fn every_file_ends_with_its_record(root: &DataFolder) -> usize {
        let store = root.vault_store_dir("notes").unwrap();
        let opened = open_store(&store, b"pass-word-ok").unwrap();
        let mut files = 0;
        for node in opened.index.nodes() {
            let Some((file_id, size, _)) = node.as_file() else {
                continue;
            };
            if size == 0 {
                continue;
            }
            files += 1;
            let blob = crate::store::blob_path(&store, file_id).unwrap();
            let record = crate::store::read_record(&blob, file_id, &opened.keys, false)
                .unwrap_or_else(|| panic!("{} ends with its record", node.path));
            assert_eq!(record.node.kind, node.kind, "{}", node.path);
            assert_eq!(record.node.path, node.path);
            assert!(record.save <= opened.index.saves);
        }
        files
    }

    #[test]
    fn every_import_leaves_each_file_with_its_record() {
        let (tmp, root) = open_notes();
        // A wave of staged files, as a files zip, a `.7z`, or a folder imports them.
        for index in 0..3 {
            let body = format!("staged {index}");
            fs_write_staged(
                &root,
                "notes",
                &format!("/s{index}.txt"),
                &mut body.as_bytes(),
                body.len() as u64,
            )
            .unwrap();
        }
        fs_seal_staged_imports(&root, "notes").unwrap();
        // One file the file manager takes from the system.
        let source = tmp.path().join("from-the-system.txt");
        crate::host_fs::write(&source, b"picked in the file manager").unwrap();
        fs_import_from_os_path(
            &root,
            "notes",
            "/",
            "picked.txt",
            &source,
            tmp.path(),
            &test_job_id(),
        )
        .unwrap();
        fs_flush(&root, "notes").unwrap();
        close_vault(&root, "notes").unwrap();
        assert!(every_file_ends_with_its_record(&root) >= 4);
    }

    const LAYOUT: &str = "/.upriv-workspace.json";

    fn sealed_index_file(root: &DataFolder) -> Vec<u8> {
        let store = root.vault_store_dir("notes").unwrap();
        crate::host_fs::read(
            store
                .join(crate::store::INDEX_DIR_NAME)
                .join(crate::store::INDEX_FILE_NAME),
        )
        .unwrap()
    }

    fn blob_count(root: &DataFolder) -> usize {
        fn count(dir: &Path) -> usize {
            crate::host_fs::read_dir(dir)
                .unwrap()
                .map(|entry| {
                    let path = entry.unwrap().path();
                    if path.host_is_dir() {
                        count(&path)
                    } else {
                        1
                    }
                })
                .sum()
        }
        count(
            &root
                .vault_store_dir("notes")
                .unwrap()
                .join(crate::store::DATA_DIR_NAME),
        )
    }

    #[test]
    fn a_layout_write_waits_in_ram_until_the_next_seal() {
        let (_tmp, root) = open_notes();
        let layout = b"{\"format_version\":1,\"open_tabs\":[\"/notes.txt\"]}\n";
        let revision = fs_tree_revision(&root, "notes").unwrap();
        let index = sealed_index_file(&root);

        assert_eq!(
            fs_write_file(&root, "notes", LAYOUT, layout).unwrap(),
            revision
        );
        assert_eq!(
            sealed_index_file(&root),
            index,
            "a layout write seals nothing"
        );
        assert_eq!(fs_read_file(&root, "notes", LAYOUT).unwrap(), layout);
        assert_eq!(
            fs_read_range(&root, "notes", LAYOUT, 2, 6).unwrap(),
            &layout[2..8]
        );
        assert!(fs_read_range(&root, "notes", LAYOUT, 4096, 8)
            .unwrap()
            .is_empty());

        fs_create_folder(&root, "notes", "/", "inbox").unwrap();
        assert_eq!(sealed_bytes(&root, ".upriv-workspace.json"), layout);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_sealed_layout_replaces_the_previous_blob() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", LAYOUT, b"first").unwrap();
        fs_create_folder(&root, "notes", "/", "inbox").unwrap();
        let blobs = blob_count(&root);

        fs_write_file(&root, "notes", LAYOUT, b"second").unwrap();
        fs_create_folder(&root, "notes", "/", "outbox").unwrap();
        assert_eq!(sealed_bytes(&root, ".upriv-workspace.json"), b"second");
        assert_eq!(
            blob_count(&root),
            blobs,
            "the first layout's blob is removed"
        );
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn close_seals_the_held_layout() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", LAYOUT, b"first").unwrap();
        fs_create_folder(&root, "notes", "/", "inbox").unwrap();
        assert_eq!(sealed_bytes(&root, ".upriv-workspace.json"), b"first");
        fs_write_file(&root, "notes", LAYOUT, b"second").unwrap();
        close_vault(&root, "notes").unwrap();

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(fs_read_file(&root, "notes", LAYOUT).unwrap(), b"second");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_range_write_of_the_layout_drops_the_held_copy() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", LAYOUT, b"stored").unwrap();
        fs_create_folder(&root, "notes", "/", "inbox").unwrap();
        assert_eq!(sealed_bytes(&root, ".upriv-workspace.json"), b"stored");
        fs_write_file(&root, "notes", LAYOUT, b"held").unwrap();

        fs_write_range(&root, "notes", LAYOUT, 0, b"ranged").unwrap();
        assert_eq!(fs_read_file(&root, "notes", LAYOUT).unwrap(), b"ranged");
        close_vault(&root, "notes").unwrap();

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(fs_read_file(&root, "notes", LAYOUT).unwrap(), b"ranged");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_full_batch_seals_without_a_flush() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/notes.txt", b"generation-one").unwrap();
        fs_write_range(&root, "notes", "/notes.txt", 0, b"g").unwrap();
        with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            session.deferred.as_mut().unwrap().bytes = DEFERRED_SEAL_BYTES - 1;
            Ok(())
        })
        .unwrap();
        fs_write_range(&root, "notes", "/notes.txt", 1, b"E").unwrap();
        assert_eq!(pending_batch(&root), None);
        assert_eq!(sealed_bytes(&root, "notes.txt"), b"gEneration-one");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_timer_seals_only_the_batch_it_was_started_for() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/notes.txt", b"generation-one").unwrap();
        fs_write_range(&root, "notes", "/notes.txt", 0, b"generation-two").unwrap();
        let batch = pending_batch(&root).unwrap();
        let dir = root.vault_dir("notes").unwrap();

        assert_eq!(
            seal_deferred_batch(&dir, batch + 1_000, true),
            DeferredTimer::Done
        );
        assert_eq!(pending_batch(&root), Some(batch));
        assert_eq!(sealed_bytes(&root, "notes.txt"), b"generation-one");

        assert_eq!(seal_deferred_batch(&dir, batch, true), DeferredTimer::Done);
        assert_eq!(pending_batch(&root), None);
        assert_eq!(sealed_bytes(&root, "notes.txt"), b"generation-two");

        close_vault(&root, "notes").unwrap();
        assert_eq!(seal_deferred_batch(&dir, batch, true), DeferredTimer::Done);
    }

    #[test]
    fn the_timer_seals_a_batch_nothing_else_sealed() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/notes.txt", b"generation-one").unwrap();
        fs_write_range(&root, "notes", "/notes.txt", 0, b"generation-two").unwrap();
        let batch = pending_batch(&root).unwrap();
        // The write scheduled its seal for the test window; bring it forward.
        let dir = root.vault_dir("notes").unwrap();
        schedule_deferred_seal(dir, batch, Instant::now() + Duration::from_millis(100));
        let deadline = Instant::now() + Duration::from_secs(10);
        while pending_batch(&root).is_some() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(pending_batch(&root), None, "the timer sealed the batch");
        assert_eq!(sealed_bytes(&root, "notes.txt"), b"generation-two");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_vault_keeps_one_timed_seal_for_its_newest_batch() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("not-open");
        let at = Instant::now() + DEFERRED_SEAL_AFTER;
        schedule_deferred_seal(dir.clone(), 7, at);
        schedule_deferred_seal(dir.clone(), 8, at);
        let batches: Vec<u64> = deferred_timers()
            .due
            .iter()
            .filter(|due| due.dir == dir)
            .map(|due| due.batch)
            .collect();
        assert_eq!(batches, vec![8]);
        // A vault that is not open has nothing to seal: the timer just ends.
        assert_eq!(seal_deferred_batch(&dir, 8, true), DeferredTimer::Done);
    }

    /// Write timings on this machine. Needs about 400 MiB free in the temp dir:
    /// `cargo test --release -p upriv-core --lib write_cost_report -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn write_cost_report() {
        let (_tmp, root) = open_notes();
        fs_mkdir(&root, "notes", "/small").unwrap();
        for i in 0..2000 {
            let path = format!("/small/{i}.txt");
            fs_write_file(&root, "notes", &path, &[b'x'; 1024]).unwrap();
        }
        let piece: Vec<u8> = (0..128 * 1024).map(|i| (i % 251) as u8).collect();
        let pieces = 512u64;
        let write_all = |path: &str, flush_each: bool| {
            fs_write_range(&root, "notes", path, 0, &piece).unwrap();
            let started = Instant::now();
            for i in 1..pieces {
                let offset = i * piece.len() as u64;
                fs_write_range(&root, "notes", path, offset, &piece).unwrap();
                if flush_each {
                    fs_flush(&root, "notes").unwrap();
                }
            }
            fs_flush(&root, "notes").unwrap();
            started.elapsed()
        };
        let batched = write_all("/batched.bin", false);
        let sealed_each = write_all("/sealed-each.bin", true);
        eprintln!("64 MiB in 128 KiB writes, 2000 files: {batched:?} batched");
        eprintln!("same with a seal after every write: {sealed_each:?}");
        close_vault(&root, "notes").unwrap();
    }

    /// How many seals the open vault's index has had.
    fn saves(root: &DataFolder) -> u64 {
        with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            Ok(session.index.saves)
        })
        .unwrap()
    }

    /// The size of the sealed primary index file, in KiB.
    fn index_kib(root: &DataFolder) -> u64 {
        let index = root
            .vault_store_dir("notes")
            .unwrap()
            .join(crate::store::INDEX_DIR_NAME)
            .join(crate::store::INDEX_FILE_NAME);
        crate::host_fs::metadata(&index).unwrap().len() / 1024
    }

    /// The timer's pace outside tests ([`DEFERRED_SEAL_AFTER`]), which the
    /// reports keep themselves, since tests wait longer.
    const REPORT_SEAL_PACE: Duration = Duration::from_secs(2);

    /// Files copied through the unlocked folder on this machine: each one is
    /// made, written with 1 KiB, and closed as `cp` does (the close calls
    /// nothing), with a seal each time [`REPORT_SEAL_PACE`] has passed since
    /// the batch's first change, as the timer seals, and one at the end, as
    /// an `fsync` does. Prints the time, how much of it went to seals, the
    /// seals, and the index size for each count. Needs about 200 MiB free in
    /// the temp dir; `TMPDIR=/dev/shm` times it in RAM:
    /// `cargo test --release -p upriv-core --lib folder_copy_cost_report -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn folder_copy_cost_report() {
        let body = [b'x'; 1024];
        for files in [1_000u64, 2_000, 4_000, 20_000] {
            let (_tmp, root) = open_notes();
            let first = saves(&root);
            let mut sealing = Duration::ZERO;
            let mut seal = || {
                let started = Instant::now();
                fs_flush(&root, "notes").unwrap();
                sealing += started.elapsed();
            };
            let started = Instant::now();
            let mut batch_started: Option<Instant> = None;
            for name in names("f", files) {
                fs_create_named_file(&root, "notes", "/", &name).unwrap();
                fs_write_range(&root, "notes", &format!("/{name}"), 0, &body).unwrap();
                let batch = *batch_started.get_or_insert_with(Instant::now);
                if batch.elapsed() >= REPORT_SEAL_PACE {
                    seal();
                    batch_started = None;
                }
            }
            seal();
            let elapsed = started.elapsed();
            let seals = saves(&root) - first;
            let index_kib = index_kib(&root);
            eprintln!(
                "{files} files through the folder: {elapsed:.1?}, {sealing:.1?} of it sealing, \
                 {seals} seals, index {index_kib} KiB"
            );
            close_vault(&root, "notes").unwrap();
        }
    }

    /// Deletes and renames through the unlocked folder on this machine: N
    /// files of 1 KiB are made and sealed once, then each one is renamed (one
    /// seal each), then each one is deleted (one seal each, and the take-out
    /// of its blob by the vault's Overwriting setting). Prints the time and
    /// the seals of each. In RAM (`TMPDIR=/dev/shm`) the seals cost little,
    /// so what is left is the tree's own work per call. Needs about 100 MiB
    /// free in the temp dir:
    /// `cargo test --release -p upriv-core --lib folder_delete_cost_report -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn folder_delete_cost_report() {
        let body = [b'x'; 1024];
        for files in [1_000u64, 2_000, 4_000] {
            let (_tmp, root) = open_notes();
            let names = names("f", files);
            for name in &names {
                fs_create_named_file(&root, "notes", "/", name).unwrap();
                fs_write_range(&root, "notes", &format!("/{name}"), 0, &body).unwrap();
            }
            fs_flush(&root, "notes").unwrap();

            let first = saves(&root);
            let started = Instant::now();
            for name in &names {
                let from = format!("/{name}");
                fs_relocate(&root, "notes", &from, "/", &format!("r{name}"), false).unwrap();
            }
            let renamed = started.elapsed();
            let rename_seals = saves(&root) - first;

            let first = saves(&root);
            let started = Instant::now();
            for name in &names {
                fs_delete(&root, "notes", &[format!("/r{name}")], None).unwrap();
            }
            let deleted = started.elapsed();
            let delete_seals = saves(&root) - first;
            eprintln!(
                "{files} files through the folder: renamed in {renamed:.1?} \
                 ({rename_seals} seals), deleted in {deleted:.1?} ({delete_seals} seals)"
            );
            close_vault(&root, "notes").unwrap();
        }
    }

    /// Import timings on this machine: small files with paced seals, then
    /// with a seal every wave; then a folder import of small files and one of
    /// 1 MiB files, one file at a time and with `import_slots()` workers, each
    /// run twice. Set `UPRIV_IMPORT_REPORT_FILES` for another count than
    /// 10 000 in the first part. Needs about 400 MiB free in the temp dir:
    /// `cargo test --release -p upriv-core --lib import_cost_report -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn import_cost_report() {
        use crate::vault::os_import::{ingest_planned, plan_os_path, ChosenName};
        let files = std::env::var("UPRIV_IMPORT_REPORT_FILES")
            .ok()
            .and_then(|count| count.parse().ok())
            .unwrap_or(10_000u64);
        for paced in [true, false] {
            let (_tmp, root) = open_notes();
            let first = saves(&root);
            let started = Instant::now();
            for name in names("f", files) {
                if !paced {
                    pace_seals(&root, None);
                }
                import_files(&root, &[name]);
            }
            fs_seal_staged_imports(&root, "notes").unwrap();
            let elapsed = started.elapsed();
            let seals = saves(&root) - first;
            let index_kib = index_kib(&root);
            let how = if paced { "paced" } else { "a seal every wave" };
            eprintln!("{files} files, {how}: {elapsed:.1?}, {seals} seals, index {index_kib} KiB");
            close_vault(&root, "notes").unwrap();
        }

        let slots = crate::vault::import_slots::import_slots();
        for (count, size) in [(3_000u64, 16usize), (200, 1024 * 1024)] {
            let source = tempfile::TempDir::new().unwrap();
            let body: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
            for name in names("f", count) {
                crate::host_fs::write(source.path().join(name), &body).unwrap();
            }
            let planned = plan_os_path(source.path(), ChosenName::Dropped).unwrap();
            for workers in [1, slots] {
                for _ in 0..2 {
                    // Its close writes no backup, which the report would not time.
                    let (_tmp, root) = data_folder_with(&[]);
                    let settings = crate::test_support::quiet_settings("notes", "Notes");
                    create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
                    open_vault(&root, "notes", b"pass-word-ok").unwrap();
                    let started = Instant::now();
                    ingest_planned(&root, "notes", &planned, workers, &Job::untracked()).unwrap();
                    let elapsed = started.elapsed();
                    eprintln!("{count} files of {size} bytes, {workers} at once: {elapsed:.1?}");
                    close_vault(&root, "notes").unwrap();
                }
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_flush_keeps_the_batch_for_the_next_flush() {
        use std::os::unix::fs::PermissionsExt;

        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/notes.txt", b"generation-one").unwrap();
        fs_write_range(&root, "notes", "/notes.txt", 0, b"generation-two").unwrap();
        let store = root.vault_store_dir("notes").unwrap();
        let index_dir = store.join(crate::store::INDEX_DIR_NAME);
        let restore = crate::host_fs::metadata(&index_dir).unwrap().permissions();
        let mut locked = restore.clone();
        locked.set_mode(0o555);
        crate::host_fs::set_permissions(&index_dir, locked).unwrap();
        let flushed = fs_flush(&root, "notes");
        crate::host_fs::set_permissions(&index_dir, restore).unwrap();
        if flushed.is_ok() {
            // Running as root: the lock did not apply.
            close_vault(&root, "notes").unwrap();
            return;
        }
        assert_eq!(
            fs_read_file(&root, "notes", "/notes.txt").unwrap(),
            b"generation-two"
        );
        assert_eq!(sealed_bytes(&root, "notes.txt"), b"generation-one");
        assert!(pending_batch(&root).is_some());

        fs_flush(&root, "notes").unwrap();
        assert_eq!(sealed_bytes(&root, "notes.txt"), b"generation-two");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn import_from_os_path_streams_over_inline_cap() {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let size = (VAULT_FS_MAX_INLINE_BYTES as usize) + 64;
        let data = vec![0xA5u8; size];
        let src = tmp.path().join("payload.bin");
        crate::host_fs::write(&src, &data).unwrap();
        let import = |name: &str, source: &std::path::Path| {
            fs_import_from_os_path(
                &root,
                "notes",
                "/",
                name,
                source,
                tmp.path(),
                &test_job_id(),
            )
        };
        let imported = import("payload.bin", &src).unwrap();
        assert_eq!(imported.path, "/payload.bin");
        let store = root.vault_store_dir("notes").unwrap();
        crate::session::with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            let got = crate::store::read_logical_file(
                &store,
                &session.keys,
                &session.index,
                "payload.bin",
            )
            .unwrap();
            assert_eq!(got, data);
            Ok(())
        })
        .unwrap();
        let relative = import("nope.bin", std::path::Path::new("payload.bin")).unwrap_err();
        assert!(matches!(
            relative,
            UprivError::ImportSourceUnreadable { .. }
        ));

        let bait = store.join("bait.bin");
        crate::host_fs::write(&bait, b"x").unwrap();
        let from_store = import("bait.bin", &bait).unwrap_err();
        assert!(matches!(
            from_store,
            UprivError::ImportSourceUnreadable { .. }
        ));

        #[cfg(unix)]
        {
            let link = tmp.path().join("link.bin");
            std::os::unix::fs::symlink(&src, &link).unwrap();
            let linked = import("link.bin", &link).unwrap_err();
            assert!(matches!(
                linked,
                UprivError::ImportSourceUnreadable {
                    reason: ImportBlockReason::Link,
                    ..
                }
            ));

            let alias = tmp.path().join("alias");
            crate::host_fs::create_dir(&alias).unwrap();
            let store_link = alias.join("into-store");
            std::os::unix::fs::symlink(&store, &store_link).unwrap();
            let via = store_link.join("bait.bin");
            let via_store = import("via.bin", &via).unwrap_err();
            assert!(matches!(
                via_store,
                UprivError::ImportSourceUnreadable { .. }
            ));
        }

        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn import_buffer_boundaries_round_trip_after_reopening() {
        let (_tmp, root) = open_notes();
        let small = INITIAL_IMPORT_BUFFER;
        let chunk = CHUNK_SIZE as usize;
        let sizes = [
            0,
            1,
            small - 1,
            small,
            small + 1,
            chunk - 1,
            chunk,
            chunk + 1,
            2 * chunk + 17,
        ];
        let bytes = crate::test_support::patterned((2 * chunk + 17) as u64, 5);
        for size in sizes {
            let name = format!("file-{size}.bin");
            let mut source = &bytes[..size];
            let job = Job::untracked();
            fs_import_reader(&root, "notes", "/", &name, 0, source, |_| false, &job).unwrap();
            let stale_size = if size < small { u64::MAX } else { 1 };
            fs_write_staged(
                &root,
                "notes",
                &format!("/batch-{name}"),
                &mut source,
                stale_size,
            )
            .unwrap();
        }
        fs_seal_staged_imports(&root, "notes").unwrap();
        close_vault(&root, "notes").unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        for size in sizes {
            for prefix in ["", "batch-"] {
                let path = format!("/{prefix}file-{size}.bin");
                let got = fs_read_file(&root, "notes", &path).unwrap();
                assert_eq!(got, bytes[..size], "{path}");
            }
        }
        close_vault(&root, "notes").unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn an_import_does_not_write_to_a_substituted_data_directory() {
        let (_tmp, root) = open_notes();
        let store = root.vault_store_dir("notes").unwrap();
        let data = store.join(crate::store::DATA_DIR_NAME);
        let original = store.join("original");
        std::fs::rename(&data, &original).unwrap();
        std::fs::create_dir(&data).unwrap();
        assert!(fs_write_staged(&root, "notes", "/test", &mut &b"body"[..], 4).is_err());
        assert_eq!(std::fs::read_dir(&data).unwrap().count(), 0);
        std::fs::remove_dir(&data).unwrap();
        std::fs::rename(original, data).unwrap();
        close_vault(&root, "notes").unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_replaced_import_blob_is_neither_published_nor_deleted() {
        let (_tmp, root) = open_notes();
        let dir = root.vault_dir("notes").unwrap();
        let store = root.vault_store_dir("notes").unwrap();
        let body = &mut &b"body"[..];
        let written = write_import(&dir, "", "test", body, 4, UprivError::Io).unwrap();
        let path = crate::store::blob_path(&store, &written.file_id).unwrap();
        std::fs::remove_file(&path).unwrap();
        std::fs::write(&path, b"other").unwrap();
        let confirmed = confirm_imports(&dir, vec![written], &|| Ok(())).unwrap();
        assert!(confirmed.files[0].is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"other");
        assert!(fs_read_file(&root, "notes", "/test").is_err());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn an_import_cannot_publish_into_a_reopened_session() {
        struct Reopen<'a> {
            root: &'a DataFolder,
            bytes: Option<&'a [u8]>,
        }
        impl Read for Reopen<'_> {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let Some(bytes) = self.bytes.take() else {
                    return Ok(0);
                };
                close_vault(self.root, "notes").unwrap();
                open_vault(self.root, "notes", b"pass-word-ok").unwrap();
                buf[..bytes.len()].copy_from_slice(bytes);
                Ok(bytes.len())
            }
        }
        let (_tmp, root) = open_notes();
        for bytes in [&b""[..], &b"body"[..]] {
            let reopen = || Reopen {
                root: &root,
                bytes: Some(bytes),
            };
            let staged = fs_write_staged(&root, "notes", "/test", &mut reopen(), 0);
            assert!(matches!(staged, Err(UprivError::VaultBusy)));
            let job = Job::untracked();
            let called =
                fs_import_reader(&root, "notes", "/", "test", 0, reopen(), |_| false, &job);
            assert!(matches!(called, Err(UprivError::VaultBusy)));
            assert!(open_vault_files(&root, "notes").is_empty());
        }
        close_vault(&root, "notes").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn one_flush_that_fails_keeps_the_whole_group_out_and_takes_its_blobs() {
        let (_tmp, root) = open_notes();
        let dir = root.vault_dir("notes").unwrap();
        let before = blob_count(&root);
        let group = || -> Vec<WrittenImport> {
            let write = |name: &String| {
                let body = &mut name.as_bytes();
                write_import(&dir, "", name, body, 0, UprivError::Io).unwrap()
            };
            names("f", 5).iter().map(write).collect()
        };
        for fail in [
            crate::paths::fail_file_flushes,
            crate::paths::fail_name_flushes,
        ] {
            let written = group();
            fail(1);
            let confirmed = confirm_imports(&dir, written, &|| Ok(()));
            fail(0);
            assert!(confirmed.is_err());
            assert!(open_vault_files(&root, "notes").is_empty());
            assert_eq!(blob_count(&root), before);
        }
        let confirmed = confirm_imports(&dir, group(), &|| Ok(())).unwrap();
        let paths: Vec<_> = confirmed.files.into_iter().map(Result::unwrap).collect();
        assert_eq!(paths, names("f", 5));
        close_vault(&root, "notes").unwrap();
    }

    /// Each new shard folder is named by one flush of `data/` for the group.
    #[cfg(unix)]
    #[test]
    fn a_group_flushes_each_folder_that_names_its_blobs_once() {
        let (_tmp, root) = open_notes();
        let dir = root.vault_dir("notes").unwrap();
        let written: Vec<_> = names("f", 40)
            .iter()
            .map(|name| write_import(&dir, "", name, &mut &b"x"[..], 0, UprivError::Io).unwrap())
            .collect();
        crate::paths::take_name_flushes();
        confirm_imports(&dir, written, &|| Ok(())).unwrap();
        let mut flushed = crate::paths::take_name_flushes();
        let data = root
            .vault_store_dir("notes")
            .unwrap()
            .join(crate::store::DATA_DIR_NAME);
        assert_eq!(flushed.pop(), Some(data), "after the shard folders");
        flushed.sort();
        let mut shards: Vec<_> = names("f", 40)
            .iter()
            .map(|name| blob_of(&root, name).parent().unwrap().to_path_buf())
            .collect();
        shards.sort();
        shards.dedup();
        assert_eq!(flushed, shards);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_file_whose_folder_went_meanwhile_is_left_out_and_the_rest_of_its_group_goes_in() {
        let (_tmp, root) = open_notes();
        let dir = root.vault_dir("notes").unwrap();
        let before = blob_count(&root);
        fs_mkdir(&root, "notes", "/gone").unwrap();
        let write = |parent: &str, name: &str| {
            write_import(&dir, parent, name, &mut &b"x"[..], 0, UprivError::Io).unwrap()
        };
        let group = vec![
            write("", "a.txt"),
            write("gone", "b.txt"),
            write("", "c.txt"),
        ];
        fs_rmdir(&root, "notes", "/gone").unwrap();
        let confirmed = confirm_imports(&dir, group, &|| Ok(())).unwrap();
        assert!(matches!(
            confirmed.files[1],
            Err(UprivError::VaultPathNotFound(_))
        ));
        assert_eq!(open_vault_files(&root, "notes"), ["a.txt", "c.txt"]);
        assert_eq!(blob_count(&root), before + 2);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn imports_that_run_at_once_each_answer_for_their_own_file() {
        const IMPORTS: u64 = 24;
        let (tmp, root) = open_notes();
        std::thread::scope(|scope| {
            for name in names("n", IMPORTS) {
                let (root, tmp) = (&root, tmp.path());
                scope.spawn(move || {
                    let source = os_source(tmp, &name, name.as_bytes());
                    let file = fs_import_from_os_path(
                        root,
                        "notes",
                        "/",
                        "same.txt",
                        &source,
                        tmp,
                        &test_job_id(),
                    )
                    .unwrap();
                    let live = fs_read_file(root, "notes", &file.path).unwrap();
                    assert_eq!(live, name.as_bytes());
                });
            }
        });
        assert_eq!(open_vault_files(&root, "notes").len(), IMPORTS as usize);
        close_vault(&root, "notes").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn import_requires_its_initial_record_and_durable_blob() {
        let (_tmp, root) = open_notes();
        let path = "/original.bin";
        fs_write_file(&root, "notes", path, b"original").unwrap();
        let before = blob_count(&root);
        for fail in [
            crate::store::fail_record_appends,
            crate::paths::fail_file_flushes,
            crate::paths::fail_name_flushes,
        ] {
            fail(1);
            let result = fs_write_staged(&root, "notes", "/new.bin", &mut &b"imported"[..], 0);
            fail(0);
            assert!(result.is_err());
            assert_eq!(blob_count(&root), before);
            assert_eq!(open_vault_files(&root, "notes"), ["original.bin"]);
        }
        close_vault(&root, "notes").unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(fs_read_file(&root, "notes", path).unwrap(), b"original");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn an_import_whose_read_fails_names_no_file_and_leaves_no_blob() {
        struct FailedRead;
        impl Read for FailedRead {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                Err(std::io::Error::other("source no longer available"))
            }
        }

        let (_tmp, root) = open_notes();
        let before = blob_count(&root);
        for size in [
            INITIAL_IMPORT_BUFFER - 1,
            INITIAL_IMPORT_BUFFER,
            CHUNK_SIZE as usize + 1,
        ] {
            let mut reader = std::io::repeat(7).take(size as u64).chain(FailedRead);
            let result = fs_write_staged(&root, "notes", "/new.bin", &mut reader, 0);
            assert!(matches!(result, Err(UprivError::Io(_))));
            assert!(open_vault_files(&root, "notes").is_empty());
            assert_eq!(blob_count(&root), before);
        }
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn size_hint_selects_the_initial_read_buffer_without_changing_content() {
        struct RecordReads<'a> {
            rest: &'a [u8],
            requests: Vec<usize>,
        }
        impl Read for RecordReads<'_> {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                self.requests.push(buf.len());
                let n = buf.len().min(self.rest.len());
                buf[..n].copy_from_slice(&self.rest[..n]);
                self.rest = &self.rest[n..];
                Ok(n)
            }
        }

        let (_tmp, root) = open_notes();
        let data = crate::test_support::patterned((INITIAL_IMPORT_BUFFER + 1024) as u64, 11);

        let mut large_staged = RecordReads {
            rest: &data,
            requests: Vec::new(),
        };
        fs_write_staged(
            &root,
            "notes",
            "/hinted-staged.bin",
            &mut large_staged,
            data.len() as u64,
        )
        .unwrap();
        assert_eq!(large_staged.requests[0], CHUNK_SIZE as usize);

        let mut large_reader = RecordReads {
            rest: &data,
            requests: Vec::new(),
        };
        fs_import_reader(
            &root,
            "notes",
            "/",
            "hinted-reader.bin",
            data.len() as u64,
            &mut large_reader,
            |_| false,
            &Job::untracked(),
        )
        .unwrap();
        assert_eq!(large_reader.requests[0], CHUNK_SIZE as usize);

        let dir = root.vault_dir("notes").unwrap();
        let mut large_sealed = RecordReads {
            rest: &data,
            requests: Vec::new(),
        };
        let sealed =
            seal_reader(&dir, &mut large_sealed, data.len() as u64, UprivError::Io).unwrap();
        assert_eq!(large_sealed.requests[0], CHUNK_SIZE as usize);
        drop(sealed);

        let small_data = &data[..INITIAL_IMPORT_BUFFER - 1];
        let mut small_staged = RecordReads {
            rest: small_data,
            requests: Vec::new(),
        };
        fs_write_staged(
            &root,
            "notes",
            "/small-staged.bin",
            &mut small_staged,
            small_data.len() as u64,
        )
        .unwrap();
        assert_eq!(small_staged.requests[0], INITIAL_IMPORT_BUFFER);

        assert_eq!(
            fs_read_file(&root, "notes", "/hinted-staged.bin").unwrap(),
            data
        );
        assert_eq!(
            fs_read_file(&root, "notes", "/hinted-reader.bin").unwrap(),
            data
        );
        assert_eq!(
            fs_read_file(&root, "notes", "/small-staged.bin").unwrap(),
            small_data
        );
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn interrupted_reads_resume_at_the_buffer_boundary() {
        struct InterruptedOnce(bool);
        impl Read for InterruptedOnce {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if !self.0 {
                    self.0 = true;
                    return Err(std::io::ErrorKind::Interrupted.into());
                }
                buf[0] = 9;
                Ok(1)
            }
        }
        let mut buf = Zeroizing::new(vec![0; INITIAL_IMPORT_BUFFER]);
        let mut reader = std::io::repeat(3)
            .take(INITIAL_IMPORT_BUFFER as u64)
            .chain(InterruptedOnce(false).take(1));
        let n = read_full_chunk(&mut reader, &mut buf).unwrap();
        assert_eq!(n, INITIAL_IMPORT_BUFFER + 1);
        assert!(buf[..INITIAL_IMPORT_BUFFER].iter().all(|&byte| byte == 3));
        assert_eq!(buf[INITIAL_IMPORT_BUFFER], 9);
    }

    #[test]
    fn short_reads_still_land_as_full_chunks() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let chunk = crate::store::CHUNK_SIZE as usize;
        let mut data = vec![0u8; chunk + 7];
        for (index, byte) in data.iter_mut().enumerate() {
            *byte = (index % 251) as u8;
        }
        let mut reader = ByteAtATime { rest: &data };
        fs_write_staged(&root, "notes", "/short.bin", &mut reader, data.len() as u64).unwrap();
        let store = root.vault_store_dir("notes").unwrap();
        crate::session::with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            let node = session
                .index
                .find("short.bin")
                .and_then(|node| node.as_file())
                .expect("imported file");
            assert_eq!(
                (session.header.chunk_size, node.1, node.2.len()),
                (crate::store::CHUNK_SIZE, data.len() as u64, 2)
            );
            let got =
                crate::store::read_logical_file(&store, &session.keys, &session.index, "short.bin")
                    .unwrap();
            assert_eq!(got, data);
            Ok(())
        })
        .unwrap();
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn parallel_imports_of_the_same_name_stay_distinct() {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let left_src = tmp.path().join("left.bin");
        let right_src = tmp.path().join("right.bin");
        crate::host_fs::write(&left_src, b"alpha-file").unwrap();
        crate::host_fs::write(&right_src, b"beta-file!!").unwrap();
        let (left, right) = std::thread::scope(|scope| {
            let left = scope.spawn(|| {
                fs_import_from_os_path(
                    &root,
                    "notes",
                    "/",
                    "same.txt",
                    &left_src,
                    tmp.path(),
                    &test_job_id(),
                )
            });
            let right = scope.spawn(|| {
                fs_import_from_os_path(
                    &root,
                    "notes",
                    "/",
                    "same.txt",
                    &right_src,
                    tmp.path(),
                    &test_job_id(),
                )
            });
            (left.join().unwrap(), right.join().unwrap())
        });
        let mut paths = [left.unwrap().path, right.unwrap().path];
        paths.sort();
        assert_eq!(paths, ["/same.txt".to_string(), "/same_2.txt".to_string()]);
        let mut bodies = [
            fs_read_file(&root, "notes", "/same.txt").unwrap(),
            fs_read_file(&root, "notes", "/same_2.txt").unwrap(),
        ];
        bodies.sort();
        assert_eq!(bodies, [b"alpha-file".to_vec(), b"beta-file!!".to_vec()]);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn parallel_imports_encrypt_at_the_same_time() {
        use std::io::{self, Read};
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;
        use std::time::{Duration, Instant};

        struct Hold {
            data: &'static [u8],
            pos: usize,
            entered: Arc<AtomicUsize>,
            overlapped: Arc<AtomicBool>,
        }

        impl Read for Hold {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                if self.pos == 0 {
                    let now = self.entered.fetch_add(1, Ordering::SeqCst) + 1;
                    if now == 1 {
                        let start = Instant::now();
                        while self.entered.load(Ordering::SeqCst) < 2
                            && start.elapsed() < Duration::from_secs(2)
                        {
                            std::thread::yield_now();
                        }
                        if self.entered.load(Ordering::SeqCst) >= 2 {
                            self.overlapped.store(true, Ordering::SeqCst);
                        }
                    }
                }
                if self.pos >= self.data.len() {
                    return Ok(0);
                }
                let n = buf.len().min(self.data.len() - self.pos);
                buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
                self.pos += n;
                Ok(n)
            }
        }

        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let entered = Arc::new(AtomicUsize::new(0));
        let overlapped = Arc::new(AtomicBool::new(false));
        let (left, right) = std::thread::scope(|scope| {
            let left = scope.spawn(|| {
                let mut reader = Hold {
                    data: b"alpha-file-one",
                    pos: 0,
                    entered: Arc::clone(&entered),
                    overlapped: Arc::clone(&overlapped),
                };
                fs_write_staged(&root, "notes", "/left.txt", &mut reader, 14)
            });
            let right = scope.spawn(|| {
                let mut reader = Hold {
                    data: b"beta-file-two!",
                    pos: 0,
                    entered: Arc::clone(&entered),
                    overlapped: Arc::clone(&overlapped),
                };
                fs_write_staged(&root, "notes", "/right.txt", &mut reader, 14)
            });
            (left.join().unwrap(), right.join().unwrap())
        });
        left.unwrap();
        right.unwrap();
        assert!(overlapped.load(Ordering::SeqCst));
        assert_eq!(
            fs_read_file(&root, "notes", "/left.txt").unwrap(),
            b"alpha-file-one"
        );
        assert_eq!(
            fs_read_file(&root, "notes", "/right.txt").unwrap(),
            b"beta-file-two!"
        );
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn import_batch_is_readable_after_close_seals_the_index() {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let (folder, _) = fs_ensure_folder(&root, "notes", "/", "photos").unwrap();
        assert_eq!(folder, "/photos");
        let (again, _) = fs_ensure_folder(&root, "notes", "/", "photos").unwrap();
        assert_eq!(again, "/photos");
        let count = 4;
        for index in 0..count {
            let name = format!("f{index}.txt");
            let src = tmp.path().join(&name);
            let body = format!("body-{index}");
            crate::host_fs::write(&src, &body).unwrap();
            let file = fs_import_from_os_path(
                &root,
                "notes",
                "/photos",
                &name,
                &src,
                tmp.path(),
                &test_job_id(),
            )
            .unwrap();
            assert_eq!(file.path, format!("/photos/{name}"));
            let live = fs_read_file(&root, "notes", &file.path).unwrap();
            assert_eq!(live, body.as_bytes());
        }
        close_vault(&root, "notes").unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        for index in 0..count {
            let path = format!("/photos/f{index}.txt");
            let got = fs_read_file(&root, "notes", &path).unwrap();
            assert_eq!(got, format!("body-{index}").into_bytes());
        }
        close_vault(&root, "notes").unwrap();
    }

    fn sealed_index_names(root: &DataFolder, path: &str) -> bool {
        with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            crate::store::sealed_index_contains(&store_dir(session), &session.keys, path)
        })
        .unwrap()
    }

    fn os_source(dir: &Path, name: &str, body: &[u8]) -> PathBuf {
        let path = dir.join(name);
        crate::host_fs::write(&path, body).unwrap();
        path
    }

    #[test]
    fn an_os_import_is_listed_at_once_and_its_timer_seals_it() {
        let (tmp, root) = open_notes();
        let before = fs_tree_revision(&root, "notes").unwrap();
        let src = os_source(tmp.path(), "one.txt", b"one");
        let file = fs_import_from_os_path(
            &root,
            "notes",
            "/",
            "one.txt",
            &src,
            tmp.path(),
            &test_job_id(),
        )
        .unwrap();
        assert!(file.revision > before, "the explorer sees the new file");
        assert_eq!(fs_read_file(&root, "notes", &file.path).unwrap(), b"one");
        // What a crash would keep: the sealed index does not name it yet.
        assert!(!sealed_index_names(&root, "one.txt"));
        let batch = pending_batch(&root).expect("the import joined the pending batch");

        let dir = root.vault_dir("notes").unwrap();
        assert_eq!(seal_deferred_batch(&dir, batch, true), DeferredTimer::Done);
        assert!(sealed_index_names(&root, "one.txt"));
        assert_eq!(pending_batch(&root), None);
        close_vault(&root, "notes").unwrap();
    }

    /// The answer tells a file another program wrote to while its copy read
    /// it, and the file goes in as it was read.
    #[test]
    fn an_os_import_tells_a_file_that_changed_while_it_was_read() {
        let (tmp, root) = open_notes();
        let import = |source: &Path| {
            fs_import_from_os_path(
                &root,
                "notes",
                "/",
                "log.txt",
                source,
                tmp.path(),
                &test_job_id(),
            )
            .unwrap()
        };
        let source = os_source(tmp.path(), "log.txt", b"one line");
        assert!(!import(&source).changed);

        let grows = source.clone();
        super::super::os_import::when_a_copy_begins(move || {
            crate::host_fs::write(&grows, b"one line, then two").unwrap();
        });
        let file = import(&source);
        assert!(file.changed);
        assert_eq!(
            fs_read_file(&root, "notes", &file.path).unwrap(),
            b"one line, then two"
        );
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_full_wave_of_os_imports_seals_on_the_last_one() {
        let (tmp, root) = open_notes();
        let src = os_source(tmp.path(), "src.txt", b"wave");
        for index in 0..STAGED_IMPORT_WAVE - 1 {
            fs_import_from_os_path(
                &root,
                "notes",
                "/",
                &format!("w{index}.txt"),
                &src,
                tmp.path(),
                &test_job_id(),
            )
            .unwrap();
        }
        assert!(!sealed_index_names(&root, "w0.txt"));
        let last = STAGED_IMPORT_WAVE - 1;
        fs_import_from_os_path(
            &root,
            "notes",
            "/",
            &format!("w{last}.txt"),
            &src,
            tmp.path(),
            &test_job_id(),
        )
        .unwrap();
        assert!(sealed_index_names(&root, "w0.txt"));
        assert!(sealed_index_names(&root, &format!("w{last}.txt")));
        assert_eq!(pending_batch(&root), None);
        close_vault(&root, "notes").unwrap();
    }

    /// Hold the next import seal of the open notes vault until `next`.
    fn pace_seals(root: &DataFolder, next: Option<Instant>) {
        with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            session.next_paced_seal = next;
            Ok(())
        })
        .unwrap();
    }

    fn paced_seal(root: &DataFolder) -> Option<Instant> {
        with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            Ok(session.next_paced_seal)
        })
        .unwrap()
    }

    /// When the pending batch's timer seals it, as the batch and the timer
    /// table each say.
    fn batch_due(root: &DataFolder) -> (Option<Instant>, Option<Instant>) {
        let dir = root.vault_dir("notes").unwrap();
        let pending = with_open_session(&dir, |session| {
            Ok(session.deferred.as_ref().map(|pending| pending.due))
        })
        .unwrap();
        let timer = deferred_timers()
            .due
            .iter()
            .find(|due| due.dir == dir)
            .map(|due| due.at);
        (pending, timer)
    }

    /// Import each name as a file holding its name, each in a group of its
    /// own.
    fn import_files(root: &DataFolder, names: &[String]) {
        for name in names {
            let mut body = name.as_bytes();
            fs_write_staged(
                root,
                "notes",
                &format!("/{name}"),
                &mut body,
                name.len() as u64,
            )
            .unwrap();
        }
    }

    fn names(prefix: &str, count: u64) -> Vec<String> {
        (0..count)
            .map(|index| format!("{prefix}{index}.txt"))
            .collect()
    }

    #[test]
    fn a_seal_holds_the_next_import_seal_for_nine_times_its_length() {
        let started = Instant::now();
        let ended = started + Duration::from_millis(100);
        assert_eq!(
            paced_after(started, ended),
            ended + Duration::from_millis(900)
        );
        assert_eq!(paced_after(started, started), started);
        let stalled = started + Duration::from_secs(3600);
        assert_eq!(paced_after(started, stalled), stalled + SEAL_PACE_MAX);

        let (_tmp, root) = open_notes();
        assert_eq!(paced_seal(&root), None, "nothing to pace before a seal");
        let before = Instant::now();
        fs_write_file(&root, "notes", "/a.txt", b"a").unwrap();
        let paced = paced_seal(&root).expect("every seal sets the pace");
        assert!(paced >= before && paced <= paced_after(before, Instant::now()));
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_full_wave_waits_until_the_pace_allows_a_seal() {
        let (_tmp, root) = open_notes();
        pace_seals(&root, Some(Instant::now() + Duration::from_secs(3600)));
        let held = names("p", STAGED_IMPORT_WAVE * 2);
        import_files(&root, &held);
        assert!(
            !sealed_index_names(&root, "p0.txt"),
            "the pace holds the wave"
        );
        assert_eq!(fs_read_file(&root, "notes", "/p0.txt").unwrap(), b"p0.txt");

        pace_seals(&root, Some(Instant::now()));
        import_files(&root, &["last.txt".to_string()]);
        for name in held.iter().chain(["last.txt".to_string()].iter()) {
            assert!(sealed_index_names(&root, name), "{name}");
        }
        assert_eq!(pending_batch(&root), None);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn an_import_batch_waits_for_the_pace_and_a_range_write_brings_it_forward() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/notes.txt", b"generation-one").unwrap();
        // A quick seal, whose pace has passed: the batch's timer keeps its
        // usual delay. Set here, so a disk that flushed that seal slowly
        // cannot stand in for a slow seal.
        pace_seals(&root, Some(Instant::now()));
        let before = Instant::now();
        import_files(&root, &["quick.txt".to_string()]);
        let (pending, timer) = batch_due(&root);
        let due = pending.unwrap();
        assert!(due >= before + DEFERRED_SEAL_AFTER);
        assert!(due <= Instant::now() + DEFERRED_SEAL_AFTER);
        assert_eq!(timer, Some(due));
        fs_seal_staged_imports(&root, "notes").unwrap();

        // A slow seal: the timer waits for the pace.
        let paced = Instant::now() + Duration::from_secs(3600);
        pace_seals(&root, Some(paced));
        import_files(&root, &names("s", 3));
        let batch = pending_batch(&root).unwrap();
        assert_eq!(batch_due(&root), (Some(paced), Some(paced)));

        // A range write in the same batch is sealed on its own delay.
        let before = Instant::now();
        fs_write_range(&root, "notes", "/notes.txt", 0, b"generation-two").unwrap();
        let (pending, timer) = batch_due(&root);
        let due = pending.unwrap();
        assert!(due >= before + DEFERRED_SEAL_AFTER);
        assert!(due <= Instant::now() + DEFERRED_SEAL_AFTER);
        assert_eq!(timer, Some(due));
        assert_eq!(pending_batch(&root), Some(batch), "one batch, one timer");

        // A later import never puts that timer off.
        import_files(&root, &["after.txt".to_string()]);
        assert_eq!(batch_due(&root), (Some(due), Some(due)));
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_crash_sets_aside_every_file_a_held_wave_staged_each_named() {
        let (_tmp, root) = open_notes();
        pace_seals(&root, Some(Instant::now() + Duration::from_secs(3600)));
        // Half the files sit in folders the same wave made, which the crash
        // takes with it.
        let mut folders = HashSet::new();
        fs_ensure_folder_path_staged(&root, "notes", "deep/er", &mut folders).unwrap();
        let staged: Vec<String> = names("c", STAGED_IMPORT_WAVE + 8)
            .into_iter()
            .enumerate()
            .map(|(index, name)| {
                if index % 2 == 0 {
                    format!("deep/er/{name}")
                } else {
                    name
                }
            })
            .collect();
        import_files(&root, &staged);
        let dir = root.vault_dir("notes").unwrap();
        assert!(
            crate::session::abandon_session(&dir),
            "the process dies with the wave unsealed"
        );

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(fs_read_file(&root, "notes", "/c1.txt").is_err());
        let top = fs_full_tree(&root, "notes")
            .unwrap()
            .children
            .unwrap_or_default();
        assert!(top.iter().all(|node| node.name != "deep"), "{top:?}");
        let unclaimed = fs_unclaimed_list(&root, "notes").unwrap();
        let mut named: Vec<String> = unclaimed
            .iter()
            .map(|item| {
                item.file
                    .as_ref()
                    .expect("its record names it")
                    .path
                    .clone()
            })
            .collect();
        named.sort();
        let mut expected: Vec<String> = staged.iter().map(|name| format!("/{name}")).collect();
        expected.sort();
        assert_eq!(named, expected);

        let every: Vec<String> = unclaimed.iter().map(|item| item.name.clone()).collect();
        fs_unclaimed_put_back(&root, "notes", &every).unwrap();
        for name in &staged {
            assert_eq!(
                fs_read_file(&root, "notes", &format!("/{name}")).unwrap(),
                name.as_bytes()
            );
        }
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn an_empty_imported_file_is_staged_with_no_blob() {
        let (tmp, root) = open_notes();
        let blobs = blob_count(&root);
        fs_write_staged(&root, "notes", "/empty.txt", &mut &b""[..], 0).unwrap();
        let src = os_source(tmp.path(), "e.txt", b"");
        let picked = fs_import_from_os_path(
            &root,
            "notes",
            "/",
            "picked.txt",
            &src,
            tmp.path(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(blob_count(&root), blobs, "an empty file has no blob");
        assert_eq!(fs_read_file(&root, "notes", "/empty.txt").unwrap(), b"");
        assert_eq!(fs_read_file(&root, "notes", &picked.path).unwrap(), b"");
        assert!(!sealed_index_names(&root, "empty.txt"));
        assert!(!sealed_index_names(&root, "picked.txt"));
        assert!(pending_batch(&root).is_some(), "its timer seals it");

        fs_seal_staged_imports(&root, "notes").unwrap();
        assert!(sealed_index_names(&root, "empty.txt"));
        assert!(sealed_index_names(&root, "picked.txt"));
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn an_import_into_a_folder_deleted_meanwhile_is_refused_and_the_folder_stays_gone() {
        let (tmp, root) = open_notes();
        let full = os_source(tmp.path(), "a.txt", b"orphan?");
        let empty = os_source(tmp.path(), "e.txt", b"");
        let (docs, _) = fs_ensure_folder(&root, "notes", "/", "docs").unwrap();
        fs_delete(&root, "notes", std::slice::from_ref(&docs), None).unwrap();
        let blobs = blob_count(&root);
        for src in [&full, &empty] {
            let err = fs_import_from_os_path(
                &root,
                "notes",
                &docs,
                "a.txt",
                src,
                tmp.path(),
                &test_job_id(),
            )
            .unwrap_err();
            assert!(matches!(err, UprivError::VaultPathNotFound(_)), "{err:?}");
        }
        // The phone streams each document into its folder.
        for body in [&b"orphan?"[..], &b""[..]] {
            let err = crate::vault::ingest_import_reader(
                &root,
                "notes",
                &docs,
                "b.txt",
                &mut &body[..],
                body.len() as u64,
                &test_job_id(),
            )
            .unwrap_err();
            assert!(matches!(err, UprivError::VaultPathNotFound(_)), "{err:?}");
        }
        // A byte import starts with an empty file there, then writes it in ranges.
        let err = fs_create_file(&root, "notes", &docs, "c.txt").unwrap_err();
        assert!(matches!(err, UprivError::VaultPathNotFound(_)), "{err:?}");
        let inside = format!("{docs}/c.txt");
        for err in [
            fs_write_range(&root, "notes", &inside, 0, b"bytes").unwrap_err(),
            fs_write_file(&root, "notes", &inside, b"bytes").unwrap_err(),
            fs_write_from_reader(&root, "notes", &inside, &mut &b"bytes"[..]).unwrap_err(),
        ] {
            assert!(matches!(err, UprivError::VaultPathNotFound(_)), "{err:?}");
        }
        assert_eq!(blob_count(&root), blobs);
        with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            assert!(session.index.find("docs").is_none());
            assert!(session.index.find("docs/a.txt").is_none());
            assert!(session.index.find("docs/b.txt").is_none());
            assert_eq!(session.unsealed_imports, 0);
            Ok(())
        })
        .unwrap();
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_plain_reserved_import_name_is_refused_before_reading_or_encrypting() {
        struct MustNotRead;
        impl std::io::Read for MustNotRead {
            fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
                panic!("a reserved plain-internal import must fail before reading");
            }
        }
        let (_tmp, root) = open_notes();
        let blobs = blob_count(&root);
        let err = crate::vault::ingest_import_reader(
            &root,
            "notes",
            "/",
            ".upriv-plain-marker",
            &mut MustNotRead,
            0,
            &test_job_id(),
        )
        .unwrap_err();
        assert!(
            matches!(err, UprivError::VaultStoreInvalid { .. }),
            "{err:?}"
        );
        assert_eq!(blob_count(&root), blobs);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_file_gone_with_the_folder_it_came_from_is_the_batch_s_source_gone() {
        let (tmp, root) = open_notes();
        let folder = tmp.path().join("Drop");
        crate::host_fs::create_dir_all(&folder).unwrap();
        let import = || {
            fs_import_from_os_path(
                &root,
                "notes",
                "/",
                "a.txt",
                &folder.join("a.txt"),
                &folder,
                &test_job_id(),
            )
        };
        // A file gone from a folder that still answers is that file's alone.
        let missing = import().unwrap_err();
        assert!(
            matches!(
                missing,
                UprivError::ImportSourceUnreadable {
                    reason: ImportBlockReason::Missing,
                    ..
                }
            ),
            "{missing:?}"
        );
        // With the folder gone too, the batch's source is gone.
        crate::host_fs::remove_dir_all(&folder).unwrap();
        let gone = import().unwrap_err();
        assert!(matches!(gone, UprivError::ImportSourceGone), "{gone:?}");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_new_import_folder_is_staged_with_its_files() {
        let (tmp, root) = open_notes();
        let src = os_source(tmp.path(), "a.txt", b"inside");
        let before = fs_tree_revision(&root, "notes").unwrap();
        let (docs, revision) = fs_ensure_folder(&root, "notes", "/", "docs").unwrap();
        assert!(revision > before);
        assert!(!sealed_index_names(&root, "docs"));
        assert_eq!(
            fs_ensure_folder(&root, "notes", "/", "docs").unwrap().0,
            docs
        );
        fs_import_from_os_path(
            &root,
            "notes",
            &docs,
            "a.txt",
            &src,
            tmp.path(),
            &test_job_id(),
        )
        .unwrap();
        fs_flush(&root, "notes").unwrap();
        assert!(sealed_index_names(&root, "docs"));
        assert!(sealed_index_names(&root, "docs/a.txt"));
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn another_change_or_close_seals_staged_imports() {
        let (tmp, root) = open_notes();
        let src = os_source(tmp.path(), "a.txt", b"staged");
        fs_import_from_os_path(
            &root,
            "notes",
            "/",
            "a.txt",
            &src,
            tmp.path(),
            &test_job_id(),
        )
        .unwrap();
        fs_create_folder(&root, "notes", "/", "docs").unwrap();
        assert!(sealed_index_names(&root, "a.txt"));

        let mut body = b"streamed".as_slice();
        let len = body.len() as u64;
        crate::vault::ingest_import_reader(
            &root,
            "notes",
            "/docs",
            "b.txt",
            &mut body,
            len,
            &test_job_id(),
        )
        .unwrap();
        assert!(!sealed_index_names(&root, "docs/b.txt"));
        close_vault(&root, "notes").unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(fs_read_file(&root, "notes", "/a.txt").unwrap(), b"staged");
        assert_eq!(
            fs_read_file(&root, "notes", "/docs/b.txt").unwrap(),
            b"streamed"
        );
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn staged_imports_seal_once_and_stay_readable() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        for index in 0..3 {
            let path = format!("/d{index}.txt");
            let body = format!("body-{index}");
            fs_write_staged(
                &root,
                "notes",
                &path,
                &mut body.as_bytes(),
                body.len() as u64,
            )
            .unwrap();
            assert_eq!(
                fs_read_file(&root, "notes", &path).unwrap(),
                format!("body-{index}").into_bytes()
            );
        }
        let dir = root.vault_dir("notes").unwrap();
        crate::session::with_open_session(&dir, |session| {
            let store = store_dir(session);
            assert!(
                !crate::store::sealed_index_contains(&store, &session.keys, "d0.txt",).unwrap()
            );
            assert!(session.unsealed_imports >= 3);
            Ok(())
        })
        .unwrap();
        fs_seal_staged_imports(&root, "notes").unwrap();
        crate::session::with_open_session(&dir, |session| {
            let store = store_dir(session);
            assert!(crate::store::sealed_index_contains(&store, &session.keys, "d2.txt",).unwrap());
            assert_eq!(session.unsealed_imports, 0);
            Ok(())
        })
        .unwrap();
        fs_seal_staged_imports(&root, "notes").unwrap();
        close_vault(&root, "notes").unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        for index in 0..3 {
            let got = fs_read_file(&root, "notes", &format!("/d{index}.txt")).unwrap();
            assert_eq!(got, format!("body-{index}").into_bytes());
        }
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_full_import_wave_is_sealed_before_the_importer_returns() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        for index in 0..STAGED_IMPORT_WAVE {
            let mut body = b"wave".as_slice();
            let len = body.len() as u64;
            fs_write_staged(&root, "notes", &format!("/w{index}.txt"), &mut body, len).unwrap();
            fs_seal_staged_wave(&root, "notes").unwrap();
        }
        let dir = root.vault_dir("notes").unwrap();
        crate::session::with_open_session(&dir, |session| {
            let store = store_dir(session);
            assert!(crate::store::sealed_index_contains(&store, &session.keys, "w0.txt",).unwrap());
            assert_eq!(session.unsealed_imports, 0);
            Ok(())
        })
        .unwrap();
        let mut tail = b"tail".as_slice();
        let len = tail.len() as u64;
        fs_write_staged(&root, "notes", "/tail.txt", &mut tail, len).unwrap();
        crate::session::with_open_session(&dir, |session| {
            let store = store_dir(session);
            assert!(
                !crate::store::sealed_index_contains(&store, &session.keys, "tail.txt",).unwrap()
            );
            assert_eq!(session.unsealed_imports, 1);
            Ok(())
        })
        .unwrap();
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn join_logical_under_mount_keeps_root_and_rejects_dots() {
        let mount = PathBuf::from("/workspace/Notes");
        assert_eq!(
            join_logical_under_mount(&mount, "").unwrap(),
            PathBuf::from("/workspace/Notes")
        );
        assert_eq!(
            join_logical_under_mount(&mount, "a/b.txt").unwrap(),
            PathBuf::from("/workspace/Notes/a/b.txt")
        );
        assert!(join_logical_under_mount(&mount, "a/../b").is_err());
        assert!(join_logical_under_mount(&mount, "a//b").is_err());
    }

    #[test]
    fn os_path_requires_open_session_and_a_mount() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let closed = fs_os_path(&root, "notes", "/").unwrap_err();
        assert!(matches!(closed, UprivError::VaultNotOpen(_)));

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        // No attach was asked: the open itself never mounts.
        assert_eq!(
            fs_os_path(&root, "notes", "/hello.txt").unwrap(),
            OsFolder::None
        );
        crate::session::with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            session.attach = AttachState::Running(Default::default());
            Ok(())
        })
        .unwrap();
        assert_eq!(
            fs_os_path(&root, "notes", "/hello.txt").unwrap(),
            OsFolder::Attaching
        );
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_blob_whose_flush_failed_is_copied_before_the_seal_names_it() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/notes.txt", b"generation-one").unwrap();
        fs_write_range(&root, "notes", "/notes.txt", 0, b"generation-two").unwrap();
        let first = blob_of(&root, "notes.txt");

        crate::paths::fail_file_flushes(1);
        assert!(fs_flush(&root, "notes").is_err());
        crate::paths::fail_file_flushes(0);
        assert_eq!(sealed_bytes(&root, "notes.txt"), b"generation-one");

        // The next seal does not trust a second flush of that blob: the file
        // moves to a copy with a flush of its own, and the old blob goes.
        fs_flush(&root, "notes").unwrap();
        let copy = blob_of(&root, "notes.txt");
        assert_ne!(copy, first);
        assert!(!first.host_exists());
        assert_eq!(sealed_bytes(&root, "notes.txt"), b"generation-two");
        close_vault(&root, "notes").unwrap();
    }

    /// A seal whose index folder does not flush keeps the blob it let go, and
    /// the index on disk lists it, with where its pieces were, so a session
    /// that ends now hands it on. The first seal that flushes takes it out.
    #[cfg(unix)]
    #[test]
    fn a_blob_an_unflushed_seal_lets_go_is_listed_on_disk_until_a_seal_flushes() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/a.txt", b"first").unwrap();
        let old = blob_of(&root, "a.txt");
        let old_id = old
            .file_stem()
            .and_then(|stem| stem.to_str())
            .unwrap()
            .to_string();

        // The seal and the index written again after it: no folder flushes.
        crate::paths::fail_folder_flushes(4);
        fs_write_file(&root, "notes", "/a.txt", b"second").unwrap();
        crate::paths::fail_folder_flushes(0);
        assert!(old.host_exists());
        let on_disk = with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            crate::store::open_index_under(&store_dir(session), &session.keys)
        })
        .unwrap();
        let names: Vec<&str> = on_disk
            .released
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(names, [old_id.as_str()]);
        assert!(on_disk.released[0].layout.is_some());

        fs_write_file(&root, "notes", "/b.txt", b"flushed").unwrap();
        assert!(!old.host_exists());
        with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            assert!(session.index.released.is_empty());
            Ok(())
        })
        .unwrap();
        close_vault(&root, "notes").unwrap();
    }

    /// A file with a damaged chunk is copied too when its blob's flush fails:
    /// the new bytes land in a blob with a flush of its own, and the damaged
    /// chunk stays damaged in the copy.
    #[test]
    fn a_failed_flush_copies_a_damaged_file_and_keeps_its_damage() {
        let (_tmp, root) = open_notes();
        let chunk = crate::store::CHUNK_SIZE as u64;
        let mut body = vec![1u8; chunk as usize];
        body.extend_from_slice(b"tail");
        fs_write_file(&root, "notes", "/big.bin", &body).unwrap();
        let first = blob_of(&root, "big.bin");
        damage(&first);
        let damaged = |read: Result<Vec<u8>>| {
            matches!(
                read,
                Err(UprivError::VaultFileUnreadable {
                    problem: FileProblem::Damaged,
                    ..
                })
            )
        };
        assert!(damaged(fs_read_range(&root, "notes", "/big.bin", 0, 4)));
        fs_write_range(&root, "notes", "/big.bin", chunk, b"TAIL").unwrap();

        crate::paths::fail_file_flushes(1);
        assert!(fs_flush(&root, "notes").is_err());
        crate::paths::fail_file_flushes(0);
        fs_flush(&root, "notes").unwrap();

        let copy = blob_of(&root, "big.bin");
        assert_ne!(copy, first);
        assert!(!first.host_exists());
        assert_eq!(
            fs_read_range(&root, "notes", "/big.bin", chunk, 4).unwrap(),
            b"TAIL"
        );
        assert!(damaged(fs_read_range(&root, "notes", "/big.bin", 0, 4)));
        close_vault(&root, "notes").unwrap();
    }

    /// Only Unix flushes a folder.
    #[cfg(unix)]
    #[test]
    fn a_new_blob_whose_folder_flush_failed_is_copied_before_the_seal_names_it() {
        let (_tmp, root) = open_notes();
        // A range write into an empty file stages the blob it makes.
        fs_write_file(&root, "notes", "/new.txt", b"").unwrap();
        fs_write_range(&root, "notes", "/new.txt", 0, b"fresh bytes").unwrap();
        let first = blob_of(&root, "new.txt");
        assert!(first.host_exists());

        crate::paths::fail_name_flushes(1);
        assert!(fs_flush(&root, "notes").is_err());
        crate::paths::fail_name_flushes(0);

        // Its name may not be on disk, and that folder is not flushed again
        // for it: the file moves to a copy under a new name.
        fs_flush(&root, "notes").unwrap();
        let copy = blob_of(&root, "new.txt");
        assert_ne!(copy, first);
        assert!(!first.host_exists());
        assert_eq!(sealed_bytes(&root, "new.txt"), b"fresh bytes");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_staged_blob_whose_flush_fails_in_a_single_save_is_copied_later() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/notes.txt", b"generation-one").unwrap();
        fs_write_range(&root, "notes", "/notes.txt", 0, b"generation-two").unwrap();
        let first = blob_of(&root, "notes.txt");

        // The truncate grows the same blob, and its flush fails.
        crate::paths::fail_file_flushes(1);
        assert!(fs_truncate(&root, "notes", "/notes.txt", 5).is_err());
        crate::paths::fail_file_flushes(0);

        // The staged write is still in RAM; the next seal copies it rather
        // than flush that blob again.
        fs_flush(&root, "notes").unwrap();
        assert_ne!(blob_of(&root, "notes.txt"), first);
        assert_eq!(sealed_bytes(&root, "notes.txt"), b"generation-two");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn after_a_copy_fails_to_flush_only_a_change_or_close_copies_again() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/notes.txt", b"generation-one").unwrap();
        fs_write_range(&root, "notes", "/notes.txt", 0, b"generation-two").unwrap();
        let batch = pending_batch(&root).expect("a pending batch");
        let dir = root.vault_dir("notes").unwrap();

        // The blob's flush fails, then so does its copy's.
        crate::paths::fail_file_flushes(1);
        assert!(fs_flush(&root, "notes").is_err());
        crate::paths::fail_file_flushes(1);
        assert!(fs_flush(&root, "notes").is_err());
        crate::paths::fail_file_flushes(0);

        // The timer does not copy the file again, even with the disk well.
        assert_eq!(
            seal_deferred_batch(&dir, batch, false),
            DeferredTimer::Retry
        );
        assert_eq!(pending_batch(&root), Some(batch));
        assert_eq!(sealed_bytes(&root, "notes.txt"), b"generation-one");

        // An `fsync` through the unlocked folder is a change that seals: it
        // copies.
        fs_flush(&root, "notes").unwrap();
        assert_eq!(sealed_bytes(&root, "notes.txt"), b"generation-two");
        assert_eq!(seal_deferred_batch(&dir, batch, false), DeferredTimer::Done);
        close_vault(&root, "notes").unwrap();
    }

    /// The blob of `path` in the open vault `notes`.
    fn blob_of(root: &DataFolder, path: &str) -> PathBuf {
        with_open_session(&root.vault_dir("notes").unwrap(), |session| {
            let (file_id, _, _) = session
                .index
                .find(path)
                .and_then(|node| node.as_file())
                .expect("file");
            crate::store::blob_path(store_dir(session), file_id)
        })
        .unwrap()
    }

    /// Flip the first ciphertext byte of `blob`, just past the 24-byte XChaCha
    /// nonce of its first chunk, so that chunk fails its tag.
    fn damage(blob: &Path) {
        const NONCE_LEN: usize = 24;
        let mut bytes = crate::host_fs::read(blob).unwrap();
        bytes[crate::store::KEY_COPY_LEN as usize + NONCE_LEN] ^= 0x01;
        crate::host_fs::write(blob, &bytes).unwrap();
    }

    /// The mark the explorer shows on `name` at the root of `notes`.
    fn tree_mark(root: &DataFolder, name: &str) -> Option<FileProblem> {
        fs_full_tree(root, "notes")
            .unwrap()
            .children
            .unwrap_or_default()
            .into_iter()
            .find(|child| child.name == name)
            .and_then(|child| child.problem)
    }

    fn is_unreadable(error: &UprivError, expected: FileProblem) -> bool {
        matches!(error, UprivError::VaultFileUnreadable { problem, .. } if *problem == expected)
    }

    #[test]
    fn a_read_of_damaged_data_marks_the_file_until_it_is_written_again() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/a.txt", b"first").unwrap();
        fs_write_file(&root, "notes", "/b.txt", b"second").unwrap();
        damage(&blob_of(&root, "b.txt"));
        let before = fs_tree_revision(&root, "notes").unwrap();

        let err = fs_read_file(&root, "notes", "/b.txt").unwrap_err();
        assert!(is_unreadable(&err, FileProblem::Damaged), "{err:?}");
        let marked = fs_tree_revision(&root, "notes").unwrap();
        assert!(marked > before, "the explorer is told the tree changed");
        assert_eq!(tree_mark(&root, "b.txt"), Some(FileProblem::Damaged));
        assert_eq!(tree_mark(&root, "a.txt"), None);
        // The same failure again changes nothing.
        fs_read_file(&root, "notes", "/b.txt").unwrap_err();
        assert_eq!(fs_tree_revision(&root, "notes").unwrap(), marked);

        // Sealed at close, so the next session shows it before any read.
        close_vault(&root, "notes").unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(tree_mark(&root, "b.txt"), Some(FileProblem::Damaged));
        assert_eq!(fs_read_file(&root, "notes", "/a.txt").unwrap(), b"first");

        fs_write_file(&root, "notes", "/b.txt", b"written again").unwrap();
        assert_eq!(tree_mark(&root, "b.txt"), None);
        assert_eq!(
            fs_read_file(&root, "notes", "/b.txt").unwrap(),
            b"written again"
        );
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_save_in_place_but_not_flushed_keeps_the_previous_generation_until_a_flush() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/a.txt", b"first").unwrap();
        let old_blob = blob_of(&root, "a.txt");
        let index_dir = root.vault_store_dir("notes").unwrap().join("index");
        let index_files = || {
            ["root.idx.enc", "root.idx.enc.copy"]
                .map(|name| crate::host_fs::read(index_dir.join(name)).unwrap())
        };
        let put_index_files = |files: &[Vec<u8>; 2]| {
            for (name, bytes) in ["root.idx.enc", "root.idx.enc.copy"].iter().zip(files) {
                crate::host_fs::write(index_dir.join(name), bytes).unwrap();
            }
        };
        let old_index = index_files();

        // Both index files are put in place, then written again with the blob
        // the save let go of; their folder never flushes.
        crate::paths::fail_folder_flushes(4);
        fs_write_file(&root, "notes", "/a.txt", b"second")
            .expect("the new index is in place, so the save stands");
        crate::paths::fail_folder_flushes(0);
        let new_blob = blob_of(&root, "a.txt");
        assert_ne!(new_blob, old_blob);
        assert!(new_blob.host_exists());
        assert!(old_blob.host_exists(), "the previous index may come back");
        assert_eq!(fs_read_file(&root, "notes", "/a.txt").unwrap(), b"second");

        // A power cut that brings the previous index back still finds its file.
        let new_index = index_files();
        put_index_files(&old_index);
        assert_eq!(sealed_bytes(&root, "a.txt"), b"first");
        put_index_files(&new_index);

        // The next seal flushes, and only then does the previous generation go.
        fs_write_file(&root, "notes", "/b.txt", b"other").unwrap();
        assert!(!old_blob.host_exists());
        assert_eq!(sealed_bytes(&root, "a.txt"), b"second");
        close_vault(&root, "notes").unwrap();
    }

    /// The index written again after an unflushed save flushes: no index that
    /// names the previous generation can come back, so it goes at once.
    #[test]
    fn a_seal_that_does_not_flush_keeps_what_it_dropped_until_one_does() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/a.txt", b"first").unwrap();
        let old_blob = blob_of(&root, "a.txt");
        let old_id = old_blob.file_stem().unwrap().to_str().unwrap().to_string();
        let released = |root: &DataFolder| {
            with_open_session(&root.vault_dir("notes").unwrap(), |session| {
                Ok(session
                    .index
                    .released
                    .iter()
                    .map(|entry| entry.name.clone())
                    .collect::<Vec<String>>())
            })
            .unwrap()
        };

        crate::paths::fail_folder_flushes(2);
        fs_write_file(&root, "notes", "/a.txt", b"second").unwrap();
        crate::paths::fail_folder_flushes(0);
        assert_eq!(sealed_bytes(&root, "a.txt"), b"second");
        // A power cut may still bring the previous index back.
        assert!(old_blob.host_exists());
        assert_eq!(released(&root), [old_id]);

        fs_write_file(&root, "notes", "/b.txt", b"flushed").unwrap();
        assert!(!old_blob.host_exists());
        assert!(released(&root).is_empty());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_marked_file_deletes_like_any_other() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/b.txt", b"second").unwrap();
        damage(&blob_of(&root, "b.txt"));
        fs_read_file(&root, "notes", "/b.txt").unwrap_err();
        fs_delete(&root, "notes", &["/b.txt".into()], None).unwrap();
        assert!(fs_full_tree(&root, "notes")
            .unwrap()
            .children
            .unwrap_or_default()
            .is_empty());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_whole_read_that_succeeds_clears_the_mark() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/b.txt", b"second").unwrap();
        let blob = blob_of(&root, "b.txt");
        let good = crate::host_fs::read(&blob).unwrap();
        damage(&blob);
        fs_read_file(&root, "notes", "/b.txt").unwrap_err();
        assert_eq!(tree_mark(&root, "b.txt"), Some(FileProblem::Damaged));

        crate::host_fs::write(&blob, &good).unwrap();
        // A range is not the whole file: the mark stays.
        assert_eq!(
            fs_read_range(&root, "notes", "/b.txt", 0, 3).unwrap(),
            b"sec"
        );
        assert_eq!(tree_mark(&root, "b.txt"), Some(FileProblem::Damaged));
        assert_eq!(fs_read_file(&root, "notes", "/b.txt").unwrap(), b"second");
        assert_eq!(tree_mark(&root, "b.txt"), None);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn unlock_marks_a_file_whose_blob_is_gone_and_clears_it_when_it_is_back() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/a.txt", b"first").unwrap();
        let blob = blob_of(&root, "a.txt");
        close_vault(&root, "notes").unwrap();
        let kept = crate::host_fs::read(&blob).unwrap();
        crate::host_fs::remove_file(&blob).unwrap();

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(tree_mark(&root, "a.txt"), Some(FileProblem::Missing));
        let err = fs_read_file(&root, "notes", "/a.txt").unwrap_err();
        assert!(is_unreadable(&err, FileProblem::Missing), "{err:?}");
        close_vault(&root, "notes").unwrap();

        crate::host_fs::write(&blob, &kept).unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(tree_mark(&root, "a.txt"), None);
        assert_eq!(fs_read_file(&root, "notes", "/a.txt").unwrap(), b"first");
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_blob_lost_before_its_range_writes_seal_leaves_the_rest_of_the_vault_working() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/a.txt", b"generation-one").unwrap();
        fs_write_file(&root, "notes", "/b.txt", b"generation-one").unwrap();
        // Range writes wait for the next seal and leave dead bytes in both blobs.
        fs_write_range(&root, "notes", "/a.txt", 0, b"generation-two").unwrap();
        fs_write_range(&root, "notes", "/b.txt", 0, b"generation-two").unwrap();
        let a_before = blob_of(&root, "a.txt");
        crate::host_fs::remove_file(blob_of(&root, "b.txt")).unwrap();

        // Other changes still seal, and the close still packs the other file.
        fs_write_file(&root, "notes", "/c.txt", b"third").unwrap();
        close_vault(&root, "notes").unwrap();
        assert!(!a_before.host_exists(), "a.txt was packed into a new blob");

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(
            fs_read_file(&root, "notes", "/a.txt").unwrap(),
            b"generation-two"
        );
        assert_eq!(fs_read_file(&root, "notes", "/c.txt").unwrap(), b"third");
        assert_eq!(tree_mark(&root, "b.txt"), Some(FileProblem::Missing));
        close_vault(&root, "notes").unwrap();
    }

    /// `a.txt` sealed, then `b.txt` saved by a close whose index never landed
    /// in either file: the record its blob carries and the backup of that
    /// close still name it. Leaves the vault closed.
    fn lose_the_last_index(root: &DataFolder) {
        fs_write_file(root, "notes", "/a.txt", b"first").unwrap();
        close_vault(root, "notes").unwrap();
        let index_dir = root
            .vault_dir("notes")
            .unwrap()
            .join(crate::paths::STORE_DIR_NAME)
            .join(crate::store::INDEX_DIR_NAME);
        let files = [
            crate::store::INDEX_FILE_NAME,
            crate::store::INDEX_COPY_FILE_NAME,
        ];
        let previous: Vec<Vec<u8>> = files
            .iter()
            .map(|name| crate::host_fs::read(index_dir.join(name)).unwrap())
            .collect();
        open_vault(root, "notes", b"pass-word-ok").unwrap();
        fs_write_file(root, "notes", "/b.txt", b"second").unwrap();
        close_vault(root, "notes").unwrap();
        for (name, bytes) in files.iter().zip(previous) {
            crate::host_fs::write(index_dir.join(name), bytes).unwrap();
        }
    }

    #[test]
    fn a_file_only_an_unfinished_save_named_is_listed_and_put_back() {
        let (_tmp, root) = open_notes();
        lose_the_last_index(&root);

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(fs_read_file(&root, "notes", "/b.txt").is_err());
        let listed = fs_unclaimed_list(&root, "notes").unwrap();
        assert_eq!(listed.len(), 1);
        let file = listed[0].file.clone().unwrap();
        assert_eq!(file.path, "/b.txt");
        assert_eq!(file.size, 6);
        assert_eq!(file.current_modified_at, None);

        let revision = fs_tree_revision(&root, "notes").unwrap();
        let (paths, after) =
            fs_unclaimed_put_back(&root, "notes", std::slice::from_ref(&listed[0].name)).unwrap();
        assert_eq!(paths, vec!["/b.txt".to_string()]);
        assert!(after > revision);
        assert_eq!(fs_read_file(&root, "notes", "/b.txt").unwrap(), b"second");
        assert!(fs_unclaimed_list(&root, "notes").unwrap().is_empty());
        let unclaimed_dir = root
            .vault_dir("notes")
            .unwrap()
            .join(crate::paths::UNCLAIMED_DIR_NAME);
        assert!(
            !unclaimed_dir.host_exists(),
            "the last put back leaves no folder"
        );
        close_vault(&root, "notes").unwrap();

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(fs_read_file(&root, "notes", "/b.txt").unwrap(), b"second");
        assert!(fs_unclaimed_list(&root, "notes").unwrap().is_empty());
        close_vault(&root, "notes").unwrap();
    }

    /// A write the mounted folder took waits in RAM: the undo keeps it.
    #[cfg(unix)]
    #[test]
    fn a_put_back_that_fails_keeps_the_writes_before_it() {
        use std::os::unix::fs::PermissionsExt;
        let (_tmp, root) = open_notes();
        lose_the_last_index(&root);
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let name = fs_unclaimed_list(&root, "notes").unwrap()[0].name.clone();
        fs_create_named_file(&root, "notes", "/", "c.txt").unwrap();
        fs_write_range(&root, "notes", "/c.txt", 0, b"waiting").unwrap();

        let index = root.vault_dir("notes").unwrap().join("store/index");
        let allow = |mode| {
            std::fs::set_permissions(&index, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        allow(0o500);
        assert!(fs_unclaimed_put_back(&root, "notes", std::slice::from_ref(&name)).is_err());
        allow(0o700);
        assert_eq!(fs_unclaimed_list(&root, "notes").unwrap()[0].name, name);
        assert_eq!(fs_read_file(&root, "notes", "/c.txt").unwrap(), b"waiting");
        close_vault(&root, "notes").unwrap();

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(fs_read_file(&root, "notes", "/c.txt").unwrap(), b"waiting");
        close_vault(&root, "notes").unwrap();
    }

    /// The sync of a plain-text folder stages a delete, and a save of the file
    /// manager seals first.
    #[test]
    fn a_staged_delete_another_seal_takes_leaves_nothing_unclaimed() {
        let (_tmp, root) = open_notes();
        fs_write_file(&root, "notes", "/gone.txt", b"gone").unwrap();
        let dir = root.vault_dir("notes").unwrap();
        with_open_session(&dir, |session| stage_delete(session, "gone.txt")).unwrap();
        fs_write_file(&root, "notes", "/kept.txt", b"kept").unwrap();
        close_vault(&root, "notes").unwrap();

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(fs_unclaimed_list(&root, "notes").unwrap().is_empty());
        assert!(fs_read_file(&root, "notes", "/gone.txt").is_err());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn an_unclaimed_file_deleted_for_good_stays_gone() {
        let (_tmp, root) = open_notes();
        lose_the_last_index(&root);
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let name = fs_unclaimed_list(&root, "notes").unwrap()[0].name.clone();
        let unclaimed = root
            .vault_dir("notes")
            .unwrap()
            .join(crate::paths::UNCLAIMED_DIR_NAME)
            .join(&name);
        assert!(unclaimed.host_exists());

        let revision = fs_tree_revision(&root, "notes").unwrap();
        let deleted =
            fs_unclaimed_delete(&root, "notes", std::slice::from_ref(&name), None).unwrap();
        assert!(deleted.revision > revision);
        assert!(!deleted.stopped);
        assert!(!unclaimed.host_exists());
        assert!(
            !unclaimed.parent().unwrap().host_exists(),
            "the last delete leaves no folder"
        );
        let err = fs_unclaimed_put_back(&root, "notes", &[name]).unwrap_err();
        assert!(
            matches!(err, UprivError::VaultUnclaimedNotFound(_)),
            "{err:?}"
        );
        close_vault(&root, "notes").unwrap();

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(fs_unclaimed_list(&root, "notes").unwrap().is_empty());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn sequential_sub_chunk_writes_coalesce_with_zero_dead_waste() {
        let (_tmp, root) = open_notes();
        let dir = root.vault_dir("notes").unwrap();
        fs_create_named_file(&root, "notes", "/", "stream.bin").unwrap();

        // Write 1 MiB + 17 KiB in 64 KiB blocks (typical OS file-manager copy size).
        let total = 1024 * 1024 + 17 * 1024;
        let payload: Vec<u8> = (0..total).map(|i| ((i * 31) % 251) as u8).collect();
        let step = 64 * 1024;
        let mut offset = 0usize;
        while offset < payload.len() {
            let end = (offset + step).min(payload.len());
            fs_write_range(
                &root,
                "notes",
                "/stream.bin",
                offset as u64,
                &payload[offset..end],
            )
            .unwrap();
            offset = end;
        }

        // Before flush: effective size reflects the buffered tail, and zero
        // chunks were rewritten or abandoned.
        let (effective_size, rewritten_empty, dead_empty) = with_open_session(&dir, |session| {
            let node = session.index.find("stream.bin").expect("node");
            let (size, _) = session.file_size_and_mtime(node);
            Ok((
                size,
                session.index.writes.rewritten_blobs.is_empty(),
                session.index.dead_until_seal.is_empty(),
            ))
        })
        .unwrap();
        assert_eq!(effective_size, total as u64);
        assert!(
            rewritten_empty,
            "sequential 64 KiB writes must not rewrite chunks"
        );
        assert!(
            dead_empty,
            "sequential 64 KiB writes must leave zero dead spans"
        );

        // Preview sizing flushes the tail so the viewer sees the full file size.
        let preview = fs_preview_fits(&root, "notes", "/stream.bin", PreviewKind::Pdf).unwrap();
        assert_eq!(preview.size, total as u64);
        assert!(!preview.stamp.is_empty());

        // Reading returns identical bytes.
        assert_eq!(
            fs_read_file(&root, "notes", "/stream.bin").unwrap(),
            payload
        );
        close_vault(&root, "notes").unwrap();

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(
            fs_read_file(&root, "notes", "/stream.bin").unwrap(),
            payload
        );
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn preextended_sub_chunk_writes_coalesce_without_partial_waste() {
        let (_tmp, root) = open_notes();
        fs_create_named_file(&root, "notes", "/", "win.bin").unwrap();

        // Simulate Windows CopyFileEx: SetEndOfFile first, then sequential 64 KiB writes.
        let total = 512 * 1024 + 10 * 1024;
        fs_set_len(&root, "notes", "/win.bin", total as u64).unwrap();
        let payload: Vec<u8> = (0..total).map(|i| ((i * 17 + 3) % 253) as u8).collect();
        let step = 64 * 1024;

        // Write the first 64 KiB and read mid-chunk to ensure partial merge works.
        fs_write_range(&root, "notes", "/win.bin", 0, &payload[..step]).unwrap();
        let mid = fs_read_range(&root, "notes", "/win.bin", 0, (step + 4096) as u64).unwrap();
        assert_eq!(&mid[..step], &payload[..step]);
        assert!(mid[step..].iter().all(|&b| b == 0));

        // Now write the entire file sequentially from offset 0 in 64 KiB blocks.
        let mut offset = 0usize;
        while offset < payload.len() {
            let end = (offset + step).min(payload.len());
            fs_write_range(
                &root,
                "notes",
                "/win.bin",
                offset as u64,
                &payload[offset..end],
            )
            .unwrap();
            offset = end;
        }
        assert_eq!(fs_read_file(&root, "notes", "/win.bin").unwrap(), payload);
        close_vault(&root, "notes").unwrap();

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(fs_read_file(&root, "notes", "/win.bin").unwrap(), payload);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn mount_unlink_and_rmdir_batch_into_one_seal_and_release_blobs() {
        let (_tmp, root) = open_notes();
        let dir = root.vault_dir("notes").unwrap();
        let store = dir.join(crate::paths::STORE_DIR_NAME);

        fs_mkdir(&root, "notes", "/batch").unwrap();
        let mut blob_paths = Vec::new();
        for i in 0..20 {
            let name = format!("f{i:02}.bin");
            let ui = format!("/batch/{name}");
            fs_create_named_file(&root, "notes", "/batch", &name).unwrap();
            fs_write_range(&root, "notes", &ui, 0, &[i as u8; 4096]).unwrap();
        }
        fs_flush(&root, "notes").unwrap();

        let saves_before = with_open_session(&dir, |session| {
            for i in 0..20 {
                let logical = format!("batch/f{i:02}.bin");
                let id = session.index.find(&logical).unwrap().as_file().unwrap().0;
                blob_paths.push(crate::store::blob_path(&store, id).unwrap());
            }
            Ok(session.index.saves)
        })
        .unwrap();
        assert!(blob_paths.iter().all(|p| p.host_exists()));

        // Delete all 20 files and the folder via the mount paths: zero seals yet.
        for i in 0..20 {
            let ui = format!("/batch/f{i:02}.bin");
            fs_unlink(&root, "notes", &ui).unwrap();
        }
        fs_rmdir(&root, "notes", "/batch").unwrap();

        let saves_mid = with_open_session(&dir, |session| Ok(session.index.saves)).unwrap();
        assert_eq!(
            saves_mid, saves_before,
            "unlinks and rmdir must batch without sealing each item"
        );

        // Also create and unlink a buffered (<256 KiB) and a staged (512 KiB) temp file before flush.
        fs_create_named_file(&root, "notes", "/", "ephemeral-small.tmp").unwrap();
        fs_write_range(
            &root,
            "notes",
            "/ephemeral-small.tmp",
            0,
            &[0xaa; 32 * 1024],
        )
        .unwrap();
        fs_unlink(&root, "notes", "/ephemeral-small.tmp").unwrap();

        fs_create_named_file(&root, "notes", "/", "ephemeral-large.tmp").unwrap();
        fs_write_range(
            &root,
            "notes",
            "/ephemeral-large.tmp",
            0,
            &[0xbb; 512 * 1024],
        )
        .unwrap();
        let large_blob = with_open_session(&dir, |session| {
            let id = session
                .index
                .find("ephemeral-large.tmp")
                .unwrap()
                .as_file()
                .unwrap()
                .0;
            crate::store::blob_path(&store, id)
        })
        .unwrap();
        assert!(large_blob.host_exists());
        fs_unlink(&root, "notes", "/ephemeral-large.tmp").unwrap();

        // One flush seals all 23 removals in a single index write and releases every blob.
        fs_flush(&root, "notes").unwrap();
        let saves_after = with_open_session(&dir, |session| Ok(session.index.saves)).unwrap();
        assert_eq!(saves_after, saves_before + 1, "entire batch must seal once");
        for path in &blob_paths {
            assert!(
                !path.host_exists(),
                "retired blob must be removed after batch seal"
            );
        }
        assert!(
            !large_blob.host_exists(),
            "unlinked staged blob must be removed after batch seal"
        );

        close_vault(&root, "notes").unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(fs_read_file(&root, "notes", "/batch/f00.bin").is_err());
        assert!(fs_read_file(&root, "notes", "/ephemeral-small.tmp").is_err());
        assert!(fs_read_file(&root, "notes", "/ephemeral-large.tmp").is_err());
        close_vault(&root, "notes").unwrap();
    }
}
