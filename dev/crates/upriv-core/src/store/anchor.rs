//! The store a session or a job works on, told apart from any other that takes
//! its path.
//!
//! Work on an unlocked store finds its files by path. The drive behind that
//! path can go away and come back without what was never flushed, and another
//! drive, an older copy, or another vault can take its place. A
//! [`StoreAnchor`] holds `store/` open from the unlock on ([`HeldFolder`]) and
//! knows the index file this work last read or wrote, which the primary index
//! file at the path has to be still. Once either says otherwise the store is
//! lost for good: nothing more is written, and what was not sealed is dropped,
//! as after a crash.

use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use super::index::{index_path, INDEX_FILE_HEAD_LEN};
use crate::error::{Result, UprivError};
use crate::held_folder::{HeldFolder, Standing};
use crate::session::lock_table;

/// The first bytes of an index file, up to its sealed tree. The nonce and the
/// synthetic IV among them are no other seal's.
type IndexHead = [u8; INDEX_FILE_HEAD_LEN];

/// How long [`StoreAnchor::recheck`] trusts the last check: far less than a
/// drive takes to go away and come back, or another to take its place.
const RECHECK_AFTER: Duration = Duration::from_millis(250);

#[derive(Debug)]
pub(crate) struct StoreAnchor {
    store: PathBuf,
    /// `None` when the folder could not be opened: only the index file tells
    /// this store from another then.
    folder: Mutex<Option<HeldFolder>>,
    /// The heads the primary index file may have: the last one read or
    /// written, and those of writes since that failed and may still have
    /// landed. Empty while none is known.
    index: Mutex<Vec<IndexHead>>,
    /// The last check that found the store in place.
    checked: Mutex<Option<Instant>>,
    lost: AtomicBool,
}

impl StoreAnchor {
    /// Anchor the store at `store` as it is now: right after an unlock read
    /// it, or while it is made.
    pub(crate) fn open(store: &Path) -> Self {
        Self {
            store: store.to_path_buf(),
            folder: Mutex::new(HeldFolder::open(store).ok()),
            index: Mutex::new(read_index_head(store).ok().into_iter().collect()),
            checked: Mutex::new(None),
            lost: AtomicBool::new(false),
        }
    }

    pub(crate) fn store(&self) -> &Path {
        &self.store
    }

    /// The vault's folder, which holds the store.
    pub(crate) fn vault_dir(&self) -> &Path {
        self.store.parent().unwrap_or(&self.store)
    }

    /// The store was found lost: whoever holds it ends.
    pub(crate) fn is_lost(&self) -> bool {
        self.lost.load(Ordering::Relaxed)
    }

    /// Fails with [`UprivError::VaultDriveLost`] when `store/` is gone or is
    /// another folder. `unflushed`: this work wrote to it since its last
    /// flush, so a drive that went away and came back may lack that; with
    /// nothing unflushed it is the same store. A path the system cannot tell
    /// about right now passes: the work itself fails there.
    pub(crate) fn ensure(&self, unflushed: bool) -> Result<()> {
        unless_unknown(self.standing(unflushed))
    }

    /// [`Self::ensure_index`] before work that saves nothing of the store
    /// itself: a path the system cannot tell about right now passes.
    pub(crate) fn ensure_unchanged(&self) -> Result<()> {
        unless_unknown(self.ensure_index())
    }

    /// [`Self::ensure`], at most once every [`RECHECK_AFTER`]: for work that
    /// touches one file after another.
    pub(crate) fn recheck(&self, unflushed: bool) -> Result<()> {
        if self.is_lost() {
            return Err(UprivError::VaultDriveLost);
        }
        let recent = lock_table(&self.checked).is_some_and(|at| at.elapsed() < RECHECK_AFTER);
        if recent {
            return Ok(());
        }
        self.ensure(unflushed)?;
        *lock_table(&self.checked) = Some(Instant::now());
        Ok(())
    }

    /// The check before anything of the store is replaced or given up: the
    /// folder as [`Self::ensure`] checks it with unflushed writes, and the
    /// primary index file, which has to be the one this work last read or
    /// wrote. A folder that does not answer fails with its error.
    pub(crate) fn ensure_index(&self) -> Result<()> {
        self.standing(true)?;
        let known = lock_table(&self.index);
        if known.is_empty() {
            return Ok(());
        }
        match read_index_head(&self.store) {
            Ok(head) if known.contains(&head) => Ok(()),
            Ok(_) => Err(self.lose()),
            // Another index file, or part of one.
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => Err(self.lose()),
            // In the very folder this work holds open, an index file that is
            // gone or does not read is written again by the seal.
            Err(_) if self.has_handle() => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Err(self.lose()),
            Err(error) => {
                self.note_error(&error);
                Err(error.into())
            }
        }
    }

    fn standing(&self, unflushed: bool) -> Result<()> {
        if self.is_lost() {
            return Err(UprivError::VaultDriveLost);
        }
        let mut folder = lock_table(&self.folder);
        let Some(held) = folder.as_ref() else {
            return Ok(());
        };
        match held.standing() {
            Standing::Same => Ok(()),
            Standing::Unknown(error) => Err(error.into()),
            Standing::Back if !unflushed => {
                *folder = Some(HeldFolder::open(&self.store)?);
                Ok(())
            }
            Standing::Back | Standing::Other | Standing::Gone => Err(self.lose()),
        }
    }

    /// The store is lost ([`Self::is_lost`]); the error to answer.
    pub(crate) fn lose(&self) -> UprivError {
        self.lost.store(true, Ordering::Relaxed);
        UprivError::VaultDriveLost
    }

    /// The path has numbers of its own that tell the store from another.
    pub(crate) fn has_handle(&self) -> bool {
        lock_table(&self.folder)
            .as_ref()
            .is_some_and(HeldFolder::has_handle)
    }

    /// Work on the store failed with `error`: when the store is lost, that is
    /// why ([`Self::is_lost`] says so from here on).
    pub(crate) fn look_after(&self, error: &UprivError, unflushed: bool) {
        let of_the_store = match error {
            UprivError::Io(error) => {
                self.note_error(error);
                true
            }
            UprivError::VaultFileUnreadable { .. } | UprivError::VaultStoreInvalid { .. } => true,
            _ => false,
        };
        if of_the_store {
            let _ = self.ensure(unflushed);
        }
    }

    /// An error that says the drive did not answer is kept in mind, since a
    /// storage-access folder shows nothing else once the drive is back.
    fn note_error(&self, error: &io::Error) {
        if crate::host_fs::is_unreachable(error) {
            if let Some(held) = lock_table(&self.folder).as_ref() {
                held.note_away();
            }
        }
    }

    /// The primary index file holds `sealed`, which this work just wrote.
    pub(crate) fn wrote_index(&self, sealed: &[u8]) {
        *lock_table(&self.index) = head_of(sealed).into_iter().collect();
    }

    /// A write of `sealed` over the primary index file starts: until it is
    /// known to have landed, the file may be that one or the one before.
    pub(crate) fn writing_index(&self, sealed: &[u8]) {
        let mut known = lock_table(&self.index);
        if !known.is_empty() {
            known.extend(head_of(sealed));
        }
    }
}

fn unless_unknown(checked: Result<()>) -> Result<()> {
    match checked {
        Err(UprivError::Io(_)) => Ok(()),
        checked => checked,
    }
}

fn head_of(sealed: &[u8]) -> Option<IndexHead> {
    sealed.get(..INDEX_FILE_HEAD_LEN)?.try_into().ok()
}

fn read_index_head(store: &Path) -> io::Result<IndexHead> {
    let mut head = [0u8; INDEX_FILE_HEAD_LEN];
    crate::host_fs::File::open(index_path(store))?.read_exact(&mut head)?;
    Ok(head)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{create_empty_store, flush_index, open_store};
    use crate::test_support::FAST_KDF;

    const PW: &[u8] = b"pass-word-ok";

    /// A store, and one more save of its index: the files before it.
    fn store_with_an_older_index(folder: &Path) -> (PathBuf, Vec<u8>) {
        let store = folder.join("store");
        create_empty_store(&store, PW, FAST_KDF).unwrap();
        let older = std::fs::read(index_path(&store)).unwrap();
        let mut opened = open_store(&store, PW).unwrap();
        flush_index(&store, &mut opened).unwrap();
        assert_ne!(std::fs::read(index_path(&store)).unwrap(), older);
        (store, older)
    }

    #[test]
    fn a_store_in_place_passes_every_check() {
        let tmp = tempfile::tempdir().unwrap();
        let (store, _) = store_with_an_older_index(tmp.path());
        let anchor = StoreAnchor::open(&store);
        anchor.ensure(true).unwrap();
        anchor.recheck(true).unwrap();
        anchor.ensure_index().unwrap();
        assert!(!anchor.is_lost());
        assert_eq!(anchor.vault_dir(), tmp.path());
    }

    #[test]
    fn an_index_file_this_work_did_not_write_loses_the_store_for_good() {
        let tmp = tempfile::tempdir().unwrap();
        let (store, older) = store_with_an_older_index(tmp.path());
        let newer = std::fs::read(index_path(&store)).unwrap();
        let anchor = StoreAnchor::open(&store);
        std::fs::write(index_path(&store), &older).unwrap();
        // The folder is the same; only its files are older.
        anchor.ensure(true).unwrap();
        assert!(matches!(
            anchor.ensure_index(),
            Err(UprivError::VaultDriveLost)
        ));
        std::fs::write(index_path(&store), &newer).unwrap();
        assert!(anchor.is_lost());
        assert!(anchor.ensure(false).is_err());
    }

    #[test]
    fn an_index_write_that_may_have_landed_counts_as_this_works() {
        let tmp = tempfile::tempdir().unwrap();
        let (store, older) = store_with_an_older_index(tmp.path());
        let newer = std::fs::read(index_path(&store)).unwrap();
        std::fs::write(index_path(&store), &older).unwrap();
        let anchor = StoreAnchor::open(&store);

        anchor.writing_index(&newer);
        anchor.ensure_index().unwrap();
        std::fs::write(index_path(&store), &newer).unwrap();
        anchor.ensure_index().unwrap();

        // Once it is known to have landed, the one before is another's.
        anchor.wrote_index(&newer);
        std::fs::write(index_path(&store), &older).unwrap();
        assert!(anchor.ensure_index().is_err());
    }

    #[test]
    fn a_missing_index_file_in_the_held_folder_is_the_seals_to_write_again() {
        let tmp = tempfile::tempdir().unwrap();
        let (store, _) = store_with_an_older_index(tmp.path());
        let anchor = StoreAnchor::open(&store);
        std::fs::remove_file(index_path(&store)).unwrap();
        anchor.ensure_index().unwrap();

        std::fs::rename(&store, tmp.path().join("away")).unwrap();
        assert!(matches!(
            anchor.ensure_unchanged(),
            Err(UprivError::VaultDriveLost)
        ));
    }

    #[test]
    fn a_failure_looks_after_the_store_only_when_it_may_be_the_stores() {
        let tmp = tempfile::tempdir().unwrap();
        let (store, _) = store_with_an_older_index(tmp.path());
        let anchor = StoreAnchor::open(&store);
        std::fs::rename(&store, tmp.path().join("away")).unwrap();
        anchor.look_after(&UprivError::JobStopped, true);
        assert!(!anchor.is_lost());
        let failed = io::Error::from(io::ErrorKind::NotFound);
        anchor.look_after(&failed.into(), true);
        assert!(anchor.is_lost());
    }
}
