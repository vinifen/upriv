//! The waiting folder: `vaults/<id>/erasing/`, beside `store/` and `held/`.
//!
//! A blob the open vault let go of waits here, under its file id, for an
//! overwrite of every byte: in Overwrite everything, once its strip is on the
//! disk; a Set-aside blob deleted for good; and a blob a Stop left before its
//! strip. No index names an item, so nothing reads one as a file, the walk
//! at the unlock never looks here, and backups and store zips copy `store/`
//! only.

#[allow(unused_imports)]
use crate::host_fs::HostFsQuery;
use std::io;
use std::path::{Path, PathBuf};

use uuid::Uuid;

use super::chunk::BLOB_FILE_SUFFIX;
use crate::paths::ERASING_DIR_NAME;

/// Most numbers an item name of one file id tries before a move gives up: a
/// file id repeats only when a file emptied and written again kept it.
const MAX_ITEM_NUMBER: u32 = 1000;

/// The waiting folder beside `store_dir`.
pub(crate) fn erasing_dir(store_dir: &Path) -> PathBuf {
    store_dir
        .parent()
        .unwrap_or(store_dir)
        .join(ERASING_DIR_NAME)
}

/// The name of the `n`th item of the file `id`: `<id>.blob`, then
/// `<id>.<n>.blob` from 2 on.
fn item_name(id: Uuid, n: u32) -> String {
    if n == 1 {
        format!("{id}{BLOB_FILE_SUFFIX}")
    } else {
        format!("{id}.{n}{BLOB_FILE_SUFFIX}")
    }
}

/// Move the blob at `source` into the waiting folder of the store at
/// `store_dir`, under the first free item name of `id`, and return where it
/// went. The folder is made once per take-out: `made` says whether this one
/// already did. The rename never replaces a file, so a name in use is
/// skipped without reading the folder. The caller flushes both folders
/// before it counts the move as done.
pub(crate) fn move_into_waiting(
    source: &Path,
    store_dir: &Path,
    id: Uuid,
    made: &mut bool,
) -> io::Result<PathBuf> {
    let dir = erasing_dir(store_dir);
    if !*made {
        crate::host_fs::create_dir_all(&dir)?;
        *made = true;
    }
    for n in 1..=MAX_ITEM_NUMBER {
        let target = dir.join(item_name(id, n));
        match crate::host_fs::rename_no_replace(source, &target) {
            Ok(()) => return Ok(target),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::from(io::ErrorKind::AlreadyExists))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_move_takes_the_next_free_name_of_its_id_and_makes_the_folder_once() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path().join("vault").join("store");
        crate::host_fs::create_dir_all(&store).unwrap();
        let id = Uuid::new_v4();
        let mut made = false;
        let mut moved = Vec::new();
        for byte in [1u8, 2, 3] {
            let source = store.join(format!("{byte}.blob"));
            crate::host_fs::write(&source, [byte]).unwrap();
            moved.push(move_into_waiting(&source, &store, id, &mut made).unwrap());
            assert!(!source.host_exists());
        }
        assert!(made);
        let dir = tmp.path().join("vault").join(ERASING_DIR_NAME);
        assert_eq!(
            moved,
            [
                dir.join(format!("{id}.blob")),
                dir.join(format!("{id}.2.blob")),
                dir.join(format!("{id}.3.blob")),
            ]
        );
        for (at, item) in moved.iter().enumerate() {
            assert_eq!(crate::host_fs::read(item).unwrap(), [at as u8 + 1]);
        }
    }

    #[test]
    fn a_source_that_is_gone_moves_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path().join("store");
        let mut made = false;
        let gone = move_into_waiting(&store.join("gone.blob"), &store, Uuid::new_v4(), &mut made);
        assert_eq!(gone.unwrap_err().kind(), io::ErrorKind::NotFound);
    }
}
