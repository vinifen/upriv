//! What this session wrote and finds gone before a seal names it.
//!
//! A drive that lost contact, a failed flush, or another program can take away
//! bytes that were written and not flushed. An index that named them would
//! turn a file that was whole at the last save into one that does not read,
//! and release the blob that still holds it. So before each seal every blob
//! written since the last one has to be there, whole. A file whose newest
//! pieces are gone goes back to the entry the last saved index holds, and the
//! person is told; one that index does not hold is marked, as any file whose
//! data is gone.

use std::collections::{HashMap, HashSet};
use std::io;
use std::path::Path;

use crate::error::Result;
use crate::logging::{log_event, LogLevel};
use crate::session::OpenSession;
use crate::settings::file_notices::{note_changes_lost, NoticeVault};
use crate::store::{
    blob_path, mutation_blob_ids, new_pieces_read, open_index_under, pieces_end, ChunkBlobMutation,
    FileProblem, Keyring, VaultIndex, VaultNode,
};

/// Fails when a blob `mutation` wrote is gone or shorter than its file needs:
/// the change about to be sealed did not reach the disk, so its caller undoes
/// it and the person can make it again.
pub(super) fn ensure_written(session: &OpenSession, mutation: &ChunkBlobMutation) -> Result<()> {
    let written: HashSet<String> = mutation_blob_ids(mutation).into_iter().collect();
    if lost_files(session.anchor.store(), &session.index, &written).is_empty() {
        return Ok(());
    }
    lost_with_no_handle(session)?;
    let gone = io::Error::new(
        io::ErrorKind::NotFound,
        "encrypted data just written is gone",
    );
    Err(gone.into())
}

/// Before a seal: every file whose staged pieces are gone, or do not read
/// back after a flush of theirs failed, takes the entry of the last saved
/// index, or a mark when that index has none that holds. Returns their paths:
/// a plain-text folder may still hold what they lost
/// ([`super::plain::read_copies_again`]).
pub(super) fn keep_saved_entries(session: &mut OpenSession) -> Result<Vec<String>> {
    let store = session.anchor.store().to_path_buf();
    let written: HashSet<String> = session.staged_blobs.written_ids().into_iter().collect();
    let failed: HashSet<String> = session.staged_blobs.failed_ids().into_iter().collect();
    #[cfg(test)]
    lose_written(&store, &written);
    let mut lost = lost_files(&store, &session.index, &written);
    if !lost.is_empty() {
        lost_with_no_handle(session)?;
    } else if failed.is_empty() {
        return Ok(lost);
    }
    let saved = open_index_under(&store, &session.keys).ok();
    let mut kept = 0usize;
    let mut marked = 0usize;
    for path in &lost {
        if put_saved_entry(session, &store, saved.as_ref(), path) {
            kept += 1;
        } else if session.index.mark_problem(path, Some(FileProblem::Missing)) {
            marked += 1;
        }
    }
    let unread = unread_files(
        &store,
        &session.keys,
        &session.index,
        saved.as_ref(),
        &failed,
    );
    for path in &unread {
        // The copy of a failed blob marks what it cannot read by itself.
        if put_saved_entry(session, &store, saved.as_ref(), path) {
            kept += 1;
        }
    }
    lost.extend(unread);
    if kept + marked == 0 {
        return Ok(lost);
    }
    session.tree_revision = session.tree_revision.saturating_add(1);
    log_event(
        LogLevel::Warn,
        "vault_writes_lost",
        &[
            ("id", session.vault_id.as_str()),
            ("kept", kept.to_string().as_str()),
            ("marked", marked.to_string().as_str()),
        ],
    );
    note_changes_lost(NoticeVault {
        id: &session.vault_id,
        name: Some(&session.display_name),
    });
    Ok(lost)
}

#[cfg(test)]
thread_local! {
    /// Seals on this thread still to find every blob they name gone.
    static LOST_SEALS: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

/// The next `count` seals on this thread find the blobs written for them gone,
/// as after a drive that lost contact.
#[cfg(test)]
pub(super) fn lose_writes_of(count: u32) {
    LOST_SEALS.with(|left| left.set(count));
}

#[cfg(test)]
fn lose_written(store: &Path, written: &HashSet<String>) {
    let left = LOST_SEALS.with(std::cell::Cell::get);
    if left > 0 && !written.is_empty() {
        LOST_SEALS.with(|lost| lost.set(left - 1));
        for file_id in written {
            std::fs::remove_file(blob_path(store, file_id).unwrap()).unwrap();
        }
    }
}

/// Where nothing else tells the store from another (a storage-access folder),
/// a blob this session wrote and that is gone does: the session ends.
fn lost_with_no_handle(session: &OpenSession) -> Result<()> {
    if session.anchor.has_handle() {
        Ok(())
    } else {
        Err(session.anchor.lose())
    }
}

/// The files of `index` whose blob, one of `written`, is gone or shorter than
/// their pieces need, by path.
fn lost_files(store: &Path, index: &VaultIndex, written: &HashSet<String>) -> Vec<String> {
    if written.is_empty() {
        return Vec::new();
    }
    index
        .nodes()
        .iter()
        .filter(|node| node.problem.is_none() && names_one_of(node, written))
        .filter(|node| !blob_holds(store, node))
        .map(|node| node.path.clone())
        .collect()
}

fn names_one_of(node: &VaultNode, ids: &HashSet<String>) -> bool {
    node.as_file()
        .is_some_and(|(file_id, size, _)| size > 0 && ids.contains(file_id))
}

/// The blob of the file `node` is there and as long as its pieces need. One
/// the system cannot tell about counts as there: its flush fails.
fn blob_holds(store: &Path, node: &VaultNode) -> bool {
    let blob = node
        .as_file()
        .and_then(|(file_id, _, _)| blob_path(store, file_id).ok());
    let Some(blob) = blob else {
        return false;
    };
    match crate::host_fs::symlink_metadata(&blob) {
        Ok(meta) => meta.is_file() && meta.len() >= pieces_end(node),
        Err(error) => error.kind() != io::ErrorKind::NotFound,
    }
}

/// The files of the blobs `failed`, whose flush failed, with a piece the last
/// saved index does not hold and that does not read back, by path.
fn unread_files(
    store: &Path,
    keys: &Keyring,
    index: &VaultIndex,
    saved: Option<&VaultIndex>,
    failed: &HashSet<String>,
) -> Vec<String> {
    let Some(saved) = saved.filter(|_| !failed.is_empty()) else {
        return Vec::new();
    };
    let by_id: HashMap<&str, &VaultNode> = saved
        .nodes()
        .iter()
        .filter_map(|node| Some((node.as_file()?.0, node)))
        .filter(|(file_id, _)| failed.contains(*file_id))
        .collect();
    index
        .nodes()
        .iter()
        .filter(|node| node.problem.is_none() && names_one_of(node, failed))
        .filter(|node| {
            let before = node
                .as_file()
                .and_then(|(file_id, _, _)| by_id.get(file_id).copied());
            // One that cannot be checked is left to the copy.
            matches!(new_pieces_read(store, keys, node, before), Ok(false))
        })
        .map(|node| node.path.clone())
        .collect()
}

/// Give the file at `path` the entry the last save holds for it
/// ([`saved_entry`]). False when there is none.
fn put_saved_entry(
    session: &mut OpenSession,
    store: &Path,
    saved: Option<&VaultIndex>,
    path: &str,
) -> bool {
    let Some(entry) = saved.and_then(|saved| saved_entry(store, &session.index, saved, path))
    else {
        return false;
    };
    let lost_id = blob_id(session.index.find(path)).map(str::to_string);
    if let Some(lost_id) = lost_id {
        session.pending_writes.discard_file(&lost_id);
        session.index.writes.forget_stream(&lost_id);
    }
    if let Some(file_id) = blob_id(Some(&entry)).map(str::to_string) {
        // The change about to be sealed let go of it, and pieces written after
        // that entry may still be in it.
        session
            .index
            .unlist_released(std::slice::from_ref(&file_id));
        session.index.note_rewritten(&file_id);
    }
    session.index.put(entry);
    true
}

/// The entry with data `saved` holds for the file at `path` of `index`, whose
/// newest pieces are gone: the one of its own blob, else the one of the file
/// that was at its path, which it replaced. An entry whose blob does not hold
/// its pieces either, or is another file's of `index`, is none.
fn saved_entry(
    store: &Path,
    index: &VaultIndex,
    saved: &VaultIndex,
    path: &str,
) -> Option<VaultNode> {
    let lost_id = blob_id(index.find(path))?;
    let of_blob = saved
        .nodes()
        .iter()
        .find(|node| blob_id(Some(node)) == Some(lost_id));
    let stands = |entry: &&VaultNode| {
        let Some((file_id, size, _)) = entry.as_file() else {
            return false;
        };
        size > 0
            && blob_holds(store, entry)
            && !index
                .nodes()
                .iter()
                .any(|node| node.path != path && blob_id(Some(node)) == Some(file_id))
    };
    let entry = [of_blob, saved.find(path)]
        .into_iter()
        .flatten()
        .find(stands)?;
    let mut entry = entry.clone();
    entry.path = path.to_string();
    Some(entry)
}

fn blob_id(node: Option<&VaultNode>) -> Option<&str> {
    Some(node?.as_file()?.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::DataFolder;
    use crate::session::with_open_session;
    use crate::settings::file_notices::{waiting_for, FileNoticeKind};
    use crate::store::CHUNK_SIZE;
    use crate::test_support::{data_folder_with, patterned, quiet_settings, FAST_KDF};
    use crate::vault::{
        close_vault, create_vault,
        fs::{flush_pending_writes, fs_flush, fs_relocate, fs_set_len},
        fs_create_file, fs_read_file, fs_write_file, fs_write_range, open_vault,
    };

    const PW: &[u8] = b"pass-word-ok";

    /// The vault `id`, open, with the file `/a.bin` saved. Each test takes an
    /// id of its own, since the notices are process-wide.
    fn open_with_a_file(id: &str) -> (tempfile::TempDir, DataFolder, Vec<u8>) {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(&root, quiet_settings(id, "Notes"), PW, FAST_KDF).unwrap();
        open_vault(&root, id, PW).unwrap();
        let saved = patterned(u64::from(CHUNK_SIZE) + 10, 1);
        fs_write_file(&root, id, "/a.bin", &saved).unwrap();
        (tmp, root, saved)
    }

    /// Hand what the session holds in RAM to its blobs, with no flush.
    fn write_out(root: &DataFolder, id: &str) {
        with_open_session(&root.vault_dir(id).unwrap(), flush_pending_writes).unwrap();
    }

    /// `blob` as the disk holds it once everything after `len` never came.
    fn cut(blob: &Path, len: u64) {
        let file = std::fs::OpenOptions::new().write(true).open(blob).unwrap();
        file.set_len(len).unwrap();
    }

    fn blob_of(root: &DataFolder, id: &str, path: &str) -> std::path::PathBuf {
        with_open_session(&root.vault_dir(id).unwrap(), |session| {
            let (file_id, _, _) = session.index.find(path).unwrap().as_file().unwrap();
            blob_path(session.anchor.store(), file_id)
        })
        .unwrap()
    }

    fn problem_of(root: &DataFolder, id: &str, path: &str) -> Option<FileProblem> {
        with_open_session(&root.vault_dir(id).unwrap(), |session| {
            Ok(session.index.find(path).unwrap().problem)
        })
        .unwrap()
    }

    fn told(id: &str) -> usize {
        waiting_for(id)
            .iter()
            .filter(|notice| notice.kind == FileNoticeKind::ChangesLost)
            .count()
    }

    #[test]
    fn a_file_whose_new_pieces_are_gone_keeps_what_the_last_save_holds() {
        const ID: &str = "lost-append";
        let (_tmp, root, saved) = open_with_a_file(ID);
        let blob = blob_of(&root, ID, "a.bin");
        let saved_len = std::fs::metadata(&blob).unwrap().len();
        fs_write_range(&root, ID, "/a.bin", saved.len() as u64, &patterned(9000, 2)).unwrap();
        // Written, never flushed, and gone: the blob is as the last save left it.
        write_out(&root, ID);
        cut(&blob, saved_len);

        fs_flush(&root, ID).unwrap();
        assert_eq!(fs_read_file(&root, ID, "/a.bin").unwrap(), saved);
        assert_eq!(problem_of(&root, ID, "a.bin"), None);
        assert_eq!(told(ID), 1);

        close_vault(&root, ID).unwrap();
        open_vault(&root, ID, PW).unwrap();
        assert_eq!(fs_read_file(&root, ID, "/a.bin").unwrap(), saved);
        close_vault(&root, ID).unwrap();
    }

    /// Write `bytes` to `/a.bin.part`, lose its blob as a drive that lost
    /// contact does, and rename it over `/a.bin`: how many programs save.
    fn replace_and_lose(root: &DataFolder, id: &str, bytes: &[u8]) {
        fs_create_file(root, id, "/", "a.bin.part").unwrap();
        fs_write_range(root, id, "/a.bin.part", 0, bytes).unwrap();
        write_out(root, id);
        std::fs::remove_file(blob_of(root, id, "a.bin.part")).unwrap();
        fs_relocate(root, id, "/a.bin.part", "/", "a.bin", true).unwrap();
    }

    /// The seal of the rename lists the replaced blob as released: the file
    /// that goes back to it takes it off that list, so no take-out and no
    /// backup treats it as let go of.
    #[test]
    fn a_file_replaced_by_one_whose_blob_is_gone_keeps_the_one_it_replaced() {
        const ID: &str = "lost-replace";
        let (_tmp, root, saved) = open_with_a_file(ID);
        let blob = blob_of(&root, ID, "a.bin");
        replace_and_lose(&root, ID, &patterned(9000, 3));

        assert_eq!(blob_of(&root, ID, "a.bin"), blob);
        assert_eq!(fs_read_file(&root, ID, "/a.bin").unwrap(), saved);
        assert_eq!(problem_of(&root, ID, "a.bin"), None);
        assert_eq!(told(ID), 1);
        with_open_session(&root.vault_dir(ID).unwrap(), |session| {
            assert!(session.index.released.is_empty());
            Ok(())
        })
        .unwrap();
        fs_write_file(&root, ID, "/next.txt", b"next").unwrap();
        close_vault(&root, ID).unwrap();
        open_vault(&root, ID, PW).unwrap();
        assert_eq!(fs_read_file(&root, ID, "/a.bin").unwrap(), saved);
        close_vault(&root, ID).unwrap();
    }

    /// With the replaced blob gone too, nothing of the file is left to keep.
    #[test]
    fn a_file_whose_replaced_blob_is_gone_too_is_marked() {
        const ID: &str = "lost-both";
        let (_tmp, root, _) = open_with_a_file(ID);
        std::fs::remove_file(blob_of(&root, ID, "a.bin")).unwrap();
        replace_and_lose(&root, ID, &patterned(9000, 7));
        assert_eq!(problem_of(&root, ID, "a.bin"), Some(FileProblem::Missing));
        assert_eq!(told(ID), 1);
        close_vault(&root, ID).unwrap();
    }

    /// A copy over a file empties it and writes it again under its id.
    #[test]
    fn a_file_emptied_and_written_again_keeps_what_the_last_save_holds() {
        const ID: &str = "lost-rewrite";
        let (_tmp, root, saved) = open_with_a_file(ID);
        let blob = blob_of(&root, ID, "a.bin");
        let saved_len = std::fs::metadata(&blob).unwrap().len();
        fs_set_len(&root, ID, "/a.bin", 0).unwrap();
        fs_write_range(
            &root,
            ID,
            "/a.bin",
            0,
            &patterned(3 * u64::from(CHUNK_SIZE), 6),
        )
        .unwrap();
        write_out(&root, ID);
        assert_eq!(blob_of(&root, ID, "a.bin"), blob);
        cut(&blob, saved_len);

        fs_flush(&root, ID).unwrap();
        assert_eq!(fs_read_file(&root, ID, "/a.bin").unwrap(), saved);
        assert_eq!(problem_of(&root, ID, "a.bin"), None);
        close_vault(&root, ID).unwrap();
        open_vault(&root, ID, PW).unwrap();
        assert_eq!(fs_read_file(&root, ID, "/a.bin").unwrap(), saved);
        close_vault(&root, ID).unwrap();
    }

    #[test]
    fn a_new_file_whose_blob_is_gone_is_marked_and_the_rest_saves() {
        const ID: &str = "lost-new";
        let (_tmp, root, _) = open_with_a_file(ID);
        fs_create_file(&root, ID, "/", "new.bin").unwrap();
        fs_create_file(&root, ID, "/", "other.bin").unwrap();
        fs_write_range(&root, ID, "/new.bin", 0, &patterned(9000, 4)).unwrap();
        fs_write_range(&root, ID, "/other.bin", 0, b"other").unwrap();
        write_out(&root, ID);
        std::fs::remove_file(blob_of(&root, ID, "new.bin")).unwrap();

        fs_flush(&root, ID).unwrap();
        assert_eq!(problem_of(&root, ID, "new.bin"), Some(FileProblem::Missing));
        assert_eq!(fs_read_file(&root, ID, "/other.bin").unwrap(), b"other");
        assert_eq!(told(ID), 1);
        close_vault(&root, ID).unwrap();
    }

    /// The flush failed, and what comes back is not what was written: the
    /// saved entry stands. Pieces that do read back are copied, as ever.
    #[test]
    fn a_failed_flush_whose_pieces_do_not_read_keeps_what_the_last_save_holds() {
        const ID: &str = "lost-flush";
        let (_tmp, root, saved) = open_with_a_file(ID);
        let blob = blob_of(&root, ID, "a.bin");
        let saved_bytes = std::fs::read(&blob).unwrap();
        fs_write_range(&root, ID, "/a.bin", saved.len() as u64, &patterned(9000, 5)).unwrap();
        with_open_session(&root.vault_dir(ID).unwrap(), |session| {
            flush_pending_writes(session)?;
            session.staged_blobs.note_failed(&blob);
            Ok(())
        })
        .unwrap();
        // The disk gives back zeros where the new pieces were.
        let mut bytes = std::fs::read(&blob).unwrap();
        bytes[saved_bytes.len()..].fill(0);
        bytes[..saved_bytes.len()].copy_from_slice(&saved_bytes);
        std::fs::write(&blob, &bytes).unwrap();

        fs_flush(&root, ID).unwrap();
        assert_eq!(fs_read_file(&root, ID, "/a.bin").unwrap(), saved);
        assert_eq!(problem_of(&root, ID, "a.bin"), None);
        assert_eq!(told(ID), 1);
        close_vault(&root, ID).unwrap();
    }
}
