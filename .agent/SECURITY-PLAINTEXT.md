# Critical: no durable plaintext on disk (`encrypted`)

**Audience:** coding agents and humans implementing vault open/close/mount/7z.  
**Status:** ship-blocking invariant for the default product mode.  
**Canonical requirements:** PRD **RF-45**, **RF-49**, **RF-49b**, **RF-50**; SDD **§2.4**, **§2.6**.  
**Product exceptions:** exactly two product choices may expose vault file bytes on ordinary disk.

1. `plain_text` may write plaintext into its unlocked folder (`{folder}/upriv-unlocked/{vault name}`) **only** with the matching UI warning, and only when the storage value sealed in the index and its copy in `config.toml` both say so (the Storage screen sets both, with the password; an open that finds them differing opens encrypted with no unlocked folder and resets both to the default). `plain_files` starts at `chosen`: the folder starts empty and holds what the person sends from the file manager, and everything else stays ciphertext in `store/`, decrypted in RAM only while the file manager reads it, as in `encrypted`. `whole` writes every file on open. Close overwrites that folder and then removes it (modes: [SECURITY-CRYPTO.md](SECURITY-CRYPTO.md)). **Close now**, the person's own choice per vault, on a close already running, or in the quit dialog, removes the files with no overwrite, so their bytes stay on the disk until it reuses the space. Its window says so unless the person turned that question off. Recovery always overwrites.
2. **An export with no encryption:** the plain-text `.zip`, or a `.7z` with **No password**. The person chooses it per export, sees its red warning, and types the vault password. The result is readable by anyone who gets the file. It exists so a person who holds the password can always take their data out of Upriv: the vault must never read as holding their files hostage. It is the file the person asked for, in the folder they chose. It is never a helper for another path, and nothing else may stage plaintext to reach it.

---

## Transitional phases (highest leak risk)

Spills happen on **the way** between states, not in the happy resting `store/` tree. Treat every pipeline as fail-closed: crash, cancel, timeout, or error must not leave a decrypted tree on HD/SSD/`/tmp`/`%TEMP%`.

| Phase | Allowed on ordinary disk | Forbidden |
|-------|--------------------------|-----------|
| Open / close (`encrypted`) | Ciphertext in `store/` | Staging a logical tree to pack or unpack |
| Import `.7z` → `store/` | Source `.7z` (already encrypted); dest chunks | Extract-then-re-encrypt via a folder |
| Export | Destination `.7z` ciphertext / Upriv `.zip` of `store/`; the plain-text `.zip` or the `.7z` with no password the person chose, written straight into their folder | Dump vault files to temp, then `7zz a`; leftover extract after cancel; a readable `.upriv-part` left after a stop, failure, or crash |
| Backup / create-from-backup | Stored zip of `store/` (ciphertext), in the data folder or a backup row's folder. Unpack only into the new vault’s `store/` | Decrypt the snapshot, or leave an unpacked backup tree |
| Change password / Unlock effort / rebuild | Ciphertext only: new blobs written chunk by chunk from chunks decrypted in RAM, key copies overwritten in place, the start backup a Stored zip of `store/` | Full extract to tempfile; a file staged in clear between its old blob and its new one |
| `plain_text` while **open** | Its unlocked folder (user chose this mode) | Leaving that tree after close; losing track of it; using this path as a helper for `encrypted` |

**Rule:** plaintext vault bytes on ordinary disk **only** if the sealed storage value and its copy both say `plain_text` **and** the vault is open, or as the plain-text `.zip` or the `.7z` with no password a person chose to export. Convenience (“7zz needs a directory”, “zip is easier from files”, “debug dump”) is not an exception. Insufficient RAM → fail the op, never spill.

---

## Invariant (must never regress)

In **`encrypted`** (default):

1. **Never** write decrypted vault file bytes to ordinary disk (vault volume, `/tmp`, `%TEMP%`, crash staging dirs, etc.).
2. **Never** read vault content from a durable plaintext tree on disk (except `plain_text`).
3. While open: decrypt only into **RAM** (FUSE/WinFsp reply buffers on desktop; in-app file-manager buffers on mobile); persist only **ciphertext** in `store/` (write-through).
4. On close: flush the session into **`store/`**. Export `.7z` (separate action) packs **logical** content **in RAM** — do **not** pack `.enc` blobs; do **not** materialize a plaintext tree for `7zz`. Import `.7z` the same way (in-process decode into `store/`). Fail closed if RAM is insufficient.
5. If `7zz` absolutely requires a directory: **only** tmpfs (or equivalent) with **noswap** where available, RAII delete + secure wipe, **never** use an unlocked folder as staging (SDD §2.6).
6. Insufficient RAM → **fail open/edit/close** with a user-visible error — **never** silently spill plaintext to disk (`warning.encrypted_ram`).

`dev/` holds this today, and the RF-45 and RF-49 tests keep it: every new path that reads or writes vault files comes with one.

---

## What `temp/upriv/` got wrong (do not port)

Research snapshot Tauri tree under `temp/upriv/` (gitignored). FUSE session path is largely correct; **archive transitions are not**.

| When | Bad pattern | Evidence (snapshot paths) |
|------|-------------|-------------------------|
| Every `encrypted` close | `tempfile::tempdir` → `export_logical_tree` → `create_from_dir` | `finalize_close` |
| Open from its `.7z` | `7z extract` → plaintext tempfile → `import_logical_tree` | `materialize_store_from_archive` |
| Recovery “use store” | same staging as close | `sync_archive_from_store` |
| Change password | extract full archive to tempfile, recreate `.7z` | `vault/change_password.rs` |
| Create vault | welcome file in tempfile | `vault/create.rs` |
| FUSE fail + `debug_assertions` | dump store to a real folder on disk | `DevPlaintext` fallback |

`export_logical_tree` decrypts each file to `Vec` then `fs::write` — full plaintext tree on OS temp. `TempDir` drop deletes without `secure_wipe`. Password often passed as `7zz -p…` on argv (process-list leak).

**Forbidden:** copy-paste `finalize_close` / `materialize_store_from_archive` / change-password extract-repack into `dev/`.

**OK to learn from temp:** FUSE read/write → store encrypt path; plain mode extract/wipe shape; index/chunk store layout ideas — then **rewrite** to match Electron + RPC + RF-45.

---

## Design in `dev/`

1. **`.7z`** export packs logical files in RAM (`sevenz-rust2`, `vault/seven_zip_pack.rs`): a worker thread decrypts `store/` one chunk at a time into a short queue the encoder reads, and the pack fails closed when the RAM check refuses it. Import unpacks in RAM (`vault/seven_zip.rs`): each worker decodes one block at a time with a streaming decoder and writes its members straight into blobs, and the import is refused before a vault exists when free RAM does not hold one worker (`insufficient_ram_import`). There is no `7zz` process, so no password on argv.
2. **Import, export, backup, recovery** copy ciphertext or stream logical bytes in RAM — no decrypted tree on disk in `encrypted`. An import's session (the one that fills a new vault, or the one an import into a closed vault unlocks, `OpenKind::Ingest`) gets no unlocked folder of either kind, so an import into a plain-text vault writes nothing to its folder: the files stream from the person's disk straight into blobs. **A password change** (`vault/password_change.rs`) decrypts each chunk in RAM and writes it again under the new key into a new blob, holding two chunks (plain and sealed) at a time, and never stages plain text. **An Unlock effort change** (`vault/kdf_change.rs`) reseals the header and name index and overwrites each blob's key copy; it decrypts no file.
3. **No dump of the store to a folder** in any build. A mount failure leaves the vault open in the in-app file manager and writes nothing.
4. **Modes stay apart:** open writes a plaintext folder only when the storage value sealed in the index and its copy in `config.toml` both say `plain_text`, into the first folder of its lists on this device that works (`vault/open_close.rs`, `vault/plain/`). Editing `config.toml` cannot turn plain text on: a copy that differs from the sealed value is a reset, which opens the vault encrypted, attaches no unlocked folder to that session, and writes the default into both. An edit made while the vault is open turns nothing on either: the attach and the fill of a plain-text folder compare the two again, and write nothing while they differ (`agreed_storage`). The folder lists live in `config.toml` and `settings.toml`, which are not sealed: whoever can edit the data folder decides where a plain-text vault's files go on its next unlock, so the unlock window names that folder before the password (`vault_unlocked_destination`). When a folder fails before the first byte (room and file names are checked first), the unlock goes on to the next folder of the lists, as every list does; one that fails after the first byte is wiped first, and only a wipe that finishes lets the unlock go on. A wipe that falls short keeps the record, and the vault stays in recovery. Whole-folder deletion repeats verified plain-text discovery on Continue, including orphans found only in memory before a crash. **While the vault is open** the folder is held open (`HeldFolder`), and once its drive was away or its path leads to another folder, no pass reads or writes there until the next unlock: decrypted files never land in a folder the unlock did not choose, and the record keeps the one it chose known.
5. **Plain-text records.** Before its first byte, every plain-text folder gets a record in `.upriv/state.json`: the device ID and system, the path, a token, and the ID in the `.upriv-unlocked-id` file of the `upriv-unlocked` folder it is in (32 random hex characters, written the first time Upriv uses that folder; an ID there is never rewritten, and a file that holds none is replaced, since no record can name it). A record goes when its folder is wiped, when this device proves the folder gone, or when the person chooses Forget (`plain_record_forget`), which leaves the files as they are. Proof is the `upriv-unlocked` folder answering with the record's ID while nothing of the session is in it: the vault's folder is gone, or holds no marker of that session (the marker is written before any file and removed last by the wipe). A folder or marker that does not read proves nothing, and a Delete the folder that finds the marker unreadable keeps the record. A folder that merely answers proves nothing either: a mount point stays as an empty folder while its drive is away, and on Windows another drive can take the same letter. While nothing proves where a record's folder is, the vault does not open on that device (`plain_folder_unreachable`) and its unlocked folder group, mode, name, and id stay locked. Deleting a vault wipes this device's leftover first and is refused while another device's record of it remains (`vault_plain_elsewhere`). A record that does not read is never dropped and never acted on: it stays in the file as it is, its vault does not unlock on any device and is not deleted (`plain_record_unreadable`), and only the person's Forget removes it, since no one can tell whose folder it names. A `state.json` that does not parse is renamed aside, never emptied in place, and its toast says a plain-text folder it tracked may still hold readable files. Removing a row or a device never touches a record. A device with no ID never opens a plain-text vault (`device_unknown`), so every record names its device.
6. **Exports with no encryption.** The plain-text `.zip` (`vault/plain_zip.rs`) and the `.7z` with no password (`vault/seven_zip_pack.rs`) decrypt one chunk at a time straight into the file, with nothing staged and through a buffer that wipes itself. The file is owner-only on Linux and macOS. On Android, both readable formats accept any writable folder the picker grants outside Upriv data. A stop or failure attempts to remove the verified partial immediately. If removal cannot be confirmed, the app asks the person to check the folder and delete the incomplete file. The format warning explains how to do this after a crash. These exports leave no startup cleanup record. On desktop the unfinished file is a `.upriv-part` with a record in `.upriv/state.json`, written before its first byte. A stop or a failure answers at once, and the file is overwritten with one pass of random bytes and removed on a thread of its own (`wipe_partial_behind`); the record goes once the file is gone. A normal quit waits for that wipe. A panic in the export clears the file the same way. Both require a device ID and durable file and parent identity (`require_plain_export_recovery`). After a crash or immediate shutdown, the next sweep wipes a verified partial and leaves an unverifiable file untouched for manual review. Overwriting is best effort on SSD and flash, so the UI never promises more. Importing the file streams into `store/` and leaves the person's file where it is; the wizard says so.
7. **The PDF viewer** (`@upriv/shared/pdf-viewer`, pdf.js) reads a PDF by range (`vault_fs_read_range`) into its worker's RAM and draws pages on canvases: no byte of the file or of a page reaches a file. It offers no Save or Print, and Chromium's own PDF viewer is never used, since its Save and Print would write the plain text out without the export's warning. On the phone the pages draw in a WebView (`UprivPdfView`) with no cache and no file or content access, whose page asks Kotlin for ranges of its one file; the bytes never pass through the RN JS thread or a file. Closing the tab ends the worker and the WebView with what they held.
8. **Images, audio, and video.** An image is read into RAM and shown from a `data:` URL; on the phone Fresco decodes it in RAM and keeps no `data:` image in its disk cache. Audio and video play by range from RAM, as a PDF reads. On desktop Electron main answers an `upriv-media:` address from `vault_fs_read_range` for a token of 32 random bytes only the tab holds, with `Cache-Control: no-store`, on a scheme `fetch()` cannot reach, and refuses any download of it (`will-download`); the window's CSP plays media from nothing else, and the token goes when the tab, the vault's session, the window, the daemon, or Upriv ends. On the phone the player's data source (`VaultRangeDataSource`) reads in Kotlin into one buffer it wipes before each read and when it closes, the bytes never pass through the RN JS thread, and the stream's name holds only the file's extension. Neither player keeps a cache, buffers more than about `MEDIA_STREAM_RAM_BYTES` (32 MiB) ahead, reaches a media session, a notification, the lock screen, or another device (no casting, no picture-in-picture), or plays while its file manager is hidden; the phone's also stops while Upriv is not on screen. From Android 13 the recent apps screen takes no picture of Upriv's window (`setRecentsScreenshotEnabled(false)`). What stays: the players' and the system decoders' buffers, the decoded picture, and the base64 on its way to them are freed, not overwritten, and the system may page them to swap like any RAM of the open session (RF-51), or keep them in a hibernation image on desktop: use encrypted swap, or none. Android pages to compressed RAM (zram); some phones add swap on their storage (RAM Plus, memory extension), which is only as safe as that storage's encryption; turning that extension off keeps it in RAM. On Android 12 and earlier the recent apps screen keeps a picture of Upriv's last screen, which the system also saves in its own storage, since only `FLAG_SECURE` would stop it and it blocks screenshots too; screen capture stays allowed everywhere, by choice, so a system feature that takes its own pictures of the screen (Windows Recall, where it is on) keeps them as it does for any app.
9. **The clipboard.** Text copied in a vault's file manager (`vault_fs_clipboard_write`) and passwords copied from a filled password field (`clipboard_write_sensitive`) go through `upriv-core` (`clipboard.rs`), and the request's text (`SecretString`) is wiped once written. Every copy carries the system's sensitive mark: on Windows the formats that keep it out of clipboard history, cloud sync, and clipboard monitors; on Linux the hint that tells clipboard managers to keep no history, on X11 and Wayland; on Android the sensitive extra, which shows dots in the copy preview. Core tracks the active copy only by a `ClipMark` (a random 16-byte copy ID on Windows and Android, or an ephemeral-keyed HMAC-SHA256 tag on Linux, zeroized on drop) — never its plaintext. A vault copy clears automatically when the vault's `[clipboard]` timer expires (enabled by default, 2 minutes, 1–1440 min; turning it off disables only the timer) and whenever the vault's session ends (close, Close now, quit, lost data folder). A password copy always clears automatically after `[passwords].clipboard_clear_seconds` in `.upriv/settings.toml` (10–600 s, default 120 s; always enabled, never a toggle) and when Upriv quits on desktop (`app_shutdown`), even when no vault is open. Clearing checks both monotonic and wall-clock elapsed time and re-checks on desktop wake (`powerMonitor` resume) and Android return to foreground (`AppState` active, `clipboard_check_expired`) because Android 10+ denies clipboard inspection in the background. Clearing runs only while the clipboard still holds that exact copy, waiting at most 2 s so another app's copy stays intact and never stalls close. Where core has no clipboard (macOS, the mocks of Expo Go), the copy goes the plain way, unmarked and never cleared. A copy the system makes on its own (press and hold on the phone, a selection in the phone's PDF page) stays as the system makes it. A clipboard manager that ignores the mark may keep the text, and Samsung's keyboard keeps a marked copy in its own history, which no app can clear, so Help, System settings → Passwords, and vault settings state these limits plainly.
10. Tests that hold this (RF-49 / RF-45), among others: `encrypted_open_does_not_write_a_plaintext_folder`, `zip_export_contains_ciphertext_not_plaintext`, `wrong_password_yields_no_plaintext`, `a_plain_text_vault_fills_no_folder_while_files_go_in`. New I/O adds its own.

---

## Acceptable vs unacceptable plaintext

| Case | Allowed? |
|------|----------|
| FUSE/WinFsp buffers / in-app file-manager buffers (the PDF viewer's worker and canvases, the decoded images, and the audio and video players' buffers too) / process RAM while vault open | Yes (document swap/hibernation limits — RF-51) |
| A crash dump of a process that showed files | On Linux, none of the window's memory: when the app is ready, Electron main writes 0 into the `coredump_filter` of itself and every process under it, and each process they start afterwards inherits it, programs Upriv opens too (`coreDumps.ts`), so a dump keeps registers and the list of mapped files only. The daemon writes no dump. Elsewhere the system decides: Windows Error Reporting may keep part of a window process's memory in its report, and a native crash on Android leaves a tombstone with small parts of memory in the system's own storage |
| The system's picture of the window in the recent apps screen | From Android 13, none: Upriv turns it off. Android 12 and earlier keep one (in the system's own storage too), since only `FLAG_SECURE`, which blocks screenshots too, stops it |
| Encrypted `store/` on disk | Yes |
| Destination `.7z` / Upriv `.zip` package (export payload) | Yes — ciphertext |
| `plain_text` mode unlocked folder while open + wipe on close | Yes, with UI warning |
| `plain_text` files removed with no overwrite by Close now | Yes, only as the person's choice. Never as a shortcut for a normal close, an auto-close, or recovery |
| Plain-text `.zip`, or `.7z` with no password, the person chose to export, behind the vault password and the red warning | Yes, as that one finished file. Android attempts immediate removal and warns about manual cleanup. On desktop its `.upriv-part` is wiped after a stop or a failure, before a normal quit ends, or at the launch after a crash or immediate shutdown |
| The system clipboard holding text copied in the file manager or from a password field | Yes, as their copy: marked sensitive where the system lets Upriv write the mark; cleared on its timer (per-vault `[clipboard]` or global `[passwords].clipboard_clear_seconds`), on vault close, and on desktop quit while still in place |
| OS tempfile / any real folder holding a full decrypted tree in `encrypted` (including “temp for 7zz”, crash leftover) | **No — ship blocker** |
| External editor caches/thumbnails outside mount | Linux unlocked folder: freedesktop previews are overwritten on `OPEN_PURGE_INTERVAL` while the folder is mounted, and again when it is detached. Flash is best-effort. Windows and macOS mounts, when they exist, must do the same for their own caches and must not wipe the global cache. Do not claim absolute zero OS side effects (RF-52). |

---

## Agent checklist (before merging vault I/O)

- [ ] No `export_logical_tree` / plaintext `create_from_dir` staging in `encrypted` release paths  
- [ ] No `DevPlaintext`-style fallback in user builds  
- [ ] Close/import/password/recovery reviewed against RF-45  
- [ ] RF-49 tests added or explicitly tracked as blocking  
- [ ] `plain_text` paths gated and warned; wipe on close  
- [ ] Import/export/password/recovery: verify cleanup after cancel, timeout, or crash, including manual cleanup warnings for Android picked exports
- [ ] Viewers (images, notes, PDFs, audio, video) read in RAM only: no file, no WebView or media cache, no download, no Save or Print of their own, and nothing on a system media surface
- [ ] A copy out of a vault goes through `vault_fs_clipboard_write` and a copy from a password field goes through `clipboard_write_sensitive`; the UI writes the clipboard itself only where core answers `clipboard_unavailable`
- [ ] Random passwords are generated in `upriv-core` (`password_generate`, OS CSPRNG), never in UI JavaScript

If unsure: **plaintext on disk only when the user chose `plain_text`, a plain-text `.zip` export, or a `.7z` export with no password.** Do not invent a “temporary plaintext is fine” shortcut for `encrypted`.

### Recovery ownership

Keep unresolved account-relative records pending. Check the device, container and folder token before cleanup. A plaintext ZIP must have an exclusive reservation and durable recovery evidence before writing readable bytes. Refuse destinations without that support, including storage-access trees. Verify the open handle before overwriting and the name again before unlinking.
