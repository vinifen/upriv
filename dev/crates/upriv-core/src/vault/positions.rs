//! The positions list, `store/positions.json`: where each run of pieces of
//! each blob of the tree starts, as the last close sealed it, readable with
//! no password. A delete that holds no key (Delete vault, the delete of a
//! backup, rotation) overwrites by it what opens each blob, the slot rule
//! (`store::slot_ranges`): the key copy, the block at the start of every
//! slot of every run, and every record, rather than every byte.
//!
//! It holds run starts and nothing else: no count, no length, no size, no
//! name (`store::slot_runs`). A blob the slot rule cannot place is marked
//! `old`: one whose dead spans the close did not overwrite, or whose record
//! failed then. A list counts only beside the index file it was written for
//! (`index`, that file's hash); any other list, or none, means the whole
//! overwrite.
//!
//! The create writes it, and so does every close once its erase step is
//! done, and every job on the closed vault at its end. Every open, and every
//! such job, takes it out before it writes anything ([`listed`], then
//! [`remove`]), so it never describes a session or a job in progress: one in
//! a mode that overwrites whose tree has no list follows a crash, or a list
//! that could not be written, and every file joins the rewritten list. A job
//! that wrote no index after an unlock that found no list writes none, since
//! the tree on disk does not carry that note. Backups and store zips carry it
//! with `store/`.

use std::collections::BTreeMap;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::logging::{log_event, LogLevel};
use crate::paths::{write_bytes_atomic, POSITIONS_FILE_NAME};
use crate::store::{
    sha256_hex, slot_runs, VaultIndex, INDEX_DIR_NAME, INDEX_FILE_NAME, KEY_COPY_LEN,
    STORE_FORMAT_VERSION,
};

/// What `store/positions.json` holds. It is a store file, so its
/// `format_version` is the store's, the header's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PositionsList {
    format_version: u32,
    /// The hash of the index file the list was written beside
    /// (`store::index_file_hash`).
    index: String,
    /// Where the pieces of each blob a file with data names sit, by its file
    /// id.
    blobs: BTreeMap<String, Place>,
}

/// Where the pieces of one blob sit: its runs, or `old`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Place {
    /// Where each run of slots starts, in offset order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    runs: Option<Vec<u64>>,
    /// The slot rule cannot place the blob: only the whole overwrite is sure.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    old: bool,
}

impl Place {
    fn old() -> Self {
        Self {
            runs: None,
            old: true,
        }
    }

    /// A place the list may hold: runs in offset order past the key copy,
    /// or `old` alone.
    fn fits(&self) -> bool {
        match &self.runs {
            Some(runs) => {
                !self.old
                    && runs.first().is_some_and(|first| *first >= KEY_COPY_LEN)
                    && runs.windows(2).all(|pair| pair[0] < pair[1])
            }
            None => self.old,
        }
    }
}

impl PositionsList {
    /// The list of the tree `index`, sealed into the index file whose hash is
    /// `index_hash` (`store::index_file_hash`): the runs of each blob a file
    /// with data names. A blob whose chunk list gives no run is `old`.
    pub(crate) fn build(index: &VaultIndex, index_hash: String) -> Self {
        let blobs = index
            .nodes()
            .iter()
            .filter_map(|node| {
                let (file_id, size, _) = node.as_file()?;
                if size == 0 {
                    return None;
                }
                let place = match slot_runs(node) {
                    Some(runs) if !runs.is_empty() => Place {
                        runs: Some(runs),
                        old: false,
                    },
                    _ => Place::old(),
                };
                Some((file_id.to_string(), place))
            })
            .collect();
        Self {
            format_version: STORE_FORMAT_VERSION,
            index: index_hash,
            blobs,
        }
    }

    /// Mark each blob of `file_ids` the list holds as one the slot rule
    /// cannot place.
    pub(crate) fn mark_old<'a>(&mut self, file_ids: impl IntoIterator<Item = &'a str>) {
        for file_id in file_ids {
            if let Some(place) = self.blobs.get_mut(file_id) {
                *place = Place::old();
            }
        }
    }

    /// Where the runs of the blob `file_id` start; `None` when the list does
    /// not place it.
    pub(crate) fn runs_of(&self, file_id: &str) -> Option<&[u64]> {
        self.blobs.get(file_id)?.runs.as_deref()
    }

    /// True when a file of the tree the list was written for holds data in
    /// the blob `file_id`, placed or `old`.
    pub(crate) fn names(&self, file_id: &str) -> bool {
        self.blobs.contains_key(file_id)
    }
}

/// Keep the raw JSON within 1/32 of available RAM. Parsing also allocates
/// a tree, strings and run vectors, and deletion needs room for its ranges.
/// Unknown RAM or an unreliable length makes the list unusable.
pub(super) fn read_bounded(
    reader: impl Read,
    declared: u64,
    available: Option<u64>,
) -> Option<Vec<u8>> {
    if declared > available? / 32 {
        return None;
    }
    // One extra byte detects an understated ZIP size and checks EOF/CRC.
    let limit = declared + 1;
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(usize::try_from(limit).ok()?).ok()?;
    reader.take(limit).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 == declared).then_some(bytes)
}

fn read_list(store_dir: &Path) -> Option<Vec<u8>> {
    let file = crate::paths::open_nofollow(&list_path(store_dir), crate::paths::NofollowMode::Read)
        .ok()?;
    let len = file.metadata().ok()?.len();
    read_bounded(file, len, crate::sys_memory::mem_available_bytes())
}

/// The list `bytes` hold, when it counts for the index file whose hash is
/// `index_hash`: the store's number, that hash, and every place it holds as
/// [`Place::fits`] says. Anything else is no list, a list at another number
/// too: a store file whose number is not its header's is damage.
pub(crate) fn read_valid(bytes: &[u8], index_hash: &str) -> Option<PositionsList> {
    let list: PositionsList = serde_json::from_slice(bytes).ok()?;
    let counts = list.format_version == STORE_FORMAT_VERSION
        && list.index == index_hash
        && list.blobs.values().all(Place::fits);
    counts.then_some(list)
}

/// The hash of the index file `reader` holds, read through to its end, as
/// `store::index_file_hash` gives it for bytes in hand: an index file read
/// from the disk, or from a zip.
pub(crate) fn hash_index_file(mut reader: impl Read) -> io::Result<String> {
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => return Ok(sha256_hex(hasher)),
            Ok(read) => hasher.update(&buf[..read]),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
}

fn list_path(store_dir: &Path) -> PathBuf {
    store_dir.join(POSITIONS_FILE_NAME)
}

/// Write `list` into the store at `store_dir`, of the vault `vault_id`. A
/// list that cannot be written is logged and left out: every delete with no
/// key then overwrites each blob whole, until a close writes one.
pub(crate) fn write(store_dir: &Path, vault_id: &str, list: &PositionsList) {
    let written = serde_json::to_vec(list)
        .is_ok_and(|bytes| write_bytes_atomic(&list_path(store_dir), &bytes).is_ok());
    if !written {
        log_event(
            LogLevel::Warn,
            "vault_positions_unwritten",
            &[("id", vault_id)],
        );
    }
}

/// True when the store at `store_dir` holds the list of the tree an unlock
/// opened, whose index file's hash is `index_hash` (`None`: no hash is
/// known, and no list counts). Nothing is written.
pub(crate) fn listed(store_dir: &Path, index_hash: Option<&str>) -> bool {
    let Some(hash) = index_hash else {
        return false;
    };
    read_list(store_dir).is_some_and(|bytes| read_valid(&bytes, hash).is_some())
}

/// Take the list out of the store at `store_dir`, before an open or a job on
/// the closed vault writes anything. Answers whether it is gone: removed, or
/// not there. One that cannot be removed (a scanner or a sync client holding
/// it on Windows) still matches the index file beside it until a seal
/// replaces that file ([`super::closed_store::ClosedStore::take_list_out`]).
pub(crate) fn remove(store_dir: &Path) -> bool {
    #[cfg(test)]
    if FAILED_REMOVAL.with(|fail| fail.replace(false)) {
        return false;
    }
    match crate::host_fs::remove_file(list_path(store_dir)) {
        Ok(()) => true,
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}

#[cfg(test)]
thread_local! {
    /// The next removal of a list on this thread fails.
    static FAILED_REMOVAL: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Make the next removal of a list on this thread fail, as one a scanner
/// holds open fails on Windows.
#[cfg(all(test, unix))]
pub(crate) fn fail_removal() {
    FAILED_REMOVAL.with(|fail| fail.set(true));
}

/// Write the list of the tree `index`, whose index file's hash is
/// `index_hash`, into the store at `store_dir` of the vault `vault_id`, at the
/// end of a job on the closed vault, which overwrites no dead span: in a mode
/// that overwrites (`overwrites`), every blob of the rewritten list is `old`.
pub(crate) fn write_after_job(
    store_dir: &Path,
    vault_id: &str,
    index: &VaultIndex,
    index_hash: String,
    overwrites: bool,
) {
    let mut list = PositionsList::build(index, index_hash);
    if overwrites {
        list.mark_old(index.rewritten.iter().map(String::as_str));
    }
    write(store_dir, vault_id, &list);
}

/// The list of the store at `store_dir` counts for the index file beside it,
/// and is the list of `index`, the tree that file holds: every blob a file
/// with data names placed by its runs, and in a mode that overwrites
/// (`overwrites`) each blob of its rewritten list `old`.
#[cfg(all(test, unix))]
pub(crate) fn assert_lists(store_dir: &Path, index: &VaultIndex, overwrites: bool) {
    let list = read_in(store_dir).expect("a list that counts for the index beside it");
    let mut expected = PositionsList::build(index, list.index.clone());
    if overwrites {
        expected.mark_old(index.rewritten.iter().map(String::as_str));
    }
    assert_eq!(list, expected);
}

/// The list of the store at `store_dir`, when it counts for the index file
/// beside it: what a delete with no key reads before it overwrites anything.
pub(crate) fn read_in(store_dir: &Path) -> Option<PositionsList> {
    let bytes = read_list(store_dir)?;
    let index = crate::paths::open_nofollow(
        &store_dir.join(INDEX_DIR_NAME).join(INDEX_FILE_NAME),
        crate::paths::NofollowMode::Read,
    )
    .ok()?;
    read_valid(&bytes, &hash_index_file(index).ok()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn positions_need_known_ram_and_an_exact_length() {
        let bytes = b"1234".as_slice();
        assert_eq!(read_bounded(bytes, 4, Some(128)).unwrap(), bytes);
        assert!(read_bounded(bytes, 4, Some(127)).is_none());
        assert!(read_bounded(bytes, 4, None).is_none());
        assert!(read_bounded(bytes, 5, Some(1024)).is_none());
        let mut long = b"123456789".as_slice();
        assert!(read_bounded(&mut long, 4, Some(1024)).is_none());
        assert_eq!(long, b"6789");
    }

    /// A list counts only at the store's number, beside the index file it was
    /// written for.
    #[test]
    fn a_list_counts_only_at_the_stores_number_beside_its_index() {
        let hash = "sha256:aa";
        let list = |number: u32| {
            format!(
                r#"{{"format_version":{number},"index":"{hash}","blobs":{{"x":{{"runs":[4096]}}}}}}"#
            )
        };
        assert!(read_valid(list(1).as_bytes(), hash).is_some());
        assert!(read_valid(list(2).as_bytes(), hash).is_none());
        assert!(read_valid(list(1).as_bytes(), "sha256:bb").is_none());
    }
}
