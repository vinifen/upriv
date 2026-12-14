# Upriv vault
# Bóveda de Upriv
# Upriv 保险库
# Upriv वॉल्ट

This zip is a vault for the Upriv app. Open it in Upriv.
Este zip es una bóveda de la aplicación Upriv. Ábralo en Upriv.
此 zip 是 Upriv 应用的保险库。请在 Upriv 中打开。
यह zip Upriv ऐप का वॉल्ट है। इसे Upriv में खोलें।

Vault settings are in `config.toml`.
La configuración de la bóveda está en `config.toml`.
保险库设置在 `config.toml`。
वॉल्ट की सेटिंग `config.toml` में है।

`store/` is ciphertext. Leave it unchanged.
`store/` es texto cifrado. No lo modifique.
`store/` 是密文。请勿修改。
`store/` सिफरटेक्स्ट है। इसे न बदलें।

This zip has no zip password. The vault password works only in Upriv.

Size: {{size}}
`store/` only, rounded. The zip file is a little larger.

Created: {{created}}

## Format summary (`format_version` 1)
- KDF: Argon2id v0x13 (32-byte KEK, UTF-8 NFC password, empty secret/AD, params & 16-byte salt in `store/header/vault.header`)
- Key wrap: XChaCha20-Poly1305 (`nonce(24) || ct || tag(16)`) over `generation(u32 LE) || since(u32 LE) || n * (key_id(u32 LE) || key(32))`; HKDF-SHA256 (`salt=None`) subkeys per key: `upriv-content-key-v1` (32 B), `upriv-index-key-v1` (64 B), `upriv-record-key-v1` (32 B), `upriv-logical-hash-v1` (32 B)
- Index (`store/index/root.idx.enc`): `"UPRI" || format_version(u32 LE) || nonce(16) || tag(16) || ct` (AES-256-SIV, AD `[index_aad, nonce]`) over UTF-8 JSON tree
- Chunks (`store/data/<hh>/<file_id>.blob`, after 4096-byte `UPRK` key copy, offset >= 4096, 256 KiB plaintext): XChaCha20-Poly1305 (`nonce(24) || ct || tag(16)`), `chunk_version = SHA-256("upriv-chunk-version-v1" || nonce)[0..8]` hex
- Compact JSON AAD field orders (struct field order, no whitespace):
  - Wrap/Index: `format_version`, `content_identity`, `kdf` (`alg`, `memory_kib`, `time_cost`, `parallelism`, `salt_b64`), `aead`, `name_cipher`, `chunk_size`, `kind` (`"wrap"` / `"index"`)
  - Chunk: `format_version`, `content_identity`, `aead`, `chunk_size`, `kind`, `file_id`, `chunk_index`, `chunk_len`, `chunk_version` (`"chunk"`)
  - Record: `format_version`, `content_identity`, `aead`, `kind`, `file_id`, `seq` (`"record"`)
