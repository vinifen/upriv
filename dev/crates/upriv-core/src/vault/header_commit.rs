//! The four-write commit every header write that changes the top block goes
//! through: the finish and the stop of a password change, the settle and the
//! cancel of a pending one, the Unlock effort change, the open's removal of keys
//! nothing uses, the key a change frees, and a header a rebuild brings back
//! from the key copies.
//!
//! The new header's keyring and its index are sealed together: the index under
//! the new block's pair, with `key_copies_due` on, since no key copy is the new
//! block's yet. The writes keep a window where one of the two headers opens an
//! index at every point:
//!
//! 1. Index copy. The old header still opens the primary index.
//! 2. Header primary. The old header in the copy still opens the primary
//!    index; the new one opens the index copy.
//! 3. Header copy. Only the new header is on disk.
//! 4. Index primary, so the two index files match without waiting for the
//!    next unlock to repair them.
//!
//! Once the files are in place the store's hash is recorded with the tree its
//! index holds, so the list does not read the write as a change outside Upriv.

use std::path::Path;

use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::store::{
    header_bytes, index_file_hash, index_logical_hash, read_header_files, sealed_index_bytes,
    Keyring, Sealed, StoreAnchor, VaultHeader, VaultIndex, INDEX_COPY_FILE_NAME, INDEX_DIR_NAME,
    INDEX_FILE_NAME, INDEX_FILE_PART,
};

use super::wipe::{CopyPart, PreviousCopies};

/// How far [`commit_files`] publishes the new header and index, in the order
/// of the writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum HeaderCommitStep {
    /// New index in the copy slot. The primary index and both headers are old.
    IndexCopy,
    /// New header in the primary slot. The header copy is still the old one.
    HeaderPrimary,
    /// Both header files are the new one. The primary index is still old.
    HeaderCopy,
    /// Both header files and both index files are the new ones.
    IndexPrimary,
}

impl HeaderCommitStep {
    pub(crate) const ALL: [Self; 4] = [
        Self::IndexCopy,
        Self::HeaderPrimary,
        Self::HeaderCopy,
        Self::IndexPrimary,
    ];

    /// The step's name in the log.
    fn as_str(self) -> &'static str {
        match self {
            Self::IndexCopy => "index_copy",
            Self::HeaderPrimary => "header_primary",
            Self::HeaderCopy => "header_copy",
            Self::IndexPrimary => "index_primary",
        }
    }
}

/// A header and index sealed for the commit, before any is written.
pub(crate) struct SealedCommit {
    header: Vec<u8>,
    index: Vec<u8>,
}

/// Seal the header whose top block is `keys`' block, and `index` under its
/// pair with `key_copies_due` on. Nothing is written.
pub(crate) fn seal_commit(
    previous: &VaultHeader,
    keys: &Keyring,
    index: &mut VaultIndex,
) -> Result<(VaultHeader, SealedCommit)> {
    let header = VaultHeader {
        change: None,
        top: keys.block().clone(),
        ..previous.clone()
    };
    index.key_copies_due = true;
    index.next_save();
    let sealed = SealedCommit {
        header: header_bytes(&header)?,
        index: sealed_index_bytes(keys, index)?,
    };
    Ok((header, sealed))
}

/// Write `sealed` into `store`, step by step, through `through`
/// ([`HeaderCommitStep`]). The header primary is the commit: once it is in
/// place, its generation is the newest on disk, so the next unlock with the
/// new header's password picks it and repairs the other files from it. A
/// step before it that fails returns the error, and the old header still
/// opens the vault. A step after it that fails is logged and the commit
/// stands. A file in place whose folder did not flush counts as written. The
/// files the writes replaced go as `previous` says
/// ([`PreviousCopies::settle`]), also when a step fails: an old header file
/// holds the keys under the password it had. A store that is no longer the one
/// `anchor` holds is never written: found so before a step, the commit ends
/// there with that error.
pub(crate) fn commit_files(
    anchor: &StoreAnchor,
    sealed: &SealedCommit,
    through: HeaderCommitStep,
    previous: PreviousCopies,
) -> Result<Sealed> {
    let store = anchor.store();
    anchor.ensure_index()?;
    let mut replaced = Vec::new();
    let mut unflushed = 0;
    let mut tail_failed = false;
    for step in HeaderCommitStep::ALL {
        anchor.ensure(true)?;
        let (path, bytes, part) = match step {
            HeaderCommitStep::IndexCopy => (
                store.join(INDEX_DIR_NAME).join(INDEX_COPY_FILE_NAME),
                &sealed.index,
                INDEX_FILE_PART,
            ),
            HeaderCommitStep::HeaderPrimary => {
                (VaultHeader::path(store), &sealed.header, CopyPart::Whole)
            }
            HeaderCommitStep::HeaderCopy => (
                VaultHeader::copy_path(store),
                &sealed.header,
                CopyPart::Whole,
            ),
            HeaderCommitStep::IndexPrimary => (
                store.join(INDEX_DIR_NAME).join(INDEX_FILE_NAME),
                &sealed.index,
                INDEX_FILE_PART,
            ),
        };
        if step == HeaderCommitStep::IndexPrimary {
            anchor.writing_index(bytes);
        }
        match previous.write(&path, bytes) {
            Ok(old) => replaced.extend(old.into_iter().map(|one| (one, part))),
            Err(crate::paths::AtomicWriteError::Unflushed(_)) => {
                unflushed += 1;
                log_step(store, "vault_header_commit_unflushed", step);
            }
            Err(crate::paths::AtomicWriteError::NotWritten(error)) => {
                if step <= HeaderCommitStep::HeaderPrimary {
                    previous.settle(store, replaced, unflushed);
                    return Err(error);
                }
                tail_failed = true;
                log_step(store, "vault_header_commit_tail_failed", step);
            }
        }
        if step == through {
            break;
        }
    }
    if through == HeaderCommitStep::IndexPrimary && !tail_failed {
        anchor.wrote_index(&sealed.index);
    }
    previous.settle(store, replaced, unflushed);
    Ok(if unflushed == 0 && !tail_failed {
        Sealed::Flushed
    } else {
        Sealed::Unflushed
    })
}

/// The generation the next header write of the store at `store` takes: one
/// above every generation either header file holds, `change`'s included, and
/// above `header`'s. A header file a newer Upriv wrote stops the write
/// ([`UprivError::FileTooNew`]).
pub(crate) fn next_generation(store: &Path, header: &VaultHeader) -> Result<u32> {
    let files = read_header_files(store);
    crate::store::refuse_newer_header(&files)?;
    let mut on_disk = 0u32;
    for slot in files {
        match slot {
            crate::store::HeaderRead::Present(file) => {
                if let Ok(parsed) = file.header {
                    on_disk = on_disk.max(parsed.newest_generation());
                }
            }
            crate::store::HeaderRead::Missing => {}
            crate::store::HeaderRead::IoError(error) => return Err(error.into()),
        }
    }
    on_disk
        .max(header.newest_generation())
        .checked_add(1)
        .ok_or_else(|| UprivError::VaultStoreInvalid {
            path: VaultHeader::path(store),
            detail: "no generation is left".into(),
        })
}

/// How [`commit_header`] records the store once the files are in place.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CommitRecord {
    /// The vault's content and keys are the same: only the hash.
    Hash,
    /// The keys or the unlock settings changed: the hash, and no zip written
    /// before counts as the store as it is, so the next close writes one
    /// unless Back up now did.
    Rewritten,
}

/// What [`commit_header`] wrote.
pub(crate) struct Committed {
    /// The header now on disk.
    pub header: VaultHeader,
    /// Whether every write flushed.
    pub sealed: Sealed,
    /// The hash of the index the commit wrote ([`index_file_hash`]), which
    /// the primary index file holds once its write is in.
    pub index_hash: String,
}

/// Seal and write the header of `keys` with `index`, all four files
/// ([`commit_files`]), the files they replace going as `copies` says, and
/// record the store. An error leaves the old header opening the vault, and
/// the primary index file as it was. A record that cannot be written is
/// logged.
pub(crate) fn commit_header(
    anchor: &StoreAnchor,
    vault_id: &str,
    previous: &VaultHeader,
    keys: &Keyring,
    index: &mut VaultIndex,
    record: CommitRecord,
    copies: PreviousCopies,
) -> Result<Committed> {
    let (header, sealed) = seal_commit(previous, keys, index)?;
    let flushed = commit_files(anchor, &sealed, HeaderCommitStep::IndexPrimary, copies)?;
    let tree = index_logical_hash(index, keys);
    record_commit(anchor.vault_dir(), vault_id, record, Some(tree));
    Ok(Committed {
        header,
        sealed: flushed,
        index_hash: index_file_hash(&sealed.index),
    })
}

/// Record the store as a commit left it ([`CommitRecord`]), with the `tree`
/// its index holds ([`index_logical_hash`]), or `None` when it does not open.
pub(crate) fn record_commit(
    vault_dir: &Path,
    vault_id: &str,
    record: CommitRecord,
    tree: Option<String>,
) {
    let recorded = match record {
        CommitRecord::Hash => super::persistence::record_store_hash(vault_dir, vault_id, tree),
        CommitRecord::Rewritten => {
            crate::settings::load_vault_settings(vault_dir).and_then(|settings| {
                let hash =
                    crate::store::content_hash_hex(vault_dir.join(crate::paths::STORE_DIR_NAME))?;
                super::persistence::record_store_rewritten(
                    vault_dir,
                    vault_id,
                    &settings.vault.display_name,
                    &hash,
                    tree,
                    None,
                )
            })
        }
    };
    if recorded.is_err() {
        // Fixed fields only: an error's text can hold a folder path.
        log_event(
            LogLevel::Warn,
            "vault_header_commit_record_failed",
            &[("id", vault_id)],
        );
    }
}

/// A commit write that did not fully reach the disk, with the vault folder id
/// and the step.
fn log_step(store: &Path, event: &str, step: HeaderCommitStep) {
    let id = store
        .parent()
        .and_then(|vault| vault.file_name())
        .and_then(|name| name.to_str())
        .unwrap_or("");
    log_event(
        LogLevel::Warn,
        event,
        &[("id", id), ("step", step.as_str())],
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;
    use crate::store::{
        create_seeded_store, open_store, read_logical_file, HeaderKdf, SEED_LOGICAL_PATH,
    };
    use crate::test_support::{FAST_KDF, OTHER_KDF};

    const OLD: &[u8] = b"pass-word-ok";

    fn copy_tree(src: &Path, dst: &Path) {
        crate::host_fs::create_dir_all(dst).unwrap();
        for entry in crate::host_fs::read_dir(src).unwrap() {
            let entry = entry.unwrap();
            let to = dst.join(entry.file_name());
            if entry.file_type().unwrap().host_is_dir() {
                copy_tree(&entry.path(), &to);
            } else {
                crate::host_fs::write(&to, crate::host_fs::read(entry.path()).unwrap()).unwrap();
            }
        }
    }

    /// A seeded store in `tmp` under `OLD` at 32 MiB, and the commit that
    /// moves its header to 64 MiB.
    fn store_and_commit(tmp: &Path) -> (std::path::PathBuf, SealedCommit) {
        let store = tmp.join("store");
        create_seeded_store(
            &store,
            OLD,
            FAST_KDF,
            crate::store::VaultStorage::default(),
            false,
            &[],
        )
        .unwrap();
        let mut opened = open_store(&store, OLD).unwrap();
        let kdf = HeaderKdf::fresh(OTHER_KDF);
        let kek = kdf.derive_kek(OLD).unwrap();
        let next = opened
            .keys
            .draft()
            .seal(opened.header.newest_generation() + 1, kdf, &kek)
            .unwrap();
        let (_, sealed) = seal_commit(&opened.header, &next, &mut opened.index).unwrap();
        (store, sealed)
    }

    /// At every step of the commit the store opens with the one password the
    /// header of that moment wants, and reads its files.
    #[test]
    fn every_step_of_the_commit_opens_and_reads() {
        let tmp = tempfile::tempdir().unwrap();
        let (store, sealed) = store_and_commit(tmp.path());
        for through in HeaderCommitStep::ALL {
            let copy = tmp.path().join(through.as_str());
            copy_tree(&store, &copy);
            commit_files(
                &StoreAnchor::open(&copy),
                &sealed,
                through,
                PreviousCopies::Keep,
            )
            .unwrap();
            let reopened = open_store(&copy, OLD).unwrap();
            let expected = if through == HeaderCommitStep::IndexCopy {
                FAST_KDF
            } else {
                OTHER_KDF
            };
            // The header primary step: the copy's old block is older, so the
            // primary's new block decides and opens the index copy.
            assert_eq!(reopened.header.kdf_cost(), Some(expected), "{through:?}");
            read_logical_file(&copy, &reopened.keys, &reopened.index, SEED_LOGICAL_PATH).unwrap();
        }
    }

    /// In a mode that overwrites, a commit overwrites each header file it
    /// replaced whole once every write is on the disk: the old header no
    /// longer holds the keys under the password it had.
    #[cfg(unix)]
    #[test]
    fn a_commit_that_erases_overwrites_the_old_header_files_whole() {
        crate::vault::wipe::overwrite_with_zeros();
        let tmp = tempfile::tempdir().unwrap();
        let (store, sealed) = store_and_commit(tmp.path());
        let kept = [VaultHeader::path(&store), VaultHeader::copy_path(&store)]
            .map(|file| crate::test_support::keep_file(&file));
        let flushed = commit_files(
            &StoreAnchor::open(&store),
            &sealed,
            HeaderCommitStep::IndexPrimary,
            PreviousCopies::Erase,
        )
        .unwrap();
        assert_eq!(flushed, Sealed::Flushed);
        for item in &kept {
            let old = item.read();
            assert!(!old.is_empty() && old.iter().all(|byte| *byte == 0));
        }
        let reopened = open_store(&store, OLD).unwrap();
        assert_eq!(reopened.header.kdf_cost(), Some(OTHER_KDF));
    }

    /// A step after the commit that fails leaves the commit standing, and
    /// what the other writes replaced is erased all the same.
    #[cfg(unix)]
    #[test]
    fn a_failed_step_after_the_commit_still_erases_what_the_others_replaced() {
        crate::vault::wipe::overwrite_with_zeros();
        let tmp = tempfile::tempdir().unwrap();
        let (store, sealed) = store_and_commit(tmp.path());
        let header = crate::test_support::keep_file(&VaultHeader::path(&store));
        let copy = VaultHeader::copy_path(&store);
        let copy_before = crate::host_fs::read(&copy).unwrap();
        // The index copy and the header primary go in; the header copy does
        // not, and the index primary still does.
        crate::paths::write_aside(true);
        crate::paths::fail_aside_place_after(2);
        let flushed = commit_files(
            &StoreAnchor::open(&store),
            &sealed,
            HeaderCommitStep::IndexPrimary,
            PreviousCopies::Erase,
        )
        .unwrap();
        crate::paths::write_aside(false);
        assert_eq!(flushed, Sealed::Unflushed);
        let old = header.read();
        assert!(!old.is_empty() && old.iter().all(|byte| *byte == 0));
        assert_eq!(crate::host_fs::read(&copy).unwrap(), copy_before);
        let reopened = open_store(&store, OLD).unwrap();
        assert_eq!(reopened.header.kdf_cost(), Some(OTHER_KDF));
    }
}
