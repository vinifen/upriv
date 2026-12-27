//! The waiting folder: `vaults/<id>/erasing/`, beside `store/` and `unclaimed/`.
//!
//! A blob the open vault let go of waits here, under its file id, for an
//! overwrite of every byte: in Overwrite everything, once its strip is on the
//! disk; an unclaimed blob deleted for good; and a blob a Stop left before its
//! strip. No index names an item, so nothing reads one as a file, the walk
//! at the unlock never looks here, backups and store zips copy `store/` only,
//! and Export data folder leaves the folder out. Vault Info counts its items
//! ([`erasing_usage`]).

use crate::host_fs::DirEntry;
use crate::host_fs::HostFsQuery;
use std::io;
use std::path::{Path, PathBuf};

use uuid::Uuid;

use super::chunk::BLOB_FILE_SUFFIX;
use crate::paths::ERASING_DIR_NAME;
use crate::renames::Renames;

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

/// True when `name` is one an item takes ([`item_name`]): a file id as Upriv
/// writes one, then `.blob`, or `.<n>.blob` with `n` from 2, written with no
/// leading zero.
pub(crate) fn is_item(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(BLOB_FILE_SUFFIX) else {
        return false;
    };
    let (id, n) = match stem.split_once('.') {
        Some((id, n)) => (id, Some(n)),
        None => (stem, None),
    };
    let id_ok = Uuid::parse_str(id).is_ok_and(|parsed| parsed.hyphenated().to_string() == id);
    let n_ok = n.is_none_or(|n| {
        n.parse::<u32>()
            .is_ok_and(|value| value >= 2 && value.to_string() == n)
    });
    id_ok && n_ok
}

/// Every item of the waiting folder beside `store_dir` ([`item_entries`]),
/// in name order. `None` when there is no waiting folder, so the caller
/// need not look for it again to remove it ([`remove_empty_erasing`]).
pub(crate) fn erasing_items(store_dir: &Path) -> io::Result<Option<Vec<PathBuf>>> {
    let Some(entries) = item_entries(store_dir)? else {
        return Ok(None);
    };
    let mut items: Vec<PathBuf> = entries.iter().map(DirEntry::path).collect();
    items.sort();
    Ok(Some(items))
}

/// What waits in the waiting folder: its items, and their bytes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct ErasingUsage {
    pub items: u64,
    pub bytes: u64,
}

/// How many items wait in the waiting folder beside `store_dir`
/// ([`item_entries`]), and their bytes, for Vault Info. Lengths come from the
/// listing where it carries them, as a phone's storage-access listing does,
/// and from each item's own entry otherwise; no item is opened.
pub(crate) fn erasing_usage(store_dir: &Path) -> io::Result<ErasingUsage> {
    let mut usage = ErasingUsage::default();
    for entry in item_entries(store_dir)?.unwrap_or_default() {
        let len = match entry.known_len() {
            Some(len) => len,
            None => {
                // A link swapped in after the listing is no item.
                let meta = crate::host_fs::symlink_metadata(entry.path())?;
                if meta.file_type().is_symlink() || !meta.host_is_file() {
                    continue;
                }
                meta.len()
            }
        };
        usage.items += 1;
        usage.bytes = usage.bytes.saturating_add(len);
    }
    Ok(usage)
}

/// The entries of the waiting folder beside `store_dir` that are items: the
/// regular files whose names [`is_item`] takes. A link, a folder, or a file
/// of another name is no item of the vault's. `None` when there is no
/// waiting folder.
fn item_entries(store_dir: &Path) -> io::Result<Option<Vec<DirEntry>>> {
    let entries = match crate::host_fs::read_dir(erasing_dir(store_dir)) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut items = Vec::new();
    for entry in entries {
        let entry = entry?;
        let named = entry.file_name().to_str().is_some_and(is_item);
        if named && entry.file_type()?.host_is_file() {
            items.push(entry);
        }
    }
    Ok(Some(items))
}

/// Remove the waiting folder beside `store_dir` once nothing is in it. One
/// that still holds anything stays: removing a folder refuses one that is not
/// empty, on every system.
pub(crate) fn remove_empty_erasing(store_dir: &Path) {
    let _ = crate::host_fs::remove_dir(erasing_dir(store_dir));
}

/// Remove each of `shards`, the folders of `data/` a take-out removed or
/// moved a blob from, once nothing is in it. One that still holds anything
/// stays.
pub(crate) fn remove_vacated(shards: impl IntoIterator<Item = PathBuf>) {
    for shard in shards {
        let _ = crate::host_fs::remove_dir(shard);
    }
}

/// Move the blob at `source` into the waiting folder of the store at
/// `store_dir`, under the first free item name of `id`, and return where it
/// went. The folder is made once per take-out: `made` says whether this one
/// already did. The rename never replaces a file, so a name in use is
/// skipped without reading the folder. The caller flushes `moves` before it
/// counts the move as done.
pub(crate) fn move_into_waiting(
    source: &Path,
    store_dir: &Path,
    id: Uuid,
    made: &mut bool,
    moves: &mut Renames,
) -> io::Result<PathBuf> {
    let dir = erasing_dir(store_dir);
    if !*made {
        crate::host_fs::ensure_dir_private(&dir)?;
        moves.name_changed(&dir);
        *made = true;
    }
    for n in 1..=MAX_ITEM_NUMBER {
        let target = dir.join(item_name(id, n));
        match moves.rename(source, &target) {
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
        let mut moves = Renames::default();
        let mut moved = Vec::new();
        for byte in [1u8, 2, 3] {
            let source = store.join(format!("{byte}.blob"));
            crate::host_fs::write(&source, [byte]).unwrap();
            moved.push(move_into_waiting(&source, &store, id, &mut made, &mut moves).unwrap());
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
    fn an_item_name_is_a_file_id_and_a_number_from_two() {
        let id = Uuid::new_v4();
        assert!(is_item(&item_name(id, 1)));
        assert!(is_item(&item_name(id, 2)));
        assert!(is_item(&item_name(id, 37)));
        for name in [
            format!("{id}.1.blob"),
            format!("{id}.02.blob"),
            format!("{id}.x.blob"),
            format!("{id}.blob.tmp"),
            format!("{}.blob", id.simple()),
            format!("{}.blob", id.to_string().to_uppercase()),
            "notes.txt".to_string(),
        ] {
            assert!(!is_item(&name), "{name}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_items_are_its_regular_files_of_item_names() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path().join("vault").join("store");
        assert_eq!(erasing_items(&store).unwrap(), None, "no folder");
        let dir = erasing_dir(&store);
        crate::host_fs::create_dir_all(dir.join(format!("{}.blob", Uuid::new_v4()))).unwrap();
        let item = dir.join(item_name(Uuid::new_v4(), 1));
        crate::host_fs::write(&item, b"x").unwrap();
        crate::host_fs::write(dir.join("stray.txt"), b"x").unwrap();
        std::os::unix::fs::symlink(&item, dir.join(item_name(Uuid::new_v4(), 1))).unwrap();
        assert_eq!(erasing_items(&store).unwrap(), Some(vec![item]));
        remove_empty_erasing(&store);
        assert!(dir.host_exists(), "a folder that holds anything stays");
    }

    #[test]
    fn a_source_that_is_gone_moves_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path().join("store");
        let gone = move_into_waiting(
            &store.join("gone.blob"),
            &store,
            Uuid::new_v4(),
            &mut false,
            &mut Renames::default(),
        );
        assert_eq!(gone.unwrap_err().kind(), io::ErrorKind::NotFound);
    }
}
