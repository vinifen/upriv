//! The pass: makes every blob's key copy the header's ([`super::key_copy`]).
//!
//! [`VaultIndex::key_copies_due`] means some blob's key copy is behind the
//! header. A pass walks the blobs of `data/` the tree names and the blobs of
//! `unclaimed/`, and for each whose key copy is behind it writes the header's over
//! it; the caller flushes each and, at the end, seals `key_copies_due` off.
//! It covers the unclaimed blobs with no file too, so no blob keeps an earlier key
//! or cost. It never touches a key copy above the header's, one a newer
//! Upriv wrote, or one of another vault. It reads only the first 76 bytes of
//! a blob before it writes, and skips a key copy that is already good.
//!
//! Writing a key copy needs no password, but the copy of a blob whose flush
//! failed and the seal at the end need the keys, so a pass runs only where
//! they are: inside a change, or as the job after an open, blob by blob
//! through the session ([`super::chunk::StagedBlobs::flush_now`]).

use std::path::{Path, PathBuf};

use uuid::Uuid;

use super::chunk::{blob_file_id, blob_path};
use super::index::VaultIndex;
use super::key_copy::{read_prefix, write_key_copy};
use super::keys::Keyring;
use super::unclaimed::{unclaimed_blob_id, unclaimed_dir};
use crate::error::Result;

/// One blob a pass visits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PassTarget {
    pub path: PathBuf,
    pub file_id: Uuid,
    /// The vault's own blob: a file names it, or it is unclaimed with its file.
    /// One whose key copy does not read is written only then.
    pub ours: bool,
    /// A blob of `unclaimed/`.
    pub unclaimed: bool,
}

impl PassTarget {
    /// The blob at `path` in `data/`, which a file of the tree names; `None`
    /// when its name is no blob's.
    pub(crate) fn of_blob(path: &Path) -> Option<Self> {
        Some(Self {
            path: path.to_path_buf(),
            file_id: Uuid::parse_str(blob_file_id(path)?).ok()?,
            ours: true,
            unclaimed: false,
        })
    }
}

/// What [`pass_one`] did with a blob.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PassStep {
    /// Its key copy was behind, or did not read, and is the header's now. The
    /// caller flushes it.
    Wrote,
    /// Its key copy is the header's already, or it is gone.
    Good,
    /// Left as it is: a key copy above the header's, another vault's, or no
    /// key copy on a blob that is not known to be the vault's.
    Skipped,
}

/// The blobs a pass visits: each blob of a file of `index` with data, then
/// each unclaimed blob, by name. Blobs the index released are left out: the first
/// seal that flushes deletes them.
pub(crate) fn pass_targets(store_dir: &Path, index: &VaultIndex) -> Vec<PassTarget> {
    let mut targets = Vec::new();
    for node in index.nodes() {
        let Some((file_id, size, _)) = node.as_file() else {
            continue;
        };
        let (Ok(id), Ok(path)) = (Uuid::parse_str(file_id), blob_path(store_dir, file_id)) else {
            continue;
        };
        if size > 0 {
            targets.push(PassTarget {
                path,
                file_id: id,
                ours: true,
                unclaimed: false,
            });
        }
    }
    let unclaimed = unclaimed_dir(store_dir);
    for entry in &index.unclaimed {
        let Some(id) = unclaimed_blob_id(&entry.name) else {
            continue;
        };
        targets.push(PassTarget {
            path: unclaimed.join(&entry.name),
            file_id: id,
            ours: entry.file.is_some(),
            unclaimed: true,
        });
    }
    targets
}

/// Make the key copy of `target` the one of the block `keys` came from when it
/// is behind. The caller flushes a blob this wrote.
pub(crate) fn pass_one(target: &PassTarget, keys: &Keyring) -> Result<PassStep> {
    let generation = keys.block().generation;
    match read_prefix(&target.path) {
        // A newer Upriv's key copy reads as one of a newer generation.
        Err(_) => return Ok(PassStep::Skipped),
        Ok(Some(prefix)) if prefix.identity != keys.identity() => return Ok(PassStep::Skipped),
        Ok(Some(prefix)) if prefix.generation == generation => return Ok(PassStep::Good),
        Ok(Some(prefix)) if prefix.generation > generation => return Ok(PassStep::Skipped),
        Ok(Some(_)) => {}
        Ok(None) if !target.ours => return Ok(PassStep::Skipped),
        Ok(None) => {}
    }
    let mut file =
        match crate::paths::open_nofollow(&target.path, crate::paths::NofollowMode::ReadWrite) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(PassStep::Good)
            }
            Err(error) => return Err(error.into()),
        };
    write_key_copy(&mut file, keys, target.file_id)?;
    Ok(PassStep::Wrote)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::chunk::write_logical_file;
    use crate::store::key_copy::KEY_COPY_LEN;
    use crate::store::{create_empty_store, flush_index, open_store};
    use crate::test_support::FAST_KDF;

    const PW: &[u8] = b"pass-blobs-ok";

    #[test]
    fn a_pass_writes_only_key_copies_that_are_behind() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("vault").join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        write_logical_file(&dir, &opened.keys, &mut opened.index, "a.txt", b"body").unwrap();
        flush_index(&dir, &mut opened).unwrap();
        let targets = pass_targets(&dir, &opened.index);
        assert_eq!(targets.len(), 1);
        let target = &targets[0];
        let before = crate::host_fs::read(&target.path).unwrap();
        assert_eq!(pass_one(target, &opened.keys).unwrap(), PassStep::Good);

        // A key copy behind the header: the generation below it.
        let mut behind = before.clone();
        behind[68..72].copy_from_slice(&0u32.to_le_bytes());
        crate::host_fs::write(&target.path, &behind).unwrap();
        assert_eq!(pass_one(target, &opened.keys).unwrap(), PassStep::Wrote);
        assert_eq!(crate::host_fs::read(&target.path).unwrap(), before);

        // Above the header, or a newer Upriv's: left as it is.
        let mut above = before.clone();
        above[68..72].copy_from_slice(&9u32.to_le_bytes());
        let mut newer = before.clone();
        newer[4..8].copy_from_slice(&2u32.to_le_bytes());
        for left in [above, newer] {
            crate::host_fs::write(&target.path, &left).unwrap();
            assert_eq!(pass_one(target, &opened.keys).unwrap(), PassStep::Skipped);
            assert_eq!(crate::host_fs::read(&target.path).unwrap(), left);
        }

        // Torn: the vault's own blob gets the header's again; one not known
        // to be the vault's is left.
        let mut torn = before.clone();
        torn[..KEY_COPY_LEN as usize].fill(0);
        crate::host_fs::write(&target.path, &torn).unwrap();
        let stranger = PassTarget {
            ours: false,
            ..target.clone()
        };
        assert_eq!(
            pass_one(&stranger, &opened.keys).unwrap(),
            PassStep::Skipped
        );
        assert_eq!(pass_one(target, &opened.keys).unwrap(), PassStep::Wrote);
        assert_eq!(crate::host_fs::read(&target.path).unwrap(), before);

        // A blob that is gone holds nothing to update.
        crate::host_fs::remove_file(&target.path).unwrap();
        assert_eq!(pass_one(target, &opened.keys).unwrap(), PassStep::Good);
    }
}
