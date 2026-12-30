# No durable plaintext (`encrypted`)

## Hard rule

In default mode `encrypted`, **never** write or read decrypted vault file trees on ordinary disk (`/tmp`, `%TEMP%`, an unlocked folder, crash staging, Android `filesDir`). Decrypt only in RAM (FUSE/WinFsp on desktop; in-app file manager on mobile); persist only ciphertext in `store/`. Close flushes the session into `store/` (PRD RF-45/RF-49). Export `.7z` (separate action) must **stream** logical content — never pack `.enc` blobs.

**Transitional phases** (import, export, backup copy, password, recovery, cancel/crash) are the usual leak. A temp extract “just for 7zz / zip” is still a spill. Fail the op rather than write plaintext.

The **only** product exceptions: `plain_text` may write real plaintext into its unlocked folder **while open**, only when the storage value sealed in the index and its `vault_settings.toml` copy both say so (a difference opens the vault encrypted with no unlocked folder), with UI warning + wipe on close, and a record in `state.json` that is dropped only when wiped, proven gone, or forgotten by the person. It holds what the person sent there, or every file with `plain_files = "whole"`, and is written only while its path still leads to the folder the unlock chose. Close now, the person's own choice, removes those files with no overwrite; no other close may. A plain-text `.zip` export, or a `.7z` export with no password, is the readable file a person chose behind the vault password and a red warning, so they can always take their data out; desktop wipes its `.upriv-part` on a stop, a failure, or the launch after a crash. Android attempts immediate removal in the picked folder and warns about manual cleanup without a startup check. Never use either path as a helper for `encrypted`.

## Do not port from `temp/upriv/`

The snapshot's `finalize_close` / `materialize_store_from_archive` / change-password use `tempfile` + `export_logical_tree` + `create_from_dir` — **full plaintext trees on OS temp**. That pattern is **forbidden** in `dev/`.

Also ban: a `DevPlaintext` dump to a folder; `7zz -p` on argv.

## When implementing vault I/O

Stream logical bytes in RAM (as `.7z` export/import do). If a directory is unavoidable: tmpfs+noswap + RAII wipe only. Add RF-49 tests. Fail closed on mount/RAM failure — never silent spill.

Full detail: [`.agent/SECURITY-PLAINTEXT.md`](../SECURITY-PLAINTEXT.md).
