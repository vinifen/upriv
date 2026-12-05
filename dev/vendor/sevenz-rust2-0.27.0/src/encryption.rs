// Changed by Upriv (see the vendor MANIFEST.txt): re-exports
// `clear_aes_key_cache`.

#[cfg(feature = "aes256")]
mod aes;
mod password;

#[cfg(feature = "aes256")]
pub use aes::clear_aes_key_cache;
#[cfg(feature = "aes256")]
pub(crate) use aes::*;
pub use password::*;
