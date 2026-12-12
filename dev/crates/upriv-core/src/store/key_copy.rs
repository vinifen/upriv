//! Every blob's key copy: the first 4096 bytes of `store/data/<hh>/<id>.blob`,
//! a copy of the header block it was written under.
//!
//! ```text
//! 0     magic "UPRK"                                        4
//! 4     format_version (u32 LE)                             4
//! 8     content identity                                   16
//! 24    file id                                            16
//! 40    memory_kib, time_cost, parallelism (u32 LE each)   12
//! 52    salt                                               16
//! 68    generation (u32 LE)                                 4
//! 72    key count n (u32 LE, 1..=8)                         4
//! 76    wrap nonce                                         24
//! 100   wrap ciphertext and tag            8 + 36·n + 16  (at most 312)
//! …     zeros up to 4096
//! ```
//!
//! `format_version` is the store's number, the header's: a blob tells it
//! where no header can (a failed unlock's sample, the rebuild), so a lost
//! header over blobs a newer Upriv wrote reads as needing a newer Upriv.
//!
//! Bytes 76 onward are the header block's `wrapped_keys_b64`, byte for byte.
//! With bytes 8 to 67 they rebuild the wrap AAD (the cipher names and the
//! chunk size are fixed by the format), so the password opens a key copy
//! exactly as it opens that block, and a blob whose header is lost still opens
//! ([`super::keys::Keyring::open_unlisted`]). Writing one needs no password:
//! it is copied from the block. The file id is there so a blob whose name was
//! lost still opens; the chunk and record AADs authenticate it, so a wrong id
//! opens nothing. The key ids and `since` are inside the wrap.
//!
//! The block fills a storage page of its own: a write of it cut short on flash
//! storage spoils only the key copy, which the header restores, never the
//! start of the file's first chunk. Chunks start at [`KEY_COPY_LEN`].
//!
//! A key copy is **good** when its generation equals the header's top block:
//! then it is that block, byte for byte. Only a failed unlock, the pass that
//! makes key copies good again, the rebuild, and a recovery tool read one; an
//! open, a read, a write, or an export of a vault that opens never does.

use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use uuid::Uuid;

use super::header::{HeaderKdf, KDF_ALG, STORE_FORMAT_VERSION};
use super::kdf::{Kek, SALT_LEN};
use super::keys::{wrapped_len, Keyring, MAX_KEYS};
use crate::config::tolerant::{FileKind, Version};
use crate::error::{Result, UprivError};

/// Bytes of the key copy at the start of every blob; its first chunk starts
/// here.
pub const KEY_COPY_LEN: u64 = 4096;
/// Bytes of a key copy before its wrap: all a failed unlock reads of a blob.
pub(crate) const KEY_COPY_PREFIX_LEN: usize = 76;
const MAGIC: [u8; 4] = *b"UPRK";

/// What a key copy says before its wrap, readable with no password.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct KeyCopyPrefix {
    pub identity: Uuid,
    pub file_id: Uuid,
    pub kdf: HeaderKdf,
    pub generation: u32,
    /// How many keys the wrap holds.
    pub keys: usize,
}

/// A whole key copy as read from a blob.
#[derive(Debug, Clone)]
pub(crate) struct KeyCopy {
    pub prefix: KeyCopyPrefix,
    wrapped: Vec<u8>,
}

impl KeyCopy {
    /// Open the keyring this key copy holds with `kek`, derived from the
    /// password under [`KeyCopyPrefix::kdf`].
    pub(crate) fn open(&self, kek: &Kek) -> Result<Keyring> {
        Keyring::open_unlisted(
            self.prefix.identity,
            self.prefix.generation,
            self.prefix.kdf.clone(),
            &self.wrapped,
            kek,
        )
    }
}

/// The key copy of the blob of `file_id`, from the block `keys` came from.
pub(crate) fn encode(keys: &Keyring, file_id: Uuid) -> Result<Box<[u8; KEY_COPY_LEN as usize]>> {
    let block = keys.block();
    let wrapped = block.wrapped()?;
    let salt = block.kdf.salt().unwrap_or([0u8; SALT_LEN]);
    let mut out = Box::new([0u8; KEY_COPY_LEN as usize]);
    out[0..4].copy_from_slice(&MAGIC);
    out[4..8].copy_from_slice(&STORE_FORMAT_VERSION.to_le_bytes());
    out[8..24].copy_from_slice(keys.identity().as_bytes());
    out[24..40].copy_from_slice(file_id.as_bytes());
    out[40..44].copy_from_slice(&block.kdf.memory_kib.to_le_bytes());
    out[44..48].copy_from_slice(&block.kdf.time_cost.to_le_bytes());
    out[48..52].copy_from_slice(&block.kdf.parallelism.to_le_bytes());
    out[52..68].copy_from_slice(&salt);
    out[68..72].copy_from_slice(&block.generation.to_le_bytes());
    out[72..76].copy_from_slice(&(block.key_ids.len() as u32).to_le_bytes());
    out[KEY_COPY_PREFIX_LEN..KEY_COPY_PREFIX_LEN + wrapped.len()].copy_from_slice(&wrapped);
    Ok(out)
}

/// Write the key copy of the blob of `file_id` over its first
/// [`KEY_COPY_LEN`] bytes. The caller flushes the blob.
pub(crate) fn write_key_copy(
    file: &mut crate::host_fs::File,
    keys: &Keyring,
    file_id: Uuid,
) -> Result<()> {
    let bytes = encode(keys, file_id)?;
    file.seek(SeekFrom::Start(0))?;
    file.write_all(bytes.as_slice())?;
    Ok(())
}

/// Read the first [`KEY_COPY_PREFIX_LEN`] bytes as a key copy's prefix:
/// `None` when they are not one (no magic, no number Upriv writes, settings
/// out of bounds, no keys), [`UprivError::FileTooNew`] (kind `blob`) when a
/// newer Upriv wrote it. Nothing past its number is read then.
pub(crate) fn decode_prefix(bytes: &[u8; KEY_COPY_PREFIX_LEN]) -> Result<Option<KeyCopyPrefix>> {
    if bytes[0..4] != MAGIC {
        return Ok(None);
    }
    let word = |at: usize| u32::from_le_bytes(bytes[at..at + 4].try_into().expect("four bytes"));
    match Version::of_binary(word(4), STORE_FORMAT_VERSION) {
        Version::Readable => {}
        Version::TooNew(format_version) => {
            return Err(UprivError::FileTooNew {
                file: FileKind::Blob,
                format_version,
            })
        }
        Version::Unreadable => return Ok(None),
    }
    let keys = word(72) as usize;
    if !(1..=MAX_KEYS).contains(&keys) {
        return Ok(None);
    }
    let kdf = HeaderKdf {
        alg: KDF_ALG.to_string(),
        memory_kib: word(40),
        time_cost: word(44),
        parallelism: word(48),
        salt_b64: B64.encode(&bytes[52..68]),
    };
    if kdf.cost().is_none() {
        return Ok(None);
    }
    let (Ok(identity), Ok(file_id)) = (
        Uuid::from_slice(&bytes[8..24]),
        Uuid::from_slice(&bytes[24..40]),
    ) else {
        return Ok(None);
    };
    Ok(Some(KeyCopyPrefix {
        identity,
        file_id,
        kdf,
        generation: word(68),
        keys,
    }))
}

/// The prefix of the key copy of the blob at `path`: `None` when it holds
/// none or cannot be read, [`UprivError::FileTooNew`] for a newer Upriv's
/// ([`decode_prefix`]).
pub(crate) fn read_prefix(path: &Path) -> Result<Option<KeyCopyPrefix>> {
    let Some((_, prefix)) = open_prefix(path)? else {
        return Ok(None);
    };
    Ok(Some(prefix))
}

/// The whole key copy of the blob at `path`, as [`read_prefix`] answers.
pub(crate) fn read_key_copy(path: &Path) -> Result<Option<KeyCopy>> {
    let Some((mut file, prefix)) = open_prefix(path)? else {
        return Ok(None);
    };
    let mut wrapped = vec![0u8; wrapped_len(prefix.keys)];
    if file.read_exact(&mut wrapped).is_err() {
        return Ok(None);
    }
    Ok(Some(KeyCopy { prefix, wrapped }))
}

/// The blob at `path`, open past its key copy's prefix, and that prefix.
fn open_prefix(path: &Path) -> Result<Option<(crate::host_fs::File, KeyCopyPrefix)>> {
    let Ok(mut file) = crate::paths::open_nofollow(path, crate::paths::NofollowMode::Read) else {
        return Ok(None);
    };
    let mut bytes = [0u8; KEY_COPY_PREFIX_LEN];
    if file.read_exact(&mut bytes).is_err() {
        return Ok(None);
    }
    Ok(decode_prefix(&bytes)?.map(|prefix| (file, prefix)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::header::HeaderKdf;
    use crate::store::keys::KeyId;
    use crate::test_support::FAST_KDF;

    fn keyring() -> (Keyring, Kek) {
        let kdf = HeaderKdf::fresh(FAST_KDF);
        let kek = Kek::new([3u8; 32]);
        (Keyring::create(Uuid::new_v4(), kdf, &kek).unwrap(), kek)
    }

    #[test]
    fn a_key_copy_is_its_block_byte_for_byte_after_the_prefix() {
        let (keys, _) = keyring();
        let file_id = Uuid::new_v4();
        let bytes = encode(&keys, file_id).unwrap();
        assert_eq!(bytes.len(), 4096);
        assert_eq!(&bytes[0..4], b"UPRK");
        assert_eq!(&bytes[4..8], 1u32.to_le_bytes().as_slice());
        assert_eq!(&bytes[8..24], keys.identity().as_bytes());
        assert_eq!(&bytes[24..40], file_id.as_bytes());
        let block = keys.block();
        assert_eq!(
            &bytes[40..52],
            [
                block.kdf.memory_kib.to_le_bytes(),
                block.kdf.time_cost.to_le_bytes(),
                block.kdf.parallelism.to_le_bytes(),
            ]
            .concat()
            .as_slice()
        );
        assert_eq!(&bytes[52..68], block.kdf.salt().unwrap().as_slice());
        assert_eq!(&bytes[68..72], 1u32.to_le_bytes().as_slice());
        assert_eq!(&bytes[72..76], 1u32.to_le_bytes().as_slice());
        let wrapped = block.wrapped().unwrap();
        assert_eq!(&bytes[76..76 + wrapped.len()], wrapped.as_slice());
        assert!(bytes[76 + wrapped.len()..].iter().all(|byte| *byte == 0));
    }

    #[test]
    fn a_key_copy_opens_with_the_password_as_its_block_does() {
        let (keys, kek) = keyring();
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("a.blob");
        let file_id = Uuid::new_v4();
        crate::host_fs::write(&path, encode(&keys, file_id).unwrap().as_slice()).unwrap();

        let prefix = read_prefix(&path).unwrap().unwrap();
        assert_eq!(prefix.identity, keys.identity());
        assert_eq!(prefix.file_id, file_id);
        assert_eq!(prefix.generation, 1);
        assert_eq!(prefix.kdf, keys.block().kdf);

        let copy = read_key_copy(&path).unwrap().unwrap();
        let opened = copy.open(&kek).unwrap();
        assert_eq!(opened.write_id(), KeyId::new(1));
        assert_eq!(opened.write_content(), keys.write_content());
        assert_eq!(opened.block(), keys.block());
        assert!(copy.open(&Kek::new([4u8; 32])).is_err());
    }

    #[test]
    fn bytes_that_are_no_key_copy_have_no_prefix() {
        let (keys, _) = keyring();
        let good = encode(&keys, Uuid::new_v4()).unwrap();
        let prefix = |edit: &dyn Fn(&mut [u8; KEY_COPY_PREFIX_LEN])| {
            let mut bytes: [u8; KEY_COPY_PREFIX_LEN] =
                good[..KEY_COPY_PREFIX_LEN].try_into().unwrap();
            edit(&mut bytes);
            decode_prefix(&bytes).unwrap()
        };
        assert!(prefix(&|_| {}).is_some());
        assert!(prefix(&|bytes| bytes[0] = b'X').is_none());
        assert!(prefix(&|bytes| bytes[4..8].copy_from_slice(&0u32.to_le_bytes())).is_none());
        assert!(prefix(&|bytes| bytes[72..76].copy_from_slice(&0u32.to_le_bytes())).is_none());
        assert!(prefix(&|bytes| bytes[72..76].copy_from_slice(&9u32.to_le_bytes())).is_none());
        assert!(prefix(&|bytes| bytes[40..44].copy_from_slice(&1u32.to_le_bytes())).is_none());
        // A key copy states its lanes: one on other than 4 lanes is none.
        for lanes in [1u32, 2, 3, 5] {
            assert!(
                prefix(&|bytes| bytes[48..52].copy_from_slice(&lanes.to_le_bytes())).is_none(),
                "{lanes} lanes"
            );
        }
    }

    /// A key copy a newer Upriv wrote says so, whatever follows its number,
    /// and its blob reads as one: nothing past the number is read.
    #[test]
    fn a_key_copy_at_a_higher_number_is_a_newer_upriv_s() {
        let (keys, _) = keyring();
        let mut bytes = encode(&keys, Uuid::new_v4()).unwrap();
        bytes[4..8].copy_from_slice(&2u32.to_le_bytes());
        bytes[8..KEY_COPY_PREFIX_LEN].fill(0xee);
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("a.blob");
        crate::host_fs::write(&path, bytes.as_slice()).unwrap();
        for read in [
            read_prefix(&path).map(|_| ()),
            read_key_copy(&path).map(|_| ()),
        ] {
            assert!(matches!(
                read,
                Err(UprivError::FileTooNew {
                    file: FileKind::Blob,
                    format_version: 2
                })
            ));
        }
    }
}
