# Upriv vault

To use this vault, choose New vault in Upriv, then Import vault file, and select this ZIP or the folder it unzips to. It keeps its password.

**The ZIP itself has no password.** Upriv encrypts the vault contents inside `store/`. Anyone with the ZIP can read this README and the vault settings in `vault_settings.toml`.

**Leave `store/` unchanged.** Editing or removing files there can prevent Upriv from opening the vault.

## Copy details

- Created: {{created}}
- Size: {{size}}

The size is rounded and covers only `store/`. The complete ZIP is slightly larger.

## Format summary (`format_version` 1)

- KDF: Argon2id v0x13 (32-byte KEK, UTF-8 NFC password, empty secret/AD, params & 16-byte salt in `store/header/vault.header`)
- Key wrap: XChaCha20-Poly1305 (`nonce(24) || ct || tag(16)`) over `generation(u32 LE) || since(u32 LE) || n * (key_id(u32 LE) || key(32))`
- HKDF-SHA256 (`salt=None`) subkeys per key: `upriv-content-key-v1` (32 B), `upriv-index-key-v1` (64 B), `upriv-record-key-v1` (32 B), `upriv-logical-hash-v1` (32 B)
- Index (`store/index/root.idx.enc`): `"UPRI" || format_version(u32 LE) || nonce(16) || tag(16) || ct` (AES-256-SIV, AD `[index_aad, nonce]`) over UTF-8 JSON tree
- Chunks (`store/data/<hh>/<file_id>.blob`, after 4096-byte `UPRK` key copy, offset >= 4096, 256 KiB plaintext): XChaCha20-Poly1305 (`nonce(24) || ct || tag(16)`), `chunk_version = SHA-256("upriv-chunk-version-v1" || nonce)[0..8]` hex

### Additional authenticated data (AAD)

Upriv serializes these fields as compact JSON in the order shown, without whitespace.

- Wrap/Index: `format_version`, `content_identity`, `kdf` (`alg`, `memory_kib`, `time_cost`, `parallelism`, `salt_b64`), `aead`, `name_cipher`, `chunk_size`, `kind` (`"wrap"` / `"index"`)
- Chunk: `format_version`, `content_identity`, `aead`, `chunk_size`, `kind`, `file_id`, `chunk_index`, `chunk_len`, `chunk_version` (`"chunk"`)
- Record: `format_version`, `content_identity`, `aead`, `kind`, `file_id`, `seq` (`"record"`)
