//! How many bytes files take once they are in a vault: what an import checks
//! against the data folder's drive before it writes anything. Each figure is
//! an upper bound read off the layout. A blob is its key copy
//! ([`super::key_copy`]), its chunks with their nonce and tag
//! ([`super::chunk`]), and its recovery records ([`super::record`]); the
//! index names each file and each of its chunks in both of its files. Each
//! figure counts the filler a vault that hides its sizes adds
//! ([`super::padme`]), so it holds for every vault.

use super::header::CHUNK_SIZE;
use super::key_copy::KEY_COPY_LEN;
use super::padme::padme_floor;

/// Bytes one file takes beyond its chunks, at most: its key copy, the part of
/// its recovery records that does not grow with its chunks, and its entries
/// in both index files.
const FILE_OVERHEAD: u64 = KEY_COPY_LEN + 1024;

/// Bytes one chunk takes beyond its plaintext, at most: its nonce and tag,
/// and its entries in the records and in both index files.
const CHUNK_OVERHEAD: u64 = 256;

/// The slack of a blob's last disk cluster, at most.
const CLUSTER_SLACK: u64 = 4096;

/// A padded blob grows by less than this share of its length, plus
/// [`PADDING_PER_FILE`]: Padmé rounds a length of 64 KiB or more up by less
/// than a 32nd of it, and a shorter one, never under the key copy's 4 KiB,
/// by less than 2 KiB.
const PADDING_SHARE: u64 = 32;
const PADDING_PER_FILE: u64 = 2048;

/// The disk space `files` files holding `bytes` bytes in all take in a vault,
/// at most, each with the slack of its blob's last cluster and its filler.
pub(crate) fn stored_bytes(bytes: u64, files: u64) -> u64 {
    // Each file's last chunk may be partial: at most one more chunk per file.
    let chunks = (bytes / u64::from(CHUNK_SIZE)).saturating_add(files);
    let blobs = bytes
        .saturating_add(files.saturating_mul(FILE_OVERHEAD + CLUSTER_SLACK))
        .saturating_add(chunks.saturating_mul(CHUNK_OVERHEAD));
    blobs
        .saturating_add(blobs / PADDING_SHARE)
        .saturating_add(files.saturating_mul(PADDING_PER_FILE))
}

/// The largest file whose blob, padded, fits in a file of `limit` bytes: its
/// blob may reach the largest Padmé length at or below `limit`.
pub(crate) fn largest_storable(limit: u64) -> u64 {
    let room = padme_floor(limit).saturating_sub(FILE_OVERHEAD);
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
    use crate::store::padme::padme;
    use crate::store::{BLOB_FILE_SUFFIX, DATA_DIR_NAME};
    use crate::test_support::FAST_KDF;
    use crate::test_support::{quiet_config, vault_root_with};

    /// FAT32's limit: no file of 4 GiB or more.
    const FAT32: u64 = u32::MAX as u64;

    /// The size of the blob a file of `bytes` bytes becomes, at most, padded
    /// when the vault hides its sizes.
    fn blob_bytes(bytes: u64, hide_sizes: bool) -> u64 {
        let chunks = bytes.div_ceil(u64::from(CHUNK_SIZE)).max(1);
        let blob = bytes
            .saturating_add(FILE_OVERHEAD)
            .saturating_add(chunks.saturating_mul(CHUNK_OVERHEAD));
        if hide_sizes {
            padme(blob)
        } else {
            blob
        }
    }

    #[test]
    fn the_largest_storable_file_fits_and_one_chunk_more_does_not() {
        for limit in [FAT32, 10 * 1024 * 1024] {
            let largest = largest_storable(limit);
            assert!(blob_bytes(largest, true) <= limit, "{limit}");
            assert!(
                blob_bytes(largest + u64::from(CHUNK_SIZE), true) > limit,
                "{limit}"
            );
        }
    }

    /// Padded, files of any size take no more than the figure says.
    #[test]
    fn the_figure_holds_padded_blobs() {
        for (size, files) in [
            (0u64, 1u64),
            (100, 1),
            (70_000, 3),
            (5 * 1024 * 1024, 2),
            (3 << 30, 1),
        ] {
            let taken = files * (blob_bytes(size, true) + CLUSTER_SLACK);
            assert!(taken <= stored_bytes(size * files, files), "{size}");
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

    /// Shown as it is or padded, a real blob fits its figure, with less to
    /// spare than 2 KiB, and one rounding step when padded.
    #[test]
    fn a_real_blob_fits_its_figure_with_little_to_spare() {
        for hide_sizes in [false, true] {
            let (_tmp, root) = vault_root_with(&[]);
            let password = b"pass-word-ok";
            let mut config = quiet_config("notes", "Notes");
            config.security.hide_sizes = hide_sizes;
            crate::vault::create_vault(&root, config, password, FAST_KDF).unwrap();
            crate::open_vault(&root, "notes", password).unwrap();
            let bytes = vec![7u8; 3 * CHUNK_SIZE as usize + 11];
            crate::vault::fs_write_file(&root, "notes", "/big.bin", &bytes).unwrap();
            // The close writes the record of every blob written since the open.
            crate::close_vault(&root, "notes").unwrap();

            let blob = blobs(&root).into_iter().max().unwrap();
            let figure = blob_bytes(bytes.len() as u64, hide_sizes);
            assert!(blob <= figure, "{blob} <= {figure}");
            let step = if hide_sizes {
                padme(figure + 1) - figure
            } else {
                0
            };
            assert!(figure - blob < 2048 + step, "{figure} - {blob}");
        }
    }
}
