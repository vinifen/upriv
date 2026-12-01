//! XChaCha20-Poly1305 wrap/chunks and AES-SIV index seal.

use aes_siv::{
    aead::{generic_array::GenericArray, Aead, KeyInit, Payload},
    Aes256SivAead,
};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use rand::RngCore;
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::error::{Result, UprivError};

/// Bytes of one key of a keyring ([`super::keys`]).
pub const KEY_LEN: usize = 32;
pub const CONTENT_KEY_LEN: usize = 32;
pub const INDEX_KEY_LEN: usize = 64;
pub const RECORD_KEY_LEN: usize = 32;
pub const LOGICAL_HASH_KEY_LEN: usize = 32;
pub const XCHACHA_NONCE_LEN: usize = 24;
/// Poly1305 tag appended by XChaCha20-Poly1305.
pub const XCHACHA_TAG_LEN: usize = 16;
pub const AES_SIV_NONCE_LEN: usize = 16;
/// The synthetic IV AES-SIV puts before the ciphertext.
pub const AES_SIV_TAG_LEN: usize = 16;

const HKDF_CONTENT_INFO: &[u8] = b"upriv-content-key-v1";
const HKDF_INDEX_INFO: &[u8] = b"upriv-index-key-v1";
const HKDF_RECORD_INFO: &[u8] = b"upriv-record-key-v1";
const HKDF_LOGICAL_HASH_INFO: &[u8] = b"upriv-logical-hash-v1";

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes
}

pub fn random_key() -> Zeroizing<[u8; KEY_LEN]> {
    Zeroizing::new(random_bytes())
}

pub type ContentKey = Zeroizing<[u8; CONTENT_KEY_LEN]>;
pub type IndexKey = Zeroizing<[u8; INDEX_KEY_LEN]>;
pub type RecordKey = Zeroizing<[u8; RECORD_KEY_LEN]>;
pub type LogicalHashKey = Zeroizing<[u8; LOGICAL_HASH_KEY_LEN]>;

/// One key per layer of the store, each its own HKDF label of one key of the
/// keyring, so no layer shares a key with another.
#[derive(Clone)]
pub struct LayerKeys {
    /// File chunks.
    pub content: ContentKey,
    /// The sealed tree.
    pub index: IndexKey,
    /// The recovery records blobs carry ([`super::record`]).
    pub record: RecordKey,
    /// Keyed logical content digest written to `persistence.json`.
    pub logical_hash: LogicalHashKey,
}

/// HKDF-SHA256, `salt=None` (RFC 5869 zeros). Intentional: IKM is a 32-byte
/// CSPRNG key. Do not add a public salt without a `format_version` bump.
pub fn derive_layer_keys(key: &[u8; KEY_LEN]) -> Result<LayerKeys> {
    let hk = Hkdf::<Sha256>::new(None, key);
    let mut content = Zeroizing::new([0u8; CONTENT_KEY_LEN]);
    hk.expand(HKDF_CONTENT_INFO, content.as_mut())
        .map_err(|_| store_err("HKDF content key expand failed"))?;
    let mut index = Zeroizing::new([0u8; INDEX_KEY_LEN]);
    hk.expand(HKDF_INDEX_INFO, index.as_mut())
        .map_err(|_| store_err("HKDF index key expand failed"))?;
    let mut record = Zeroizing::new([0u8; RECORD_KEY_LEN]);
    hk.expand(HKDF_RECORD_INFO, record.as_mut())
        .map_err(|_| store_err("HKDF record key expand failed"))?;
    let mut logical_hash = Zeroizing::new([0u8; LOGICAL_HASH_KEY_LEN]);
    hk.expand(HKDF_LOGICAL_HASH_INFO, logical_hash.as_mut())
        .map_err(|_| store_err("HKDF logical hash key expand failed"))?;
    Ok(LayerKeys {
        content,
        index,
        record,
        logical_hash,
    })
}

/// `nonce || XChaCha20-Poly1305(plaintext) || tag` under a fresh random nonce.
pub fn encrypt_xchacha(key: &[u8; 32], plaintext: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    encrypt_xchacha_with_nonce(key, &random_bytes(), plaintext, aad)
}

/// [`encrypt_xchacha`] under `nonce`, for a seal whose AAD binds a value
/// derived from the nonce (a chunk's version). The caller draws the nonce
/// fresh from the CSPRNG for each seal: one never seals twice under it.
pub fn encrypt_xchacha_with_nonce(
    key: &[u8; 32],
    nonce: &[u8; XCHACHA_NONCE_LEN],
    plaintext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>> {
    if aad.is_empty() {
        return Err(store_err("AAD required for XChaCha encrypt"));
    }
    let cipher = XChaCha20Poly1305::new(key.into());
    let ciphertext = cipher
        .encrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| store_err("XChaCha20-Poly1305 encrypt failed"))?;
    let mut out = Vec::with_capacity(XCHACHA_NONCE_LEN + ciphertext.len());
    out.extend_from_slice(nonce);
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

pub fn decrypt_xchacha(key: &[u8; 32], blob: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    if blob.len() <= XCHACHA_NONCE_LEN {
        return Err(UprivError::WrongPassword);
    }
    let (nonce_bytes, rest) = blob.split_at(XCHACHA_NONCE_LEN);
    let cipher = XChaCha20Poly1305::new(key.into());
    let nonce = XNonce::from_slice(nonce_bytes);
    cipher
        .decrypt(nonce, Payload { msg: rest, aad })
        .map_err(|_| UprivError::WrongPassword)
}

/// AES-SIV (crate `aes-siv` 0.7.0 — no public audit; constant-time warning is
/// residual). Do **not** replace with OpenSSL EVP AES-SIV (CVE-2026-45446) or a
/// hand-rolled SIV.
pub fn seal_index(
    index_key: &[u8; INDEX_KEY_LEN],
    plaintext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>> {
    if aad.is_empty() {
        return Err(store_err("AAD required for AES-SIV index seal"));
    }
    let cipher = Aes256SivAead::new(GenericArray::from_slice(index_key));
    let nonce_bytes = random_bytes::<AES_SIV_NONCE_LEN>();
    let nonce = GenericArray::from_slice(&nonce_bytes);
    let ciphertext = cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| store_err("AES-SIV index seal failed"))?;
    let mut out = Vec::with_capacity(AES_SIV_NONCE_LEN + ciphertext.len());
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

pub fn open_index(index_key: &[u8; INDEX_KEY_LEN], blob: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    if aad.is_empty() {
        return Err(store_err("AAD required for AES-SIV index open"));
    }
    if blob.len() <= AES_SIV_NONCE_LEN {
        return Err(store_err("index blob truncated"));
    }
    let (nonce_bytes, rest) = blob.split_at(AES_SIV_NONCE_LEN);
    let cipher = Aes256SivAead::new(GenericArray::from_slice(index_key));
    let nonce = GenericArray::from_slice(nonce_bytes);
    cipher
        .decrypt(nonce, Payload { msg: rest, aad })
        .map_err(|_| store_err("AES-SIV index open failed"))
}

fn store_err(detail: &str) -> UprivError {
    UprivError::VaultStoreInvalid {
        path: std::path::PathBuf::from(crate::paths::STORE_DIR_NAME),
        detail: detail.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_layer_has_its_own_key() {
        let master = [9u8; KEY_LEN];
        let keys = derive_layer_keys(&master).unwrap();
        let record = keys.record.as_slice();
        assert_ne!(record, keys.content.as_slice());
        assert_ne!(record, &keys.index[..RECORD_KEY_LEN]);
        assert_ne!(record, &keys.index[RECORD_KEY_LEN..]);
        assert_ne!(keys.content.as_slice(), &keys.index[..CONTENT_KEY_LEN]);
        let again = derive_layer_keys(&master).unwrap();
        assert_eq!(again.record.as_slice(), record);
        assert_eq!(again.content.as_slice(), keys.content.as_slice());
        assert_eq!(again.index.as_slice(), keys.index.as_slice());
    }

    #[test]
    fn encrypt_xchacha_rejects_empty_aad() {
        let key = [7u8; 32];
        let err = encrypt_xchacha(&key, b"pt", b"").unwrap_err();
        assert!(matches!(err, UprivError::VaultStoreInvalid { .. }));
    }

    #[test]
    fn seal_index_rejects_empty_aad() {
        let key = [7u8; INDEX_KEY_LEN];
        let err = seal_index(&key, b"pt", b"").unwrap_err();
        assert!(matches!(err, UprivError::VaultStoreInvalid { .. }));
    }

    /// AES-NI, ARMv8 AES (`aes_armv8`), and the software AES must seal the
    /// same bytes, or an index written on one CPU would not open on another.
    /// Recorded with AES-NI and with `--cfg aes_force_soft`.
    #[test]
    fn aes_siv_seals_the_same_bytes_on_every_aes_backend() {
        let cipher = Aes256SivAead::new(GenericArray::from_slice(&[0x42u8; INDEX_KEY_LEN]));
        let nonce = GenericArray::from_slice(&[0x24u8; AES_SIV_NONCE_LEN]);
        let sealed = cipher
            .encrypt(
                nonce,
                Payload {
                    msg: &[0x5au8; 100],
                    aad: b"upriv-index",
                },
            )
            .unwrap();
        let hex: String = sealed.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(
            hex,
            concat!(
                "68b09ff13be19ad393750a93e249bcf7749ea29168014b64331e5a689c702db8",
                "f1b3eba3218b961436969715f30a0287bc9f713c599f3752e4af4f5a542e1b32",
                "c035c69b445ccdee58a2f849bc39a679e8b9e70959c8adf7065533fe3bf61381",
                "f9a36ed5a1a96e41aa8999ebcafc574804897f78",
            )
        );
    }
}
