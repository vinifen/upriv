//! How many bytes files take once they are in a vault: what an import checks
//! against the data folder's drive before it writes anything. Each figure is
//! an upper bound read off the layout. A blob is its key copy
//! ([`super::key_copy`]), its chunks with their nonce and tag
//! ([`super::chunk`]), and its recovery records ([`super::record`]); the
//! index names each file and each of its chunks in both of its files.

use super::header::CHUNK_SIZE;
use super::key_copy::KEY_COPY_LEN;

/// Bytes one file takes beyond its chunks, at most: its key copy, the part of
/// its recovery records that does not grow with its chunks, and its entries
/// in both index files.
const FILE_OVERHEAD: u64 = KEY_COPY_LEN + 1024;

/// Bytes one chunk takes beyond its plaintext, at most: its nonce and tag,
/// and its entries in the records and in both index files.
const CHUNK_OVERHEAD: u64 = 256;

/// The slack of a blob's last disk cluster, at most.
const CLUSTER_SLACK: u64 = 4096;

/// The disk space `files` files holding `bytes` bytes in all take in a vault,
/// at most, each with the slack of its blob's last cluster.
pub(crate) fn stored_bytes(bytes: u64, files: u64) -> u64 {
    // Each file's last chunk may be partial: at most one more chunk per file.
    let chunks = (bytes / u64::from(CHUNK_SIZE)).saturating_add(files);
    bytes
        .saturating_add(files.saturating_mul(FILE_OVERHEAD + CLUSTER_SLACK))
        .saturating_add(chunks.saturating_mul(CHUNK_OVERHEAD))
}

/// The largest file whose blob fits in a file of `limit` bytes.
pub(crate) fn largest_storable(limit: u64) -> u64 {
    let room = limit.saturating_sub(FILE_OVERHEAD);
    // `room` is less than `chunks` whole chunks with their overhead, so a file
    // of what is left after that overhead starts at most `chunks` chunks.
    let chunks = room / (u64::from(CHUNK_SIZE) + CHUNK_OVERHEAD) + 1;
    room.saturating_sub(chunks.saturating_mul(CHUNK_OVERHEAD))
}

#[cfg(test)]
mod tests {
    #[allow(unused_imports)]
    use crate::host_fs::HostFsQuery;

    use super::*;
    use crate::store::{KdfUnlockPreset, BLOB_FILE_SUFFIX, DATA_DIR_NAME};
    use crate::test_support::{quiet_config, vault_root_with};

    /// FAT32's limit: no file of 4 GiB or more.
    const FAT32: u64 = u32::MAX as u64;

    /// The size of the blob a file of `bytes` bytes becomes, at most.
    fn blob_bytes(bytes: u64) -> u64 {
        let chunks = bytes.div_ceil(u64::from(CHUNK_SIZE)).max(1);
        bytes
            .saturating_add(FILE_OVERHEAD)
            .saturating_add(chunks.saturating_mul(CHUNK_OVERHEAD))
    }

    #[test]
    fn the_largest_storable_file_fits_and_one_chunk_more_does_not() {
        for limit in [FAT32, 10 * 1024 * 1024] {
            let largest = largest_storable(limit);
            assert!(blob_bytes(largest) <= limit, "{limit}");
            assert!(
                blob_bytes(largest + u64::from(CHUNK_SIZE)) > limit,
                "{limit}"
            );
        }
    }

    #[test]
    fn many_small_files_count_their_own_overhead() {
        assert_eq!(stored_bytes(0, 0), 0);
        let one = stored_bytes(100, 1);
        assert!(one >= 100 + KEY_COPY_LEN + CLUSTER_SLACK);
        assert_eq!(stored_bytes(200, 2), 2 * one);
    }

    /// The blobs under `store/data/`, with their sizes.
    fn blobs(root: &crate::paths::VaultRoot) -> Vec<u64> {
        let data = root.vault_store_dir("notes").unwrap().join(DATA_DIR_NAME);
        let mut sizes = Vec::new();
        for shard in std::fs::read_dir(data).unwrap().flatten() {
            for blob in std::fs::read_dir(shard.path())
                .into_iter()
                .flatten()
                .flatten()
            {
                if blob
                    .file_name()
                    .to_string_lossy()
                    .ends_with(BLOB_FILE_SUFFIX)
                {
                    sizes.push(blob.metadata().unwrap().len());
                }
            }
        }
        sizes
    }

    #[test]
    fn a_real_blob_fits_its_figure_with_little_to_spare() {
        let (_tmp, root) = vault_root_with(&[]);
        let password = b"pass-word-ok";
        crate::vault::create_vault(
            &root,
            quiet_config("notes", "Notes"),
            password,
            KdfUnlockPreset::M32,
        )
        .unwrap();
        crate::open_vault(&root, "notes", password).unwrap();
        let bytes = vec![7u8; 3 * CHUNK_SIZE as usize + 11];
        crate::vault::fs_write_file(&root, "notes", "/big.bin", &bytes).unwrap();
        // The close writes the record of every blob written since the open.
        crate::close_vault(&root, "notes").unwrap();

        let blob = blobs(&root).into_iter().max().unwrap();
        let figure = blob_bytes(bytes.len() as u64);
        assert!(blob <= figure, "{blob} <= {figure}");
        assert!(figure - blob < 2048, "{figure} - {blob}");
    }
}
